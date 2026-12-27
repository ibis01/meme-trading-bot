import { FixtureMonotonicClock, runTimedFictionalFixture, validateFixtureSchedule } from '../../src/simulation/fictionalTimedQueue';
import { FictionalScenarioResult } from '../../src/simulation/fictionalScenario';

const result=(status:FictionalScenarioResult['status']):FictionalScenarioResult=>({status,manifestDigest:'fixture',attemptedSteps:1,completedSteps:status==='UNKNOWN'?null:1,pendingStepId:null,nextTick:null,reason:null});
const config={slots:5,intervalMs:10,maxPending:2,maxScheduleMs:100};
const virtual=()=>{let t=0;return {now:()=>t,sleep:async(ms:number)=>{t+=ms;},advance:(ms:number)=>{t+=ms;}};};

describe('finite fictional timed queue',()=>{
  it('validates all scheduling bounds before invoking a worker',async()=>{
    for(const bad of [{slots:17},{intervalMs:1001},{maxPending:5},{maxScheduleMs:30001},{maxScheduleMs:20},{slots:0},{intervalMs:1.5}]) expect(()=>validateFixtureSchedule({...config,...bad})).toThrow('FIXTURE_SCHEDULE_REFUSED');
    const worker=jest.fn(async()=>result('COMPLETE'));
    await expect(runTimedFictionalFixture({...config,slots:0},virtual(),worker)).rejects.toThrow();
    expect(worker).not.toHaveBeenCalled();
  });
  it('uses monotonic time and reports pending depth, dropped backpressure and exact accounting',async()=>{
    const clock=virtual();
    let finish!:()=>void;
    const held=new Promise<void>(r=>{finish=r;});
    let count=0;
    const worker=jest.fn(async()=>{if(count++===0)await held;return result('PAUSED_BOUND');});
    const running=runTimedFictionalFixture(config,clock,worker);
    // Explicitly held first worker; advance injected clock through finite slots.
    for(let i=0;i<20;i++)await Promise.resolve();
    expect(worker).toHaveBeenCalledTimes(1);
    finish();
    const receipt=await running;
    expect(receipt).toMatchObject({planned:5,offered:5,started:3,finished:3,droppedBackpressure:2,maxPending:2,discardedOnStop:0,skippedAfterStop:0,stopped:'SLOTS_EXHAUSTED'});
    expect(receipt.maxQueueAgeMs).toBeGreaterThan(0);
  });
  it.each(['UNKNOWN','BLOCKED','COMPLETE'] as const)('stops after %s, discards pending, never automatically resumes',async status=>{
    const clock=virtual();let finish!:()=>void;
    const held=new Promise<void>(r=>{finish=r;});
    const worker=jest.fn(async()=>{await held;return result(status);});
    const running=runTimedFictionalFixture(config,clock,worker);
    for(let i=0;i<20;i++)await Promise.resolve();
    finish();
    const receipt=await running;
    expect(receipt).toMatchObject({started:1,finished:1,droppedBackpressure:2,discardedOnStop:2,stopped:status});
    expect(worker).toHaveBeenCalledTimes(1);
  });
  it('treats thrown worker outcome as unknown and stops',async()=>{
    const worker=jest.fn(async()=>{throw new Error('fixture interruption');});
    const receipt=await runTimedFictionalFixture(config,virtual(),worker);
    expect(receipt.stopped).toBe('UNKNOWN');expect(receipt.started).toBe(1);
    expect(receipt.outcomes[0]).toMatchObject({status:'UNKNOWN',completedSteps:null,reason:'FIXTURE_WORKER_UNKNOWN'});
  });
  it('deadline stops new dispatch and drains already-started work',async()=>{
    const clock=virtual();
    const worker=jest.fn(async()=>{clock.advance(101);return result('PAUSED_BOUND');});
    const receipt=await runTimedFictionalFixture(config,clock,worker);
    expect(receipt.stopped).toBe('DEADLINE');expect(receipt.started).toBe(1);expect(receipt.finished).toBe(1);
    expect(receipt.planned).toBe(receipt.started+receipt.droppedBackpressure+receipt.discardedOnStop+receipt.skippedAfterStop);
  });
  it('re-waits a real-clock style early timer wake without dispatching before due',async()=>{
    let now=0,first=true;
    const durations:number[]=[];
    const clock:FixtureMonotonicClock={now:()=>now,sleep:async ms=>{
      durations.push(ms);
      now+=first?(ms-0.25):ms;
      first=false;
    }};
    const observations:Array<{actual:number;due:number}>=[];
    const worker=jest.fn(async(slot:{dueMs:number})=>{observations.push({actual:clock.now(),due:slot.dueMs});return result('PAUSED_BOUND');});
    const receipt=await runTimedFictionalFixture({...config,slots:2},clock,worker);
    expect(receipt).toMatchObject({started:2,finished:2,stopped:'SLOTS_EXHAUSTED'});
    expect(durations).toHaveLength(2);
    expect(durations.every(n=>n>0)).toBe(true);
    expect(observations.every(o=>o.actual>=o.due)).toBe(true);
    expect(receipt.maxQueueAgeMs).toBeGreaterThanOrEqual(0);
  });
  it('refuses nonprogressing timer and never dispatches the early slot',async()=>{
    const clock:FixtureMonotonicClock={now:()=>0,sleep:jest.fn(async()=>undefined)};
    const worker=jest.fn(async()=>result('PAUSED_BOUND'));
    await expect(runTimedFictionalFixture({...config,slots:2},clock,worker)).rejects.toThrow('EARLY_CLOCK_NO_PROGRESS');
    expect(clock.sleep).toHaveBeenCalledTimes(1);
    expect(worker).toHaveBeenCalledTimes(1);
  });
  it('caps repeated advancing-but-early wakes without spinning or dispatching',async()=>{
    let now=0;
    const clock:FixtureMonotonicClock={now:()=>now,sleep:jest.fn(async(ms:number)=>{expect(ms).toBeGreaterThanOrEqual(1);now+=0.01;})};
    const worker=jest.fn(async()=>result('PAUSED_BOUND'));
    await expect(runTimedFictionalFixture({...config,slots:2},clock,worker)).rejects.toThrow('EARLY_CLOCK_WAKE_LIMIT');
    expect(clock.sleep).toHaveBeenCalledTimes(8);
    expect(worker).toHaveBeenCalledTimes(1);
  });
  it('does not dispatch when an early re-wait overshoots the scheduling deadline',async()=>{
    let now=0,wakes=0;
    const clock:FixtureMonotonicClock={now:()=>now,sleep:async(ms:number)=>{now+=wakes++===0?ms-.25:101;}};
    const worker=jest.fn(async()=>result('PAUSED_BOUND'));
    const receipt=await runTimedFictionalFixture({...config,slots:2},clock,worker);
    expect(receipt).toMatchObject({started:1,finished:1,skippedAfterStop:1,stopped:'DEADLINE'});
    expect(worker).toHaveBeenCalledTimes(1);
  });
  it('rejects nonmonotonic clock rather than generating negative queue age',async()=>{
    let n=10;const clock:FixtureMonotonicClock={now:()=>n--,sleep:async()=>undefined};
    const worker=jest.fn(async()=>result('COMPLETE'));
    await expect(runTimedFictionalFixture(config,clock,worker)).rejects.toThrow('CLOCK_REGRESSION');
    expect(worker).not.toHaveBeenCalled();
  });
});
