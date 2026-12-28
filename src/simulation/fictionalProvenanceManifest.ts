/**
 * MB-00D v2: an isolated fictional manifest binds complete validated price
 * evidence and synthetic quota before any journal writes. No transport,
 * scheduler, wall clock, wallet, provider, or production composition.
 */
import {createHash} from 'crypto';
import {FictionalAccount,FictionalCommand,FictionalReceipt,FictionalReplay,appendFictionalCommand,replayFictionalLedger} from './fictionalLedger';
import {FictionalPriceEvidenceReceipt,FictionalPriceEvidenceRequest,FictionalObservationReceipt,planFictionalPriceEvidence} from './fictionalQuoteProvenance';

export type FictionalProvenanceStep=Omit<FictionalPriceEvidenceRequest,'quota'|'previous'>;
export interface FictionalProvenanceManifest {
  schemaVersion:2;source:'synthetic-fixture';id:string;account:FictionalAccount;
  quotaLimit:number;steps:FictionalProvenanceStep[];
}
interface Payload {
  manifest:FictionalProvenanceManifest;
  evidence:FictionalPriceEvidenceReceipt[];
  quotaAfter:{used:number;limit:number};
}
export interface PreparedFictionalProvenance extends Payload {canonical:string;digest:string}
export interface FictionalProvenanceStore {
  bindManifest(prepared:PreparedFictionalProvenance):Promise<void>;
  read():Promise<FictionalReplay>;
  control():Promise<unknown>;
  append(command:FictionalCommand):Promise<{receipt:FictionalReceipt;appended:boolean}>;
}
export type FictionalControlState='NOT_STARTED'|'ACTIVE'|'STOPPED';
export interface FictionalProvenanceControl {manifestDigest:string;state:FictionalControlState}
function controlRefuse(reason:string):never {throw new Error('FICTIONAL_CONTROL_REFUSED:'+reason);}
/** Missing/malformed state and a mismatched manifest never mean ACTIVE. */
export function verifyProvenanceControl(raw:unknown,expectedDigest:string):FictionalProvenanceControl {
  if(raw===null||raw===undefined)controlRefuse('CONTROL_REQUIRED');
  if(typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).length!==2)controlRefuse('CONTROL_INVALID');
  const r=raw as Record<string,unknown>;
  if(typeof r.manifestDigest!=='string'||! /^[0-9a-f]{64}$/.test(r.manifestDigest)||r.manifestDigest!==expectedDigest)controlRefuse('CONTROL_DIGEST');
  if(r.state!=='NOT_STARTED'&&r.state!=='ACTIVE'&&r.state!=='STOPPED')controlRefuse('CONTROL_INVALID');
  return {manifestDigest:r.manifestDigest,state:r.state};
}
export function requireActiveProvenanceControl(raw:unknown,expectedDigest:string):FictionalProvenanceControl {
  const control=verifyProvenanceControl(raw,expectedDigest);
  if(control.state==='NOT_STARTED')controlRefuse('NOT_STARTED');
  if(control.state==='STOPPED')controlRefuse('CONTROL_STOPPED');
  return control;
}
export function startProvenanceControl(raw:unknown,expectedDigest:string,entries:number):FictionalProvenanceControl {
  const control=verifyProvenanceControl(raw,expectedDigest);
  if(control.state==='STOPPED')controlRefuse('CONTROL_STOPPED');
  if(control.state==='ACTIVE')controlRefuse('CONTROL_ALREADY_STARTED');
  if(entries!==0)controlRefuse('CONTROL_NONEMPTY_HISTORY');
  return {...control,state:'ACTIVE'};
}
export function stopProvenanceControl(raw:unknown,expectedDigest:string):FictionalProvenanceControl {
  return {...verifyProvenanceControl(raw,expectedDigest),state:'STOPPED'};
}
const ID=/^fixture-[a-zA-Z0-9_-]{1,80}$/;
const MAX_STEPS=32,MAX_CALL=8,MAX_BYTES=128*1024;
const ACCOUNT_KEYS=['id','initialCash','maxPositionCost','maxPositions'];
function refuse(reason:string):never {throw new Error('FICTIONAL_MANIFEST_REFUSED:'+reason);}
function hash(s:string):string {return createHash('sha256').update(s).digest('hex');}
function object(raw:unknown,keys:string[],reason:string):Record<string,unknown> {
  if(raw===null||typeof raw!=='object'||Array.isArray(raw)||
    (Object.getPrototypeOf(raw)!==Object.prototype&&Object.getPrototypeOf(raw)!==null)) refuse(reason);
  const r=raw as Record<string,unknown>;
  if(Object.keys(r).length!==keys.length||keys.some(k=>!Object.prototype.hasOwnProperty.call(r,k))) refuse(reason);
  return r;
}
function normalizeAccount(raw:unknown):FictionalAccount {
  const a=object(raw,ACCOUNT_KEYS,'ACCOUNT_SHAPE');
  if(typeof a.id!=='string'||typeof a.initialCash!=='string'||typeof a.maxPositionCost!=='string'||typeof a.maxPositions!=='number') refuse('ACCOUNT_SHAPE');
  const account={id:a.id,initialCash:a.initialCash,maxPositionCost:a.maxPositionCost,maxPositions:a.maxPositions};
  replayFictionalLedger(account,[]);
  return account;
}
export function sameFictionalProvenanceAccount(a:unknown,b:unknown):boolean {
  try{return JSON.stringify(normalizeAccount(a))===JSON.stringify(normalizeAccount(b));}catch{return false;}
}
/** Exact structural equality for flat fixture commands, independent of JSONB key
 * enumeration order. An unknown property is a refusal, not stripped input. */
function sameCommand(raw:unknown,expected:FictionalCommand):boolean {
  try{
    const keys=Object.keys(expected);
    const value=object(raw,keys,'COMMAND_PREFIX');
    return keys.every(k=>value[k]===(expected as unknown as Record<string,unknown>)[k]);
  }catch{return false;}
}

/** Admission is pure, serial and complete before binding. Caller supplies
 * neither previous evidence nor quota used. Reopen repeats exactly this
 * computation, not synthetic quota charges or market calls. */
export function prepareFictionalProvenanceManifest(raw:unknown):PreparedFictionalProvenance {
  const input=object(raw,['schemaVersion','source','id','account','quotaLimit','steps'],'MANIFEST_SHAPE');
  if(input.schemaVersion!==2||input.source!=='synthetic-fixture'||typeof input.id!=='string'||!ID.test(input.id))
    refuse('MANIFEST_IDENTITY');
  if(typeof input.quotaLimit!=='number'||!Number.isSafeInteger(input.quotaLimit)||input.quotaLimit<1||input.quotaLimit>MAX_STEPS) refuse('QUOTA_LIMIT');
  if(!Array.isArray(input.steps)||input.steps.length<1||input.steps.length>MAX_STEPS) refuse('STEP_BOUND');
  const account=normalizeAccount(input.account),quotaLimit=input.quotaLimit;
  const evidence:FictionalPriceEvidenceReceipt[]=[],steps:FictionalProvenanceStep[]=[],prior:FictionalObservationReceipt[]=[];
  const ids=new Set<string>(),symbolMap=new Map<string,string>(),assetMap=new Map<string,string>();
  let last=-1;
  for(const item of input.steps){
    const row=object(item,['identity','status','nowMs','maxAgeMs','step','quote'],'STEP_SHAPE');
    const result=planFictionalPriceEvidence({...row,quota:{used:prior.length,limit:quotaLimit},previous:prior});
    const p=result.plan.input,q=result.quote;
    if(ids.has(p.id)) refuse('DUPLICATE_STEP_ID');
    if(result.evaluatedAtMs<=last) refuse('NONINCREASING_CLOCK');
    const identity={source:q.source,chain:q.chain,mint:q.mint,pair:q.pair,symbol:q.symbol};
    const asset=q.chain+'|'+q.mint,full=asset+'|'+q.pair;
    const previousFull=symbolMap.get(q.symbol),previousSymbol=assetMap.get(asset);
    if((previousFull!==undefined&&previousFull!==full)||(previousSymbol!==undefined&&previousSymbol!==q.symbol)) refuse('IDENTITY_ALIAS');
    symbolMap.set(q.symbol,full);assetMap.set(asset,q.symbol);
    ids.add(p.id);last=result.evaluatedAtMs;prior.push(result.observation);evidence.push(result);
    steps.push({identity,status:'ok',nowMs:result.evaluatedAtMs,maxAgeMs:result.maxAgeMs,
      step:{id:p.id,direction:p.direction,units:p.units,feeBps:p.feeBps,slippageBps:p.slippageBps},quote:q});
  }
  const payload:Payload={manifest:{schemaVersion:2,source:'synthetic-fixture',id:input.id,account,quotaLimit,steps},
    evidence,quotaAfter:{used:prior.length,limit:quotaLimit}};
  const canonical=JSON.stringify(payload);
  if(Buffer.byteLength(canonical,'utf8')>MAX_BYTES) refuse('MANIFEST_BYTE_BOUND');
  return {...payload,canonical,digest:hash(canonical)};
}
export function verifyStoredProvenance(canonical:unknown,digest:unknown):PreparedFictionalProvenance {
  if(typeof canonical!=='string'||Buffer.byteLength(canonical,'utf8')>MAX_BYTES||typeof digest!=='string'||hash(canonical)!==digest)
    refuse('MANIFEST_DIGEST');
  let data:unknown;
  try{data=JSON.parse(canonical);}catch{refuse('MANIFEST_JSON');}
  const row=object(data,['manifest','evidence','quotaAfter'],'MANIFEST_PAYLOAD');
  const fresh=prepareFictionalProvenanceManifest(row.manifest);
  if(fresh.canonical!==canonical||fresh.digest!==digest) refuse('MANIFEST_CONFLICT');
  return fresh;
}
function expectedCommands(prepared:PreparedFictionalProvenance):FictionalCommand[] {
  return prepared.evidence.flatMap(r=>[r.plan.reservation,r.plan.settlement]);
}
/** The exact manifest is re-derived on read; the journal must be its exact
 * prefix in both identity and content before ledger replay. */
export function verifyProvenanceJournal(prepared:PreparedFictionalProvenance,account:unknown,journal:unknown):FictionalReplay {
  const verified=verifyStoredProvenance(prepared.canonical,prepared.digest);
  if(!sameFictionalProvenanceAccount(account,verified.manifest.account)) refuse('MANIFEST_CONFLICT');
  const expected=expectedCommands(verified);
  if(!Array.isArray(journal)||journal.length>expected.length||journal.some((c,i)=>!sameCommand(c,expected[i]!))) refuse('COMMAND_PREFIX');
  return replayFictionalLedger(verified.manifest.account,expected.slice(0,journal.length));
}
export function appendProvenanceCommand(prepared:PreparedFictionalProvenance,account:unknown,journal:unknown,command:FictionalCommand) {
  const verified=verifyStoredProvenance(prepared.canonical,prepared.digest);
  const current=verifyProvenanceJournal(verified,account,journal),commands=expectedCommands(verified);
  const old=current.receipts.find(r=>r.id===command.id);
  const expected=old?.command??commands[current.receipts.length];
  if(!expected||!sameCommand(command,expected)) refuse('COMMAND_PREFIX');
  return appendFictionalCommand(verified.manifest.account,current.receipts.map(r=>r.command),expected);
}
interface Progress {completed:number;pending:string|null}
function progress(prepared:PreparedFictionalProvenance,replay:FictionalReplay):Progress {
  const verified=verifyProvenanceJournal(prepared,prepared.manifest.account,replay.receipts.map(r=>r.command));
  if(JSON.stringify(verified)!==JSON.stringify(replay)) refuse('REPLAY_MISMATCH');
  const completed=Math.floor(verified.receipts.length/2);
  return {completed,pending:verified.receipts.length%2===1?prepared.manifest.steps[completed]!.step.id:null};
}
export type FictionalProvenanceRunStatus='COMPLETE'|'PAUSED_BOUND'|'BLOCKED'|'UNKNOWN';
export interface FictionalProvenanceRunResult {
  status:FictionalProvenanceRunStatus;attemptedSteps:number;completedSteps:number|null;pendingStepId:string|null;
  manifestDigest:string;quotaAfter:{used:number;limit:number};reason:string|null;
}
/** One explicit bounded fixture invocation. Unknown append/bind/read outcomes
 * stop. Never automatically retry or resume. The quota receipt describes all
 * preflight admissions and is independent of completed journal steps. */
export async function runFictionalProvenance(store:FictionalProvenanceStore,raw:unknown,maxSteps:number):Promise<FictionalProvenanceRunResult> {
  const prepared=prepareFictionalProvenanceManifest(raw);
  if(!Number.isSafeInteger(maxSteps)||maxSteps<1||maxSteps>MAX_CALL) refuse('CALL_STEP_BOUND');
  let attemptedSteps=0,current:Progress|null=null;
  const result=(status:FictionalProvenanceRunStatus,reason:string|null):FictionalProvenanceRunResult=>({
    status,attemptedSteps,completedSteps:current?.completed??null,pendingStepId:current?.pending??null,
    manifestDigest:prepared.digest,quotaAfter:{...prepared.quotaAfter},reason});
  try{await store.bindManifest(prepared);}catch(error){
    return error instanceof Error&&error.message==='FICTIONAL_MANIFEST_REFUSED:MANIFEST_CONFLICT'
      ?result('BLOCKED','MANIFEST_CONFLICT'):result('UNKNOWN','BIND_UNKNOWN');
  }
  try{current=progress(prepared,await store.read());}catch{return result('UNKNOWN','REPLAY_UNKNOWN');}
  let control:FictionalProvenanceControl;
  try{control=verifyProvenanceControl(await store.control(),prepared.digest);}catch{return result('UNKNOWN','CONTROL_UNKNOWN');}
  if(control.state!=='ACTIVE')return result('BLOCKED',control.state);
  while(attemptedSteps<maxSteps&&current.completed<prepared.evidence.length){
    const before=current.completed,p=prepared.evidence[before]!.plan;attemptedSteps++;
    try{await store.append(p.reservation);await store.append(p.settlement);}
    catch{
      try{current=progress(prepared,await store.read());}catch{current=null;}
      if(current){
        try{const state=verifyProvenanceControl(await store.control(),prepared.digest);
          if(state.state!=='ACTIVE')return result('BLOCKED',state.state);
        }catch{return result('UNKNOWN','CONTROL_UNKNOWN');}
      }
      return result('UNKNOWN','APPEND_REFUSED_OR_UNKNOWN');
    }
    try{current=progress(prepared,await store.read());}catch{current=null;return result('UNKNOWN','REPLAY_UNKNOWN');}
    if(current.completed<=before)return result('UNKNOWN','COMPLETION_NOT_PERSISTED');
  }
  return result(current.completed===prepared.evidence.length?'COMPLETE':'PAUSED_BOUND',null);
}
