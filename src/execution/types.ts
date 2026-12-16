/**
 * Rule 11 / Rule 24: execution has FOUR terminal or transient states, not two.
 *
 *   SUBMITTED  — provider handed the tx to the network but hasn't confirmed yet.
 *                Transient. Keep the idempotency lock. Reconcile later.
 *   UNKNOWN    — provider attempted submission but state is ambiguous
 *                (timeout, lost response, RPC error mid-submit).
 *                NEVER release the lock. Reconcile later. NEVER auto-retry.
 *   CONFIRMED  — confirmed on-chain. Book the fill.
 *   FAILED     — provider knows the tx did not land. Keep the lock (a tx with
 *                this signature may still exist on-chain, and a retry would
 *                be a new submission).
 */
export type ExecutionStatus = 'SUBMITTED' | 'UNKNOWN' | 'CONFIRMED' | 'FAILED';

export interface ExecutionRequest {
  tradeRequestId: string;
  tokenMint: string;
  side: 'BUY' | 'SELL';
  /**
   * MB-00A (audit C4): SOL notional — present for BUY only (finite, > 0).
   * SELL requests MUST leave it absent (size comes from tokenAmount);
   * zero SOL is never a valid sizing instruction.
   */
  amountSol?: number;
  /**
   * SELL only: exact token quantity to sell, taken from the position ledger
   * before submission. Providers must sell exactly this amount (up to
   * on-chain reality reported back via filledTokenAmount).
   */
  tokenAmount?: number;
  /**
   * MB-00B: EXACT token quantity to sell in integer BASE UNITS (decimal
   * digit string) — computed by the executor with exact bps arithmetic from
   * the authoritative position quantity. Present whenever the ledger can
   * supply exact units; providers MUST prefer it over the float tokenAmount
   * and never re-derive the raw amount through float multiplication.
   */
  tokenAmountRaw?: string;
  maxSlippageBps: number;
  maxPriceImpactBps: number;
  quoteFetchedAt: number;
}

export interface ExecutionOutcome {
  /** Empty string is allowed only for FAILED (pre-submit failures). */
  txSignature: string;
  /** SOL spent (BUY) or SOL received (SELL). Drives realized-PnL accounting. Display-only. */
  filledAmountSol: number;
  /**
   * Token units received (BUY) or sold (SELL). REQUIRED (> 0) for CONFIRMED
   * outcomes — the ledger books positions in token units, so a CONFIRMED fill
   * without a token amount cannot be reconciled and is treated as an error.
   * Use 0 for SUBMITTED / UNKNOWN / FAILED. Display-only.
   */
  filledTokenAmount: number;
  filledPriceUsd: number;
  status: ExecutionStatus;
  error?: string;
  // ── MB-00B exact accounting fields ────────────────────────────────────
  // REQUIRED (> 0 / non-empty) for CONFIRMED outcomes. Decimal digit
  // strings — never floats, never scientific notation. The canonical
  // bookkeeper refuses a CONFIRMED fill that lacks them (fail-closed).
  /**
   * Trade-only SOL (wallet delta with fee and rent effects removed).
   * Lamports — the BUY/SELL trade consideration, excluding fees and rent.
   */
  considerationLamports?: string;
  /** Network + priority fee in lamports (0 for paper fills). */
  feeLamports?: string;
  /**
   * Refundable account-rent balance change (created − released). SIGNED
   * decimal string; excluded from cost basis by policy.
   */
  rentLamports?: string;
  /**
   * Total wallet SOL delta magnitude for the transaction (lamports digit
   * string, ≥ 0). REQUIRED alongside signed rent (a rent-signed provider
   * must supply it; rent-zero providers may derive it from
   * consideration + fee).
   */
  filledLamports?: string;
  /** EXACT token quantity in integer base units (decimal digit string). */
  tokenQuantityRaw?: string;
  /** Token decimals of the traded mint (validated 0..30 when booking). */
  tokenDecimals?: number;
}

export interface ExecutionProvider {
  readonly name: string;
  /** Throw if not safe to run in the current config. */
  assertEnabled(): void;
  execute(req: ExecutionRequest): Promise<ExecutionOutcome>;
}
