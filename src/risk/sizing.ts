import { TradeProposal } from './types';

/**
 * MB-00A: side-discriminated trade-sizing contract (audit C4).
 *
 * Exactly one sizing dimension is valid per side — anything else is malformed
 * or contradictory and must be REJECTED, never silently interpreted:
 *
 *   BUY  → amountSol present, finite and > 0 (the SOL being spent).
 *          sellPercentBps MUST be absent (a BUY has no exit fraction).
 *   SELL → amountSol MUST be absent (Rule 30: absence, not a fabricated 0 —
 *          zero SOL is never a valid sizing instruction on either side).
 *          sellPercentBps present, integer, in [1, 10000] (basis points of
 *          the held position to close; 10000 = full close).
 *
 * Consumers:
 *   - risk/evaluate.ts    — admission gate (final authority, Rule 6).
 *   - orchestrator        — pre-admission validation (fail before stores).
 *   - state/proposals.ts  — persistence boundary (fail closed on insert/read).
 *   - execution/executor  — fail-closed re-check before submission.
 */

export type SizingRejectionReason =
  | 'INVALID_AMOUNT_SOL'
  | 'INVALID_SELL_PERCENT_BPS'
  | 'CONTRADICTORY_SIZING';

export interface SizingView {
  side: 'BUY' | 'SELL';
  /** SOL notional — meaningful for BUY only; MUST be absent for SELL. */
  amountSol?: number;
  /** SELL-only close fraction in bps [1, 10000]; MUST be absent for BUY. */
  sellPercentBps?: number;
}

/**
 * Pure, deterministic validation. Returns null when the sizing contract is
 * satisfied, otherwise the rejection reason (Rule 23: explicit, classifiable).
 */
export function validateTradeSizing(
  p: SizingView,
): SizingRejectionReason | null {
  if (p.side === 'BUY') {
    // BUY must not carry an exit fraction.
    if (p.sellPercentBps !== undefined) {
      return 'CONTRADICTORY_SIZING';
    }
    if (
      p.amountSol === undefined ||
      !Number.isFinite(p.amountSol) ||
      p.amountSol <= 0
    ) {
      return 'INVALID_AMOUNT_SOL';
    }
    return null;
  }

  // SELL
  // Zero SOL is NOT a sizing instruction (audit C4): SELL proposals must
  // express size via sellPercentBps only.
  if (p.amountSol !== undefined) {
    return 'CONTRADICTORY_SIZING';
  }
  if (
    p.sellPercentBps === undefined ||
    !Number.isInteger(p.sellPercentBps) ||
    p.sellPercentBps < 1 ||
    p.sellPercentBps > 10_000
  ) {
    return 'INVALID_SELL_PERCENT_BPS';
  }
  return null;
}

/**
 * Typed guard for consumers that need the BUY amount after validation.
 * Throws (fail closed) when the sizing contract is violated — callers must
 * validate first; this is the last line of defense, not the first.
 */
export function requireBuyAmountSol(
  p: Pick<TradeProposal, 'side' | 'amountSol'>,
): number {
  if (p.side !== 'BUY' || p.amountSol === undefined || !Number.isFinite(p.amountSol) || p.amountSol <= 0) {
    throw new Error('INVALID_AMOUNT_SOL');
  }
  return p.amountSol;
}
