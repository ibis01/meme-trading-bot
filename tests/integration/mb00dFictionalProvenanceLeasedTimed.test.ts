import {randomUUID} from 'crypto';
import {performance} from 'perf_hooks';
import {Pool} from 'pg';
import {FictionalProvenanceManifest,prepareFictionalProvenanceManifest,runFictionalProvenance} from '../../src/simulation/fictionalProvenanceManifest';
import {FictionalProvenanceMemoryStore} from '../../src/simulation/fictionalProvenanceMemory';
import {runTimedFictionalFixture,FixtureMonotonicClock,FixtureSchedule} from '../../src/simulation/fictionalTimedQueue';
import {FictionalProvenancePgStore} from './fixtures/fictionalProvenancePgStore';
import {invokeLeasedProvenanceChild,LeasedTask,LeasedChildObservation,definiteLeaseRefusal} from './fixtures/fictionalProvenanceLeasedChild';
import {localFixtureUrl} from './fixtures/fictionalLoadHarness';
const describeIf=process.env.INTEGRATION==='1'?describe:describe.skip;
const identity={source:'synthetic-fixture',chain:'fixture-chain',mint:'fixture-mint',pair:'fixture-pair',symbol:'fixture-symbol'} as const;
const clock:FixtureMonotonicClock={now:()=>performance.now(),sleep:ms=>new Promise(r=>setTimeout(r,Math.ceil(ms)))};
const schedule:FixtureSchedule={slots:4,intervalMs:250,maxPending:2,maxScheduleMs:20000};
function make(id:string):FictionalProvenanceManifest{return {schemaVersion:2,source:'synthetic-fixture',id:'fixture-leased-timed',account:{id,initialCash:'10000',maxPositionCost:'3000',maxPositions:2},quotaLimit:2,steps:[0,1].map<FictionalProvenanceManifest['steps'][number]>(i=>({identity,status:'ok',nowMs:1000+i,maxAgeMs:10,step:{id:'fixture-step-'+i,direction:i===0?'acquire':'dispose',units:'10',feeBps:25,slippageBps:50},quote:{...identity,id:'fixture-observation-'+i,observedAtMs:1000+i,solObservedAtMs:1000+i,receivedAtMs:1000+i,tokenDecimals:9,priceUsdPerToken:i===0?'100':'120',priceUsdPerSol:'1'}}))};}
const pause=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
describeIf('actual leased provenance child fixture',()=>{
  it('never calls a possibly committed claim a definite stale or stopped refusal',()=>{
    expect(definiteLeaseRefusal(new Error('connection lost after COMMIT'))).toBeNull();
    expect(definiteLeaseRefusal(new Error('timeout: FIXTURE_JOB_REFUSED:FENCE'))).toBeNull();
    expect(definiteLeaseRefusal(new Error('FIXTURE_JOB_REFUSED:FENCE'))).toBe('STALE_TASK');
    expect(definiteLeaseRefusal(new Error('FICTIONAL_CONTROL_REFUSED:CONTROL_STOPPED'))).toBe('STOPPED');
  });
  it('crashes after leased reserve, explicitly reclaims and fences old task, finishes atomically, and never resumes STOPPED',async()=>{
    const adminUrl=localFixtureUrl(process.env.ADMIN_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/postgres','postgres');
    const testUrl=localFixtureUrl(process.env.TEST_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/meme_bot_test','meme_bot_test');
    const original=testUrl.toString(),db='mb00d_fixture_provenance_'+randomUUID().replace(/-/g,'');testUrl.pathname='/'+db;
    const admin=new Pool({connectionString:adminUrl.toString(),max:1,connectionTimeoutMillis:3000,query_timeout:5000});
    const opts={connectionString:testUrl.toString(),max:2,connectionTimeoutMillis:3000,query_timeout:5000};
    let pool:Pool|undefined,created=false;
    const waitExpiry=async(expiry:string)=>{const deadline=performance.now()+7000;while(performance.now()<deadline){const a=await admin.query<{now_ms:string}>('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint::text AS now_ms');if(Number(a.rows[0]?.now_ms)>=Number(expiry))return;await pause(20);}throw new Error('FIXTURE_EXPIRY_NOT_OBSERVED');};
    const checkSchedule=(r:Awaited<ReturnType<typeof runTimedFictionalFixture>>)=>{expect(r.planned).toBe(r.started+r.droppedBackpressure+r.discardedOnStop+r.skippedAfterStop);expect(r.started).toBe(r.finished);expect(r.maxPending).toBeLessThanOrEqual(2);};
    try{
      await admin.query('CREATE DATABASE '+db);created=true;pool=new Pool(opts);
      const m=make('fixture-leased-active'),p=prepareFictionalProvenanceManifest(m);
      let store=new FictionalProvenancePgStore(pool,m.account.id);
      await store.initialize(m.account,'LEASED');await store.bindManifest(p);await store.start(p.digest);await store.enqueue(p.digest,0);
      const first:LeasedTask={manifestDigest:p.digest,index:0,prefix:0,expectedEpoch:0,worker:'fixture-worker',leaseMs:5000};
      let crashObservation:LeasedChildObservation|undefined;
      const crashed=await runTimedFictionalFixture(schedule,clock,async(_slot,remaining)=>{
        crashObservation=await invokeLeasedProvenanceChild(db,original,m,first,remaining,true);return crashObservation.result;
      });
      expect(crashObservation).toMatchObject({exitCode:77,timedOut:false});
      checkSchedule(crashed);expect(crashed.stopped).toBe('UNKNOWN');expect(crashed.started).toBe(1);
      const pending=await store.read(),old=(await store.readJobs(p.digest))[0]!;
      expect(pending.receipts).toHaveLength(1);expect(old).toMatchObject({state:'LEASED',epoch:1,worker:first.worker});
      await pool.end();pool=new Pool(opts);store=new FictionalProvenancePgStore(pool,m.account.id);
      expect(await store.read()).toEqual(pending);expect(await store.readJobs(p.digest)).toEqual([old]);
      await waitExpiry(old.expiresAtMs!);
      // Atomically reject stale pre-read epochs and prefixes, even after actual
      // expiry; neither request may consume a new lease or mutate history.
      await expect(store.claim(p.digest,0,first.worker,5000,{epoch:0,prefix:1})).rejects.toThrow('FENCE');
      await expect(store.claim(p.digest,0,first.worker,5000,{epoch:1,prefix:0})).rejects.toThrow('FENCE');
      const stale=await invokeLeasedProvenanceChild(db,original,m,first,5000);expect(stale.result).toMatchObject({status:'BLOCKED',reason:'STALE_TASK',attemptedSteps:0});
      expect(await store.read()).toEqual(pending);expect(await store.readJobs(p.digest)).toEqual([old]);
      const observed:LeasedChildObservation[]=[];
      const resumed=await runTimedFictionalFixture(schedule,clock,async(_slot,remaining)=>{
        const before=await store.read(),jobs=await store.readJobs(p.digest),index=Math.floor(before.receipts.length/2);
        // Only this explicit controlled test offers the next manifest step.
        const job=jobs[index]??await store.enqueue(p.digest,index);
        const task:LeasedTask={manifestDigest:p.digest,index,prefix:before.receipts.length,expectedEpoch:job.epoch,worker:first.worker,leaseMs:5000};
        const obs=await invokeLeasedProvenanceChild(db,original,m,task,remaining);observed.push(obs);
        const after=await store.read(),persisted=(await store.readJobs(p.digest))[index];
        if(obs.result.status==='COMPLETE'||obs.result.status==='PAUSED_BOUND'){
          expect(after.receipts).toHaveLength(2*index+2);expect(persisted).toMatchObject({state:'COMPLETE',epoch:job.epoch+1,worker:task.worker});
        }
        return obs.result;
      });
      checkSchedule(resumed);expect(resumed.stopped).toBe('COMPLETE');expect(resumed.started).toBe(2);
      expect(observed.map(x=>[x.exitCode,x.timedOut,x.result.status])).toEqual([[0,false,'PAUSED_BOUND'],[0,false,'COMPLETE']]);
      const final=await store.read(),jobs=await store.readJobs(p.digest);
      expect(jobs.map(j=>[j.state,j.epoch])).toEqual([['COMPLETE',2],['COMPLETE',1]]);expect(final.receipts).toHaveLength(4);
      const mem=new FictionalProvenanceMemoryStore(m.account);await mem.bindManifest(p);await mem.start(p.digest);await runFictionalProvenance(mem,m,2);expect(final).toEqual(await mem.read());
      await expect(store.appendLeased(p.digest,0,old.worker!,old.epoch,p.evidence[0]!.plan.reservation)).rejects.toThrow('FENCE');
      expect((await invokeLeasedProvenanceChild(db,original,m,first,5000)).result).toMatchObject({status:'BLOCKED',reason:'STALE_TASK'});expect(await store.read()).toEqual(final);
      const stopped=make('fixture-leased-stopped'),sp=prepareFictionalProvenanceManifest(stopped),s=new FictionalProvenancePgStore(pool,stopped.account.id);
      await s.initialize(stopped.account,'LEASED');await s.bindManifest(sp);await s.start(sp.digest);await s.enqueue(sp.digest,0);
      const st:LeasedTask={...first,manifestDigest:sp.digest};
      expect((await invokeLeasedProvenanceChild(db,original,stopped,st,5000,true)).exitCode).toBe(77);
      const beforeStop=await s.read(),sl=(await s.readJobs(sp.digest))[0]!;expect(beforeStop.receipts).toHaveLength(1);
      await s.stop(sp.digest);await waitExpiry(sl.expiresAtMs!);
      const reopen=new FictionalProvenancePgStore(pool,stopped.account.id);
      const stopTask={...st,prefix:1,expectedEpoch:sl.epoch};
      expect((await invokeLeasedProvenanceChild(db,original,stopped,stopTask,5000)).result).toMatchObject({status:'BLOCKED',reason:'STOPPED',attemptedSteps:0});
      await expect(reopen.claim(sp.digest,0,st.worker,5000,{epoch:sl.epoch,prefix:1})).rejects.toThrow('CONTROL_STOPPED');await expect(reopen.start(sp.digest)).rejects.toThrow('CONTROL_STOPPED');
      expect(await reopen.read()).toEqual(beforeStop);expect(await reopen.readJobs(sp.digest)).toEqual([sl]);
    }finally{await pool?.end();if(created)await admin.query('DROP DATABASE '+db);await admin.end();}
  },60000);
});
