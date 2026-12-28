import {randomUUID} from 'crypto';
import {performance} from 'perf_hooks';
import {Pool} from 'pg';
import {FictionalProvenanceManifest,prepareFictionalProvenanceManifest,runFictionalProvenance} from '../../src/simulation/fictionalProvenanceManifest';
import {FictionalProvenanceMemoryStore} from '../../src/simulation/fictionalProvenanceMemory';
import {runTimedFictionalFixture} from '../../src/simulation/fictionalTimedQueue';
import {FictionalProvenancePgStore} from './fixtures/fictionalProvenancePgStore';
import {invokeFictionalProvenanceChild} from './fixtures/fictionalProvenanceChild';
import {localFixtureUrl} from './fixtures/fictionalLoadHarness';

const describeIf=process.env.INTEGRATION==='1'?describe:describe.skip;
const identity={source:'synthetic-fixture',chain:'fixture-chain',mint:'fixture-mint',pair:'fixture-pair',symbol:'fixture-symbol'} as const;
function make(id:string):FictionalProvenanceManifest{
  const buy={identity,status:'ok' as const,nowMs:1000,maxAgeMs:10,step:{id:'fixture-buy',direction:'acquire' as const,units:'10',feeBps:25,slippageBps:50},
    quote:{...identity,id:'fixture-observation-a',observedAtMs:1000,solObservedAtMs:1000,receivedAtMs:1000,tokenDecimals:9,priceUsdPerToken:'100',priceUsdPerSol:'1'}};
  const sell={...buy,nowMs:2000,step:{...buy.step,id:'fixture-sell',direction:'dispose' as const},
    quote:{...buy.quote,id:'fixture-observation-b',observedAtMs:2000,solObservedAtMs:2000,receivedAtMs:2000,priceUsdPerToken:'120'}};
  return {schemaVersion:2,source:'synthetic-fixture',id:'fixture-timed-provenance',account:{id,initialCash:'10000',maxPositionCost:'3000',maxPositions:2},
    quotaLimit:2,steps:[buy,sell]};
}
const clock={now:()=>performance.now(),sleep:(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms))};
const schedule={slots:4,intervalMs:20,maxPending:3,maxScheduleMs:15000};
describeIf('isolated v2 provenance child and bounded timed scheduler',()=>{
  it('crashes after durable reservation, resumes only with explicit exact prefix, refuses stale tasks and honors terminal stop',async()=>{
    const adminUrl=localFixtureUrl(process.env.ADMIN_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/postgres','postgres');
    const baseUrl=localFixtureUrl(process.env.TEST_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/meme_bot_test','meme_bot_test');
    const db='mb00d_fixture_provenance_'+randomUUID().replace(/-/g,'');
    const scratch=new URL(baseUrl.toString());scratch.pathname='/'+db;
    const admin=new Pool({connectionString:adminUrl.toString(),max:1,connectionTimeoutMillis:3000,query_timeout:5000});
    const opts={connectionString:scratch.toString(),max:2,connectionTimeoutMillis:3000,query_timeout:5000};
    let pool:Pool|undefined,created=false;
    try{
      await admin.query('CREATE DATABASE '+db);created=true;pool=new Pool(opts);
      const manifest=make('fixture-active'),p=prepareFictionalProvenanceManifest(manifest);
      let fixture=new FictionalProvenancePgStore(pool,manifest.account.id);
      await fixture.initialize(manifest.account);await fixture.bindManifest(p);await fixture.start(p.digest);
      const task=(index:number,prefix:number)=>({manifestDigest:p.digest,expectedStepIndex:index,expectedReceiptCount:prefix});
      const crash=await runTimedFictionalFixture(schedule,clock,async(_slot,remaining)=>{
        const child=await invokeFictionalProvenanceChild(db,baseUrl.toString(),manifest,task(0,0),remaining,true);
        expect(child.exitCode).toBe(77);expect(child.result.status).toBe('UNKNOWN');return child.result;
      });
      expect(crash).toMatchObject({stopped:'UNKNOWN',started:1,finished:1});
      expect(crash.planned).toBe(crash.started+crash.droppedBackpressure+crash.discardedOnStop+crash.skippedAfterStop);
      const pending=await fixture.read();expect(pending.receipts).toHaveLength(1);
      const refused=await invokeFictionalProvenanceChild('mb00d_fixture_provenance_'+randomUUID().replace(/-/g,''),baseUrl.toString(),manifest,task(0,1),5000);
      expect(refused.result.status).toBe('UNKNOWN');expect(await fixture.read()).toEqual(pending);
      await pool.end();pool=new Pool(opts);fixture=new FictionalProvenancePgStore(pool,manifest.account.id);
      expect(await fixture.read()).toEqual(pending);expect((await fixture.control()).state).toBe('ACTIVE');
      const recovered=await invokeFictionalProvenanceChild(db,baseUrl.toString(),manifest,task(0,1),5000);
      expect(recovered.result).toMatchObject({status:'PAUSED_BOUND',completedSteps:1,attemptedSteps:1});
      const afterFirst=await fixture.read();expect(afterFirst.receipts).toHaveLength(2);
      const staleBeforeNext=await invokeFictionalProvenanceChild(db,baseUrl.toString(),manifest,task(0,0),5000);
      expect(staleBeforeNext.result).toMatchObject({status:'BLOCKED',reason:'STALE_TASK',attemptedSteps:0});
      expect(await fixture.read()).toEqual(afterFirst);
      const resume=await runTimedFictionalFixture(schedule,clock,async(_slot,remaining)=>{
        const before=await fixture.read(),n=before.receipts.length;
        const child=await invokeFictionalProvenanceChild(db,baseUrl.toString(),manifest,task(Math.floor(n/2),n),remaining);
        return child.result;
      });
      expect(resume).toMatchObject({stopped:'COMPLETE',started:1,finished:1});
      const complete=await fixture.read();expect(complete.receipts).toHaveLength(4);
      const mem=new FictionalProvenanceMemoryStore(manifest.account);await mem.bindManifest(p);await mem.start(p.digest);
      await runFictionalProvenance(mem,manifest,2);expect(complete).toEqual(await mem.read());
      const stale=await invokeFictionalProvenanceChild(db,baseUrl.toString(),manifest,task(0,0),5000);
      expect(stale.result).toMatchObject({status:'BLOCKED',reason:'STALE_TASK',attemptedSteps:0});
      expect(await fixture.read()).toEqual(complete);
      const forged=await invokeFictionalProvenanceChild(db,baseUrl.toString(),manifest,{...task(0,0),manifestDigest:'0'.repeat(64)},5000);
      expect(forged.result.status).toBe('UNKNOWN');expect(await fixture.read()).toEqual(complete);
      // Separate stopped account: no auto-init, start or resume in child.
      const stoppedManifest=make('fixture-stopped'),sp=prepareFictionalProvenanceManifest(stoppedManifest);
      const stopped=new FictionalProvenancePgStore(pool,stoppedManifest.account.id);
      await stopped.initialize(stoppedManifest.account);await stopped.bindManifest(sp);await stopped.start(sp.digest);
      const first={manifestDigest:sp.digest,expectedStepIndex:0,expectedReceiptCount:0};
      const failed=await invokeFictionalProvenanceChild(db,baseUrl.toString(),stoppedManifest,first,5000,true);
      expect(failed.exitCode).toBe(77);const held=await stopped.read();expect(held.receipts).toHaveLength(1);
      await stopped.stop(sp.digest);
      const late=await invokeFictionalProvenanceChild(db,baseUrl.toString(),stoppedManifest,{...first,expectedReceiptCount:1},5000);
      expect(late.result).toMatchObject({status:'BLOCKED',reason:'STOPPED',attemptedSteps:0});
      expect(await stopped.read()).toEqual(held);expect((await stopped.control()).state).toBe('STOPPED');
      const old=await invokeFictionalProvenanceChild(db,baseUrl.toString(),stoppedManifest,first,5000);
      expect(old.result.status).toBe('BLOCKED');expect(await stopped.read()).toEqual(held);
    } finally {await pool?.end();if(created)await admin.query('DROP DATABASE '+db);await admin.end();}
  },60000);
});
