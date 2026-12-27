import { fork } from 'child_process';
import path from 'path';
import { FictionalScenarioManifest, FictionalScenarioResult } from '../../../src/simulation/fictionalScenario';

export interface FixtureChildObservation {
  exitCode:number|null;
  signal:NodeJS.Signals|null;
  timedOut:boolean;
  result:FictionalScenarioResult;
}
const unknown=(reason:string):FictionalScenarioResult=>({status:'UNKNOWN',manifestDigest:'',attemptedSteps:0,completedSteps:null,pendingStepId:null,nextTick:null,reason});

/** Own fixture child only, bounded timeout, wait for actual process exit.
 * The only URL provided is the validated test DB configuration; child
 * independently validates it. No arbitrary runtime entrypoint. */
export async function invokeFictionalScenarioChild(
  database:string,testUrl:string,manifest:FictionalScenarioManifest,remainingMs:number,crashBeforeSettlement=false,
):Promise<FixtureChildObservation> {
  const limit=Math.min(5000,Math.floor(remainingMs));
  if(!Number.isFinite(limit)||limit<1)return {exitCode:null,signal:null,timedOut:true,result:unknown('FIXTURE_DEADLINE')};
  return new Promise(resolve=>{
    const child=fork(path.join(__dirname,'fictionalScenarioWorker.ts'),[],{
      cwd:process.cwd(),execArgv:['--require',require.resolve('tsx/cjs')],stdio:['ignore','ignore','ignore','ipc'],
      // Explicit small environment, no inherited application config.
      env:{PATH:process.env.PATH??'',NODE_ENV:'test'},
    });
    let answer:FictionalScenarioResult|null=null,timedOut=false,failed=false;
    const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},limit);
    child.once('message',(message:{result?:FictionalScenarioResult|null})=>{
      const r=message?.result;
      if(r&&['COMPLETE','PAUSED_BOUND','BLOCKED','UNKNOWN'].includes(r.status))answer=r;
    });
    child.once('error',()=>{failed=true;child.kill('SIGKILL');});
    child.once('close',(exitCode,signal)=>{
      clearTimeout(timer);
      resolve({exitCode,signal,timedOut,result:!timedOut&&!failed&&exitCode===0&&answer?answer:unknown(timedOut?'FIXTURE_CHILD_TIMEOUT':'FIXTURE_CHILD_EXIT_UNKNOWN')});
    });
    child.send({database,testUrl,manifest,crashBeforeSettlement},err=>{if(err){failed=true;child.kill('SIGKILL');}});
  });
}
