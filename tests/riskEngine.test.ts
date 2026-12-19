import { RiskEngine } from '../src/risk/engine';
import { lamports } from '../src/financial/exact';
import { InMemoryKillSwitch } from '../src/state/killSwitch';
import { InMemoryPnlStore } from '../src/state/dailyPnl';
import { InMemoryPositionStore } from '../src/state/positions/countStore';
import { AccountingUnresolvedGate } from '../src/state/executions';
import { TradeProposal } from '../src/risk/types';

jest.mock('../src/config', () => ({
  config: {
    TRADING_MODE: 'paper',
    MAX_POSITION_SIZE_SOL: 0.1,
    MAX_DAILY_LOSS_SOL: 0.5,
    MAX_SLIPPAGE_BPS: 200,
    MAX_PRICE_IMPACT_BPS: 300,
    MAX_OPEN_POSITIONS: 5,
    MIN_LIQUIDITY_USD: 50000,
    MAX_TOP10_HOLDER_PERCENT: 30,
    MAX_DEV_WALLET_PERCENT: 5,
    MAX_QUOTE_AGE_MS: 5000,
  },
}));

const safeProposal = (): TradeProposal => ({
  tokenMint: 'mint',
  side: 'BUY',
  amountSol: 0.05,
  expectedSlippageBps: 100,
  expectedPriceImpactBps: 150,
  quoteFetchedAt: Date.now(),
  security: {
    tokenMint: 'mint',
    mintAuthorityDisabled: true,
    freezeAuthorityDisabled: true,
    top10HolderPercent: 20,
    devWalletPercent: 2,
    liquidityUsd: 100_000,
    sellabilityConfirmed: true,
    fetchedAt: Date.now(),
    source: 'mock',
  },
});

const exitProposal = (): TradeProposal => ({
  ...safeProposal(),
  side: 'SELL',
  amountSol: undefined,
  sellPercentBps: 10_000,
});

/** Configurable unresolved-accounting gate fixture (B-09 + B-08-R/B-11). */
function mkGate(
  over: { count?: number; throwOnCall?: boolean; uncertain?: number; throwOnUncertain?: boolean } = {},
): AccountingUnresolvedGate & { calls: number; uncertainCalls: number } {
  const gate = {
    calls: 0,
    uncertainCalls: 0,
    async countUnresolvedAccounting(): Promise<number> {
      gate.calls += 1;
      if (over.throwOnCall) throw new Error('DB_UNAVAILABLE');
      return over.count ?? 0;
    },
    async countUncertainTiming(_fromUtcDate: string): Promise<number> {
      gate.uncertainCalls += 1;
      if (over.throwOnUncertain) throw new Error('DB_UNAVAILABLE');
      return over.uncertain ?? 0;
    },
  };
  return gate as AccountingUnresolvedGate & { calls: number; uncertainCalls: number };
}

interface EngineEnv {
  killSwitch: InMemoryKillSwitch;
  pnl: InMemoryPnlStore;
  positions: InMemoryPositionStore;
  unresolvedGate: AccountingUnresolvedGate;
  gate: AccountingUnresolvedGate & { calls: number };
  engine: RiskEngine | null;
}

function mkEngine(over: { count?: number; throwOnCall?: boolean } = {}): EngineEnv {
  const gate = mkGate({ count: over.count, throwOnCall: over.throwOnCall });
  return {
    killSwitch: new InMemoryKillSwitch(),
    pnl: new InMemoryPnlStore(),
    positions: new InMemoryPositionStore(),
    unresolvedGate: gate,
    gate,
    engine: null,
  };
}

describe('RiskEngine (Rule 6 — final authority)', () => {
  it('reads kill switch from the store, not the caller', async () => {
    const env = mkEngine();
    env.engine = new RiskEngine(env);
    await env.killSwitch.activate('test', '1');
    const r = await env.engine.evaluate(safeProposal());
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('KILL_SWITCH_ACTIVE');
  });

  it('reads daily PnL from the store', async () => {
    const env = mkEngine();
    env.engine = new RiskEngine(env);
    // MB-00B: the gate reads the EXACT lamport view (bookExact), never the
    // legacy float accumulator. MB-00B-R1 (B-01): gross proceeds and gross
    // realized PnL are separate quantities.
    await env.pnl.bookExact({
      accountingDate: new Date().toISOString().slice(0, 10),
      grossProceedsLamports: lamports(0n),
      grossRealizedPnlLamports: 0n,
      feesLamports: lamports(0n),
      netRealizedLamports: -600000000n,
    });
    const r = await env.engine.evaluate(safeProposal());
    expect(r.reason).toBe('MAX_DAILY_LOSS_EXCEEDED');
  });

  it('reads open positions from the store', async () => {
    const env = mkEngine();
    env.engine = new RiskEngine(env);
    for (let i = 0; i < 5; i++) await env.positions.increment();
    const r = await env.engine.evaluate(safeProposal());
    expect(r.reason).toBe('MAX_OPEN_POSITIONS_EXCEEDED');
  });

  it('allows a clean trade with all stores empty', async () => {
    const env = mkEngine();
    env.engine = new RiskEngine(env);
    const r = await env.engine.evaluate(safeProposal());
    expect(r.allowed).toBe(true);
    expect(env.gate.calls).toBe(1);
  });
});

// ── MB-00B-R1 (B-09): fail-closed unresolved-accounting entry gate ────────

describe('RiskEngine B-09 — unresolved-accounting entry gate', () => {
  it('blocks new BUYs while an execution outcome is unresolved', async () => {
    const env = mkEngine({ count: 1 });
    env.engine = new RiskEngine(env);
    const r = await env.engine.evaluate(safeProposal());
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('UNRESOLVED_ACCOUNTING_BLOCKED');
  });

  it('blocks new BUYs while a CONFIRMED fill sits unbooked (repair queue)', async () => {
    const env = mkEngine({ count: 2 });
    env.engine = new RiskEngine(env);
    const r = await env.engine.evaluate(safeProposal());
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('UNRESOLVED_ACCOUNTING_BLOCKED');
  });

  it('NEVER blocks risk-reducing exits (flatten-mode parity)', async () => {
    const env = mkEngine({ count: 3 });
    env.engine = new RiskEngine(env);
    const r = await env.engine.evaluate(exitProposal());
    expect(r.allowed).toBe(true);
  });

  it('fails CLOSED when the gate state is missing (missing-state test)', async () => {
    const env = mkEngine();
    // Missing state: build a stores object WITHOUT unresolvedGate — the
    // snapshot builder cannot establish the count and the entry gate must
    // still refuse every BUY.
    const broken = {
      killSwitch: env.killSwitch,
      pnl: env.pnl,
      positions: env.positions,
    };
    // The deliberate omission makes the count unestablishable.
    const engine = new RiskEngine(broken as unknown as ConstructorParameters<typeof RiskEngine>[0]);
    const r = await engine.evaluate(safeProposal());
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('ACCOUNTING_GATE_UNAVAILABLE');
  });

  it('fails CLOSED on a gate database failure (DB-failure test)', async () => {
    const env = mkEngine({ throwOnCall: true });
    env.engine = new RiskEngine(env);
    const r = await env.engine.evaluate(safeProposal());
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('ACCOUNTING_GATE_UNAVAILABLE');
  });

  it('still consults the gate on every evaluation (no caching)', async () => {
    const env = mkEngine({ count: 0 });
    env.engine = new RiskEngine(env);
    await env.engine.evaluate(safeProposal());
    await env.engine.evaluate(safeProposal());
    expect(env.gate.calls).toBe(2);
  });
});
