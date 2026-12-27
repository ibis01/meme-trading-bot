/** Bounded offline fixture scenario orchestration. No production runner,
 * clock, scheduler, strategy, provider, wallet, or external transport. */
import { createHash } from 'crypto';
import { FictionalAccount, FictionalCommand, FictionalReplay, replayFictionalLedger } from './fictionalLedger';
import { FictionalFixtureStore, FictionalPaperStep, FictionalPaperPlan, planFictionalPaperStep, runFictionalPaperStep } from './fictionalPaperStep';

export interface FictionalScenarioManifest {
  schemaVersion: 1;
  source: 'synthetic-fixture';
  id: string;
  account: FictionalAccount;
  steps: FictionalPaperStep[];
}
export interface PreparedFictionalManifest {
  manifest: FictionalScenarioManifest;
  canonical: string;
  digest: string;
  plans: FictionalPaperPlan[];
}
export interface FictionalScenarioStore extends FictionalFixtureStore {
  bindManifest(prepared:PreparedFictionalManifest):Promise<void>;
  read():Promise<FictionalReplay>;
}
export type FictionalScenarioStatus='COMPLETE'|'PAUSED_BOUND'|'BLOCKED'|'UNKNOWN';
export interface FictionalScenarioResult {
  status:FictionalScenarioStatus;
  manifestDigest:string;
  attemptedSteps:number;
  completedSteps:number|null;
  pendingStepId:string|null;
  nextTick:number|null;
  reason:string|null;
}
function refuse(reason:string):never { throw new Error('FICTIONAL_SCENARIO_REFUSED:'+reason); }
const ID=/^fixture-[a-zA-Z0-9_-]{1,80}$/;
const MAX_STEPS=32,MAX_PER_CALL=8;
export function prepareFictionalManifest(raw:FictionalScenarioManifest):PreparedFictionalManifest {
  if(raw.schemaVersion!==1||raw.source!=='synthetic-fixture'||typeof raw.id!=='string'||!ID.test(raw.id)) refuse('INVALID_MANIFEST');
  if(!Array.isArray(raw.steps)||raw.steps.length<1||raw.steps.length>MAX_STEPS) refuse('MANIFEST_STEP_BOUND');
  const account={id:raw.account.id,initialCash:raw.account.initialCash,maxPositionCost:raw.account.maxPositionCost,maxPositions:raw.account.maxPositions};
  replayFictionalLedger(account,[]);
  const ids=new Set<string>(),plans:FictionalPaperPlan[]=[];
  let lastTick=-1;
  for(const step of raw.steps) {
    const plan=planFictionalPaperStep(step);
    if(ids.has(plan.input.id)) refuse('DUPLICATE_STEP_ID');
    if(plan.input.atTick<=lastTick) refuse('NONINCREASING_FIXTURE_CLOCK');
    ids.add(plan.input.id);lastTick=plan.input.atTick;plans.push(plan);
  }
  const manifest:FictionalScenarioManifest={schemaVersion:1,source:'synthetic-fixture',id:raw.id,account,steps:plans.map(p=>p.input)};
  const canonical=JSON.stringify(manifest);
  if(Buffer.byteLength(canonical,'utf8')>128*1024) refuse('MANIFEST_BYTE_BOUND');
  return {manifest,canonical,digest:createHash('sha256').update(canonical).digest('hex'),plans};
}
interface Progress { completed:number; pending:string|null; nextTick:number|null }
/** Re-read authoritative fixture journal; progress is NEVER a mutable cursor.
 * Any extra, re-ordered, contradictory or incomplete receipt sequence fails
 * closed, except the exact next reservation awaiting explicit resume. */
function derive(replay:FictionalReplay,prepared:PreparedFictionalManifest):Progress {
  const expected:FictionalCommand[]=prepared.plans.flatMap(p=>[p.reservation,p.settlement]);
  if(replay.receipts.length>expected.length) refuse('UNEXPECTED_RECEIPT_COUNT');
  for(const [i,receipt] of replay.receipts.entries()) {
    if(receipt.sequence!==i+1||receipt.id!==expected[i]?.id||
       JSON.stringify(receipt.command)!==JSON.stringify(expected[i])) refuse('RECEIPT_PREFIX_MISMATCH');
  }
  // The supplied report must be the exact replay of this account's commands,
  // not merely matching command IDs and arbitrary snapshots.
  const verified=replayFictionalLedger(prepared.manifest.account,replay.receipts.map(r=>r.command));
  if(JSON.stringify(verified)!==JSON.stringify(replay)) refuse('RECEIPT_SNAPSHOT_MISMATCH');
  const completed=Math.floor(replay.receipts.length/2);
  const next=prepared.plans[completed];
  const pending=replay.receipts.length%2===1?next?.input.id??null:null;
  return {completed,pending,nextTick:next?.input.atTick??null};
}
function result(prepared:PreparedFictionalManifest,status:FictionalScenarioStatus,attemptedSteps:number,progress:Progress|null,reason:string|null):FictionalScenarioResult {
  return {status,manifestDigest:prepared.digest,attemptedSteps,completedSteps:progress?.completed??null,
    pendingStepId:progress?.pending??null,nextTick:progress?.nextTick??null,reason};
}
function isKnownBlock(error:unknown):boolean {
  if(!(error instanceof Error))return false;
  return /^FICTIONAL_LEDGER_REFUSED:(RESERVE_EXCEEDS_CASH|CUMULATIVE_POSITION_CAP|POSITION_COUNT_CAP|RESERVE_EXCEEDS_UNITS|NO_POSITION)$/.test(error.message);
}
/** One bounded call only: no timer, loop outside the explicit budget, retries,
 * pricing calls or automatic release. Unknown means no completion claim and
 * stop; a later explicit resume of the identical manifest can inspect state. */
export async function runFictionalScenario(store:FictionalScenarioStore,raw:FictionalScenarioManifest,maxSteps:number):Promise<FictionalScenarioResult> {
  const prepared=prepareFictionalManifest(raw);
  if(!Number.isSafeInteger(maxSteps)||maxSteps<1||maxSteps>MAX_PER_CALL) refuse('CALL_STEP_BOUND');
  let attempted=0,progress:Progress|null=null;
  try { await store.bindManifest(prepared); }
  catch(error) {
    if(error instanceof Error&&error.message==='FICTIONAL_SCENARIO_REFUSED:MANIFEST_CONFLICT')
      return result(prepared,'BLOCKED',0,null,'MANIFEST_CONFLICT');
    return result(prepared,'UNKNOWN',0,null,'MANIFEST_BIND_UNKNOWN');
  }
  try { progress=derive(await store.read(),prepared); }
  catch { return result(prepared,'UNKNOWN',0,null,'RECEIPT_STATE_UNKNOWN'); }
  while(attempted<maxSteps && progress.completed<prepared.plans.length) {
    const before=progress.completed;
    const step=prepared.plans[before]!.input;
    attempted++;
    try { await runFictionalPaperStep(store,step); }
    catch(error) {
      // Never assume whether a write happened. An exact read is allowed to
      // describe the pending/current prefix, but this call still stops.
      try { progress=derive(await store.read(),prepared); }
      catch { progress=null; }
      if(progress&&isKnownBlock(error)) return result(prepared,'BLOCKED',attempted,progress,'LEDGER_CAP_REFUSED');
      return result(prepared,'UNKNOWN',attempted,progress,'STEP_OUTCOME_UNKNOWN');
    }
    try { progress=derive(await store.read(),prepared); }
    catch { return result(prepared,'UNKNOWN',attempted,null,'RECEIPT_STATE_UNKNOWN'); }
    if(progress.completed<=before) return result(prepared,'UNKNOWN',attempted,progress,'COMPLETION_NOT_PERSISTED');
  }
  return result(prepared,progress.completed===prepared.plans.length?'COMPLETE':'PAUSED_BOUND',attempted,progress,null);
}
