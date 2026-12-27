import { randomUUID } from 'crypto';
import { performance } from 'perf_hooks';
import { Pool } from 'pg';
import { FictionalScenarioManifest, prepareFictionalManifest, runFictionalScenario } from '../../src/simulation/fictionalScenario';
import { FictionalPaperStep } from '../../src/simulation/fictionalPaperStep';
import { FictionalScenarioMemoryStore } from '../../src/simulation/fictionalScenarioMemory';
import { runTimedFictionalFixture, FixtureMonotonicClock, FixtureSchedule } from '../../src/simulation/fictionalTimedQueue';
import { FixtureChildObservation, invokeFictionalScenarioChild } from './fixtures/fictionalScenarioChild';
import { FictionalScenarioPgStore } from './fixtures/fictionalScenarioPgStore';
import { localFixtureUrl } from './fixtures/fictionalLoadHarness';

const describeIf=process.env.INTEGRATION==='1'?describe:describe.skip;
const account={id:'fixture-account',initialCash:'10000',maxPositionCost:'3000',maxPositions:2};
const buy:FictionalPaperStep={id:'fixture-buy',symbol:'fixture-symbol',direction:'acquire',units:'10',atTick:1,maxQuoteAgeTicks:1,feeBps:25,slippageBps:50,
  quote:{source:'synthetic-fixture',fixtureId:'fixture-quote-a',symbol:'fixture-symbol',observedTick:1,cashNumerator:'100',unitsDenominator:'1'}};
const sell:FictionalPaperStep={...buy,id:'fixture-sell',direction:'dispose',atTick:2,quote:{...buy.quote!,fixtureId:'fixture-quote-b',observedTick:2,cashNumerator:'120'}};
const manifest:FictionalScenarioManifest={schemaVersion:1,source:'synthetic-fixture',id:'fixture-timed-scenario',account,steps:[buy,sell]};
const clock:FixtureMonotonicClock={now:()=>performance.now(),sleep:ms=>new Promise(r=>setTimeout(r,Math.ceil(ms)))};
const schedule:FixtureSchedule={slots:4,intervalMs:250,maxPending:2,maxScheduleMs:20000};

describeIf('fictional timed harness: separate process and scratch database interruption',()=>{
  it('stops on child exit and scratch DB refusal, explicitly resumes in new process and verifies exact receipts',async()=>{
    const adminUrl=localFixtureUrl(process.env.ADMIN_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/postgres','postgres');
    const testUrl=localFixtureUrl(process.env.TEST_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/meme_bot_test','meme_bot_test');
    const originalTestUrl=testUrl.toString(),db='mb00d_fixture_scenario_timed_'+randomUUID().replace(/-/g,'');
    testUrl.pathname='/'+db;
    const admin=new Pool({connectionString:adminUrl.toString(),max:1,connectionTimeoutMillis:3000,query_timeout:5000});
    const opts={connectionString:testUrl.toString(),max:1,connectionTimeoutMillis:3000,query_timeout:5000};
    let pool:Pool|undefined,created=false,disabled=false;
    const children:FixtureChildObservation[]=[];
    const call=async(remainingMs:number,crash=false)=>{
      const child=await invokeFictionalScenarioChild(db,originalTestUrl,manifest,remainingMs,crash);
      children.push(child);return child.result;
    };
    try {
      await admin.query('CREATE DATABASE '+db);created=true;
      pool=new Pool(opts);
      let fixture=new FictionalScenarioPgStore(pool,account.id);
      await fixture.initialize(account);
      const crashed=await runTimedFictionalFixture(schedule,clock,(_slot,remaining)=>call(remaining,true));
      expect(crashed.stopped).toBe('UNKNOWN');expect(crashed.started).toBe(1);
      expect(children[0]).toMatchObject({exitCode:77,timedOut:false});
      const pending=await fixture.read();
      expect(pending.receipts).toHaveLength(1);
      expect(pending.snapshot).toMatchObject({cash:'10000',reservedCash:'1008',freeCash:'8992'});
      await pool.end();pool=undefined;
      // Deny connections to the freshly created scratch database only (no
      // service-wide interruption, no other database or account touched).
      await admin.query('ALTER DATABASE '+db+' WITH ALLOW_CONNECTIONS false');disabled=true;
      const unavailable=await runTimedFictionalFixture(schedule,clock,(_slot,remaining)=>call(remaining));
      expect(unavailable.stopped).toBe('UNKNOWN');expect(unavailable.started).toBe(1);
      expect(children[1]?.result.reason).toBe('MANIFEST_BIND_UNKNOWN');
      await admin.query('ALTER DATABASE '+db+' WITH ALLOW_CONNECTIONS true');disabled=false;
      pool=new Pool(opts);fixture=new FictionalScenarioPgStore(pool,account.id);
      expect(await fixture.read()).toEqual(pending);
      const resumed=await runTimedFictionalFixture(schedule,clock,(_slot,remaining)=>call(remaining));
      expect(resumed.stopped).toBe('COMPLETE');expect(resumed.started).toBe(2);
      expect(children[2]?.result).toMatchObject({status:'PAUSED_BOUND',completedSteps:1,nextTick:2});
      expect(children[3]?.result).toMatchObject({status:'COMPLETE',completedSteps:2,nextTick:null});
      const memory=new FictionalScenarioMemoryStore(account);
      await runFictionalScenario(memory,manifest,2);
      const final=await fixture.read();
      expect(final).toEqual(await memory.read());expect(final.receipts).toHaveLength(4);
      expect(final.snapshot).toMatchObject({cash:'10183',reservedCash:'0',realizedResult:'183',cumulativeFees:'6'});
      for(const receipt of [crashed,unavailable,resumed]) {
        expect(receipt.planned).toBe(receipt.started+receipt.droppedBackpressure+receipt.discardedOnStop+receipt.skippedAfterStop);
        expect(receipt.started).toBe(receipt.finished);expect(receipt.maxPending).toBeLessThanOrEqual(2);
      }
      // Sanitized evidence; no URL, database credential or synthetic wallet.
      // eslint-disable-next-line no-console
      console.log('MB00D_TIMED_FIXTURE_REPORT '+JSON.stringify({manifestDigest:prepareFictionalManifest(manifest).digest,clock:'monotonic performance.now; synthetic ticks separate',crashed,unavailable,resumed,
        childObservations:children.map(c=>({exitCode:c.exitCode,timedOut:c.timedOut,signal:c.signal,status:c.result.status,reason:c.result.reason})),exactFinalReceipts:final.receipts.length,exactParity:true}));
    } finally {
      await pool?.end();
      if(disabled)await admin.query('ALTER DATABASE '+db+' WITH ALLOW_CONNECTIONS true');
      if(created)await admin.query('DROP DATABASE '+db);
      await admin.end();
    }
  },60000);
});
