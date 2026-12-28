/** v2 provenance test child only. No production runner/provider imports. */
import {Pool} from 'pg';
import {FictionalProvenanceManifest,prepareFictionalProvenanceManifest,verifyProvenanceControl,verifyProvenanceJournal} from '../../../src/simulation/fictionalProvenanceManifest';
import {FictionalProvenancePgStore} from './fictionalProvenancePgStore';
import {localFixtureUrl} from './fictionalLoadHarness';
import type {FictionalScenarioResult} from '../../../src/simulation/fictionalScenario';

export interface ProvenanceStepTask {manifestDigest:string;expectedStepIndex:number;expectedReceiptCount:number}
export interface ProvenanceChildRequest {database:string;testUrl:string;manifest:FictionalProvenanceManifest;task:ProvenanceStepTask;crashBeforeSettlement:boolean}
export interface ProvenanceChildEvidence {task:ProvenanceStepTask;observedReceiptCount:number;quotaAfter:{used:number;limit:number};result:FictionalScenarioResult}

process.once('message',async(raw:ProvenanceChildRequest)=>{
  let pool:Pool|undefined;
  try {
    if(!/^mb00d_fixture_provenance_[0-9a-f]{32}$/.test(raw.database)||typeof raw.crashBeforeSettlement!=='boolean')throw new Error('SCRATCH_DATABASE_REQUIRED');
    const url=localFixtureUrl(raw.testUrl,'meme_bot_test');url.pathname='/'+raw.database;
    const p=prepareFictionalProvenanceManifest(raw.manifest),task=raw.task;
    const i=task.expectedStepIndex,n=task.expectedReceiptCount;
    if(task.manifestDigest!==p.digest||!Number.isSafeInteger(i)||i<0||i>=p.evidence.length||
      !Number.isSafeInteger(n)||n<2*i||n>2*i+1)throw new Error('FIXTURE_STEP_REQUIRED');
    pool=new Pool({connectionString:url.toString(),max:1,connectionTimeoutMillis:1000,query_timeout:1500,statement_timeout:1000,lock_timeout:1000});
    const store=new FictionalProvenancePgStore(pool,p.manifest.account.id);
    // Never initialize, bind, start or stop from a child. The parent must
    // explicitly bind and activate this exact fictional manifest.
    const read=async()=>{
      const control=verifyProvenanceControl(await store.control(),p.digest);
      const replay=await store.read();
      const exact=verifyProvenanceJournal(p,p.manifest.account,replay.receipts.map(r=>r.command));
      if(JSON.stringify(exact)!==JSON.stringify(replay))throw new Error('FIXTURE_PREFIX_MISMATCH');
      return {control,count:replay.receipts.length};
    };
    const before=await read();
    const answer=(status:FictionalScenarioResult['status'],count:number,attemptedSteps:number,reason:string|null):ProvenanceChildEvidence=>{
      const completedSteps=Math.floor(count/2);
      const next=p.manifest.steps[completedSteps];
      return {task,observedReceiptCount:count,quotaAfter:p.quotaAfter,result:{
        status,manifestDigest:p.digest,attemptedSteps,completedSteps,pendingStepId:count%2===1?next!.step.id:null,
        nextTick:next?.nowMs??null,reason}};
    };
    let evidence:ProvenanceChildEvidence;
    if(before.control.state!=='ACTIVE')evidence=answer('BLOCKED',before.count,0,before.control.state);
    else if(before.count!==n)evidence=answer('BLOCKED',before.count,0,'STALE_TASK');
    else {
      // Only the two exact immutable commands for the explicitly identified
      // step can be sent; a concurrent duplicate cannot advance the next step.
      const plan=p.evidence[i]!.plan;
      try{
        await store.append(plan.reservation);
        const afterReserve=await read();
        if(afterReserve.control.state!=='ACTIVE')evidence=answer('BLOCKED',afterReserve.count,1,afterReserve.control.state);
        else if(afterReserve.count!==2*i+1&&afterReserve.count!==2*i+2)evidence=answer('UNKNOWN',afterReserve.count,1,'FIXTURE_PREFIX_ADVANCED');
        else{
          if(raw.crashBeforeSettlement&&afterReserve.count===2*i+1)process.exit(77);
          await store.append(plan.settlement);
          const after=await read();
          if(after.count!==2*i+2)evidence=answer('UNKNOWN',after.count,1,'FIXTURE_PREFIX_ADVANCED');
          else if(after.control.state!=='ACTIVE')evidence=answer('BLOCKED',after.count,1,after.control.state);
          else evidence=answer(after.count===2*p.evidence.length?'COMPLETE':'PAUSED_BOUND',after.count,1,null);
        }
      } catch {
        const after=await read();
        evidence=answer(after.control.state!=='ACTIVE'?'BLOCKED':'UNKNOWN',after.count,1,
          after.control.state!=='ACTIVE'?after.control.state:'FIXTURE_APPEND_UNKNOWN');
      }
    }
    await pool.end();pool=undefined;
    process.send?.({evidence},()=>process.disconnect());
  }catch{
    await pool?.end().catch(()=>undefined);
    process.send?.({evidence:null},()=>process.disconnect());
  }
});
