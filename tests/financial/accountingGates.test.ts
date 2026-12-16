import { RiskEngine, RiskEngineStores } from '../../src/risk/engine';
import { lamports } from '../../src/financial/exact';
import { InMemoryKillSwitch } from '../../src/state/killSwitch';
import { InMemoryPnlStore, DailyPnlExact } from '../../src/state/dailyPnl';
import { InMemoryPositionStore } from '../../src/state/positions/countStore';
import {
  InMemoryExecutionStore,
  StoredExecution,
  AccountingUnresolvedGate,
} from '../../src/state/executions';
import { TradeProposal, RiskDecision } from '../../src/risk/types';

jest.mock('../../src/config', () => ({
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

// ── B-12: in-memory daily PnL concurrency (async read-modify-write) ──────

describe('B-12 — in-memory daily PnL accounting is race-free and failure-atomic', () => {
  it('concurrent bookings across DIFFERENT mints on the SAME UTC date never lose an update', async () => {
    const pnl = new InMemoryPnlStore();
    const date = new Date().toISOString().slice(0, 10);
    // 200 concurrent SELL bookings (different mints, same day): each carries
    // a distinct net so a lost update is unambiguous.
    const bookings = Array.from({ length: 200 }, (_, i) => ({
      accountingDate: date,
      grossProceedsLamports: lamports(BigInt(1_000_000 + i)),
      grossRealizedPnlLamports: BigInt(100 + i),
      feesLamports: lamports(BigInt(10 + i)),
      netRealizedLamports: BigInt(90 + i),
    }));
    await Promise.all(bookings.map((b) => pnl.bookExact(b)));

    const day = await pnl.getExact(date);
    expect(day.provenance).toBe('RECORDED');
    expect(day.grossProceedsLamports).toBe(
      bookings.reduce((a, b) => a + b.grossProceedsLamports, 0n),
    );
    expect(day.grossRealizedPnlLamports).toBe(
      bookings.reduce((a, b) => a + b.grossRealizedPnlLamports, 0n),
    );
    expect(day.feesLamports).toBe(bookings.reduce((a, b) => a + b.feesLamports, 0n));
    expect(day.netRealizedLamports).toBe(bookings.reduce((a, b) => a + b.netRealizedLamports, 0n));
    // Every lamport is still there — no lost update.
    expect(day.netRealizedLamports).toBe(90n * 200n + (199n * 200n) / 2n);
  });

  it('a failing booking (invalid lamports) leaves the day EXACTLY unchanged (failure atomicity)', async () => {
    const pnl = new InMemoryPnlStore();
    const date = '2026-12-16';
    await pnl.bookExact({
      accountingDate: date,
      grossProceedsLamports: lamports(1_000_000n),
      grossRealizedPnlLamports: 500_000n,
      feesLamports: lamports(1_000n),
      netRealizedLamports: 499_000n,
    });
    const before = await pnl.getExact(date);
    await expect(
      pnl.bookExact({
        accountingDate: date,
        grossProceedsLamports: '12.5' as never, // invalid — throws in lamports()
        grossRealizedPnlLamports: 1n,
        feesLamports: lamports(0n),
        netRealizedLamports: 1n,
      }),
    ).rejects.toThrow();
    const after = await pnl.getExact(date);
    expect(after.grossProceedsLamports).toBe(before.grossProceedsLamports);
    expect(after.grossRealizedPnlLamports).toBe(before.grossRealizedPnlLamports);
    expect(after.netRealizedLamports).toBe(before.netRealizedLamports);
    expect(after.provenance).toBe('RECORDED');
  });
});

// ── B-11: verified zero vs unknown historical PnL + completeness probe ───

describe('B-11 — daily PnL provenance and completeness (verified zero ≠ unknown)', () => {
  it('an absent day is NO_RECORD (unknown) — never silently reported as verified zero', async () => {
    const pnl = new InMemoryPnlStore();
    const day = await pnl.getExact('2020-01-01');
    expect(day.provenance).toBe('NO_RECORD');
    expect(day.netRealizedLamports).toBe(0n); // numeric zero, but explicitly UNPROVEN
    const status = await pnl.getDayAccountingStatus('2020-01-01');
    expect(status.state).toBe('VERIFIED_ZERO'); // probe VERIFIES it with the journal
    expect(status.provenance).toBe('NO_RECORD');
  });

  it('a booked day is RECORDED and the probe reports RECORDED_COMPLETE', async () => {
    const pnl = new InMemoryPnlStore();
    const date = '2026-12-16';
    await pnl.bookExact({
      accountingDate: date,
      grossProceedsLamports: lamports(42_000_000n),
      grossRealizedPnlLamports: 9_996_000n,
      feesLamports: lamports(5_000n),
      netRealizedLamports: 9_991_000n,
    });
    const day = await pnl.getExact(date);
    expect(day.provenance).toBe('RECORDED');
    const status = await pnl.getDayAccountingStatus(date);
    expect(status.state).toBe('RECORDED_COMPLETE');
    expect(status.fillSums?.netRealizedLamports).toBe(9_991_000n);
  });

  it('a day record that disagrees with its bookings is INCOMPLETE', async () => {
    const pnl = new InMemoryPnlStore();
    const date = '2026-12-16';
    await pnl.bookExact({
      accountingDate: date,
      grossProceedsLamports: lamports(1_000_000n),
      grossRealizedPnlLamports: 100n,
      feesLamports: lamports(10n),
      netRealizedLamports: 90n,
    });
    // Direct tampering (simulating a lost update / corrupt state).
    const day = (await pnl.getExact(date)) as DailyPnlExact;
    pnl['exactStore'].set(date, { ...day, netRealizedLamports: 999n });
    const status = await pnl.getDayAccountingStatus(date);
    expect(status.state).toBe('INCOMPLETE');
  });

  it('a failed-tx expense is part of the day and the probe reconciles it (B-14)', async () => {
    const pnl = new InMemoryPnlStore();
    const date = '2026-12-16';
    await pnl.bookFailedTxFee(date, lamports(5_000n));
    const day = await pnl.getExact(date);
    expect(day.provenance).toBe('RECORDED');
    expect(day.failedTxFeesLamports).toBe(5_000n);
    const status = await pnl.getDayAccountingStatus(date);
    expect(status.state).toBe('RECORDED_COMPLETE');
    expect(status.fillSums?.failedTxFeesLamports).toBe(5_000n);
  });
});

// ── B-08-R: uncertain accounting timing count ────────────────────────

describe('B-08-R — uncertain accounting timing (submission time ≠ verified execution time)', () => {
  const mkExec = (over: Partial<StoredExecution>): StoredExecution => ({
    id: 'exec',
    proposalId: 'p',
    tradeRequestId: 'tr',
    txSignature: 'sig',
    status: 'CONFIRMED',
    executedAt: Date.UTC(2026, 11, 15, 23, 59, 59, 999),
    ...over,
  });

  it('a booked SELL without verified chain time counts as uncertain inside the window', async () => {
    const store = new InMemoryExecutionStore();
    const exec = mkExec({
      id: 'exec-1',
      bookedAt: Date.UTC(2026, 11, 16, 0, 0, 1),
      fillEvidence: {
        filledAmountSol: '0.05',
        filledTokenAmount: '100',
        fillSide: 'SELL',
      },
    });
    await store.save(exec);
    const n = await store.countUncertainTiming('2026-12-15');
    expect(n).toBe(1);
    // Outside the window (older than the applicable risk period) it does not.
    const old = await store.countUncertainTiming('2030-01-01');
    expect(old).toBe(0);
  });

  it('a booked SELL WITH a chain-verified execution time is NOT uncertain', async () => {
    const store = new InMemoryExecutionStore();
    await store.save(
      mkExec({
        id: 'exec-2',
        bookedAt: Date.UTC(2026, 11, 16, 0, 0, 1),
        fillEvidence: {
          filledAmountSol: '0.05',
          filledTokenAmount: '100',
          fillSide: 'SELL',
          verifiedExecutedAtMs: Date.UTC(2026, 11, 15, 23, 59, 59, 999),
        },
      }),
    );
    expect(await store.countUncertainTiming('2026-12-15')).toBe(0);
  });

  it('booked BUYs and unbooked rows never count as uncertain timing', async () => {
    const store = new InMemoryExecutionStore();
    await store.save(
      mkExec({
        id: 'exec-3',
        bookedAt: Date.now(),
        fillEvidence: { filledAmountSol: '0.05', filledTokenAmount: '100', fillSide: 'BUY' },
      }),
    );
    await store.save(mkExec({ id: 'exec-4' })); // CONFIRMED-unbooked
    expect(await store.countUncertainTiming('2026-12-15')).toBe(0);
  });
});

// ── B-09-R + B-11 + B-08-R: entry-gate wiring (fail closed, exits exempt) ─

interface TestEnv extends RiskEngineStores {
  gate: AccountingUnresolvedGate & { uncertain: number | Error; calls: number };
}

function mkEnv(over: {
  unresolved?: number | Error;
  uncertain?: number | Error;
  dayStatus?: 'VERIFIED_ZERO' | 'RECORDED_COMPLETE' | 'INCOMPLETE' | 'UNKNOWN' | Error;
}): TestEnv {
  const pnl = new InMemoryPnlStore();
  const calls = { uncertain: 0 };
  const gate = {
    uncertain: over.uncertain ?? 0,
    calls: 0,
    async countUnresolvedAccounting(): Promise<number> {
      if (typeof over.unresolved === 'number') return over.unresolved;
      throw over.unresolved ?? new Error('DB_DOWN');
    },
    async countUncertainTiming(_from: string): Promise<number> {
      calls.uncertain += 1;
      if (typeof gate.uncertain === 'number') return gate.uncertain;
      throw gate.uncertain;
    },
  };
  const pnlProxy = new Proxy(pnl, {
    get(target, prop, receiver) {
      if (prop === 'getDayAccountingStatus') {
        return async (date: string) => {
          if (over.dayStatus instanceof Error) throw over.dayStatus;
          const real = await target.getDayAccountingStatus(date);
          return over.dayStatus ? { ...real, state: over.dayStatus } : real;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return {
    killSwitch: new InMemoryKillSwitch(),
    pnl: pnlProxy as unknown as RiskEngineStores['pnl'],
    positions: new InMemoryPositionStore(),
    unresolvedGate: gate as unknown as AccountingUnresolvedGate,
    gate: gate as unknown as TestEnv['gate'],
  };
}

describe('B-09-R/B-11/B-08-R — fail-closed entry gates on accounting state', () => {
  it('a clean, verified state allows the BUY', async () => {
    const env = mkEnv({ unresolved: 0, uncertain: 0, dayStatus: 'VERIFIED_ZERO' });
    const engine = new RiskEngine(env);
    const r = await engine.evaluate(safeProposal());
    expect(r.allowed).toBe(true);
  });

  it('an INCOMPLETE day blocks new exposure (ACCOUNTING_INCOMPLETE)', async () => {
    const env = mkEnv({ unresolved: 0, uncertain: 0, dayStatus: 'INCOMPLETE' });
    const engine = new RiskEngine(env);
    const r = await engine.evaluate(safeProposal());
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('ACCOUNTING_INCOMPLETE');
  });

  it('an UNKNOWN day (unverifiable, e.g. LEGACY) blocks new exposure', async () => {
    const env = mkEnv({ unresolved: 0, uncertain: 0, dayStatus: 'UNKNOWN' });
    const engine = new RiskEngine(env);
    const r = await engine.evaluate(safeProposal());
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('ACCOUNTING_INCOMPLETE');
  });

  it('a failed completeness probe fails CLOSED (ACCOUNTING_STATE_UNAVAILABLE)', async () => {
    const env = mkEnv({ unresolved: 0, uncertain: 0, dayStatus: new Error('DB_DOWN') });
    const engine = new RiskEngine(env);
    const r = await engine.evaluate(safeProposal());
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('ACCOUNTING_STATE_UNAVAILABLE');
  });

  it('uncertain timing in the risk period blocks new exposure (ACCOUNTING_TIMING_UNCERTAIN)', async () => {
    const env = mkEnv({ unresolved: 0, uncertain: 1, dayStatus: 'VERIFIED_ZERO' });
    const engine = new RiskEngine(env);
    const r = await engine.evaluate(safeProposal());
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('ACCOUNTING_TIMING_UNCERTAIN');
  });

  it('a failed timing count fails CLOSED (ACCOUNTING_GATE_UNAVAILABLE)', async () => {
    const env = mkEnv({ unresolved: 0, uncertain: new Error('DB_DOWN'), dayStatus: 'VERIFIED_ZERO' });
    const engine = new RiskEngine(env);
    const r = await engine.evaluate(safeProposal());
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('ACCOUNTING_GATE_UNAVAILABLE');
  });

  it('B-09-R: policy gates never block an EXIT — even with incomplete/uncertain/unavailable state', async () => {
    for (const over of [
      { unresolved: 5, uncertain: 3, dayStatus: 'INCOMPLETE' as const },
      { unresolved: new Error('DB_DOWN'), uncertain: new Error('DB_DOWN'), dayStatus: new Error('DB_DOWN') },
    ]) {
      const env = mkEnv(over);
      const engine = new RiskEngine(env);
      const r: RiskDecision = await engine.evaluate(exitProposal());
      expect(r.allowed).toBe(true);
    }
  });
});
