import { KillSwitchStore } from '../state/killSwitch';
import { PnlStore } from '../state/dailyPnl';
import { AccountingUnresolvedGate } from '../state/executions';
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
    }>;
  };
  positions: OpenPositionCounter;
  /**
   * MB-00B-R1 (B-09): the authoritative persistent unresolved-accounting
   * state — SUBMITTED/UNKNOWN outcomes plus CONFIRMED-unbooked repair rows.
   */
  unresolvedGate: AccountingUnresolvedGate;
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
    const [ks, pnl, openPositions, unresolvedCount] = await Promise.all([
      this.stores.killSwitch.get(),
      this.stores.pnl.getExact(new Date().toISOString().slice(0, 10)),
      this.stores.positions.getOpenCount(),
      // MB-00B-R1 (B-09): a MISSING gate or a gate-store failure must both
      // FAIL CLOSED, not crash the snapshot — the count becomes undefined
      // and the entry gate rejects every BUY with ACCOUNTING_GATE_UNAVAILABLE.
      Promise.resolve(
        (this.stores as { unresolvedGate?: AccountingUnresolvedGate }).unresolvedGate,
      )
        .then((g) => (g ? g.countUnresolvedAccounting() : undefined))
        .catch(() => undefined),
    ]);
    // MB-00B: the gate input is the EXACT net realized lamports of the UTC
    // accounting day (signed). The float dailyPnLSol is derived from it for
    // display/evidence only — never used for the gate comparison.
    const netLamports = pnl.netRealizedLamports;
    return {
      killSwitchActive: ks.active,
      currentOpenPositions: openPositions,
      now: Date.now(),
      dailyNetRealizedLamports: netLamports.toString(),
      dailyPnLSol: Number(netLamports) / 1_000_000_000,
      unresolvedAccountingCount: unresolvedCount,
    };
  }
}
