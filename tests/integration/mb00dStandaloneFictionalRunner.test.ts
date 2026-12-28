import {randomUUID} from 'crypto';
import {spawn} from 'child_process';
import path from 'path';
import fs from 'fs';
import ts from 'typescript';
import {Pool} from 'pg';
import {FictionalProvenanceManifest,prepareFictionalProvenanceManifest,runFictionalProvenance} from '../../src/simulation/fictionalProvenanceManifest';
import {FictionalProvenanceMemoryStore} from '../../src/simulation/fictionalProvenanceMemory';
import {FictionalProvenancePgStore} from './fixtures/fictionalProvenancePgStore';
import {localFixtureUrl} from './fixtures/fictionalLoadHarness';
const describeIf=process.env.INTEGRATION==='1'?describe:describe.skip;
const entry=path.join(__dirname,'fixtures/fictionalPaperRunner.ts');
function invoke(input:unknown):Promise<{code:number|null;output:Record<string,unknown>;stderr:string}>{
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['--require',require.resolve('tsx/cjs'),entry],{cwd:process.cwd(),env:{PATH:process.env.PATH??'',NODE_ENV:'test'},stdio:['pipe','pipe','pipe']});
    let stdout='',stderr='',timedOut=false;const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},35000);
    child.stdout.on('data',b=>{stdout+=String(b);if(stdout.length>128*1024)child.kill('SIGKILL');});
    child.stderr.on('data',b=>{stderr+=String(b);if(stderr.length>16384)child.kill('SIGKILL');});
    child.once('error',err=>{clearTimeout(timer);reject(err);});
    child.stdin.on('error',()=>undefined);
    child.once('close',code=>{clearTimeout(timer);try{if(timedOut)throw new Error('FIXTURE_TIMEOUT');resolve({code,output:JSON.parse(stdout),stderr});}catch(err){reject(err);}});
    child.stdin.end(JSON.stringify(input));
  });
}
const identity={source:'synthetic-fixture',chain:'fixture-chain',mint:'fixture-mint',pair:'fixture-pair',symbol:'fixture-symbol'} as const;
function make(id:string):FictionalProvenanceManifest{return {schemaVersion:2,source:'synthetic-fixture',id:'fixture-standalone',account:{id,initialCash:'10000',maxPositionCost:'3000',maxPositions:2},quotaLimit:2,steps:[0,1].map<FictionalProvenanceManifest['steps'][number]>(i=>({identity,status:'ok',nowMs:1000+i,maxAgeMs:10,step:{id:'fixture-step-'+i,direction:i===0?'acquire':'dispose',units:'10',feeBps:25,slippageBps:50},quote:{...identity,id:'fixture-obs-'+i,observedAtMs:1000+i,solObservedAtMs:1000+i,receivedAtMs:1000+i,tokenDecimals:9,priceUsdPerToken:i===0?'100':'120',priceUsdPerSol:'1'}}))};}
const schedule={slots:1,intervalMs:250,maxPending:1,maxScheduleMs:12000};
describeIf('standalone synthetic runner isolation',()=>{
  it('keeps the complete local import closure inside explicit synthetic/exact arithmetic files',()=>{
    const root=path.resolve(__dirname,'../..'),seen=new Set<string>();
    const allow=new Set(['tests/integration/fixtures/fictionalPaperRunner.ts','tests/integration/fixtures/fictionalProvenanceLeasedChild.ts','tests/integration/fixtures/fictionalProvenancePgStore.ts','tests/integration/fixtures/fictionalLoadHarness.ts','tests/integration/fixtures/fictionalPostgresStore.ts','src/simulation/fictionalProvenanceManifest.ts','src/simulation/fictionalQuoteProvenance.ts','src/simulation/fictionalLedger.ts','src/simulation/fictionalPaperStep.ts','src/simulation/fictionalTimedQueue.ts','src/simulation/fictionalScenario.ts','src/financial/exact.ts']);
    const external=new Set(['crypto','perf_hooks','os','pg','child_process','path','tsx/cjs']);
    const walk=(file:string)=>{const key=path.relative(root,file);if(seen.has(key))return;seen.add(key);expect(allow.has(key)).toBe(true);
      const info=ts.preProcessFile(fs.readFileSync(file,'utf8'),true,true);
      for(const item of info.importedFiles){const name=item.fileName;if(name.startsWith('.'))walk(path.resolve(path.dirname(file),name.endsWith('.ts')?name:name+'.ts'));else expect(external.has(name)).toBe(true);}
    };
    walk(entry);expect(seen.has('tests/integration/fixtures/fictionalProvenanceLeasedChild.ts')).toBe(true);expect(seen.has('src/financial/exact.ts')).toBe(true);
  });
  it('runs bounded explicit tasks in separate processes; restart reads old state, STOP is terminal and malformed/foreign requests fail closed',async()=>{
    const adminUrl=localFixtureUrl(process.env.ADMIN_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/postgres','postgres');
    const testUrl=localFixtureUrl(process.env.TEST_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/meme_bot_test','meme_bot_test');
    const original=testUrl.toString(),db='mb00d_fixture_provenance_'+randomUUID().replace(/-/g,'');testUrl.pathname='/'+db;
    const admin=new Pool({connectionString:adminUrl.toString(),max:1,connectionTimeoutMillis:3000,query_timeout:5000});
    let pool:Pool|undefined,created=false;
    try{
      await admin.query('CREATE DATABASE '+db);created=true;pool=new Pool({connectionString:testUrl.toString(),max:1,connectionTimeoutMillis:3000,query_timeout:5000});
      const m=make('fixture-standalone-account'),p=prepareFictionalProvenanceManifest(m),base={database:db,testUrl:original,manifest:m};
      const store=new FictionalProvenancePgStore(pool,m.account.id);
      const first={manifestDigest:p.digest,index:0,prefix:0,expectedEpoch:0,worker:'fixture-cli',leaseMs:5000};
      const second={...first,index:1,prefix:2};
      const bad=await invoke({...base,action:'status',testUrl:'postgresql://fixture:dummy@192.0.2.1:5432/meme_bot_test'});expect(bad).toMatchObject({code:1,output:{status:'UNKNOWN'}});expect(JSON.stringify(bad)).not.toContain('192.0.2.1');
      const noPassword=new URL(original);noPassword.password='';
      expect(await invoke({...base,action:'status',testUrl:noPassword.toString()})).toMatchObject({code:1,output:{status:'UNKNOWN'}});
      expect(await invoke({...base,action:'run',schedule:{...schedule,slots:17},tasks:[first]})).toMatchObject({code:1,output:{status:'UNKNOWN'}});
      expect(await invoke({...base,action:'prepare',extra:true})).toMatchObject({code:1,output:{status:'UNKNOWN'}});
      expect(await invoke({...base,action:'status'})).toMatchObject({code:1,output:{status:'UNKNOWN'}});
      expect(await invoke({...base,action:'prepare'})).toMatchObject({code:0,output:{status:'OK',receiptCount:0,control:{state:'NOT_STARTED'}}});
      expect(await invoke({...base,action:'run',schedule,tasks:[first]})).toMatchObject({code:1,output:{status:'BLOCKED',receiptCount:0}});
      expect(await invoke({...base,action:'start'})).toMatchObject({code:0,output:{control:{state:'ACTIVE'}}});
      const a=await invoke({...base,action:'run',schedule,tasks:[first]});expect(a).toMatchObject({code:0,output:{status:'SLOTS_EXHAUSTED',receiptCount:2,schedule:{started:1,finished:1},jobs:[{state:'COMPLETE',epoch:1}]}});
      const persisted=await store.read();expect(persisted.receipts).toHaveLength(2);
      expect(await invoke({...base,action:'status'})).toMatchObject({code:0,output:{receiptCount:2,journalDigest:a.output.journalDigest}});
      expect(await invoke({...base,action:'run',schedule,tasks:[first]})).toMatchObject({code:1,output:{status:'BLOCKED',receiptCount:2}});expect(await store.read()).toEqual(persisted);
      const b=await invoke({...base,action:'run',schedule,tasks:[second]});expect(b).toMatchObject({code:0,output:{status:'COMPLETE',receiptCount:4,jobs:[{state:'COMPLETE',epoch:1},{state:'COMPLETE',epoch:1}]}});
      const mem=new FictionalProvenanceMemoryStore(m.account);await mem.bindManifest(p);await mem.start(p.digest);await runFictionalProvenance(mem,m,2);expect(await store.read()).toEqual(await mem.read());
      const final=await store.read();
      expect(await invoke({...base,action:'stop'})).toMatchObject({code:0,output:{control:{state:'STOPPED'},receiptCount:4}});
      expect(await invoke({...base,action:'start'})).toMatchObject({code:1,output:{status:'UNKNOWN'}});
      expect(await invoke({...base,action:'run',schedule,tasks:[second]})).toMatchObject({code:1,output:{status:'BLOCKED',control:{state:'STOPPED'},receiptCount:4}});expect(await store.read()).toEqual(final);
      expect(await invoke({...base,action:'status'})).toMatchObject({code:0,output:{control:{state:'STOPPED'},receiptCount:4}});
      // Standalone LEASED entrypoint must not activate or stop an existing
      // legacy DIRECT account before failing its mode check.
      const legacy=make('fixture-legacy-direct'),lp=prepareFictionalProvenanceManifest(legacy),direct=new FictionalProvenancePgStore(pool,legacy.account.id);
      await direct.initialize(legacy.account);await direct.bindManifest(lp);
      const legacyBase={...base,manifest:legacy};
      expect(await invoke({...legacyBase,action:'start'})).toMatchObject({code:1,output:{status:'UNKNOWN'}});
      expect((await direct.control()).state).toBe('NOT_STARTED');await direct.start(lp.digest);
      expect(await invoke({...legacyBase,action:'stop'})).toMatchObject({code:1,output:{status:'UNKNOWN'}});
      expect((await direct.control()).state).toBe('ACTIVE');
    }finally{await pool?.end();if(created)await admin.query('DROP DATABASE '+db);await admin.end();}
  },90000);
});
