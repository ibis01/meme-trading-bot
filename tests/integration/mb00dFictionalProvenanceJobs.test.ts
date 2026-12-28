import {randomUUID} from 'crypto';
import {Pool} from 'pg';
import {FictionalProvenanceManifest,prepareFictionalProvenanceManifest} from '../../src/simulation/fictionalProvenanceManifest';
import {FictionalProvenancePgStore} from './fixtures/fictionalProvenancePgStore';
import {localFixtureUrl} from './fixtures/fictionalLoadHarness';

const describeIf=process.env.INTEGRATION==='1'?describe:describe.skip;
const identity={source:'synthetic-fixture',chain:'fixture-chain',mint:'fixture-mint',pair:'fixture-pair',symbol:'fixture-symbol'} as const;
function make(id:string):FictionalProvenanceManifest{return {schemaVersion:2,source:'synthetic-fixture',id:'fixture-job-run',
  account:{id,initialCash:'10000',maxPositionCost:'3000',maxPositions:2},quotaLimit:2,steps:[0,1].map<FictionalProvenanceManifest['steps'][number]>(i=>({
    identity,status:'ok',nowMs:1000+i,maxAgeMs:10,step:{id:'fixture-buy-'+i,direction:'acquire',units:'10',feeBps:25,slippageBps:50},
    quote:{...identity,id:'fixture-observation-'+i,observedAtMs:1000+i,solObservedAtMs:1000+i,receivedAtMs:1000+i,tokenDecimals:9,priceUsdPerToken:'100',priceUsdPerSol:'1'}
  }))};}
describeIf('scratch PG fenced fictional job lease',()=>{
  it('admits only exact prefix, serializes claims, fences expired epochs, atomically finishes, and preserves STOP',async()=>{
    const adminUrl=localFixtureUrl(process.env.ADMIN_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/postgres','postgres');
    const testUrl=localFixtureUrl(process.env.TEST_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/meme_bot_test','meme_bot_test');
    const db='mb00d_fixture_provenance_'+randomUUID().replace(/-/g,'');testUrl.pathname='/'+db;
    const admin=new Pool({connectionString:adminUrl.toString(),max:1,connectionTimeoutMillis:3000,query_timeout:5000});
    const opts={connectionString:testUrl.toString(),max:2,connectionTimeoutMillis:3000,query_timeout:8000,statement_timeout:7000,lock_timeout:6000};
    let pool:Pool|undefined,other:Pool|undefined,created=false;
    const pause=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
    async function waitExpiry(at:string){for(let i=0;i<300;i++){
      const r=await admin.query<{now_ms:string}>('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint::text AS now_ms');
      if(Number(r.rows[0]?.now_ms)>=Number(at))return;await pause(10);
    }throw new Error('FIXTURE_JOB_EXPIRY_NOT_OBSERVED');}
    try{
      await admin.query('CREATE DATABASE '+db);created=true;pool=new Pool(opts);other=new Pool({...opts,application_name:'fixture-lease-peer'});
      const m=make('fixture-lease'),p=prepareFictionalProvenanceManifest(m),plan=p.evidence[0]!.plan,next=p.evidence[1]!.plan;
      let store=new FictionalProvenancePgStore(pool,m.account.id);
      const peer=new FictionalProvenancePgStore(other,m.account.id);
      await store.initialize(m.account,'LEASED');await store.bindManifest(p);
      await expect(store.initialize(m.account)).rejects.toThrow('MODE_CONFLICT');
      await expect(pool.query("UPDATE fictional_provenance_journals SET mode='DIRECT' WHERE account_id=$1",[m.account.id])).rejects.toThrow('MODE_IMMUTABLE');
      await expect(store.enqueue(p.digest,0)).rejects.toThrow('NOT_STARTED');await store.start(p.digest);
      await expect(store.append(plan.reservation)).rejects.toThrow('LEASE_REQUIRED');
      await expect(store.claim(p.digest,0,'fixture-x',1000)).rejects.toThrow('STEP');
      await expect(store.enqueue('0'.repeat(64),0)).rejects.toThrow('MANIFEST_DIGEST');
      await expect(store.enqueue(p.digest,1)).rejects.toThrow('STEP');
      const ready=await store.enqueue(p.digest,0);expect(ready).toMatchObject({state:'READY',epoch:0});
      expect(await peer.enqueue(p.digest,0)).toEqual(ready);
      await expect(store.claim(p.digest,0,'fixture-x',5001)).rejects.toThrow('CLAIM_INPUT');
      const claims=await Promise.allSettled([store.claim(p.digest,0,'fixture-x',2000),peer.claim(p.digest,0,'fixture-y',2000)]);
      expect(claims.filter(x=>x.status==='fulfilled')).toHaveLength(1);
      const won=claims.find(x=>x.status==='fulfilled');if(!won||won.status!=='fulfilled')throw new Error('NO_LEASE');
      const old=won.value;expect(old).toMatchObject({epoch:1,state:'LEASED'});
      // Critical regression: deletion before first reserve must not reset the
      // epoch and allow an old same-worker token to become valid again.
      expect((await store.read()).receipts).toHaveLength(0);
      await expect(pool.query('DELETE FROM fictional_provenance_jobs WHERE account_id=$1',[m.account.id])).rejects.toThrow('FIXTURE_JOB_IMMUTABLE');
      await expect(pool.query('TRUNCATE fictional_provenance_jobs')).rejects.toThrow('FIXTURE_JOB_IMMUTABLE');
      await expect(pool.query('UPDATE fictional_provenance_jobs SET step_index=1 WHERE account_id=$1',[m.account.id])).rejects.toThrow('FIXTURE_JOB_IMMUTABLE');
      await expect(pool.query("UPDATE fictional_provenance_jobs SET state='READY',epoch=0,worker=NULL,expires_at_ms=NULL WHERE account_id=$1",[m.account.id])).rejects.toThrow('FIXTURE_JOB_TRANSITION');
      expect(await store.enqueue(p.digest,0)).toEqual(old);
      expect(claims.find(x=>x.status==='rejected')).toMatchObject({reason:expect.objectContaining({message:expect.stringContaining('BUSY')})});
      await expect(store.appendLeased(p.digest,0,old.worker!,old.epoch,next.reservation)).rejects.toThrow('COMMAND');
      await expect(store.appendLeased(p.digest,0,old.worker!,old.epoch,plan.settlement)).rejects.toThrow('COMMAND');
      expect((await store.appendLeased(p.digest,0,old.worker!,old.epoch,plan.reservation)).appended).toBe(true);
      expect((await store.appendLeased(p.digest,0,old.worker!,old.epoch,plan.reservation)).appended).toBe(false);
      const pending=await store.read();expect(pending.receipts).toHaveLength(1);
      await pool.end();pool=new Pool(opts);store=new FictionalProvenancePgStore(pool,m.account.id);
      await store.initialize(m.account,'LEASED');await store.bindManifest(p);expect(await store.read()).toEqual(pending);
      const holder=await pool.connect();let blocked:Promise<PromiseSettledResult<unknown>[]>|undefined;
      try{
        await holder.query('BEGIN');await holder.query('SELECT account_id FROM fictional_provenance_journals WHERE account_id=$1 FOR UPDATE',[m.account.id]);
        blocked=Promise.allSettled([peer.appendLeased(p.digest,0,old.worker!,old.epoch,plan.reservation)]);
        let waiting=false;for(let i=0;i<100;i++){
          const w=await admin.query('SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND application_name=$2 AND wait_event_type=$3',[db,'fixture-lease-peer','Lock']);
          if(w.rowCount){waiting=true;break;}await pause(10);
        }
        expect(waiting).toBe(true);await waitExpiry(old.expiresAtMs!);await holder.query('COMMIT');
        expect((await blocked)[0]).toMatchObject({status:'rejected',reason:expect.objectContaining({message:expect.stringContaining('EXPIRED')})});
      }finally{await holder.query('ROLLBACK');holder.release();await blocked;}
      await expect(store.appendLeased(p.digest,0,old.worker!,old.epoch,plan.reservation)).rejects.toThrow('EXPIRED');
      // Same worker identity does not resurrect the old epoch.
      const fresh=await store.claim(p.digest,0,old.worker!,5000);expect(fresh.epoch).toBe(2);
      await expect(peer.appendLeased(p.digest,0,old.worker!,old.epoch,plan.reservation)).rejects.toThrow('FENCE');
      expect((await store.appendLeased(p.digest,0,fresh.worker!,fresh.epoch,plan.reservation)).appended).toBe(false);
      await expect(store.appendLeased(p.digest,0,fresh.worker!,fresh.epoch,plan.settlement,'after-write')).rejects.toThrow('FIXTURE_JOB_FAULT');
      expect(await store.read()).toEqual(pending);expect(await store.readJobs(p.digest)).toEqual([fresh]);
      expect((await store.appendLeased(p.digest,0,fresh.worker!,fresh.epoch,plan.settlement)).appended).toBe(true);
      expect((await store.read()).receipts).toHaveLength(2);expect((await store.readJobs(p.digest))[0]).toMatchObject({state:'COMPLETE'});
      await expect(pool.query("UPDATE fictional_provenance_jobs SET state='LEASED',epoch=epoch+1 WHERE account_id=$1 AND step_index=0",[m.account.id])).rejects.toThrow('FIXTURE_JOB_TRANSITION');
      await expect(store.appendLeased(p.digest,0,fresh.worker!,fresh.epoch,plan.settlement)).rejects.toThrow('FENCE');
      await store.enqueue(p.digest,1);const second=await store.claim(p.digest,1,'fixture-z',5000);
      await store.appendLeased(p.digest,1,'fixture-z',second.epoch,next.reservation);
      await peer.stop(p.digest);expect((await store.read()).receipts).toHaveLength(3);
      await expect(store.appendLeased(p.digest,1,'fixture-z',second.epoch,next.settlement)).rejects.toThrow('CONTROL_STOPPED');
      await expect(store.claim(p.digest,1,'fixture-z',5000)).rejects.toThrow('CONTROL_STOPPED');
      await expect(store.enqueue(p.digest,1)).rejects.toThrow('CONTROL_STOPPED');
      await expect(store.start(p.digest)).rejects.toThrow('CONTROL_STOPPED');
      expect((await store.readJobs(p.digest))[1]).toEqual(second);
      // Existing DIRECT path remains unchanged and cannot take a lease.
      const d=make('fixture-direct'),dp=prepareFictionalProvenanceManifest(d),direct=new FictionalProvenancePgStore(pool,d.account.id);
      await direct.initialize(d.account);await direct.bindManifest(dp);await direct.start(dp.digest);
      await expect(direct.enqueue(dp.digest,0)).rejects.toThrow('MODE');
      expect((await direct.append(dp.evidence[0]!.plan.reservation)).appended).toBe(true);
      expect((await direct.append(dp.evidence[0]!.plan.settlement)).appended).toBe(true);
      const broken=make('fixture-missing-job'),bp=prepareFictionalProvenanceManifest(broken),orphan=new FictionalProvenancePgStore(pool,broken.account.id);
      await orphan.initialize(broken.account,'LEASED');await orphan.bindManifest(bp);await orphan.start(bp.digest);
      // Deliberate impossible historical prefix inserted into the isolated fixture
      // journal, not a bypass of the new job deletion/transition guards.
      await pool.query('UPDATE fictional_provenance_journals SET journal=$2::jsonb WHERE account_id=$1',[broken.account.id,JSON.stringify([bp.evidence[0]!.plan.reservation])]);
      await expect(orphan.readJobs(bp.digest)).rejects.toThrow('JOB_HISTORY');
      await expect(orphan.enqueue(bp.digest,0)).rejects.toThrow('JOB_HISTORY');
      await expect(orphan.claim(bp.digest,0,'fixture-b',5000)).rejects.toThrow('JOB_HISTORY');
      expect((await orphan.read()).receipts).toHaveLength(1);
    }finally{await pool?.end();await other?.end();if(created)await admin.query('DROP DATABASE '+db);await admin.end();}
  },30000);
});
