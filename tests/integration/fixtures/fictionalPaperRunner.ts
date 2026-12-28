/** Standalone synthetic engineering CLI. Not a production executable. */
import {createHash} from 'crypto';
import {performance} from 'perf_hooks';
import {Pool} from 'pg';
import {prepareFictionalProvenanceManifest,PreparedFictionalProvenance} from '../../../src/simulation/fictionalProvenanceManifest';
import {runTimedFictionalFixture,validateFixtureSchedule,FixtureSchedule} from '../../../src/simulation/fictionalTimedQueue';
import type {FictionalScenarioResult} from '../../../src/simulation/fictionalScenario';
import {FictionalProvenancePgStore} from './fictionalProvenancePgStore';
import {invokeLeasedProvenanceChild,LeasedTask} from './fictionalProvenanceLeasedChild';
import {localFixtureUrl} from './fictionalLoadHarness';
const MAX_INPUT=128*1024;
function requireShape(raw:unknown,keys:string[]):Record<string,unknown>{
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).length!==keys.length||!keys.every(k=>Object.prototype.hasOwnProperty.call(raw,k)))throw new Error('FIXTURE_REQUEST_SHAPE');
  return raw as Record<string,unknown>;
}
function parseTask(raw:unknown,p:PreparedFictionalProvenance):LeasedTask{
  const v=requireShape(raw,['manifestDigest','index','prefix','expectedEpoch','worker','leaseMs']);
  const t=v as unknown as LeasedTask;
  if(t.manifestDigest!==p.digest||!Number.isSafeInteger(t.index)||t.index<0||t.index>=p.evidence.length||!Number.isSafeInteger(t.prefix)||t.prefix<2*t.index||t.prefix>2*t.index+1||!Number.isSafeInteger(t.expectedEpoch)||t.expectedEpoch<0||t.expectedEpoch>=1000000||typeof t.worker!=='string'||!/^fixture-[a-zA-Z0-9_-]{1,80}$/.test(t.worker)||!Number.isSafeInteger(t.leaseMs)||t.leaseMs<1||t.leaseMs>5000)throw new Error('FIXTURE_TASK_INVALID');
  return {manifestDigest:t.manifestDigest,index:t.index,prefix:t.prefix,expectedEpoch:t.expectedEpoch,worker:t.worker,leaseMs:t.leaseMs};
}
function parse(raw:unknown){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error('FIXTURE_REQUEST_SHAPE');
  const action=(raw as Record<string,unknown>).action;
  if(action!=='prepare'&&action!=='start'&&action!=='status'&&action!=='run'&&action!=='stop')throw new Error('FIXTURE_ACTION');
  const req=requireShape(raw,['action','database','testUrl','manifest',...(action==='run'?['schedule','tasks']:[])]);
  if(typeof req.database!=='string'||!/^mb00d_fixture_provenance_[0-9a-f]{32}$/.test(req.database)||typeof req.testUrl!=='string'||req.testUrl.length>2048)throw new Error('FIXTURE_DATABASE');
  // Require explicit local fixture role, password and port, do not fall back to a process
  // environment credential or PGPORT. A scratch database must already exist.
  const local=localFixtureUrl(req.testUrl,'meme_bot_test');
  if(!local.username||!local.password||!local.port)throw new Error('FIXTURE_DATABASE');
  const p=prepareFictionalProvenanceManifest(req.manifest);
  let schedule:FixtureSchedule|undefined,tasks:LeasedTask[]=[];
  if(action==='run'){
    schedule=requireShape(req.schedule,['slots','intervalMs','maxPending','maxScheduleMs']) as unknown as FixtureSchedule;
    validateFixtureSchedule(schedule);
    if(!Array.isArray(req.tasks)||req.tasks.length!==schedule.slots)throw new Error('FIXTURE_TASK_BOUND');
    tasks=req.tasks.map(t=>parseTask(t,p));
    for(let i=1;i<tasks.length;i++){const prev=tasks[i-1]!,next=tasks[i]!;if(next.index!==prev.index+1||next.prefix!==2*next.index||next.expectedEpoch!==0)throw new Error('FIXTURE_TASK_ORDER');}
  }
  return {action,p,database:req.database,testUrl:req.testUrl,schedule,tasks};
}
function status(p:PreparedFictionalProvenance,s:Awaited<ReturnType<FictionalProvenancePgStore['readLeaseState']>>){return {manifestDigest:p.digest,quotaAfter:p.quotaAfter,control:s.control,receiptCount:s.count,journalDigest:createHash('sha256').update(JSON.stringify(s.replay.receipts)).digest('hex'),snapshot:s.replay.snapshot,jobs:s.jobs};}
function result(p:PreparedFictionalProvenance,count:number|null,kind:FictionalScenarioResult['status'],reason:string):FictionalScenarioResult{
  const completed=count===null?null:Math.floor(count/2),next=completed===null?undefined:p.manifest.steps[completed];
  return {status:kind,manifestDigest:p.digest,attemptedSteps:0,completedSteps:completed,pendingStepId:count!==null&&count%2===1?next!.step.id:null,nextTick:next?.nowMs??null,reason};
}
async function execute(raw:unknown){
  const r=parse(raw),{p,action}=r,url=localFixtureUrl(r.testUrl,'meme_bot_test');url.pathname='/'+r.database;
  const pool=new Pool({connectionString:url.toString(),ssl:false,max:1,connectionTimeoutMillis:1000,query_timeout:2500,statement_timeout:2000,lock_timeout:1500});
  try{
    const store=new FictionalProvenancePgStore(pool,p.manifest.account.id);
    const inspect=()=>store.readLeaseState(p.digest);
    if(action==='prepare'){await store.initialize(p.manifest.account,'LEASED');await store.bindManifest(p);}
    else if(action==='start'||action==='stop'){
      // Refuse a legacy DIRECT account before any control mutation. Its mode
      // and bound manifest are immutable, so the subsequent locked transition
      // cannot turn a DIRECT account into a leased one.
      await inspect();
      if(action==='start')await store.start(p.digest);else await store.stop(p.digest);
    }
    if(action!=='run')return {status:'OK',action,...status(p,await inspect())};
    const scheduled=await runTimedFictionalFixture(r.schedule!,{now:()=>performance.now(),sleep:ms=>new Promise(resolve=>setTimeout(resolve,Math.ceil(ms)))},async(slot,remaining)=>{
      const task=r.tasks[slot.index]!,before=await inspect();
      if(before.control.state!=='ACTIVE')return result(p,before.count,'BLOCKED',before.control.state);
      if(before.count!==task.prefix)return result(p,before.count,'BLOCKED','STALE_TASK');
      let job=before.jobs[task.index];
      if(!job){if(task.expectedEpoch!==0||task.prefix!==2*task.index)return result(p,before.count,'BLOCKED','STALE_TASK');job=await store.enqueue(p.digest,task.index);}
      if(job.epoch!==task.expectedEpoch||job.state==='COMPLETE')return result(p,before.count,'BLOCKED','STALE_TASK');
      const obs=await invokeLeasedProvenanceChild(r.database,r.testUrl,p.manifest,task,remaining);
      const after=await inspect(),persisted=after.jobs[task.index];
      if(obs.result.status==='COMPLETE'||obs.result.status==='PAUSED_BOUND'){
        if(after.count!==2*task.index+2||persisted?.state!=='COMPLETE'||persisted.epoch!==task.expectedEpoch+1||persisted.worker!==task.worker)return result(p,after.count,'UNKNOWN','FIXTURE_READBACK_UNKNOWN');
        if(after.control.state!=='ACTIVE')return result(p,after.count,'BLOCKED',after.control.state);
      }
      return obs.result;
    });
    return {status:scheduled.stopped,action,...status(p,await inspect()),schedule:scheduled};
  }finally{await pool.end();}
}
async function main(){
  try{
    const chunks:Buffer[]=[];let bytes=0;
    for await(const part of process.stdin){const b=Buffer.isBuffer(part)?part:Buffer.from(part);bytes+=b.length;if(bytes>MAX_INPUT)throw new Error('FIXTURE_INPUT_BOUND');chunks.push(b);}
    const output=await execute(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))));
    process.stdout.write(JSON.stringify(output)+'\n');
    if(['UNKNOWN','BLOCKED','DEADLINE'].includes(output.status))process.exitCode=1;
  }catch{process.stdout.write(JSON.stringify({status:'UNKNOWN',reason:'FIXTURE_REQUEST_OR_STATE_REFUSED'})+'\n');process.exitCode=1;}
}
if(require.main===module)void main();
