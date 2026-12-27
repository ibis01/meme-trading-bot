import { config } from '../config';
import { RiskDecision, RiskSnapshot, TradeProposal } from './types';
import { validateTradeSizing, requireBuyAmountSol } from './sizing';
import { exactLamportsFromDisplay } from '../financial/exact';

/**
 * Pure, deterministic. No I/O. No global state.
 * Rule 6: this function is the FINAL AUTHORITY on trade permission.
 * Rule 7 + 8 + 11 + 14: every gate lives here.
 *
 * Side-aware gating (audit fix C2):
 * Token-quality gates (mint/freeze authority, sellability, liquidity, holder
 * and dev concentration) protect ENTRY — they must never block an EXIT.
 * Applying them to SELLs traps capital in exactly the scenarios they were
 * built to detect (liquidity evaporating, rugged tokens).
 *
 * The kill switch blocks BUYs only; SELLs stay available (with execution
 * sanity limits still applied) so a paused/emergency bot can still flatten.
 * The daily-loss limit switches the engine into FLATTEN mode: no new buys,
 * sells allowed.
 *
 * MB-00B-R2 (B-09-R) — corrected exit claim: the kill switch and the entry
 * gates are side-aware so POLICY can never trap an open position, but
 * "exits can never be blocked" is NOT absolute: exits still depend on
 * authoritative state reads (kill-switch store, position ledger, risk
 * snapshot) and on the provider. Any of those failing fails the exit — the
 * correct statement is: policy gates never BLOCK an exit by decision,
 * while infrastructure failures can still FAIL one (fail closed, retried
 * by the operator/monitor).
 */
export function evaluateRisk(
  proposal: TradeProposal,
  snapshot: RiskSnapshot,
): RiskDecision {
  const isBuy = proposal.side === 'BUY';

  const evidence: Record<string, unknown> = {
    tradingMode: config.TRADING_MODE,
    killSwitch: snapshot.killSwitchActive,
    dailyPnLSol: snapshot.dailyPnLSol,
    openPositions: snapshot.currentOpenPositions,
    exitMode: !isBuy,
    limits: {
      maxPosition: config.MAX_POSITION_SIZE_SOL,
      maxSlippageBps: config.MAX_SLIPPAGE_BPS,
      maxPriceImpactBps: config.MAX_PRICE_IMPACT_BPS,
      maxOpenPositions: config.MAX_OPEN_POSITIONS,
      maxTop10HolderPercent: config.MAX_TOP10_HOLDER_PERCENT,
      maxDevWalletPercent: config.MAX_DEV_WALLET_PERCENT,
      minLiquidityUsd: config.MIN_LIQUIDITY_USD,
      maxQuoteAgeMs: config.MAX_QUOTE_AGE_MS,
      maxDailyLossSol: config.MAX_DAILY_LOSS_SOL,
    },
    security: proposal.security,
  };

  // Rule 14 — kill switch (must be first). Side-aware (audit fix C2): the
  // switch blocks NEW risk (BUYs) but never traps existing positions —
  // SELLs stay available so /pause or /emergency can't lock capital in.
  if (snapshot.killSwitchActive && isBuy) {
    return { allowed: false, reason: 'KILL_SWITCH_ACTIVE', evidence };
  }
  if (snapshot.killSwitchActive) {
    evidence.killSwitchActive = true; // exit under kill switch — audit event trail
  }

  // Audit 2026-11-09 (fail-closed numerics): NaN/negative gate inputs pass
  // every `x > limit` comparison, so "no evidence" silently became a pass on
  // the FINAL authority (Rule 6/7). NaN is not evidence of safety — reject.
  //
  // MB-00A (audit C4): the FULL side-discriminated sizing contract is the
  // first admission gate — BUY needs a finite positive amountSol and no sell
  // fraction; SELL needs an integer sellPercentBps in [1,10000] and NO
  // amountSol. Zero SOL is never a valid sizing instruction; contradictory
  // sizing is rejected outright.
  const sizingReason = validateTradeSizing(proposal);
  if (sizingReason) {
    return { allowed: false, reason: sizingReason, evidence };
  }
  if (
    !Number.isFinite(proposal.expectedSlippageBps) ||
    proposal.expectedSlippageBps < 0
  ) {
    return { allowed: false, reason: 'INVALID_SLIPPAGE_BPS', evidence };
  }
  if (
    !Number.isFinite(proposal.expectedPriceImpactBps) ||
    proposal.expectedPriceImpactBps < 0
  ) {
    return { allowed: false, reason: 'INVALID_PRICE_IMPACT_BPS', evidence };
  }

  // Rule 11 — never submit a stale quote (both sides: exits act on fresh state too)
  if (snapshot.now - proposal.quoteFetchedAt > config.MAX_QUOTE_AGE_MS) {
    return { allowed: false, reason: 'STALE_QUOTE', evidence };
  }

  // Rule 7 — daily loss limit. Entries blocked; exits allowed (FLATTEN mode):
  // when the day's loss limit trips, the safest action is to reduce exposure,
  // not to freeze the portfolio with positions still open.
  //
  // MB-00B: the gate compares EXACT integer lamports against the limit (the
  // limit itself is converted exact-or-reject from the config decimal). A
  // limit that is not exactly representable in lamports — or a snapshot
  // without the exact value — fails CLOSED (gate tripped, BUYs blocked):
  // an unconvertible loss limit is never a pass.
  const dailyLossLimitLamports = exactLamportsFromDisplay(config.MAX_DAILY_LOSS_SOL);
  const dailyLossTripped =
    dailyLossLimitLamports === null ||
    snapshot.dailyNetRealizedLamports === undefined ||
    BigInt(snapshot.dailyNetRealizedLamports) <= -dailyLossLimitLamports;
  if (dailyLossLimitLamports === null || snapshot.dailyNetRealizedLamports === undefined) {
    evidence.dailyLossGateDegraded = 'EXACT_LIMIT_UNCONVERTIBLE_OR_MISSING';
  }

  if (isBuy) {
    // MB-00B-R1 (B-09) — fail-closed entry gate on unresolved accounting:
    // new BUYs are blocked while any execution's accounting is unresolved
    // (SUBMITTED/UNKNOWN outcome or CONFIRMED-but-unbooked repair row).
    // Risk-reducing EXITS are never blocked by this gate (flatten-mode
    // parity with the daily-loss gate). Missing state fails CLOSED.
    //
    // MB-00B-R2 (B-09-R): an empty repair queue is NOT complete financial
    // state — the two additional gates below (accounting completeness and
    // uncertain timing) protect the exposures the repair queue cannot see.
    if (snapshot.unresolvedAccountingCount === undefined) {
      return { allowed: false, reason: 'ACCOUNTING_GATE_UNAVAILABLE', evidence };
    }
    if (snapshot.unresolvedAccountingCount > 0) {
      return {
        allowed: false,
        reason: 'UNRESOLVED_ACCOUNTING_BLOCKED',
        evidence: { ...evidence, unresolvedAccountingCount: snapshot.unresolvedAccountingCount },
      };
    }

    // MB-00B-R2 (B-11) — accounting completeness protection: the day's PnL
    // must be VERIFIED (zero or complete) before new exposure is added.
    // A day record that disagrees with its booked fills, a day whose exact
    // amounts are unverifiable (LEGACY), or an unavailable probe all block
    // new BUYs — unknown PnL is never treated as safe PnL.
    if (snapshot.dayAccountingStatus === undefined) {
      return { allowed: false, reason: 'ACCOUNTING_STATE_UNAVAILABLE', evidence };
    }
    if (
      snapshot.dayAccountingStatus.state === 'INCOMPLETE' ||
      snapshot.dayAccountingStatus.state === 'UNKNOWN'
    ) {
      return {
        allowed: false,
        reason: 'ACCOUNTING_INCOMPLETE',
        evidence: { ...evidence, dayAccountingState: snapshot.dayAccountingStatus.state },
      };
    }

    // MB-00B-R2 (B-08-R) — uncertain accounting timing: a SELL booked
    // without chain-verified execution time inside the applicable risk
    // period (today/yesterday) could straddle UTC midnight and conceal its
    // loss from the daily-loss gate. New exposure waits until the timing
    // uncertainty leaves the window (or verified chain time arrives).
    if (snapshot.uncertainTimingCount === undefined) {
      return { allowed: false, reason: 'ACCOUNTING_GATE_UNAVAILABLE', evidence };
    }
    if (snapshot.uncertainTimingCount > 0) {
      return {
        allowed: false,
        reason: 'ACCOUNTING_TIMING_UNCERTAIN',
        evidence: { ...evidence, uncertainTimingCount: snapshot.uncertainTimingCount },
      };
    }

    // MB-00C — fail-closed entry gate on unresolved BROADCAST ATTEMPTS:
    // a transaction whose broadcast may have landed and whose identity is
    // not definitively resolved is an open financial obligation — a new BUY
    // while it stands could double the exposure of the same capital.
    // Timeout, crash, lost response and absent signature are never treated
    // as "not landed": only a definitive outcome (CONFIRMED / FAILED), a
    // proof-backed RELEASE, or a provable pre-broadcast phase (which is not
    // counted at all) clears the gate. Risk-reducing EXITS are never blocked
    // (flatten-mode parity with the B-09 gate). Missing state fails CLOSED.
    if (snapshot.unresolvedAttemptCount === undefined) {
      return { allowed: false, reason: 'ATTEMPT_GATE_UNAVAILABLE', evidence };
    }
    if (snapshot.unresolvedAttemptCount > 0) {
      return {
        allowed: false,
        reason: 'UNRESOLVED_BROADCAST_ATTEMPT_BLOCKED',
        evidence: { ...evidence, unresolvedAttemptCount: snapshot.unresolvedAttemptCount },
      };
    }

    // Rule 8 — token security gates (entry-only; exits bypass, see C2)
    if (!proposal.security.mintAuthorityDisabled) {
      return { allowed: false, reason: 'MINT_AUTHORITY_ACTIVE', evidence };
    }
    if (!proposal.security.freezeAuthorityDisabled) {
      return { allowed: false, reason: 'FREEZE_AUTHORITY_ACTIVE', evidence };
    }
    if (!proposal.security.sellabilityConfirmed) {
      return { allowed: false, reason: 'SELLABILITY_UNCONFIRMED', evidence };
    }
    if (proposal.security.liquidityUsd < config.MIN_LIQUIDITY_USD) {
      return { allowed: false, reason: 'INSUFFICIENT_LIQUIDITY', evidence };
    }
    if (
      proposal.security.top10HolderPercent > config.MAX_TOP10_HOLDER_PERCENT
    ) {
      return {
        allowed: false,
        reason: 'HOLDER_CONCENTRATION_TOO_HIGH',
        evidence,
      };
    }
    if (proposal.security.devWalletPercent > config.MAX_DEV_WALLET_PERCENT) {
      return { allowed: false, reason: 'DEV_WALLET_TOO_HIGH', evidence };
    }

    // Rule 7 — daily loss limit blocks new risk.
    if (dailyLossTripped) {
      return { allowed: false, reason: 'MAX_DAILY_LOSS_EXCEEDED', evidence };
    }

    if (snapshot.currentOpenPositions >= config.MAX_OPEN_POSITIONS) {
      return {
        allowed: false,
        reason: 'MAX_OPEN_POSITIONS_EXCEEDED',
        evidence,
      };
    }
    // Sizing contract already validated above: for BUY, amountSol is a
    // finite positive number (requireBuyAmountSol is the typed proof).
    if (requireBuyAmountSol(proposal) > config.MAX_POSITION_SIZE_SOL) {
      return { allowed: false, reason: 'MAX_POSITION_SIZE_EXCEEDED', evidence };
    }
  } else if (dailyLossTripped) {
    evidence.flattenMode = true;
  }

  // Execution sanity limits apply to both sides.
  if (proposal.expectedSlippageBps > config.MAX_SLIPPAGE_BPS) {
    return { allowed: false, reason: 'MAX_SLIPPAGE_EXCEEDED', evidence };
  }
  if (proposal.expectedPriceImpactBps > config.MAX_PRICE_IMPACT_BPS) {
    return { allowed: false, reason: 'MAX_PRICE_IMPACT_EXCEEDED', evidence };
  }

  return { allowed: true, evidence };
}
