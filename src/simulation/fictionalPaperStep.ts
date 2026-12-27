/**
 * Fixture-only pricing/receipt adapter for the isolated fictional ledger.
 * No app runner, strategy, real market, wallet or provider integration.
 */
import { createHash } from 'crypto';
import { FictionalCommand, FictionalReceipt } from './fictionalLedger';

export interface FictionalQuote {
  source: 'synthetic-fixture';
  fixtureId: string;
  symbol: string;
  observedTick: number;
  /** Fictional cash per base unit, exact rational. */
  cashNumerator: string;
  unitsDenominator: string;
}
export interface FictionalPaperStep {
  id: string;
  symbol: string;
  direction: 'acquire' | 'dispose';
  units: string;
  atTick: number;
  maxQuoteAgeTicks: number;
  feeBps: number;
  slippageBps: number;
  quote: FictionalQuote | null;
}
export interface FictionalFixtureStore {
  append(command:FictionalCommand):Promise<{receipt:FictionalReceipt;appended:boolean}>;
}
export interface FictionalPaperPlan {
  source: 'synthetic-fixture';
  stepDigest: string;
  input: FictionalPaperStep;
  unadjustedGross: string;
  adjustedGross: string;
  slippageCost: string;
  fee: string;
  reservation: FictionalCommand;
  settlement: FictionalCommand;
}
const MAX=10n**36n-1n;
const FIXTURE_ID=/^fixture-[a-zA-Z0-9_-]{1,80}$/;
function refuse(reason:string):never { throw new Error('FICTIONAL_STEP_REFUSED:'+reason); }
function requireId(value:string) {
  if(typeof value!=='string'||!FIXTURE_ID.test(value)) refuse('FIXTURE_ID_REQUIRED');
}
function exact(value:string):bigint {
  if(typeof value!=='string'||!/^[1-9][0-9]{0,35}$/.test(value)) refuse('POSITIVE_INTEGER_REQUIRED');
  return BigInt(value);
}
function checked(value:bigint):bigint {
  if(value<0n||value>MAX) refuse('AMOUNT_BOUND');
  return value;
}
function ticks(value:number) {
  if(!Number.isSafeInteger(value)||value<0) refuse('INVALID_FIXTURE_TICK');
}
function bps(value:number) {
  if(!Number.isInteger(value)||value<0||value>10000) refuse('INVALID_COST_ASSUMPTION');
}
function digest(value:string) { return createHash('sha256').update(value).digest('hex'); }
const ceil=(n:bigint,d:bigint)=>(n+d-1n)/d;

/** Pure deterministic planning. All price refusals precede any append. */
export function planFictionalPaperStep(raw:FictionalPaperStep):FictionalPaperPlan {
  requireId(raw.id);requireId(raw.symbol);
  if(raw.direction!=='acquire'&&raw.direction!=='dispose') refuse('INVALID_DIRECTION');
  const units=exact(raw.units);
  ticks(raw.atTick);ticks(raw.maxQuoteAgeTicks);bps(raw.feeBps);bps(raw.slippageBps);
  const quote=raw.quote;
  if(!quote||quote.source!=='synthetic-fixture') refuse('SYNTHETIC_QUOTE_REQUIRED');
  requireId(quote.fixtureId);requireId(quote.symbol);
  if(quote.symbol!==raw.symbol) refuse('QUOTE_SYMBOL_MISMATCH');
  ticks(quote.observedTick);
  if(quote.observedTick>raw.atTick) refuse('QUOTE_FROM_FUTURE');
  if(raw.atTick-quote.observedTick>raw.maxQuoteAgeTicks) refuse('QUOTE_STALE');
  const price=exact(quote.cashNumerator),den=exact(quote.unitsDenominator);
  const numerator=price*units,acquire=raw.direction==='acquire';
  // Acquisition cost rounds up, disposal proceeds down. Slippage is
  // applied to the rational before any rounding; fictional fee rounds up.
  const unadjusted=checked(acquire?ceil(numerator,den):numerator/den);
  const adjusted=checked(acquire
    ?ceil(numerator*(10000n+BigInt(raw.slippageBps)),den*10000n)
    :numerator*(10000n-BigInt(raw.slippageBps))/(den*10000n));
  if(adjusted===0n) refuse('UNUSABLE_FIXTURE_GROSS');
  const fee=checked(ceil(adjusted*BigInt(raw.feeBps),10000n));
  if(!acquire&&fee>=adjusted) refuse('NONPOSITIVE_FIXTURE_PROCEEDS');
  // Canonicalize explicit fixture fields in a fixed order for stable IDs.
  const input:FictionalPaperStep={
    id:raw.id,symbol:raw.symbol,direction:raw.direction,units:raw.units,atTick:raw.atTick,
    maxQuoteAgeTicks:raw.maxQuoteAgeTicks,feeBps:raw.feeBps,slippageBps:raw.slippageBps,
    quote:{source:quote.source,fixtureId:quote.fixtureId,symbol:quote.symbol,observedTick:quote.observedTick,
      cashNumerator:quote.cashNumerator,unitsDenominator:quote.unitsDenominator},
  };
  const stepDigest=digest(JSON.stringify(input));
  const reservation='fixture-r-'+digest(raw.id);
  // Fixed reservation identity binds one scenario step. Every input is
  // bound to the command IDs; changed assumptions cannot reuse a reservation.
  const reserveId='fixture-a-'+stepDigest,settleId='fixture-s-'+stepDigest;
  const reservationCommand:FictionalCommand=acquire
    ?{id:reserveId,kind:'reserve-cash',reservation,symbol:raw.symbol,cash:checked(adjusted+fee).toString()}
    :{id:reserveId,kind:'reserve-units',reservation,symbol:raw.symbol,units:raw.units};
  return {source:'synthetic-fixture',stepDigest,input,unadjustedGross:unadjusted.toString(),adjustedGross:adjusted.toString(),
    slippageCost:(acquire?adjusted-unadjusted:unadjusted-adjusted).toString(),fee:fee.toString(),
    reservation:reservationCommand,settlement:{id:settleId,kind:'settle',reservation,cash:adjusted.toString(),units:raw.units,fee:fee.toString()}};
}

/** Two fictional journal commands, not an actual order. No automatic retry
 * or cancellation. If settlement cannot persist, the reserve stays pending.
 * A caller may later repeat the identical deterministic fixture step. */
export async function runFictionalPaperStep(store:FictionalFixtureStore,input:FictionalPaperStep) {
  const plan=planFictionalPaperStep(input);
  const reserved=await store.append(plan.reservation);
  const settled=await store.append(plan.settlement);
  return {plan,reserved,settled};
}
