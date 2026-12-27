/**
 * MB-00D: isolated, fictional-account bookkeeping model.
 * No production imports, prices, providers, clocks, credentials, or order submission.
 * The journal is the sole authority: every snapshot is a deterministic replay.
 * Consumers must serialize append + replay in one transaction; this is not a
 * production execution API. All quantities are unsigned decimal integer strings.
 */
import { allocateCostBasis, lamports, tokenUnits } from '../financial/exact';

const MAX = 10n ** 36n - 1n;
const ID = /^fixture-[a-zA-Z0-9_-]{1,80}$/;
type Amount = string;
export interface FictionalAccount {
  id: string;
  initialCash: Amount;
  maxPositionCost: Amount;
  maxPositions: number;
}
export type FictionalCommand =
  | { id: string; kind: 'reserve-cash'; reservation: string; symbol: string; cash: Amount }
  | { id: string; kind: 'reserve-units'; reservation: string; symbol: string; units: Amount }
  | { id: string; kind: 'settle'; reservation: string; cash: Amount; units: Amount; fee: Amount }
  | { id: string; kind: 'cancel'; reservation: string };

interface Position {
  units: bigint;
  cost: bigint;
}
interface Reservation {
  symbol: string;
  kind: 'reserve-cash' | 'reserve-units';
  amount: bigint;
  state: 'pending' | 'settled' | 'canceled';
}
interface State {
  cash: bigint;
  fees: bigint;
  realized: bigint;
  positions: Map<string, Position>;
  reservations: Map<string, Reservation>;
}
export interface FictionalSnapshot {
  cash: Amount;
  reservedCash: Amount;
  freeCash: Amount;
  cumulativeFees: Amount;
  realizedResult: string;
  positions: Array<{ symbol: string; units: Amount; reservedUnits: Amount; cost: Amount }>;
  reservations: Array<{ id: string; symbol: string; kind: Reservation['kind']; amount: Amount; state: Reservation['state'] }>;
}
export interface FictionalReceipt {
  id: string;
  sequence: number;
  command: FictionalCommand;
  snapshot: FictionalSnapshot;
}
export interface FictionalReplay {
  snapshot: FictionalSnapshot;
  receipts: FictionalReceipt[];
}
function refuse(reason: string): never { throw new Error('FICTIONAL_LEDGER_REFUSED:' + reason); }
function id(value: string): void {
  if (typeof value !== 'string' || !ID.test(value)) refuse('FIXTURE_ID_REQUIRED');
}
function amount(value: Amount, positive = false): bigint {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,35})$/.test(value)) refuse('INVALID_INTEGER');
  const n = lamports(value);
  if (n > MAX || (positive && n === 0n)) refuse('INVALID_AMOUNT');
  return n;
}
function bounded(n: bigint): bigint {
  if (n < 0n || n > MAX) refuse('AMOUNT_BOUND');
  return n;
}
function validateAccount(account: FictionalAccount): void {
  id(account.id);
  amount(account.initialCash, true);
  amount(account.maxPositionCost, true);
  if (!Number.isSafeInteger(account.maxPositions) || account.maxPositions < 1 || account.maxPositions > 1000) refuse('INVALID_MAX_POSITIONS');
}
function normalize(c: FictionalCommand): FictionalCommand {
  id(c.id);
  id(c.reservation);
  switch (c.kind) {
    case 'reserve-cash':
      id(c.symbol); amount(c.cash, true);
      return { id:c.id, kind:c.kind, reservation:c.reservation, symbol:c.symbol, cash:c.cash };
    case 'reserve-units':
      id(c.symbol); amount(c.units, true);
      return { id:c.id, kind:c.kind, reservation:c.reservation, symbol:c.symbol, units:c.units };
    case 'settle':
      amount(c.cash, true); amount(c.units, true); amount(c.fee);
      return { id:c.id, kind:c.kind, reservation:c.reservation, cash:c.cash, units:c.units, fee:c.fee };
    case 'cancel': return { id:c.id, kind:c.kind, reservation:c.reservation };
    default: return refuse('INVALID_COMMAND');
  }
}
function reserved(s: State, kind: Reservation['kind'], symbol?: string): bigint {
  let result=0n;
  for (const r of s.reservations.values()) {
    if(r.state==='pending' && r.kind===kind && (symbol===undefined || r.symbol===symbol)) result+=r.amount;
  }
  return result;
}
function position(s:State,symbol:string): Position { return s.positions.get(symbol) ?? {units:0n,cost:0n}; }
function verify(s:State, a:FictionalAccount): void {
  bounded(s.cash); bounded(s.fees);
  if(s.realized > MAX || s.realized < -MAX) refuse('RESULT_BOUND');
  const heldCash=reserved(s,'reserve-cash');
  if(heldCash>s.cash) refuse('RESERVE_EXCEEDS_CASH');
  const active=new Set<string>();
  let remainingBasis=0n;
  for(const [symbol,p] of s.positions) {
    bounded(p.units); bounded(p.cost);
    if(p.units===0n && p.cost!==0n) refuse('ZERO_UNITS_NONZERO_BASIS');
    if(reserved(s,'reserve-units',symbol)>p.units) refuse('RESERVE_EXCEEDS_UNITS');
    if(p.units>0n) active.add(symbol);
    remainingBasis+=p.cost;
  }
  for(const r of s.reservations.values()) if(r.state==='pending') {
    if(r.kind==='reserve-cash') active.add(r.symbol);
    else if(!s.positions.has(r.symbol)) refuse('NO_POSITION');
  }
  if(active.size>a.maxPositions) refuse('POSITION_COUNT_CAP');
  for(const symbol of active) if(position(s,symbol).cost+reserved(s,'reserve-cash',symbol)>amount(a.maxPositionCost)) refuse('CUMULATIVE_POSITION_CAP');
  // Exact conservation: cash + remaining acquisition basis equals original
  // cash plus realized net result (fees included exactly once in basis/results).
  if(s.cash+remainingBasis!==amount(a.initialCash)+s.realized) refuse('CASH_BASIS_CONSERVATION');
}
function mutate(s: State, c:FictionalCommand): void {
  if(c.kind==='reserve-cash' || c.kind==='reserve-units') {
    if(s.reservations.has(c.reservation)) refuse('RESERVATION_EXISTS');
    s.reservations.set(c.reservation,{symbol:c.symbol,kind:c.kind,amount:amount(c.kind==='reserve-cash'?c.cash:c.units,true),state:'pending'});
    return;
  }
  const r=s.reservations.get(c.reservation);
  if(!r || r.state!=='pending') refuse('RESERVATION_NOT_PENDING');
  if(c.kind==='cancel') { r.state='canceled'; return; }
  const cash=amount(c.cash,true), units=amount(c.units,true), fee=amount(c.fee);
  const p=position(s,r.symbol);
  if(r.kind==='reserve-cash') {
    const spend=bounded(cash+fee);
    if(spend>r.amount) refuse('SETTLEMENT_EXCEEDS_RESERVE');
    s.cash-=spend;
    s.positions.set(r.symbol,{units:bounded(p.units+units),cost:bounded(p.cost+spend)});
  } else {
    if(units>r.amount || units>p.units) refuse('SETTLEMENT_EXCEEDS_RESERVE');
    if(fee>cash) refuse('FEE_EXCEEDS_CASH');
    const basis=allocateCostBasis(lamports(p.cost),tokenUnits(units),tokenUnits(p.units));
    const net=cash-fee;
    s.cash=bounded(s.cash+net);
    s.realized+=net-basis;
    s.positions.set(r.symbol,{units:p.units-units,cost:p.cost-basis});
  }
  s.fees=bounded(s.fees+fee);
  // A fixture settlement is terminal; unused reserved units/cash are freed.
  // Partial settlements are represented by a final receipt, then a new
  // reservation if the scenario continues; no implicit second settlement.
  r.state='settled';
}
function snapshot(s:State): FictionalSnapshot {
  const cashHeld=reserved(s,'reserve-cash');
  return {
    cash:s.cash.toString(),reservedCash:cashHeld.toString(),freeCash:(s.cash-cashHeld).toString(),
    cumulativeFees:s.fees.toString(),realizedResult:s.realized.toString(),
    positions:[...s.positions.entries()].sort(([a],[b])=>a < b ? -1 : a > b ? 1 : 0).map(([symbol,p])=>({
      symbol,units:p.units.toString(),cost:p.cost.toString(),reservedUnits:reserved(s,'reserve-units',symbol).toString(),
    })),
    reservations:[...s.reservations.entries()].sort(([a],[b])=>a < b ? -1 : a > b ? 1 : 0).map(([id,r])=>({
      id,symbol:r.symbol,kind:r.kind,amount:r.amount.toString(),state:r.state,
    })),
  };
}
export function replayFictionalLedger(account:FictionalAccount,journal:readonly FictionalCommand[]): FictionalReplay {
  validateAccount(account);
  const state:State={cash:amount(account.initialCash),fees:0n,realized:0n,positions:new Map(),reservations:new Map()};
  const receipts:FictionalReceipt[]=[];
  const ids=new Set<string>();
  verify(state,account);
  for(const raw of journal) {
    const command=normalize(raw);
    if(ids.has(command.id)) refuse('DUPLICATE_JOURNAL_ID');
    ids.add(command.id);
    mutate(state,command);
    verify(state,account);
    receipts.push({id:command.id,sequence:receipts.length+1,command,snapshot:snapshot(state)});
  }
  return {snapshot:snapshot(state),receipts};
}
/** Pure append validation; the caller retains authority only by atomically
 * persisting the returned journal. Duplicate command returns its original
 * receipt (not the latest snapshot); contradictory identity refuses. */
export function appendFictionalCommand(account:FictionalAccount,journal:readonly FictionalCommand[],raw:FictionalCommand) {
  const command=normalize(raw);
  const previous=replayFictionalLedger(account,journal);
  const receipt=previous.receipts.find(r=>r.id===command.id);
  if(receipt) {
    if(JSON.stringify(receipt.command)!==JSON.stringify(command)) refuse('COMMAND_IDENTITY_CONFLICT');
    return {journal:previous.receipts.map(r=>r.command),receipt,appended:false};
  }
  const next=replayFictionalLedger(account,[...previous.receipts.map(r=>r.command),command]);
  return {journal:next.receipts.map(r=>r.command),receipt:next.receipts[next.receipts.length-1]!,appended:true};
}
