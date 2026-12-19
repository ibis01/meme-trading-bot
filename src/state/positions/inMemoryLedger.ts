import { randomUUID } from 'crypto';
import {
  ClosePositionInput,
  CloseResult,
  ExactClosePositionInput,
  ExactClosePositionResult,
  ExactOpenPositionInput,
  ExactOpenPositionResult,
  ExactPosition,
  OpenPositionInput,
  Position,
  PositionFill,
  PositionLedger,
} from './types';
import {
  allocateCostBasis,
  lamports,
  lamportsToDisplaySol,
  lamportsToSolString,
  parseLamports,
  parseTokenUnits,
  subLamports,
  tokenUnits,
  tokenUnitsToDisplayString,
  TokenDecimals,
} from '../../financial/exact';
import {
  AccountingGate,
  applyAccountingGate,
  GateParticipatingStore,
  sharedInMemoryAccountingGate,
} from '../inMemoryAccountingGate';

/**
 * In-memory position ledger (paper mode / unit tests).
 *
 * MB-00B: the AUTHORITATIVE state of every position is the exact pair
 * (quantityRaw, totalCostBasisLamports) — maintained by openExact/closeExact
 * with the same floor-allocation semantics as the Postgres bookkeeper.
 * The float `quantity` / `avgCostSol` fields are derived display values.
 * The legacy float open()/close() remain for legacy interfaces; they mark
 * their fills with bookingProvenance 'LEGACY'.
 *
 * MB-00B-R6: every ASYNC method of this ledger runs inside the shared
 * accounting transaction gate — the ledger participates in the SAME
 * transaction boundary as the PnL store, the execution store and the
 * proposal store (isolation of the R5 snapshot/rollback envelope from
 * unrelated concurrent writers).
 */
export class InMemoryPositionLedger implements PositionLedger, GateParticipatingStore {
  private readonly byMint = new Map<string, Position>();
  private readonly fills: PositionFill[] = [];

  /** MB-00B-R6: the gate this store participates in (set by the constructor). */
  declare readonly accountingGate: AccountingGate;

  constructor(gate: AccountingGate = sharedInMemoryAccountingGate) {
    applyAccountingGate(this, gate);
  }

  /**
   * MB-00B-R5 (R5-04): deep state capture for the bookkeeper's failure-safe
   * rollback — the position map and the COMPLETE fill list are captured
   * per-entry, so a restore cannot alias a mutated row.
   */
  captureRollbackState(): unknown {
    return {
      byMint: new Map([...this.byMint].map(([k, v]) => [k, { ...v }])),
      fills: this.fills.map((f) => ({ ...f })),
    };
  }

  restoreRollbackState(state: unknown): void {
    const s = state as { byMint: Map<string, Position>; fills: PositionFill[] };
    this.byMint.clear();
    for (const [k, v] of s.byMint) this.byMint.set(k, { ...v });
    this.fills.length = 0;
    this.fills.push(...s.fills.map((f) => ({ ...f })));
  }

  async open(input: OpenPositionInput): Promise<Position> {
    validateQuantity(input.quantity);
    validatePrice(input.priceSol);

    const now = Date.now();
    const existing = this.byMint.get(input.tokenMint);

    let updated: Position;
    if (existing && existing.quantity > 0) {
      // Average in.
      const newQty = existing.quantity + input.quantity;
      const newAvg =
        (existing.quantity * existing.avgCostSol + input.quantity * input.priceSol) / newQty;
      updated = {
        ...existing,
        quantity: newQty,
        avgCostSol: newAvg,
        updatedAt: now,
        closedAt: undefined,
      };
    } else {
      // Fresh position (either first-ever or reopening after full close).
      updated = {
        id: existing?.id ?? randomUUID(),
        tokenMint: input.tokenMint,
        quantity: input.quantity,
        avgCostSol: input.priceSol,
        openedAt: now,
        updatedAt: now,
      };
    }

    this.byMint.set(input.tokenMint, updated);
    this.recordFill(updated.id, input.tradeRequestId, 'BUY', input.quantity, input.priceSol, input.signature);
    return { ...updated };
  }

  async close(input: ClosePositionInput): Promise<CloseResult> {
    validateQuantity(input.quantity);
    validatePrice(input.priceSol);

    const existing = this.byMint.get(input.tokenMint);
    if (!existing || existing.quantity <= 0) {
      throw new Error('NO_OPEN_POSITION');
    }
    if (input.quantity > existing.quantity) {
      throw new Error('INSUFFICIENT_QUANTITY');
    }

    const costBasisSol = input.quantity * existing.avgCostSol;
    const proceedsSol = input.quantity * input.priceSol;
    const realizedPnlSol = proceedsSol - costBasisSol;
    const remainingQuantity = existing.quantity - input.quantity;
    const now = Date.now();

    const updated: Position = {
      ...existing,
      quantity: remainingQuantity,
      updatedAt: now,
      closedAt: remainingQuantity === 0 ? now : undefined,
    };
    this.byMint.set(input.tokenMint, updated);

    this.recordFill(existing.id, input.tradeRequestId, 'SELL', input.quantity, input.priceSol, input.signature);

    return { costBasisSol, realizedPnlSol, remainingQuantity };
  }

  async get(tokenMint: string): Promise<Position | null> {
    const p = this.byMint.get(tokenMint);
    return p ? { ...p } : null;
  }

  async list(): Promise<Position[]> {
    return [...this.byMint.values()]
      .filter((p) => p.quantity > 0)
      .map((p) => ({ ...p }));
  }

  async getOpenCount(): Promise<number> {
    let n = 0;
    for (const p of this.byMint.values()) if (p.quantity > 0) n += 1;
    return n;
  }

  async getFills(positionId: string): Promise<PositionFill[]> {
    return this.fills.filter((f) => f.positionId === positionId).map((f) => ({ ...f }));
  }

  /**
   * MB-00B: duplicate-booking lookup used by the in-memory bookkeeper —
   * mirrors the `position_fills.trade_request_id` UNIQUE backstop.
   */
  findFillByTradeRequestId(tradeRequestId: string): PositionFill | null {
    const f = this.fills.find((fill) => fill.tradeRequestId === tradeRequestId);
    return f ? { ...f } : null;
  }

  async getExact(tokenMint: string): Promise<ExactPosition | null> {
    const p = this.byMint.get(tokenMint);
    if (!p) return null;
    if (p.costBasisState !== 'EXACT' || p.quantityRaw === undefined || p.totalCostBasisLamports === undefined) {
      // No exact state has ever been established for this row (legacy float
      // open()/close() only) — the caller must treat it as ambiguous.
      return {
        positionId: p.id,
        tokenMint,
        quantityRaw: p.quantityRaw ?? '',
        totalCostBasisLamports: p.totalCostBasisLamports ?? '',
        tokenDecimals: p.tokenDecimals ?? -1,
        costBasisState: 'LEGACY_AMBIGUOUS',
      };
    }
    return {
      positionId: p.id,
      tokenMint,
      quantityRaw: p.quantityRaw,
      totalCostBasisLamports: p.totalCostBasisLamports,
      tokenDecimals: p.tokenDecimals ?? -1,
      costBasisState: p.costBasisState,
    };
  }

  // ── MB-00B exact accounting operations ────────────────────────────────
  // Same semantics as the Postgres bookkeeper's SQL mutation stage:
  // duplicate fill rejection first, ambiguity refusal, exact integer math,
  // floor allocation with residual retention, reopen timestamp reset.

  async openExact(input: ExactOpenPositionInput): Promise<ExactOpenPositionResult> {
    // Duplicate fill guard FIRST — identical semantics to the position_fills
    // UNIQUE(trade_request_id) backstop on Postgres.
    this.assertNoDuplicateRequest(input.tradeRequestId);

    const qty = tokenUnits(input.quantityRaw);
    const consideration = lamports(input.considerationLamports);
    const fee = lamports(input.feeLamports);
    const acquisitionCost = lamports(consideration + fee); // fee policy: capitalized once

    const now = Date.now();
    const existing = this.byMint.get(input.tokenMint);
    if (existing && existing.costBasisState === 'LEGACY_AMBIGUOUS') {
      throw new Error('BOOKING_POSITION_AMBIGUOUS');
    }

    let updated: Position;
    if (existing && existing.costBasisState === 'EXACT' && (parseTokenUnits(existing.quantityRaw!) > 0n)) {
      // Average in: quantity adds; basis adds. Derived display values recomputed.
      const newQty = parseTokenUnits(existing.quantityRaw!) + qty;
      const newBasis = lamports(parseLamports(existing.totalCostBasisLamports!) + acquisitionCost);
      updated = {
        ...existing,
        quantityRaw: newQty.toString(),
        totalCostBasisLamports: newBasis.toString(),
        updatedAt: now,
        closedAt: undefined,
      };
    } else {
      // Fresh position or REOPEN after full close — lifecycle timestamp
      // (openedAt) is (re)initialized now, per the MB-00B contract.
      updated = {
        id: existing?.id ?? randomUUID(),
        tokenMint: input.tokenMint,
        quantity: 0,
        avgCostSol: 0,
        openedAt: now,
        updatedAt: now,
        quantityRaw: qty.toString(),
        totalCostBasisLamports: acquisitionCost.toString(),
        tokenDecimals: input.tokenDecimals,
        costBasisState: 'EXACT',
        closedAt: undefined,
      };
    }

    this.applyDisplayDerivation(updated);
    this.byMint.set(input.tokenMint, updated);

    this.recordExactFill(updated.id, input.tradeRequestId, 'BUY', input, {
      quantityRaw: qty.toString(),
      considerationLamports: consideration.toString(),
      feeLamports: fee.toString(),
      rentLamports: input.rentLamports,
      tokenDecimals: input.tokenDecimals,
    });

    return {
      positionId: updated.id,
      quantityRaw: updated.quantityRaw!,
      totalCostBasisLamports: updated.totalCostBasisLamports!,
    };
  }

  async closeExact(input: ExactClosePositionInput): Promise<ExactClosePositionResult> {
    // Duplicate fill guard FIRST (same ordering as openExact).
    this.assertNoDuplicateRequest(input.tradeRequestId);

    const existing = this.byMint.get(input.tokenMint);
    // Ambiguity precedence mirrors the Postgres bookkeeper: a quarantined
    // (LEGACY_AMBIGUOUS) position is refused BEFORE the no-position check.
    if (existing && existing.costBasisState === 'LEGACY_AMBIGUOUS') {
      throw new Error('BOOKING_POSITION_AMBIGUOUS');
    }
    if (!existing || existing.costBasisState !== 'EXACT' || !existing.quantityRaw || parseTokenUnits(existing.quantityRaw) <= 0n) {
      throw new Error('BOOKING_SELL_NO_POSITION');
    }
    const held = parseTokenUnits(existing.quantityRaw);
    const basis = parseLamports(existing.totalCostBasisLamports!);
    const sold = tokenUnits(input.quantityRaw);
    if (sold > held) {
      // MB-00B: a confirmed SELL exceeding the recorded position is NEVER
      // clamped — reject and route the fill to the repair path.
      throw new Error('BOOKING_SELL_EXCEEDS_POSITION');
    }

    // Rounding policy: partial SELL allocates floor(basis × sold / held);
    // the residual stays with the remaining position. A full close
    // allocates the ENTIRE remaining basis.
    const allocated =
      sold === held ? basis : allocateCostBasis(basis, sold, held);

    const consideration = lamports(input.considerationLamports);
    const fee = lamports(input.feeLamports);
    let net;
    try {
      net = subLamports(consideration, fee);
    } catch {
      // Fail-closed parity with the Postgres bookkeeper: proceeds below the
      // attributable fee are never booked as negative proceeds.
      throw new Error('BOOKING_SELL_PROCEEDS_BELOW_FEE');
    }
    // MB-00B-R1 (B-01): gross realized PnL = consideration − allocated basis
    // (SIGNED); net realized PnL = gross − fee (SIGNED).
    const grossRealized = (consideration - allocated) as bigint;
    const realized = (grossRealized - fee) as bigint;

    const remainingQty = held - sold;
    const remainingBasis = basis - allocated;
    const now = Date.now();

    const updated: Position = {
      ...existing,
      quantityRaw: remainingQty.toString(),
      totalCostBasisLamports: remainingBasis.toString(),
      updatedAt: now,
      closedAt: remainingQty === 0n ? now : undefined,
    };
    this.applyDisplayDerivation(updated);
    this.byMint.set(input.tokenMint, updated);

    this.recordExactFill(existing.id, input.tradeRequestId, 'SELL', input, {
      quantityRaw: sold.toString(),
      considerationLamports: consideration.toString(),
      feeLamports: fee.toString(),
      rentLamports: input.rentLamports,
      tokenDecimals: input.tokenDecimals,
      allocatedCostBasisLamports: allocated.toString(),
      netProceedsLamports: net.toString(),
      grossRealizedPnlLamports: grossRealized.toString(),
      realizedPnlLamports: realized.toString(),
    });

    return {
      positionId: existing.id,
      allocatedCostBasisLamports: allocated.toString(),
      netProceedsLamports: net.toString(),
      grossRealizedPnlLamports: grossRealized.toString(),
      realizedPnlLamports: realized.toString(),
      remainingQuantityRaw: remainingQty.toString(),
      remainingCostBasisLamports: remainingBasis.toString(),
    };
  }

  /** Recomputes the derived display fields from the exact state. */
  private applyDisplayDerivation(p: Position): void {
    if (p.costBasisState !== 'EXACT' || !p.quantityRaw || !p.totalCostBasisLamports) {
      return; // legacy rows keep their float display values untouched
    }
    const d = p.tokenDecimals ?? 0;
    const display = tokenUnitsToDisplayString(parseTokenUnits(p.quantityRaw), d as TokenDecimals);
    const displayQty = Number(display);
    const basisSol = lamportsToDisplaySol(parseLamports(p.totalCostBasisLamports));
    p.quantity = displayQty;
    p.avgCostSol = displayQty > 0 ? basisSol / displayQty : 0;
  }

  private assertNoDuplicateRequest(tradeRequestId: string): void {
    if (this.fills.some((f) => f.tradeRequestId === tradeRequestId)) {
      throw new Error('DUPLICATE_TRADE_REQUEST');
    }
  }

  private recordExactFill(
    positionId: string,
    tradeRequestId: string,
    side: 'BUY' | 'SELL',
    input: ExactOpenPositionInput | ExactClosePositionInput,
    exact: {
      quantityRaw: string;
      considerationLamports: string;
      feeLamports: string;
      rentLamports: string;
      tokenDecimals: number;
      allocatedCostBasisLamports?: string;
      netProceedsLamports?: string;
      grossRealizedPnlLamports?: string;
      realizedPnlLamports?: string;
    },
  ): void {
    const displayQty = Number(
      tokenUnitsToDisplayString(
        tokenUnits(exact.quantityRaw),
        exact.tokenDecimals as TokenDecimals,
      ),
    );
    const considerationDisplay = lamportsToDisplaySol(lamports(exact.considerationLamports));
    this.fills.push({
      id: randomUUID(),
      positionId,
      tradeRequestId,
      side,
      quantity: displayQty,
      priceSol: displayQty > 0 ? considerationDisplay / displayQty : 0,
      totalSol: considerationDisplay,
      signature: input.signature,
      executedAt: input.executedAt,
      tokenMint: input.tokenMint,
      quantityRaw: exact.quantityRaw,
      tokenDeltaRaw: input.tokenDeltaRaw,
      considerationLamports: exact.considerationLamports,
      feeLamports: exact.feeLamports,
      rentLamports: exact.rentLamports,
      walletDeltaLamports: input.walletDeltaLamports,
      otherFlowLamports: input.otherAttributedNetFlowLamports,
      allocatedCostBasisLamports: exact.allocatedCostBasisLamports,
      netProceedsLamports: exact.netProceedsLamports,
      grossRealizedPnlLamports: exact.grossRealizedPnlLamports,
      realizedPnlLamports: exact.realizedPnlLamports,
      tokenDecimals: exact.tokenDecimals,
      bookingProvenance: 'CANONICAL',
      // MB-00B-R4 (R4-01): the caller-supplied AUTHORITATIVE accounting date
      // (UTC_DATE(verified OR executed)) when provided; the executedAt basis
      // remains the fallback for legacy call sites.
      accountingDate:
        input.accountingDate ??
        new Date(input.executedAt).toISOString().slice(0, 10),
    });
  }

  private recordFill(
    positionId: string,
    tradeRequestId: string,
    side: 'BUY' | 'SELL',
    quantity: number,
    priceSol: number,
    signature: string,
  ): void {
    if (this.fills.some((f) => f.tradeRequestId === tradeRequestId)) {
      throw new Error('DUPLICATE_TRADE_REQUEST');
    }
    this.fills.push({
      id: randomUUID(),
      positionId,
      tradeRequestId,
      side,
      quantity,
      priceSol,
      totalSol: quantity * priceSol,
      signature,
      executedAt: Date.now(),
      bookingProvenance: 'LEGACY',
    });
  }
}

function validateQuantity(q: number): void {
  if (!Number.isFinite(q) || q <= 0) throw new Error('INVALID_QUANTITY');
}

function validatePrice(p: number): void {
  if (!Number.isFinite(p) || p <= 0) throw new Error('INVALID_PRICE');
}

// Keep the SOL display formatter referenced for exact→display derivations.
void lamportsToSolString;
