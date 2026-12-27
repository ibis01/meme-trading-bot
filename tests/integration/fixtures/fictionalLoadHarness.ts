/** Offline scratch-only load fixture. No production code or external provider imports. */
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { performance } from 'perf_hooks';
import * as os from 'os';
import { FictionalAccount, FictionalCommand, replayFictionalLedger } from '../../../src/simulation/fictionalLedger';
import { FictionalPostgresFixtureStore, FixtureAppendTiming } from './fictionalPostgresStore';

type Outcome = 'accepted'|'duplicate'|'refused'|'fault'|'unexpected';
interface Observation {
  outcome:Outcome;
  endToEndMs:number;
  queueMs:number;
  timing?:FixtureAppendTiming;
  reason?:string;
}
interface Work {
  store:FictionalPostgresFixtureStore;
  command:FictionalCommand;
  expected:Outcome | 'admission';
  fault?:'after-write';
}
export function describeLatency(values:number[]) {
  const sorted=[...values].sort((a,b)=>a-b);
  const q=(p:number)=>sorted.length?Number(sorted[Math.ceil(sorted.length*p)-1]!.toFixed(3)):null;
  return {samples:sorted.length,p50:q(.5),p95:q(.95),p99:q(.99),max:q(1)};
}
const account=(id:string):FictionalAccount=>({id,initialCash:'24',maxPositionCost:'8',maxPositions:2});
const reserve=(i:number):FictionalCommand=>({id:'fixture-event-'+i,kind:'reserve-cash',reservation:'fixture-res-'+i,symbol:'fixture-symbol',cash:'4'});
const cancel=(i:number):FictionalCommand=>({id:'fixture-cancel-'+i,kind:'cancel',reservation:'fixture-res-'+i});
function check(value:unknown,reason:string): asserts value {
  if(!value) throw new Error('LOAD_INVARIANT:'+reason);
}
export function localFixtureUrl(value:string, database:string) {
  const u=new URL(value);
  check(u.protocol==='postgresql:'||u.protocol==='postgres:','LOCAL_PG_PROTOCOL');
  check(u.hostname==='127.0.0.1'||u.hostname==='localhost','LOCAL_PG_HOST');
  check(u.pathname==='/'+database && !u.search && !u.hash,'LOCAL_PG_DATABASE');
  u.hostname='127.0.0.1';
  return u;
}
export function resolveProfile(profile:'smoke'|'bounded') {
  const cpus=os.availableParallelism(), memory=os.totalmem();
  const levels=profile==='smoke'?[1,4]:[1,4,...(cpus>=4 && memory>=4*1024**3?[16]:[])];
  // Full replay retains every prefix snapshot. Never scale a cumulative
  // journal blindly. This benchmark intentionally caps even manual runs.
  return {profile,cpus,memory,concurrency:levels,poolMax:Math.min(8,Math.max(...levels)),
    tasksPerStage:profile==='smoke'?8:16,maxCommands:profile==='smoke'?180:500,
    maxObservedJournal:32,maxDurationMs:profile==='smoke'?30000:90000,
    replayJournalSizes:profile==='smoke'?[32,128]:[32,128,256,1000],
    deferredConcurrency:[16,64].filter(n=>!levels.includes(n)),deferredJournalSizes:[10000]};
}
type Bounds=ReturnType<typeof resolveProfile>;

async function executeBatch(work:Work[],concurrency:number,deadline:number,observations:Observation[],bounds:Bounds) {
  check(observations.length+work.length<=bounds.maxCommands,'COMMAND_BOUND');
  const queuedAt=performance.now();
  let index=0,active=0,maxActive=0,maxQueue=work.length;
  const admitted:number[]=[];
  let stopped=false;
  const workers=Array.from({length:Math.min(concurrency,work.length)},async()=>{
    try {
    while(!stopped && index<work.length) {
      check(performance.now()<deadline,'DURATION_BOUND');
      const i=index++,w=work[i]!,start=performance.now();
      active++;maxActive=Math.max(maxActive,active);maxQueue=Math.max(maxQueue,work.length-index);
      let timing:FixtureAppendTiming|undefined,outcome:Outcome='unexpected',reason:string|undefined;
      try {
        const result=await w.store.append(w.command,w.fault,t=>{timing=t;});
        outcome=result.appended?'accepted':'duplicate';
      } catch(error) {
        const message=error instanceof Error?error.message:String(error);
        // Only intended model refusal classes or the named injected fault
        // are expected. PG timeout/disconnect/unknown exceptions fail closed.
        if(message==='FIXTURE_FAULT_AFTER_WRITE'){outcome='fault';reason=message;}
        else if(message.startsWith('FICTIONAL_LEDGER_REFUSED:')){outcome='refused';reason=message;}
        else {outcome='unexpected';reason='UNEXPECTED_FIXTURE_ERROR';}
      } finally {
        observations.push({outcome,endToEndMs:performance.now()-start,queueMs:start-queuedAt,timing,reason});
        active--;
      }
      check(timing!==undefined,'MISSING_TIMING');
      check((timing.journalEntries??0)<=bounds.maxObservedJournal,'JOURNAL_BOUND');
      if(w.expected==='admission') {
        check(outcome==='accepted'||(outcome==='refused'&&reason==='FICTIONAL_LEDGER_REFUSED:CUMULATIVE_POSITION_CAP'),'ADMISSION_RESULT');
        if(outcome==='accepted') admitted.push(i);
      } else {
        check(outcome===w.expected,'EXPECTED_'+w.expected+'_GOT_'+outcome);
        if(outcome==='refused') check(reason==='FICTIONAL_LEDGER_REFUSED:COMMAND_IDENTITY_CONFLICT','CONFLICT_REASON');
      }
    }
    } catch(error) { stopped=true; throw error; }
  });
  const settled=await Promise.allSettled(workers);
  const failure=settled.find(r=>r.status==='rejected');
  if(failure?.status==='rejected') throw failure.reason;
  return {admitted:admitted.sort((a,b)=>a-b),maxActive,maxQueue};
}
function reportObservations(observations:Observation[]) {
  const byOutcome=Object.fromEntries(['accepted','duplicate','refused','fault','unexpected'].map(o=>[o,observations.filter(x=>x.outcome===o).length]));
  const latency=(key:'poolWaitMs'|'rowLockRoundTripMs')=>describeLatency(observations.flatMap(o=>typeof o.timing?.[key]==='number'?[o.timing[key] as number]:[]));
  return {commands:observations.length,byOutcome,
    durableAppendAttemptMs:describeLatency(observations.map(o=>o.endToEndMs)),
    acceptedCommitMs:describeLatency(observations.filter(o=>o.outcome==='accepted').map(o=>o.endToEndMs)),
    queueAgeMs:describeLatency(observations.map(o=>o.queueMs)),poolWaitMs:latency('poolWaitMs'),
    rowLockRoundTripMs:latency('rowLockRoundTripMs'),maxObservedJournal:Math.max(0,...observations.map(o=>o.timing?.journalEntries??0))};
}

export async function runFictionalLoad(profile:'smoke'|'bounded') {
  const bounds=resolveProfile(profile),start=performance.now(),deadline=start+bounds.maxDurationMs;
  const adminUrl=localFixtureUrl(process.env.ADMIN_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/postgres','postgres');
  const testUrl=localFixtureUrl(process.env.TEST_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/meme_bot_test','meme_bot_test');
  const db='mb00d_fixture_load_'+randomUUID().replace(/-/g,'');
  testUrl.pathname='/'+db;
  const options={max:bounds.poolMax,connectionTimeoutMillis:3000,query_timeout:5000,statement_timeout:4000,lock_timeout:3000,idle_in_transaction_session_timeout:5000};
  const admin=new Pool({connectionString:adminUrl.toString(),...options,max:1});
  let pool:Pool|undefined;
  let created=false;
  const observations:Observation[]=[];
  const stages:Array<Record<string,unknown>>=[];
  const allAccounts:FictionalAccount[]=[];
  const expectedSnapshots=new Map<string,string>();
  const replaySamples:Array<{journalEntries:number;ms:number;receiptCount:number}>=[];
  try {
    await admin.query('CREATE DATABASE '+db);created=true;
    pool=new Pool({connectionString:testUrl.toString(),...options});
    for(const concurrency of bounds.concurrency) for(const pattern of ['contested','isolated'] as const) {
      check(performance.now()<deadline,'DURATION_BOUND');
      const stageStart=performance.now(),offset=observations.length,stores:FictionalPostgresFixtureStore[]=[];
      const n=bounds.tasksPerStage;
      const stage='fixture-'+pattern+'-'+concurrency;
      for(let i=0;i<(pattern==='contested'?1:n);i++) {
        const spec=account(stage+'-'+i),store=new FictionalPostgresFixtureStore(pool,spec.id);
        await store.initialize(spec);allAccounts.push(spec);stores.push(store);
      }
      const target=(i:number)=>stores[pattern==='contested'?0:i]!;
      const work=Array.from({length:n},(_,i):Work=>({store:target(i),command:reserve(i),expected:'admission'}));
      const admission=await executeBatch(work,concurrency,deadline,observations,bounds);
      const winning=admission.admitted;
      check(winning.length===(pattern==='contested'?2:n),'ADMISSION_COUNT');
      const duplicate=await executeBatch(winning.map(i=>({store:target(i),command:reserve(i),expected:'duplicate'})),concurrency,deadline,observations,bounds);
      const canceled=await executeBatch(winning.map(i=>({store:target(i),command:cancel(i),expected:'accepted'})),concurrency,deadline,observations,bounds);
      const conflict=await executeBatch(winning.map(i=>({store:target(i),command:{...cancel(i),reservation:'fixture-conflicting'},expected:'refused'})),concurrency,deadline,observations,bounds);
      for(const [i,store] of stores.entries()) {
        const persisted=await store.read(),spec=allAccounts.find(a=>a.id===stage+'-'+i)!;
        check(persisted.snapshot.cash==='24'&&persisted.snapshot.freeCash==='24'&&persisted.snapshot.reservedCash==='0','CONSERVATION');
        check(persisted.snapshot.positions.length===0,'UNEXPECTED_POSITION');
        check(persisted.receipts.length===(pattern==='contested'?4:2),'RECEIPT_COUNT');
        check(new Set(persisted.receipts.map(r=>r.id)).size===persisted.receipts.length,'DUPLICATE_RECEIPT');
        expectedSnapshots.set(spec.id,JSON.stringify(persisted));
      }
      stages.push({pattern,concurrency,requestedTasks:n,admitted:winning.length,elapsedMs:performance.now()-stageStart,
        maxActive:Math.max(admission.maxActive,duplicate.maxActive,canceled.maxActive,conflict.maxActive),
        maxQueueDepth:Math.max(admission.maxQueue,duplicate.maxQueue,canceled.maxQueue,conflict.maxQueue),
        ...reportObservations(observations.slice(offset))});
    }
    // Explicit rollback fault and retained pending identity across pool restart.
    const spec=account('fixture-fault-restart'),store=new FictionalPostgresFixtureStore(pool,spec.id);
    await store.initialize(spec);allAccounts.push(spec);
    const initial=await store.read();
    await executeBatch([{store,command:reserve(0),expected:'fault',fault:'after-write'}],1,deadline,observations,bounds);
    check(JSON.stringify(await store.read())===JSON.stringify(initial),'ROLLBACK_MISMATCH');
    await executeBatch([{store,command:reserve(0),expected:'accepted'}],1,deadline,observations,bounds);
    expectedSnapshots.set(spec.id,JSON.stringify(await store.read()));
    await pool.end();pool=undefined;
    const restartStart=performance.now();
    pool=new Pool({connectionString:testUrl.toString(),...options});
    for(const a of allAccounts) {
      check(performance.now()<deadline,'DURATION_BOUND');
      const recovered=await new FictionalPostgresFixtureStore(pool,a.id).read();
      check(JSON.stringify(recovered)===expectedSnapshots.get(a.id),'RESTART_SNAPSHOT_MISMATCH');
    }
    const restartReadMs=performance.now()-restartStart;
    const recovered=new FictionalPostgresFixtureStore(pool,spec.id);
    await executeBatch([{store:recovered,command:cancel(0),expected:'accepted'}],1,deadline,observations,bounds);
    check((await recovered.read()).snapshot.freeCash==='24','RESTART_CANCEL_MISMATCH');
    // Pure replay-only larger snapshots. Do not insert 1k+ entries through
    // repeated full replay. Check every completed case against exact count.
    for(const size of bounds.replayJournalSizes) {
      check(performance.now()<deadline,'DURATION_BOUND');
      const journal=Array.from({length:size},(_,i)=>i%2===0?reserve(Math.floor(i/2)):cancel(Math.floor(i/2)));
      const at=performance.now(),result=replayFictionalLedger(account('fixture-replay'),journal);
      check(result.receipts.length===size&&result.snapshot.freeCash==='24','REPLAY_CONSERVATION');
      replaySamples.push({journalEntries:size,ms:performance.now()-at,receiptCount:result.receipts.length});
    }
    check(performance.now()<deadline,'DURATION_BOUND');
    const sourceSha=process.env.MB00D_SOURCE_SHA;
    return {schemaVersion:1,sourceSha:sourceSha&&/^[0-9a-f]{40}$/.test(sourceSha)?sourceSha:null,scope:'fictional fixture only; no provider or production capacity claim',
      bounds,hardware:{platform:os.platform(),arch:os.arch(),cpuModel:os.cpus()[0]?.model,availableParallelism:bounds.cpus,totalMemoryBytes:bounds.memory,nodeVersion:process.version},
      stages,totals:reportObservations(observations),restart:{accountsVerified:allAccounts.length,readMs:restartReadMs,snapshotMatch:true,pendingReservationRecovered:true,rollbackExact:true},replaySamples,
      elapsedMs:performance.now()-start,invariantFailures:0,externalProviderCalls:0,externalProviderEvidence:'fixture code has no provider imports; validated loopback PostgreSQL URLs only (not packet capture)',
      limitations:'row-lock round trip includes SQL execution, not pure server lock wait; pool wait includes connection checkout; one sample per replay size; deferred 64-way and 10k journal; no throughput SLO or profit claim'};
  } finally {
    await pool?.end();
    if(created) await admin.query('DROP DATABASE '+db);
    await admin.end();
  }
}
