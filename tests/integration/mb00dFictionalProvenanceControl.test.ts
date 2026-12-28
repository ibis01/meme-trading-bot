import {randomUUID} from 'crypto';
import {Pool} from 'pg';
import {FictionalProvenanceManifest,prepareFictionalProvenanceManifest,runFictionalProvenance} from '../../src/simulation/fictionalProvenanceManifest';
import {FictionalProvenancePgStore} from './fixtures/fictionalProvenancePgStore';
import {localFixtureUrl} from './fixtures/fictionalLoadHarness';

const describeIf=process.env.INTEGRATION==='1'?describe:describe.skip;
const identity={source:'synthetic-fixture',chain:'fixture-chain',mint:'fixture-mint',pair:'fixture-pair',symbol:'fixture-symbol'} as const;
function make(id:string):FictionalProvenanceManifest{return {schemaVersion:2,source:'synthetic-fixture',id:'fixture-control-run',
  account:{id,initialCash:'10000',maxPositionCost:'3000',maxPositions:2},quotaLimit:1,steps:[{
    identity,status:'ok',nowMs:1000,maxAgeMs:10,step:{id:'fixture-buy',direction:'acquire',units:'10',feeBps:25,slippageBps:50},
    quote:{...identity,id:'fixture-observation',observedAtMs:1000,solObservedAtMs:1000,receivedAtMs:1000,tokenDecimals:9,priceUsdPerToken:'100',priceUsdPerSol:'1'}
}]};}
describeIf('scratch PG one-way provenance stop control',()=>{
  it('enforces one-way transition, deterministic queued stop/append, rollback and reopen',async()=>{
    const adminUrl=localFixtureUrl(process.env.ADMIN_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/postgres','postgres');
    const testUrl=localFixtureUrl(process.env.TEST_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/meme_bot_test','meme_bot_test');
    const db='mb00d_fixture_provenance_'+randomUUID().replace(/-/g,'');testUrl.pathname='/'+db;
    const admin=new Pool({connectionString:adminUrl.toString(),max:1,connectionTimeoutMillis:3000,query_timeout:5000});
    const opts={connectionString:testUrl.toString(),max:2,connectionTimeoutMillis:3000,query_timeout:8000,statement_timeout:7000,lock_timeout:6000};
    let pool:Pool|undefined,stopPool:Pool|undefined,appendPool:Pool|undefined,created=false;
    const pause=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
    async function waitLock(name:string){
      for(let i=0;i<100;i++){
        const r=await admin.query('SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND application_name=$2 AND wait_event_type=$3',[db,name,'Lock']);
        if(r.rowCount)return;await pause(20);
      }
      throw new Error('FIXTURE_LOCK_WAIT_NOT_OBSERVED:'+name);
    }
    try{
      await admin.query('CREATE DATABASE '+db);created=true;
      pool=new Pool(opts);stopPool=new Pool({...opts,application_name:'fixture-stop-waiter'});
      appendPool=new Pool({...opts,application_name:'fixture-append-waiter'});
      for(const order of ['stop-first','append-first'] as const){
        const manifest=make('fixture-'+order),p=prepareFictionalProvenanceManifest(manifest),plan=p.evidence[0]!.plan;
        let store=new FictionalProvenancePgStore(pool,manifest.account.id);
        const stopper=new FictionalProvenancePgStore(stopPool,manifest.account.id),appender=new FictionalProvenancePgStore(appendPool,manifest.account.id);
        await store.initialize(manifest.account);await store.bindManifest(p);
        expect(await store.control()).toEqual({manifestDigest:p.digest,state:'NOT_STARTED'});
        expect(await runFictionalProvenance(store,manifest,1)).toMatchObject({status:'BLOCKED',reason:'NOT_STARTED',attemptedSteps:0});
        await expect(store.start('0'.repeat(64))).rejects.toThrow('CONTROL_DIGEST');
        await store.start(p.digest);
        await expect(store.stop(p.digest,'after-write')).rejects.toThrow('FIXTURE_CONTROL_FAULT');
        expect((await store.control()).state).toBe('ACTIVE');
        // Hold the exact shared journal lock. Verify the first waiter genuinely
        // blocks before starting the second, then release and observe both.
        const holder=await pool.connect();
        let first:PromiseSettledResult<unknown>|undefined,second:PromiseSettledResult<unknown>|undefined;
        let workA:Promise<PromiseSettledResult<unknown>[]>|undefined,workB:Promise<PromiseSettledResult<unknown>[]>|undefined;
        try{
          await holder.query('BEGIN');await holder.query('SELECT account_id FROM fictional_provenance_journals WHERE account_id=$1 FOR UPDATE',[manifest.account.id]);
          if(order==='stop-first'){
            workA=Promise.allSettled([stopper.stop(p.digest)]);await waitLock('fixture-stop-waiter');
            workB=Promise.allSettled([appender.append(plan.reservation)]);await waitLock('fixture-append-waiter');
          } else {
            workA=Promise.allSettled([appender.append(plan.reservation)]);await waitLock('fixture-append-waiter');
            workB=Promise.allSettled([stopper.stop(p.digest)]);await waitLock('fixture-stop-waiter');
          }
          await holder.query('COMMIT');first=(await workA)[0];second=(await workB)[0];
        } finally {await holder.query('ROLLBACK');holder.release();await workA;await workB;}
        expect(first?.status).toBe('fulfilled');
        if(order==='stop-first'){
          expect(second?.status).toBe('rejected');expect((second as PromiseRejectedResult).reason.message).toContain('CONTROL_STOPPED');
        }else expect(second?.status).toBe('fulfilled');
        const before=await store.read();
        expect(before.receipts).toHaveLength(order==='stop-first'?0:1);
        const stopped=await store.control();expect(stopped.state).toBe('STOPPED');
        await pool.end();pool=new Pool(opts);store=new FictionalProvenancePgStore(pool,manifest.account.id);
        await store.initialize(manifest.account);await store.bindManifest(p);
        expect(await store.control()).toEqual(stopped);expect(await store.read()).toEqual(before);
        await expect(store.start(p.digest)).rejects.toThrow('CONTROL_STOPPED');
        await expect(store.append(plan.reservation)).rejects.toThrow('CONTROL_STOPPED');
        await expect(store.append(plan.settlement)).rejects.toThrow('CONTROL_STOPPED');
        expect(await runFictionalProvenance(store,manifest,1)).toMatchObject({status:'BLOCKED',reason:'STOPPED',attemptedSteps:0});
        expect(await store.stop(p.digest)).toEqual(stopped);
        await expect(pool.query("UPDATE fictional_provenance_controls SET state='ACTIVE' WHERE account_id=$1",[manifest.account.id])).rejects.toThrow('FIXTURE_CONTROL_TRANSITION');
        await expect(pool.query('DELETE FROM fictional_provenance_controls WHERE account_id=$1',[manifest.account.id])).rejects.toThrow('FIXTURE_CONTROL_IMMUTABLE');
      }
      const orphan=make('fixture-missing-control'),o=prepareFictionalProvenanceManifest(orphan);
      const broken=new FictionalProvenancePgStore(pool,orphan.account.id);await broken.initialize(orphan.account);
      // Test-only historical manifest without control: no recreation or start.
      await pool.query('INSERT INTO fictional_provenance_manifests(account_id,canonical,digest) VALUES($1,$2,$3)',[orphan.account.id,o.canonical,o.digest]);
      expect(await runFictionalProvenance(broken,orphan,1)).toMatchObject({status:'UNKNOWN',attemptedSteps:0});
      await expect(broken.start(o.digest)).rejects.toThrow('CONTROL_REQUIRED');
      await expect(broken.append(o.evidence[0]!.plan.reservation)).rejects.toThrow('CONTROL_REQUIRED');
      expect((await broken.read()).receipts).toHaveLength(0);
      expect((await pool.query('SELECT * FROM fictional_provenance_controls WHERE account_id=$1',[orphan.account.id])).rowCount).toBe(0);
    } finally {await pool?.end();await stopPool?.end();await appendPool?.end();if(created)await admin.query('DROP DATABASE '+db);await admin.end();}
  },30000);
});
