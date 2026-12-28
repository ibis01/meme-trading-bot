/**
 * Offline MB-00D fictional price provenance. No provider, transport, system
 * clock, wallet, scheduler or real-market integration. All units are fictional.
 * A successful result is a proposed immutable-digest receipt, not a market fill.
 */
import { createHash } from 'crypto';
import { FictionalPaperPlan, planFictionalPaperStep } from './fictionalPaperStep';

export interface FictionalPriceIdentity {
  source: 'synthetic-fixture';
  chain: string;
  mint: string;
  pair: string;
  symbol: string;
}
export interface FictionalPriceObservation extends FictionalPriceIdentity {
  id: string;
  observedAtMs: number;
  solObservedAtMs: number;
  receivedAtMs: number;
  tokenDecimals: number;
  priceUsdPerToken: string;
  priceUsdPerSol: string;
}
export interface FictionalObservationReceipt { id: string; digest: string }
export interface FictionalPriceEvidenceRequest {
  identity: FictionalPriceIdentity;
  status: 'ok' | 'refresh-failed' | 'rate-limited';
  nowMs: number;
  maxAgeMs: number;
  quota: { used: number; limit: number };
  previous: FictionalObservationReceipt[];
  step: { id: string; direction: 'acquire' | 'dispose'; units: string; feeBps: number; slippageBps: number };
  quote: FictionalPriceObservation | null;
}
export interface FictionalPriceEvidenceReceipt {
  schemaVersion: 1;
  source: 'synthetic-fixture';
  observation: FictionalObservationReceipt;
  quote: FictionalPriceObservation;
  evaluatedAtMs: number;
  maxAgeMs: number;
  quotaAfter: { used: number; limit: number };
  plan: FictionalPaperPlan;
  receiptDigest: string;
}

const ID=/^fixture-[a-zA-Z0-9_-]{1,80}$/;
const DIGEST=/^[0-9a-f]{64}$/;
const MAX_COMPONENT=10n**36n-1n;
const MAX_AGE_MS=86_400_000;
const MAX_QUOTA=10_000, MAX_HISTORY=256;
const IDENTITY_KEYS=['source','chain','mint','pair','symbol'];
type RecordValue=Record<string,unknown>;
function refuse(reason:string):never {throw new Error('FICTIONAL_PROVENANCE_REFUSED:'+reason);}
function digest(value:unknown):string {return createHash('sha256').update(JSON.stringify(value)).digest('hex');}
function record(value:unknown, keys:string[], reason:string):RecordValue {
  if(value===null||typeof value!=='object'||Array.isArray(value)||
    (Object.getPrototypeOf(value)!==Object.prototype&&Object.getPrototypeOf(value)!==null)) refuse(reason);
  const obj=value as RecordValue;
  const actual=Object.keys(obj);
  if(actual.length!==keys.length||keys.some(key=>!Object.prototype.hasOwnProperty.call(obj,key))||
     actual.some(key=>!keys.includes(key))) refuse(reason);
  return obj;
}
function fixtureId(value:unknown):string {
  if(typeof value!=='string'||!ID.test(value)) refuse('FIXTURE_ID_REQUIRED');
  return value;
}
function time(value:unknown):number {
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0) refuse('INVALID_FIXTURE_TIME');
  return value;
}
function integer(value:unknown,min:number,max:number,reason:string):number {
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max) refuse(reason);
  return value;
}
function parseIdentity(value:RecordValue):FictionalPriceIdentity {
  if(value.source!=='synthetic-fixture') refuse('SYNTHETIC_SOURCE_REQUIRED');
  return {source:'synthetic-fixture',chain:fixtureId(value.chain),mint:fixtureId(value.mint),
    pair:fixtureId(value.pair),symbol:fixtureId(value.symbol)};
}
function sameIdentity(a:FictionalPriceIdentity,b:FictionalPriceIdentity):boolean {
  return a.source===b.source&&a.chain===b.chain&&a.mint===b.mint&&a.pair===b.pair&&a.symbol===b.symbol;
}
interface Rational {n: bigint; d: bigint}
function gcd(a:bigint,b:bigint):bigint {
  while(b!==0n){const rest=a%b;a=b;b=rest;} return a;
}
function reduced(n:bigint,d:bigint):Rational {
  if(n<=0n||d<=0n) refuse('NONPOSITIVE_PRICE');
  const factor=gcd(n,d);return {n:n/factor,d:d/factor};
}
/** Strict unsigned decimal strings, with bounded input digits and no exponent,
 * implicit rounding, floating conversion, sign or leading zeros. */
function decimal(value:unknown):{text:string; ratio:Rational} {
  if(typeof value!=='string'||value.length>37||
     !/^(0|[1-9][0-9]{0,35})(\.[0-9]{1,18})?$/.test(value)) refuse('INVALID_DECIMAL');
  const [whole,fraction='']=value.split('.');
  if(whole!.length+fraction.length>36) refuse('INVALID_DECIMAL');
  return {text:value,ratio:reduced(BigInt(whole!+fraction),10n**BigInt(fraction.length))};
}
function priorObservations(value:unknown):Map<string,string> {
  if(!Array.isArray(value)||value.length>MAX_HISTORY) refuse('INVALID_HISTORY');
  const ids=new Map<string,string>();
  for(const row of value){
    const entry=record(row,['id','digest'],'INVALID_HISTORY');
    if(typeof entry.id!=='string'||!ID.test(entry.id)||typeof entry.digest!=='string'||
      !DIGEST.test(entry.digest)||ids.has(entry.id)) refuse('INVALID_HISTORY');
    ids.set(entry.id,entry.digest);
  }
  return ids;
}

/**
 * Pure admission. The caller supplies a fictional quota snapshot and explicit
 * validation time. A refusal throws before returning any plan; it does not
 * mutate quota/history, retry, or call a network. Successful quotaAfter is
 * merely the next synthetic accounting snapshot (not a provider reservation).
 * Duplicate observation admission is disallowed; exact deterministic replay
 * of the same original input is reproducible without any request.
 */
export function planFictionalPriceEvidence(raw:unknown):FictionalPriceEvidenceReceipt {
  const req=record(raw,['identity','status','nowMs','maxAgeMs','quota','previous','step','quote'],'INVALID_REQUEST');
  const expected=parseIdentity(record(req.identity,IDENTITY_KEYS,'INVALID_IDENTITY'));
  const now=time(req.nowMs),maxAge=integer(req.maxAgeMs,1,MAX_AGE_MS,'INVALID_MAX_AGE');
  const q=record(req.quota,['used','limit'],'INVALID_QUOTA');
  const limit=integer(q.limit,1,MAX_QUOTA,'INVALID_QUOTA'),used=integer(q.used,0,limit,'INVALID_QUOTA');
  if(req.status==='rate-limited') refuse('RATE_LIMITED');
  if(req.status==='refresh-failed') refuse('REFRESH_FAILED');
  if(req.status!=='ok') refuse('INVALID_STATUS');
  if(used>=limit) refuse('QUOTA_EXHAUSTED');
  const prior=priorObservations(req.previous);
  const step=record(req.step,['id','direction','units','feeBps','slippageBps'],'INVALID_STEP');
  const stepId=fixtureId(step.id);
  if(step.direction!=='acquire'&&step.direction!=='dispose') refuse('INVALID_DIRECTION');
  if(typeof step.units!=='string'||!/^[1-9][0-9]{0,35}$/.test(step.units)) refuse('INVALID_UNITS');
  const feeBps=integer(step.feeBps,0,10000,'INVALID_COST_ASSUMPTION');
  const slippageBps=integer(step.slippageBps,0,10000,'INVALID_COST_ASSUMPTION');
  if(req.quote===null||req.quote===undefined) refuse('QUOTE_REQUIRED');
  const row=record(req.quote,[...IDENTITY_KEYS,'id','observedAtMs','solObservedAtMs','receivedAtMs',
    'tokenDecimals','priceUsdPerToken','priceUsdPerSol'],'INVALID_QUOTE_SHAPE');
  const actual=parseIdentity(row);
  if(!sameIdentity(actual,expected)) refuse('QUOTE_IDENTITY_MISMATCH');
  const id=fixtureId(row.id);
  const observedAtMs=time(row.observedAtMs),solObservedAtMs=time(row.solObservedAtMs),receivedAtMs=time(row.receivedAtMs);
  if(solObservedAtMs!==observedAtMs) refuse('CONVERSION_TIME_MISMATCH');
  if(observedAtMs>receivedAtMs||receivedAtMs>now) refuse('QUOTE_TIME_ORDER');
  if(now-observedAtMs>maxAge) refuse('QUOTE_STALE');
  const tokenDecimals=integer(row.tokenDecimals,0,18,'INVALID_TOKEN_DECIMALS');
  const token=decimal(row.priceUsdPerToken),sol=decimal(row.priceUsdPerSol);
  const quote:FictionalPriceObservation={...actual,id,observedAtMs,solObservedAtMs,receivedAtMs,tokenDecimals,
    priceUsdPerToken:token.text,priceUsdPerSol:sol.text};
  const observation={id,digest:digest(quote)};
  const existing=prior.get(id);
  if(existing!==undefined) refuse(existing===observation.digest?'DUPLICATE_OBSERVATION':'CONFLICTING_OBSERVATION');
  // USD/token divided by USD/SOL, converted to fictional lamport-equivalent
  // cash per token base unit. No actual SOL or token balance is queried.
  const converted=reduced(token.ratio.n*sol.ratio.d*1_000_000_000n,
    token.ratio.d*sol.ratio.n*10n**BigInt(tokenDecimals));
  if(converted.n>MAX_COMPONENT||converted.d>MAX_COMPONENT) refuse('PRICE_COMPONENT_BOUND');
  let plan:FictionalPaperPlan;
  try {
    // Evidence digest binds provenance even when two quotes give the same ratio.
    plan=planFictionalPaperStep({id:stepId,symbol:actual.symbol,direction:step.direction,units:step.units,
      atTick:now,maxQuoteAgeTicks:maxAge,feeBps,slippageBps,quote:{source:'synthetic-fixture',
        fixtureId:'fixture-price-'+observation.digest,symbol:actual.symbol,observedTick:observedAtMs,
        cashNumerator:converted.n.toString(),unitsDenominator:converted.d.toString()}});
  } catch {refuse('EXISTING_PLANNER_REFUSED');}
  const result:Omit<FictionalPriceEvidenceReceipt,'receiptDigest'>={
    schemaVersion:1,source:'synthetic-fixture',observation,quote,evaluatedAtMs:now,maxAgeMs:maxAge,
    quotaAfter:{used:used+1,limit},plan,
  };
  return {...result,receiptDigest:digest(result)};
}
