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
  /**
   * MB-00C-R1 (C-01): the EXACT immutable attempt id this execution is bound
   * to. The broadcast authority is NEVER resolved by looking up the latest
   * tradeRequestId — providers claim the broadcast on THIS attempt (atomic
   * CAS) and every progression writes THIS row, so a stale worker holding a
   * replaced attempt can never authorize a broadcast on the new one.
   * Required when the provider's attempt ledger is wired.
   */
  attemptId?: string;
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
  /** SOL spent (BUY) or received (SELL). Drives realized-PnL accounting. Display-only. */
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
  // REQUIRED for CONFIRMED outcomes (except display floats). Decimal digit
  // strings — never floats, never scientific notation. The canonical
  // bookkeeper refuses a CONFIRMED fill that lacks them (fail-closed).
  /**
   * Trade-only SOL (wallet delta with fee, rent and attributed other flows
   * removed). Lamports — the BUY/SELL trade consideration.
   */
  considerationLamports?: string;
  /** Network + priority fee in lamports (0 for paper fills). */
  feeLamports?: string;
  /**
   * Wallet-ATTRIBUTED refundable account-rent balance change (created −
   * released). SIGNED decimal string; excluded from cost basis by policy.
   */
  rentLamports?: string;
  /**
   * MB-00B-R1 (B-02): the AUTHORITATIVE actual wallet SOL delta, SIGNED
   * decimal string. The bookkeeper validates the signed balance equation
   * (walletDelta = tradeFlow − fees − signedRent + other) before any
   * mutation. Providers MUST supply real evidence — no caller may
   * reconstruct it from consideration + fee.
   */
  walletDeltaLamports?: string;
  /**
   * MB-00B-R1 (B-02): attributed non-trade wallet SOL movements, SIGNED
   * decimal string. "0" is valid only when no other flow was evidenced.
   */
  otherAttributedNetFlowLamports?: string;
  /** EXACT token quantity magnitude in integer base units (digit string). */
  tokenQuantityRaw?: string;
  /**
   * MB-00B-R1 (B-04): SIGNED token base-unit delta — positive for BUY,
   * negative for SELL. Direction-validated before any booking.
   */
  tokenDeltaRaw?: string;
  /** Token decimals of the traded mint (validated 0..30 when booking). */
  tokenDecimals?: number;
  /**
   * MB-00B-R1 (B-08): chain-VERIFIED execution time (epoch ms, e.g. RPC
   * blockTime × 1000) when the provider has it. Absent = uncertainty,
   * never fabricated.
   */
  verifiedExecutedAtMs?: number;
  /**
   * MB-00B-R2 (B-14): the exact fee expense of a transaction that landed
   * and FAILED on-chain (its meta.fee, lamports digit string ≥ 0), present
   * only on FAILED outcomes with a real transaction signature. The expense
   * is recorded immutably; NO position is ever created for a failed trade.
   * Absent = the fee is unverified — never estimated.
   */
  failedFeeLamports?: string;
  /** Chain-verified failure time (epoch ms) when available; else observation time. */
  verifiedFailedAtMs?: number;
}

export interface ExecutionProvider {
  readonly name: string;
  /** Throw if not safe to run in the current config. */
  assertEnabled(): void;
  execute(req: ExecutionRequest): Promise<ExecutionOutcome>;
  /**
   * MB-00C: the PUBLIC wallet/provider identity bound into the durable
   * pre-broadcast attempt ledger (e.g. the wallet's base58 public key).
   * NEVER a secret, never signed material (Rule 12). Optional: a provider
   * without a public identity records a NULL wallet binding.
   */
  publicIdentity?(): string;
}
