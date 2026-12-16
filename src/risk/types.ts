import { TokenSecurityEvidence } from '../security';

export interface RiskDecision {
  allowed: boolean;
  reason?: string;
  evidence?: Record<string, unknown>;
}

/**
 * Proposals carry NO self-declared risk state.
 * The RiskEngine fetches that from authoritative stores.
 */
export interface TradeProposal {
  tokenMint: string;
  side: 'BUY' | 'SELL';
  /**
   * MB-00A (audit C4): SOL notional for BUY ONLY — must be finite and > 0.
   * For SELL this MUST be absent: a SELL is sized by sellPercentBps, and
   * zero SOL is never a valid sizing instruction (see risk/sizing.ts).
   */
  amountSol?: number;
  expectedSlippageBps: number;
  expectedPriceImpactBps: number;
  quoteFetchedAt: number;
  /**
   * SELL only: fraction of the position to close, in bps
   * (integer 1..10000; 10000 = full). MUST be absent for BUY.
   */
  sellPercentBps?: number;
  security: TokenSecurityEvidence;

  isShadow?: boolean;
}

/**
 * Rule 6: Authoritative snapshot.
 * Only the RiskEngine builds this — never the caller.
 */
export interface RiskSnapshot {
  killSwitchActive: boolean;
  dailyPnLSol: number;
  currentOpenPositions: number;
  now: number;
  /**
   * MB-00B: the AUTHORITATIVE day PnL in integer lamports (SIGNED — a
   * losing day is negative). When present, the daily-loss gate compares
   * EXACTLY against the limit; `dailyPnLSol` remains as a derived display
   * value only and is never used for the gate.
   */
  dailyNetRealizedLamports?: string;
  /**
   * MB-00B-R1 (B-09): the authoritative count of executions whose accounting
   * is unresolved (SUBMITTED/UNKNOWN outcomes plus CONFIRMED-unbooked repair
   * rows), from persistent state. UNDEFINED = the count could not be
   * established — the entry gate fails CLOSED on it (new BUYs blocked).
   */
  unresolvedAccountingCount?: number;
}
