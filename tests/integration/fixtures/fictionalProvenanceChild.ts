/** Bounded own-child process launcher for isolated v2 scratch fixture only. */
import {fork} from 'child_process';
import path from 'path';
import {FictionalProvenanceManifest,PreparedFictionalProvenance,prepareFictionalProvenanceManifest} from '../../../src/simulation/fictionalProvenanceManifest';
import type {FictionalScenarioResult} from '../../../src/simulation/fictionalScenario';
import type {ProvenanceStepTask,ProvenanceChildEvidence} from './fictionalProvenanceWorker';
import {localFixtureUrl} from './fictionalLoadHarness';

export interface ProvenanceChildObservation {
  exitCode:number|null;signal:NodeJS.Signals|null;timedOut:boolean;result:FictionalScenarioResult
}
const unknown=(reason:string):FictionalScenarioResult=>({status:'UNKNOWN',manifestDigest:'',attemptedSteps:0,completedSteps:null,pendingStepId:null,nextTick:null,reason});
function validTask(p:PreparedFictionalProvenance,t:ProvenanceStepTask):boolean {
  const i=t?.expectedStepIndex,n=t?.expectedReceiptCount;
  return t?.manifestDigest===p.digest&&Number.isSafeInteger(i)&&i>=0&&i<p.evidence.length&&Number.isSafeInteger(n)&&n>=2*i&&n<=2*i+1;
}
function validateEvidence(p:PreparedFictionalProvenance,t:ProvenanceStepTask,raw:unknown):FictionalScenarioResult|null {
  if(!raw||typeof raw!=='object')return null;
  const e=raw as ProvenanceChildEvidence,r=e.result,n=e.observedReceiptCount;
  if(!e.task||!r||e.task.manifestDigest!==t.manifestDigest||e.task.expectedStepIndex!==t.expectedStepIndex||
    e.task.expectedReceiptCount!==t.expectedReceiptCount||
    e.quotaAfter?.used!==p.quotaAfter.used||e.quotaAfter?.limit!==p.quotaAfter.limit||
    !Number.isSafeInteger(n)||n<0||n>p.evidence.length*2||r.manifestDigest!==p.digest||
    r.completedSteps!==Math.floor(n/2)||![0,1].includes(r.attemptedSteps))return null;
  const next=p.manifest.steps[Math.floor(n/2)];
  if(r.pendingStepId!==(n%2===1?next!.step.id:null)||r.nextTick!==(next?.nowMs??null))return null;
  if(r.status==='COMPLETE'||r.status==='PAUSED_BOUND'){
    if(n!==2*t.expectedStepIndex+2||r.attemptedSteps!==1||r.reason!==null||
      r.status!==(n===2*p.evidence.length?'COMPLETE':'PAUSED_BOUND'))return null;
  }else if(r.status==='BLOCKED'){
    if(!['STALE_TASK','NOT_STARTED','STOPPED'].includes(r.reason??''))return null;
    if(r.reason==='STALE_TASK'&&(n===t.expectedReceiptCount||r.attemptedSteps!==0))return null;
  }else if(r.status==='UNKNOWN'){
    if(!['FIXTURE_PREFIX_ADVANCED','FIXTURE_APPEND_UNKNOWN'].includes(r.reason??''))return null;
  }else return null;
  return r;
}
/** Validation happens in both parent and child. Only one exact step may be
 * attempted. Unknown result/timeout is a terminal scheduler stop, not retry.
 * The parent awaits actual child close before returning. */
export async function invokeFictionalProvenanceChild(
  database:string,testUrl:string,manifest:FictionalProvenanceManifest,task:ProvenanceStepTask,remainingMs:number,crashBeforeSettlement=false
):Promise<ProvenanceChildObservation>{
  const limit=Math.min(5000,Math.floor(remainingMs));
  if(!Number.isFinite(limit)||limit<1)return {exitCode:null,signal:null,timedOut:true,result:unknown('FIXTURE_DEADLINE')};
  let p:PreparedFictionalProvenance;
  try{
    p=prepareFictionalProvenanceManifest(manifest);
    if(!validTask(p,task)||!/^mb00d_fixture_provenance_[0-9a-f]{32}$/.test(database))throw new Error('FIXTURE_TASK_REQUIRED');
    localFixtureUrl(testUrl,'meme_bot_test');
  }catch{return {exitCode:null,signal:null,timedOut:false,result:unknown('FIXTURE_ADMISSION_REFUSED')};}
  return new Promise(resolve=>{
    const child=fork(path.join(__dirname,'fictionalProvenanceWorker.ts'),[],{
      cwd:process.cwd(),execArgv:['--require',require.resolve('tsx/cjs')],stdio:['ignore','ignore','ignore','ipc'],
      env:{PATH:process.env.PATH??'',NODE_ENV:'test'},
    });
    let answer:FictionalScenarioResult|null=null,timedOut=false,failed=false;
    const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},limit);
    child.once('message',(message:{evidence?:unknown})=>{answer=validateEvidence(p,task,message?.evidence);});
    child.once('error',()=>{failed=true;child.kill('SIGKILL');});
    child.once('close',(exitCode,signal)=>{
      clearTimeout(timer);
      resolve({exitCode,signal,timedOut,result:!timedOut&&!failed&&exitCode===0&&answer?answer:
        unknown(timedOut?'FIXTURE_CHILD_TIMEOUT':'FIXTURE_CHILD_EXIT_UNKNOWN')});
    });
    child.send({database,testUrl,manifest:p.manifest,task,crashBeforeSettlement},err=>{if(err){failed=true;child.kill('SIGKILL');}});
  });
}
