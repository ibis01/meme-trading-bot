/**
 * Rule 20: Signal evidence must be preserved.
 * Rule 28: AI may enrich signals, but never be the strategy itself.
 */

export interface MarketSnapshot {
  tokenMint: string;
  fetchedAt: number;
  priceUsd: number;
  liquidityUsd: number;
  volume24hUsd: number;
  /** Rule 30: undefined = unknown. Do not fabricate 0. */
  holderCount?: number;
  /** Rule 30: undefined = unknown. Do not fabricate 0. */
  top10HolderPercent?: number;
  /** Rule 30: undefined = unknown. Do not fabricate 0. */
  smartWalletNetFlowUsd?: number;
  priceChange5mPercent: number;
  priceChange1hPercent: number;
}

export interface SignalEvidence {
  /**
   * Snapshot the strategy evaluated against. Omitted for manual/exit signals
   * where no market data was fetched — never fabricate a zeroed snapshot
   * (Rule 30): fabricated evidence poisons downstream analytics.
   */
  marketSnapshot?: MarketSnapshot;
  indicators: Record<string, number>;
  entryReason: string;
}

export interface Signal {
  isShadow?: boolean; // <-- Added for shadow mode
  id: string;
  tokenMint: string;
  strategy: string;
  strategyVersion: string;
  createdAt: number;
  side: 'BUY' | 'SELL';
  /** 0..100, ranking only. Never a gate (Rule 10). */
  score: number;
  /** Pre-computed values the risk engine will validate. */
  /**
   * MB-00A (audit C4): BUY sizing only — SOL notional, finite and > 0.
   * SELL signals MUST leave this absent (never 0 — zero SOL is not a valid
   * sizing instruction) and carry sellPercentBps instead.
   */
  proposedAmountSol?: number;
  proposedSlippageBps: number;
  proposedPriceImpactBps: number;
  /**
   * SELL only: fraction of the position to close, in basis points
   * (integer 1..10000; 10000 = full close). MUST be absent for BUY.
   */
  sellPercentBps?: number;
  evidence: SignalEvidence;
}

export interface StrategyContext {
  /** Rule 15: risk-based sizing. */
  equitySol: number;
  riskPerTradeSol: number;
  /** Cap on the largest single position the risk engine will allow. */
  maxPositionSol: number;
}

export interface Strategy {
  readonly name: string;
  readonly version: string;
  /**
   * Pure evaluation. Must NOT perform I/O, must NOT call the risk engine,
   * must NOT execute anything. Returns null when no signal is warranted.
   */
  evaluate(market: MarketSnapshot, ctx: StrategyContext): Signal | null;
}
