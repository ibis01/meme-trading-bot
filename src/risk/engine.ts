import { KillSwitchStore } from '../state/killSwitch';
import { PnlStore, DayAccountingStatus } from '../state/dailyPnl';
import { AccountingUnresolvedGate } from '../state/executions';
import { AttemptUnresolvedGate } from '../state/txAttempts';
/** Rule 6: the RiskEngine only needs the open-position count. */
export interface OpenPositionCounter {
  getOpenCount(): Promise<number>;
}
import { evaluateRisk } from './evaluate';
import { RiskDecision, RiskSnapshot, TradeProposal } from './types';
import { Lamports } from '../financial/exact';

export interface RiskEngineStores {
  killSwitch: KillSwitchStore;
  /** MB-00B: the store must expose the exact lamport PnL view. */
  pnl: PnlStore & {
    getExact(accountingDate: string): Promise<{
      netRealizedLamports: bigint;
      grossProceedsLamports: Lamports;
      grossRealizedPnlLamports: bigint;
      feesLamports: Lamports;
      failedTxFeesLamports: Lamports;
      provenance?: 'RECORDED' | 'NO_RECORD';
    }>;
    /** MB-00B-R2 (B-11): authoritative accounting-day completeness probe. */
    getDayAccountingStatus(accountingDate: string): Promise<DayAccountingStatus>;
  };
  positions: OpenPositionCounter;
  /**
   * MB-00B-R1 (B-09) + MB-00B-R2 (B-08-R/B-09-R): the authoritative
   * persistent unresolved-accounting state — SUBMITTED/UNKNOWN outcomes,
   * CONFIRMED-unbooked repair rows, AND booked SELLs whose accounting date
   * is not chain-verified inside the applicable risk period.
   */
  unresolvedGate: AccountingUnresolvedGate;
  /**
   * MB-00C: the authoritative persistent unresolved-BROADCAST-ATTEMPT gate
   * — attempts whose transaction MAY have landed and whose lifecycle is not
   * definitively resolved (BROADCAST_STARTED / SIGNATURE_RETURNED /
   * AMBIGUOUS / QUARANTINED). Provable pre-broadcast phases are NOT counted
   * (they are release-eligible diagnostics, not exposure). WIRED semantics
   * are fully fail-closed: a probe failure degrades to undefined and every
   * BUY is refused with ATTEMPT_GATE_UNAVAILABLE. An UNWIRED gate is
   * fail-closed in every real runtime (paper and live) and lenient ONLY in
   * the jest test environment (NODE_ENV=test), where historical engines
   * predate the ledger — the composition roots always wire it, mirroring
   * the NODE_ENV precedent of isReconciliationBookingAuthorized (MB-00A
   * A-03).
   */
  attemptGate?: AttemptUnresolvedGate;
}

/**
 * Rule 6: The RiskEngine builds its own authoritative snapshot.
 * Callers cannot inject or fake `killSwitchActive`, `dailyPnLSol`,
 * or `currentOpenPositions`.
 */
export class RiskEngine {
  constructor(private readonly stores: RiskEngineStores) {}

  async evaluate(proposal: TradeProposal): Promise<RiskDecision> {
    const snapshot = await this.buildSnapshot();
    return evaluateRisk(proposal, snapshot);
  }

  private async buildSnapshot(): Promise<RiskSnapshot> {
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const [ks, pnl, openPositions, unresolvedCount, dayStatus, uncertainTiming, unresolvedAttemptCount] = await Promise.all([
      this.stores.killSwitch.get(),
      this.stores.pnl.getExact(today),
      this.stores.positions.getOpenCount(),
      // MB-00B-R1 (B-09): a MISSING gate or a gate-store failure must both
      // FAIL CLOSED, not crash the snapshot — the count becomes undefined
      // and the entry gate rejects every BUY with ACCOUNTING_GATE_UNAVAILABLE.
      Promise.resolve(
        (this.stores as { unresolvedGate?: AccountingUnresolvedGate }).unresolvedGate,
      )
        .then((g) => (g ? g.countUnresolvedAccounting() : undefined))
        .catch(() => undefined),
      // MB-00B-R2 (B-11): accounting-day completeness — verified against the
      // day's booked fills and expenses, NOT assumed from a row's presence.
      // A probe failure degrades to undefined → BUYs blocked with
      // ACCOUNTING_STATE_UNAVAILABLE (fail closed, never fail open).
      Promise.resolve(
        (this.stores.pnl as { getDayAccountingStatus?: (d: string) => Promise<DayAccountingStatus> })
          .getDayAccountingStatus,
      )
        .then((probe) => (probe ? probe.call(this.stores.pnl, today) : undefined))
        .catch(() => undefined),
      // MB-00B-R2 (B-08-R): uncertain accounting timing in the applicable
      // risk period (today and yesterday) — a SELL booked without verified
      // chain time could straddle UTC midnight and conceal its loss from
      // one of the two daily buckets. Missing state fails CLOSED.
      Promise.resolve(
        (this.stores as { unresolvedGate?: AccountingUnresolvedGate }).unresolvedGate,
      )
        .then((g) => (g ? g.countUncertainTiming(yesterday) : undefined))
        .catch(() => undefined),
      // MB-00C: unresolved broadcast attempts (may have landed, not
      // definitively resolved). A missing gate or a probe failure degrades
      // to undefined → BUYs blocked with ATTEMPT_GATE_UNAVAILABLE (fail
      // closed, never fail open).
      Promise.resolve(
        (this.stores as { attemptGate?: AttemptUnresolvedGate }).attemptGate,
      )
        .then((g) => {
          if (g) return g.countUnresolvedAttempts();
          // MB-00C: an UNWIRED attempt ledger is fail-closed in every real
          // runtime (paper and live — the composition roots always wire it)
          // and lenient ONLY in the jest test environment, where historical
          // engines predate the ledger and no broadcast can exist.
          return process.env.NODE_ENV === 'test' ? 0 : undefined;
        })
        .catch(() => undefined),
    ]);
    // MB-00B: the gate input is the EXACT OPERATIONAL LOSS of the UTC
    // accounting day (signed): net realized PnL MINUS the day's verified
    // failed-transaction fee expenses (MB-00B-R3, finding 5 — a failed
    // trade's fee is real money lost that day and must deepen the loss the
    // same way a losing sell does). The float dailyPnLSol is derived from
    // the same exact value for display/evidence only — never used for the
    // gate comparison.
    const netLamports = pnl.netRealizedLamports - pnl.failedTxFeesLamports;
    return {
      killSwitchActive: ks.active,
      currentOpenPositions: openPositions,
      now: Date.now(),
      dailyNetRealizedLamports: netLamports.toString(),
      dailyPnLSol: Number(netLamports) / 1_000_000_000,
      unresolvedAccountingCount: unresolvedCount,
      // MB-00B-R2 (B-11/B-08-R): completeness + timing inputs for the
      // fail-closed entry gates.
      dayAccountingStatus: dayStatus
        ? { state: dayStatus.state, provenance: dayStatus.provenance }
        : undefined,
      uncertainTimingCount: uncertainTiming,
      // MB-00C: unresolved broadcast-attempt count for the fail-closed
      // entry gate (UNRESOLVED_BROADCAST_ATTEMPT_BLOCKED).
      unresolvedAttemptCount,
    };
  }
}
