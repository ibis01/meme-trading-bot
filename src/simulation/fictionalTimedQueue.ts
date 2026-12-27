/** Bounded fictional fixture scheduler, never a production loop.
 * Monotonic scheduler time is independent of manifest synthetic price ticks.
 * No providers, strategies, wallet or execution imports. */
import type { FictionalScenarioResult } from './fictionalScenario';
export interface FixtureMonotonicClock { now():number; sleep(ms:number):Promise<void> }
export interface FixtureSchedule {
  slots:number;
  intervalMs:number;
  maxPending:number;
  maxScheduleMs:number;
}
export interface FixtureSlot { index:number; dueMs:number }
type Stop='COMPLETE'|'BLOCKED'|'UNKNOWN'|'DEADLINE'|'SLOTS_EXHAUSTED';
export interface FixtureScheduleReceipt {
  planned:number;
  offered:number;
  started:number;
  finished:number;
  droppedBackpressure:number;
  discardedOnStop:number;
  skippedAfterStop:number;
  maxPending:number;
  maxQueueAgeMs:number;
  stopped:Stop;
  elapsedMs:number;
  outcomes:Array<{slot:number;queueAgeMs:number;elapsedMs:number;status:FictionalScenarioResult['status'];completedSteps:number|null;nextTick:number|null;reason:string|null}>;
}
function check(condition:unknown,reason:string):asserts condition {
  if(!condition)throw new Error('FIXTURE_SCHEDULE_REFUSED:'+reason);
}
function boundedInt(value:number,max:number) {return Number.isSafeInteger(value)&&value>=1&&value<=max;}
export function validateFixtureSchedule(config:FixtureSchedule) {
  check(boundedInt(config.slots,16),'SLOT_BOUND');
  check(boundedInt(config.intervalMs,1000),'INTERVAL_BOUND');
  check(boundedInt(config.maxPending,4),'QUEUE_BOUND');
  check(boundedInt(config.maxScheduleMs,30000),'DEADLINE_BOUND');
  check((config.slots-1)*config.intervalMs<config.maxScheduleMs,'SCHEDULE_EXCEEDS_DEADLINE');
}

/** Finite one-worker fixture scheduler. Caller must make invoke bounded (the
 * scratch process helper kills its own timed-out child and awaits exit).
 * Deadline stops scheduling; started invocation is drained, not hidden or
 * presumed canceled. No retry or resume on UNKNOWN/BLOCKED. */
export async function runTimedFictionalFixture(
  config:FixtureSchedule,
  clock:FixtureMonotonicClock,
  invoke:(slot:FixtureSlot,remainingMs:number)=>Promise<FictionalScenarioResult>,
):Promise<FixtureScheduleReceipt> {
  validateFixtureSchedule(config);
  const start=clock.now();check(Number.isFinite(start)&&start>=0,'CLOCK_INVALID');
  let last=start,offered=0,started=0,finished=0,dropped=0,discarded=0,maxPending=0,maxQueueAgeMs=0;
  let stopped:Stop|null=null;
  let active:Promise<void>|null=null;
  let workerError:unknown;
  const inFlight=():Promise<void>|null=>active;
  const queue:FixtureSlot[]=[];
  const outcomes:FixtureScheduleReceipt['outcomes']=[];
  const readClock=()=>{const now=clock.now();check(Number.isFinite(now)&&now>=last,'CLOCK_REGRESSION');last=now;return now;};
  const deadline=start+config.maxScheduleMs;
  const stop=(reason:Stop)=>{if(stopped===null){stopped=reason;discarded+=queue.length;queue.length=0;}};
  const kick=()=>{
    if(active||stopped!==null||queue.length===0)return;
    const begin=readClock();
    if(begin>=deadline){stop('DEADLINE');return;}
    const slot=queue.shift()!;
    const age=begin-slot.dueMs;maxQueueAgeMs=Math.max(maxQueueAgeMs,age);started++;
    active=(async()=>{
      let answer:FictionalScenarioResult;
      try {answer=await invoke(slot,deadline-begin);}
      catch {answer={status:'UNKNOWN',manifestDigest:'',attemptedSteps:0,completedSteps:null,pendingStepId:null,nextTick:null,reason:'FIXTURE_WORKER_UNKNOWN'};}
      if(!['COMPLETE','BLOCKED','UNKNOWN','PAUSED_BOUND'].includes(answer.status)) answer={status:'UNKNOWN',manifestDigest:'',attemptedSteps:0,completedSteps:null,pendingStepId:null,nextTick:null,reason:'INVALID_FIXTURE_WORKER_RESULT'};
      const end=readClock();finished++;
      outcomes.push({slot:slot.index,queueAgeMs:age,elapsedMs:end-begin,status:answer.status,completedSteps:answer.completedSteps,nextTick:answer.nextTick,reason:answer.reason});
      if(answer.status==='COMPLETE'||answer.status==='BLOCKED'||answer.status==='UNKNOWN')stop(answer.status);
      else if(end>=deadline)stop('DEADLINE');
    })().catch(error=>{stop('UNKNOWN');workerError=error;}).finally(()=>{active=null;kick();});
  };
  try {
    for(let index=0;index<config.slots&&stopped===null;index++){
      const dueMs=start+index*config.intervalMs;
      let observed=readClock(),wakes=0;
      // Real timers can wake slightly before the monotonic deadline. Re-wait
      // only with strictly positive clock progress and a finite retry bound;
      // never dispatch early or spin on a broken timer. A terminal worker
      // stop takes precedence over any pending slot.
      while(stopped===null&&observed<dueMs) {
        check(wakes<8,'EARLY_CLOCK_WAKE_LIMIT');
        const before=observed;
        const wait=Math.min(dueMs,deadline)-before;
        if(wait<=0){stop('DEADLINE');break;}
        await clock.sleep(Math.max(1,Math.ceil(wait)));
        wakes++;
        if(stopped!==null)break;
        observed=readClock();
        if(observed>=deadline){stop('DEADLINE');break;}
        check(observed>before,'EARLY_CLOCK_NO_PROGRESS');
      }
      if(stopped!==null)break;
      observed=readClock();
      if(observed>=deadline){stop('DEADLINE');break;}
      check(observed>=dueMs,'EARLY_CLOCK_WAKE');
      offered++;
      if(queue.length>=config.maxPending){dropped++;continue;}
      queue.push({index,dueMs});maxPending=Math.max(maxPending,queue.length);
      kick();
    }
    // Drain only already admitted work. A failure/stop discards pending slots.
    while(active||queue.length>0){if(active)await active;else kick();}
  } catch(error) {
    stop('UNKNOWN');
    const running=inFlight();
    if(running)await running;
    throw error;
  }
  if(workerError!==undefined)throw workerError;
  stop('SLOTS_EXHAUSTED');
  check(started===finished,'INFLIGHT_NOT_DRAINED');
  const skipped=config.slots-offered;
  check(config.slots===started+dropped+discarded+skipped,'SLOT_ACCOUNTING_MISMATCH');
  return {planned:config.slots,offered,started,finished,droppedBackpressure:dropped,discardedOnStop:discarded,
    skippedAfterStop:skipped,maxPending,maxQueueAgeMs,stopped:stopped!,elapsedMs:readClock()-start,outcomes};
}
