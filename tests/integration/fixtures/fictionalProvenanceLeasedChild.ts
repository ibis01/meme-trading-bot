/** Isolated scratch-only leased child, with no implicit activation, admission or retry. */
import {fork} from 'child_process';
import {Pool} from 'pg';
import {FictionalProvenanceManifest,PreparedFictionalProvenance,prepareFictionalProvenanceManifest,verifyProvenanceControl,verifyProvenanceJournal} from '../../../src/simulation/fictionalProvenanceManifest';
import type {FictionalScenarioResult} from '../../../src/simulation/fictionalScenario';
import {FictionalProvenancePgStore} from './fictionalProvenancePgStore';
import {localFixtureUrl} from './fictionalLoadHarness';
export interface LeasedTask {manifestDigest:string;index:number;prefix:number;expectedEpoch:number;worker:string;leaseMs:number}
interface Request {database:string;testUrl:string;manifest:FictionalProvenanceManifest;task:LeasedTask;crashBeforeSettlement:boolean}
interface Evidence {task:LeasedTask;prefix:number;epoch:number|null;quotaAfter:{used:number;limit:number};result:FictionalScenarioResult}
export interface LeasedChildObservation {exitCode:number|null;signal:NodeJS.Signals|null;timedOut:boolean;result:FictionalScenarioResult}
const unknown=(reason:string):FictionalScenarioResult=>({status:'UNKNOWN',manifestDigest:'',attemptedSteps:0,completedSteps:null,pendingStepId:null,nextTick:null,reason});
const TASK_KEYS=['manifestDigest','index','prefix','expectedEpoch','worker','leaseMs'] as const;
/** An arbitrary transport error is never evidence that a claim did not commit. */
export function definiteLeaseRefusal(error:unknown):'STALE_TASK'|'STOPPED'|'NOT_STARTED'|null {
  if(!(error instanceof Error))return null;
  if(['FIXTURE_JOB_REFUSED:FENCE','FIXTURE_JOB_REFUSED:STEP'].includes(error.message))return 'STALE_TASK';
  if(error.message==='FICTIONAL_CONTROL_REFUSED:CONTROL_STOPPED')return 'STOPPED';
  if(error.message==='FICTIONAL_CONTROL_REFUSED:NOT_STARTED')return 'NOT_STARTED';
  return null;
}
function taskOk(p:PreparedFictionalProvenance,t:LeasedTask){return !!t&&typeof t==='object'&&Object.keys(t).length===TASK_KEYS.length&&TASK_KEYS.every(k=>Object.prototype.hasOwnProperty.call(t,k))&&t.manifestDigest===p.digest&&Number.isSafeInteger(t.index)&&t.index>=0&&t.index<p.evidence.length&&Number.isSafeInteger(t.prefix)&&t.prefix>=2*t.index&&t.prefix<=2*t.index+1&&Number.isSafeInteger(t.expectedEpoch)&&t.expectedEpoch>=0&&t.expectedEpoch<1000000&&typeof t.worker==='string'&&/^fixture-[a-zA-Z0-9_-]{1,80}$/.test(t.worker)&&Number.isSafeInteger(t.leaseMs)&&t.leaseMs>=1&&t.leaseMs<=5000;}
function validate(p:PreparedFictionalProvenance,t:LeasedTask,raw:unknown):FictionalScenarioResult|null{
  if(!raw||typeof raw!=='object')return null;
  const e=raw as Evidence,r=e.result,n=e.prefix;
  if(!taskOk(p,e.task)||!TASK_KEYS.every(k=>e.task[k]===t[k])||!r||e.quotaAfter?.used!==p.quotaAfter.used||e.quotaAfter?.limit!==p.quotaAfter.limit||!Number.isSafeInteger(n)||n<0||n>2*p.evidence.length||r.manifestDigest!==p.digest||r.completedSteps!==Math.floor(n/2)||![0,1].includes(r.attemptedSteps)||!(e.epoch===null||e.epoch===t.expectedEpoch+1))return null;
  const next=p.manifest.steps[Math.floor(n/2)];
  if(r.pendingStepId!==(n%2===1?next!.step.id:null)||r.nextTick!==(next?.nowMs??null))return null;
  if(r.status==='COMPLETE'||r.status==='PAUSED_BOUND'){
    if(n!==2*t.index+2||e.epoch!==t.expectedEpoch+1||r.attemptedSteps!==1||r.reason!==null||r.status!==(n===2*p.evidence.length?'COMPLETE':'PAUSED_BOUND'))return null;
  }else if(r.status==='BLOCKED'){
    if(!['STOPPED','NOT_STARTED','STALE_TASK'].includes(r.reason??'')||(r.reason==='STALE_TASK'&&(r.attemptedSteps!==0||e.epoch!==null)))return null;
  }else if(r.status==='UNKNOWN'){
    if(!['LEASE_UNKNOWN','LEASE_APPEND_UNKNOWN'].includes(r.reason??''))return null;
  }else return null;
  return r;
}
async function execute(raw:Request):Promise<Evidence>{
  if(!/^mb00d_fixture_provenance_[0-9a-f]{32}$/.test(raw.database)||typeof raw.crashBeforeSettlement!=='boolean')throw new Error('SCRATCH_DATABASE_REQUIRED');
  const url=localFixtureUrl(raw.testUrl,'meme_bot_test');url.pathname='/'+raw.database;
  const p=prepareFictionalProvenanceManifest(raw.manifest),t=raw.task;
  if(!taskOk(p,t))throw new Error('FIXTURE_TASK_REQUIRED');
  const pool=new Pool({connectionString:url.toString(),max:1,connectionTimeoutMillis:1000,query_timeout:1500,statement_timeout:1000,lock_timeout:1000});
  try{
    const store=new FictionalProvenancePgStore(pool,p.manifest.account.id);
    const read=async()=>{
      const control=verifyProvenanceControl(await store.control(),p.digest),replay=await store.read(),jobs=await store.readJobs(p.digest);
      if(JSON.stringify(verifyProvenanceJournal(p,p.manifest.account,replay.receipts.map(r=>r.command)))!==JSON.stringify(replay))throw new Error('FIXTURE_PREFIX_MISMATCH');
      return {control,count:replay.receipts.length,jobs};
    };
    const answer=(status:FictionalScenarioResult['status'],count:number,epoch:number|null,attemptedSteps:number,reason:string|null):Evidence=>({task:t,prefix:count,epoch,quotaAfter:p.quotaAfter,result:{status,manifestDigest:p.digest,attemptedSteps,completedSteps:Math.floor(count/2),pendingStepId:count%2===1?p.manifest.steps[Math.floor(count/2)]!.step.id:null,nextTick:p.manifest.steps[Math.floor(count/2)]?.nowMs??null,reason}});
    const before=await read(),old=before.jobs[t.index];
    if(before.control.state!=='ACTIVE')return answer('BLOCKED',before.count,null,0,before.control.state);
    if(before.count!==t.prefix||!old||old.epoch!==t.expectedEpoch||old.state==='COMPLETE')return answer('BLOCKED',before.count,null,0,'STALE_TASK');
    let epoch:number|null=null;
    try{
      const claim=await store.claim(p.digest,t.index,t.worker,t.leaseMs,{epoch:t.expectedEpoch,prefix:t.prefix});
      if(claim.epoch!==t.expectedEpoch+1||claim.worker!==t.worker||claim.state!=='LEASED')throw new Error('LEASE_FENCE');
      epoch=claim.epoch;
      const plan=p.evidence[t.index]!.plan;
      await store.appendLeased(p.digest,t.index,t.worker,epoch,plan.reservation);
      if(raw.crashBeforeSettlement)process.exit(77);
      await store.appendLeased(p.digest,t.index,t.worker,epoch,plan.settlement);
      const after=await read(),job=after.jobs[t.index];
      if(after.control.state!=='ACTIVE')return answer('BLOCKED',after.count,epoch,1,after.control.state);
      if(after.count!==2*t.index+2||job?.state!=='COMPLETE'||job.epoch!==epoch||job.worker!==t.worker)return answer('UNKNOWN',after.count,epoch,1,'LEASE_APPEND_UNKNOWN');
      return answer(after.count===2*p.evidence.length?'COMPLETE':'PAUSED_BOUND',after.count,epoch,1,null);
    }catch(error){
      const after=await read(),refusal=definiteLeaseRefusal(error);
      // If the claim's commit acknowledgement was lost, an increased epoch
      // may be our own lease. Never infer a definite stale refusal from that.
      if(epoch===null&&refusal!==null){
        const current=after.jobs[t.index];
        if(refusal==='STALE_TASK'&&(after.count!==t.prefix||!current||current.epoch!==t.expectedEpoch||current.state==='COMPLETE'))return answer('BLOCKED',after.count,null,0,'STALE_TASK');
        if(refusal!=='STALE_TASK'&&after.control.state===refusal)return answer('BLOCKED',after.count,null,0,refusal);
      }
      return answer('UNKNOWN',after.count,epoch,epoch===null?0:1,epoch===null?'LEASE_UNKNOWN':'LEASE_APPEND_UNKNOWN');
    }
  }finally{await pool.end();}
}
if(require.main===module){process.once('message',async(raw:Request)=>{try{const evidence=await execute(raw);process.send?.({evidence},()=>process.disconnect());}catch{process.send?.({evidence:null},()=>process.disconnect());}});}
export async function invokeLeasedProvenanceChild(database:string,testUrl:string,manifest:FictionalProvenanceManifest,task:LeasedTask,remainingMs:number,crashBeforeSettlement=false):Promise<LeasedChildObservation>{
  const limit=Math.min(5000,Math.floor(remainingMs));if(!Number.isFinite(limit)||limit<1)return {exitCode:null,signal:null,timedOut:true,result:unknown('FIXTURE_DEADLINE')};
  let p:PreparedFictionalProvenance;
  try{p=prepareFictionalProvenanceManifest(manifest);if(!taskOk(p,task)||!/^mb00d_fixture_provenance_[0-9a-f]{32}$/.test(database))throw new Error('TASK');localFixtureUrl(testUrl,'meme_bot_test');}catch{return {exitCode:null,signal:null,timedOut:false,result:unknown('FIXTURE_ADMISSION_REFUSED')};}
  return new Promise(resolve=>{
    const child=fork(__filename,[],{cwd:process.cwd(),execArgv:['--require',require.resolve('tsx/cjs')],stdio:['ignore','ignore','ignore','ipc'],env:{PATH:process.env.PATH??'',NODE_ENV:'test'}});
    let answer:FictionalScenarioResult|null=null,timedOut=false,failed=false;
    const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},limit);
    child.once('message',(m:{evidence?:unknown})=>{answer=validate(p,task,m?.evidence);});
    child.once('error',()=>{failed=true;child.kill('SIGKILL');});
    child.once('close',(exitCode,signal)=>{clearTimeout(timer);resolve({exitCode,signal,timedOut,result:!timedOut&&!failed&&exitCode===0&&answer?answer:unknown(timedOut?'FIXTURE_CHILD_TIMEOUT':'FIXTURE_CHILD_EXIT_UNKNOWN')});});
    child.send({database,testUrl,manifest:p.manifest,task,crashBeforeSettlement},err=>{if(err){failed=true;child.kill('SIGKILL');}});
  });
}
