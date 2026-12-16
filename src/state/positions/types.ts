/**
 * Rule 21: position state must be auditable.
 * Rule 24: fills are the source of truth; the position row is a summary.
 *
 * MB-00B unit contract: the AUTHORITATIVE position state is
 * `quantityRaw` (integer token base units) + `totalCostBasisLamports`
 * (integer lamports of total remaining cost basis). The float
 * `quantity` / `avgCostSol` fields are DERIVED DISPLAY values for
 * presentation-only consumers (dashboard, exit monitor) and must never be
 * used as booking inputs or mutated as evidence.
 */

/** MB-00B: unit state of a position row. */
export type CostBasisState = 'EXACT' | 'LEGACY_AMBIGUOUS';

export interface Position {
  id: string;
  tokenMint: string;
  /** Token units currently held (not SOL — audit fix C1). DISPLAY-ONLY. */
  quantity: number;
  /** Weighted average cost in SOL per TOKEN unit. DISPLAY-ONLY. */
  avgCostSol: number;
  openedAt: number;
  updatedAt: number;
  closedAt?: number;
  /** MB-00B: EXACT base-unit quantity (decimal digit string). Authoritative. */
  quantityRaw?: string;
  /** MB-00B: total REMAINING cost basis in lamports (digit string). Authoritative. */
  totalCostBasisLamports?: string;
  /** MB-00B: validated token decimals (0..30). */
  tokenDecimals?: number | null;
  /** MB-00B: unit state — LEGACY_AMBIGUOUS rows are quarantined from booking. */
  costBasisState?: CostBasisState | null;
}

export interface PositionFill {
  id: string;
  positionId: string;
  /** Rule 25: the trade request that caused this fill. */
  tradeRequestId: string;
  side: 'BUY' | 'SELL';
  /** Token units bought (BUY) or sold (SELL). DISPLAY-ONLY. */
  quantity: number;
  /** SOL per token unit at fill time. DISPLAY-ONLY. */
  priceSol: number;
  /** quantity * priceSol (SOL notional of the fill). DISPLAY-ONLY. */
  totalSol: number;
  signature: string;
  executedAt: number;
  // ── MB-00B exact evidence (authoritative) ──
  executionId?: string;
  tokenMint?: string;
  quantityRaw?: string;
  considerationLamports?: string;
  feeLamports?: string;
  rentLamports?: string;
  /** SELL only: allocated cost basis in lamports. */
  allocatedCostBasisLamports?: string;
  /** SELL only: net proceeds (consideration − fee) in lamports. */
  netProceedsLamports?: string;
  /** SELL only: realized PnL in lamports (SIGNED — losses are negative). */
  realizedPnlLamports?: string;
  tokenDecimals?: number;
  bookingProvenance?: 'CANONICAL' | 'LEGACY';
  /** UTC accounting date of the execution (YYYY-MM-DD). */
  accountingDate?: string;
}

export interface OpenPositionInput {
  tokenMint: string;
  tradeRequestId: string;
  quantity: number;
  priceSol: number;
  signature: string;
}

export interface ClosePositionInput {
  tokenMint: string;
  tradeRequestId: string;
  quantity: number;
  priceSol: number;
  signature: string;
}

export interface CloseResult {
  /** Portion of the original cost basis attributed to this close. */
  costBasisSol: number;
  /** proceeds - costBasis. */
  realizedPnlSol: number;
  /** Units remaining after this close (0 if fully closed). */
  remainingQuantity: number;
}

/**
 * MB-00B: the authoritative, exact state of a position row — the only shape
 * the canonical bookkeeper and the SELL sizing path may act on.
 */
export interface ExactPosition {
  positionId: string | null;
  tokenMint: string;
  /** Integer base units (digit string). */
  quantityRaw: string;
  /** Total REMAINING cost basis (lamports digit string). */
  totalCostBasisLamports: string;
  tokenDecimals: number;
  costBasisState: CostBasisState;
}

export interface PositionLedger {
  /** Open or average-in to a position. Returns the updated position. */
  open(input: OpenPositionInput): Promise<Position>;

  /**
   * Close (part of) a position. Returns realized PnL for this close.
   * Throws if position doesn't exist or quantity exceeds holdings.
   */
  close(input: ClosePositionInput): Promise<CloseResult>;

  get(tokenMint: string): Promise<Position | null>;
  list(): Promise<Position[]>;
  getOpenCount(): Promise<number>;
  getFills(positionId: string): Promise<PositionFill[]>;
  /**
   * MB-00B: the authoritative exact position state for booking decisions.
   * Returns the row regardless of quantity (callers check quantity/state);
   * null when no row exists for the mint yet.
   */
  getExact(tokenMint: string): Promise<ExactPosition | null>;
}

// ── MB-00B exact accounting operations ──────────────────────────────────
// The exact input/result shapes below are the ONLY shapes the canonical
// bookkeepers use to mutate positions. Amounts are integer decimal strings
// (lamports / base units). The in-memory ledger implements them with the
// same semantics as the Postgres bookkeeper's SQL (contract parity).

export interface ExactOpenPositionInput {
  tokenMint: string;
  tradeRequestId: string;
  /** EXACT acquired base units (digit string). */
  quantityRaw: string;
  /** Trade-only SOL consideration (lamports digit string). */
  considerationLamports: string;
  /** Attributable acquisition fee (lamports digit string, ≥ 0). */
  feeLamports: string;
  /** Refundable rent balance change (SIGNED lamports string). Evidence only. */
  rentLamports: string;
  tokenDecimals: number;
  signature: string;
  /** Execution timestamp — drives the fill's accounting_date attribution. */
  executedAt: number;
}

export interface ExactOpenPositionResult {
  positionId: string;
  quantityRaw: string;
  totalCostBasisLamports: string;
}

export interface ExactClosePositionInput {
  tokenMint: string;
  tradeRequestId: string;
  /** EXACT sold base units (digit string) — must be ≤ held. Never clamped. */
  quantityRaw: string;
  /** Trade-only SOL consideration (lamports digit string). */
  considerationLamports: string;
  /** Attributable selling fee (lamports digit string, ≥ 0). */
  feeLamports: string;
  rentLamports: string;
  tokenDecimals: number;
  signature: string;
  executedAt: number;
}

export interface ExactClosePositionResult {
  positionId: string;
  /** floor-policy allocated cost basis (lamports). */
  allocatedCostBasisLamports: string;
  /** consideration − fee (lamports). */
  netProceedsLamports: string;
  /** net proceeds − allocated (SIGNED lamports — losses negative). */
  realizedPnlLamports: string;
  remainingQuantityRaw: string;
  remainingCostBasisLamports: string;
}
