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
  maxSlippageBps: number;
  maxPriceImpactBps: number;
  quoteFetchedAt: number;
}

export interface ExecutionOutcome {
  /** Empty string is allowed only for FAILED (pre-submit failures). */
  txSignature: string;
  /** SOL spent (BUY) or SOL received (SELL). Drives realized-PnL accounting. */
  filledAmountSol: number;
  /**
   * Token units received (BUY) or sold (SELL). REQUIRED (> 0) for CONFIRMED
   * outcomes — the ledger books positions in token units, so a CONFIRMED fill
   * without a token amount cannot be reconciled and is treated as an error.
   * Use 0 for SUBMITTED / UNKNOWN / FAILED.
   */
  filledTokenAmount: number;
  filledPriceUsd: number;
  status: ExecutionStatus;
  error?: string;
}

export interface ExecutionProvider {
  readonly name: string;
  /** Throw if not safe to run in the current config. */
  assertEnabled(): void;
  execute(req: ExecutionRequest): Promise<ExecutionOutcome>;
}
