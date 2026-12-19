import { StoredExecution } from '../state/executions';

/**
 * Rule 11: any execution that ends in SUBMITTED or UNKNOWN must eventually be
 * resolved. The reconciler looks up the transaction on-chain and updates the
 * stored record.
 *
 * Gate 1a: reconciliation NEVER books fills itself. It derives real fill
 * amounts on-chain (deriveFillFromTransaction — shared with the immediate
 * confirm path) and the CALLER books through the canonical FillBookkeeper,
 * so immediate and delayed paths call the same booking function.
 */
export type ReconciledStatus = 'CONFIRMED' | 'FAILED' | 'STILL_UNKNOWN';

export interface ReconciliationResult {
  status: ReconciledStatus;
  /** Populated when status === 'CONFIRMED'. REQUIRED derivable fills. */
  filledAmountSol?: number;
  filledTokenAmount?: number;
  /** EXACT raw base units when derivable (Gate 2). */
  filledTokenAmountRaw?: string;
  filledPriceUsd?: number;
  error?: string;
  // ── MB-00B exact accounting fields (REQUIRED for a CONFIRMED fill) ──
  /** Trade-only SOL consideration (lamports digit string, > 0). */
  considerationLamports?: string;
  /** Network + priority fee (lamports digit string, ≥ 0). */
  feeLamports?: string;
  /** Wallet-attributed refundable rent (SIGNED lamports string). */
  rentLamports?: string;
  /** AUTHORITATIVE actual wallet SOL delta (SIGNED lamports string, B-02). */
  walletDeltaLamports?: string;
  /** Attributed non-trade wallet SOL movements (SIGNED lamports string). */
  otherAttributedNetFlowLamports?: string;
  /** EXACT token quantity magnitude in integer base units (digit string). */
  tokenQuantityRaw?: string;
  /** SIGNED token base-unit delta, direction-validated (B-04). */
  tokenDeltaRaw?: string;
  /** Validated token decimals of the traded mint. */
  tokenDecimals?: number;
  /** Chain-verified execution time (epoch ms) when available (B-08). */
  verifiedExecutedAtMs?: number;
  // ── MB-00B-R3 (findings 3+5): verified failed-transaction fee evidence ──
  /**
   * Exact fee of a landed-but-FAILED transaction (lamports digit string, ≥ 0)
   * — populated when status === 'FAILED' and the chain supplies meta.fee.
   * The runner records it as an immutable expense bound to the FAILED
   * execution identity; absent = no verified fee evidence (never estimated).
   */
  failedFeeLamports?: string;
  /**
   * Chain-verified failure time (TOP-LEVEL blockTime × 1000) when the RPC
   * supplies it. Absent = uncertainty preserved — the observation time is
   * never labeled chain-verified (finding 3).
   */
  verifiedFailedAtMs?: number;
}

/** Mint/side of the trade behind an execution, resolved by the runner. */
export interface ReconciliationContext {
  tokenMint: string;
  side: 'BUY' | 'SELL';
}

export interface Reconciler {
  readonly name: string;
  /**
   * Look up the on-chain state of an execution that was left in SUBMITTED
   * or UNKNOWN. Must never resubmit — only reconcile. `context` is the
   * proposal-derived trade metadata needed to derive fills; null when the
   * proposal is missing (the reconciler then refuses to CONFIRM).
   */
  reconcile(
    execution: StoredExecution,
    context: ReconciliationContext | null,
  ): Promise<ReconciliationResult>;
}

/** No-op reconciler used in paper mode. */
export class NullReconciler implements Reconciler {
  readonly name = 'null';
  async reconcile(): Promise<ReconciliationResult> {
    return { status: 'STILL_UNKNOWN' };
  }
}
