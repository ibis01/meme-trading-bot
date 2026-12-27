import { TradeExecutor } from '../../src/execution/executor';
import { InMemoryFillBookkeeper } from '../../src/execution/fillBookkeeper';
import { ExecutionProvider, ExecutionOutcome } from '../../src/execution/types';
import { RiskEngine } from '../../src/risk/engine';
import { IdempotencyService, RedisLike } from '../../src/infra/idempotency';
import {
  InMemoryExecutionStore,
  InMemoryFailedTxExpenseStore,
  FailedTxExpenseRecord,
} from '../../src/state/executions';
import { InMemoryProposalStore, StoredProposal } from '../../src/state/proposals';
import { InMemoryKillSwitch } from '../../src/state/killSwitch';
import { InMemoryPnlStore } from '../../src/state/dailyPnl';
import { InMemoryPositionLedger } from '../../src/state/positions/inMemoryLedger';

/**
 * MB-00B-R2 — executor financial-completion semantics:
 *
 *   B-14 — verified failed-transaction fees are recorded as IMMUTABLE exact
 *          expenses; NO position is ever created for a failed trade; a
 *          pre-submit failure (never broadcast) records NOTHING.
 *   B-15 — network confirmation is distinct from financial completion: the
 *          proposal is CONFIRMED when the trade lands and EXECUTED only
 *          when the booking commits; an exception between confirmation and
 *          booking leaves CONFIRMED-with-unbooked-fill (repair queue), and
 *          a booking that cannot promote the proposal fails closed.
 */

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
    WALLET_PRIVATE_KEY: undefined,
  },
}));

class MockRedis implements RedisLike {
  private store = new Map<string, { v: string; exp: number }>();
  async set(key: string, value: string, _m: 'PX', ttl: number, _f: 'NX') {
    const now = Date.now();
    const cur = this.store.get(key);
    if (cur && cur.exp > now) return null;
    this.store.set(key, { v: value, exp: now + ttl });
    return 'OK' as const;
  }
  async del(key: string) {
    return this.store.delete(key) ? 1 : 0;
  }

  async exists(key: string) {
    // MB-00C-R1 (C-05 item 4): the non-mutating active-execution probe.
    const cur = this.store.get(key);
    return cur && cur.exp > Date.now() ? 1 : 0;
  }
}

class ScriptedProvider implements ExecutionProvider {
  readonly name = 'scripted';
  constructor(private readonly script: () => Promise<ExecutionOutcome>) {}
  assertEnabled(): void {}
  execute(): Promise<ExecutionOutcome> {
    return this.script();
  }
}

const MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';

const proposal = (suffix: string, side: 'BUY' | 'SELL' = 'BUY'): StoredProposal => ({
  id: `p_${suffix}`,
  tradeRequestId: `sig:${suffix}`,
  signalId: 's1',
  status: 'APPROVED',
  createdAt: Date.now(),
  decision: { allowed: true },
  proposal: {
    tokenMint: MINT,
    side,
    ...(side === 'BUY' ? { amountSol: 0.05 } : {}),
    ...(side === 'SELL' ? { sellPercentBps: 10_000 } : {}),
    expectedSlippageBps: 100,
    expectedPriceImpactBps: 150,
    quoteFetchedAt: Date.now(),
    security: {
      tokenMint: MINT,
      mintAuthorityDisabled: true,
      freezeAuthorityDisabled: true,
      top10HolderPercent: 20,
      devWalletPercent: 2,
      liquidityUsd: 100_000,
      sellabilityConfirmed: true,
      fetchedAt: Date.now(),
      source: 'mock',
    },
  },
});

const confirmedOutcome = (sig: string): ExecutionOutcome => ({
  txSignature: sig,
  filledAmountSol: 0.05,
  filledTokenAmount: 100,
  filledPriceUsd: 0,
  status: 'CONFIRMED',
  considerationLamports: '50000000',
  feeLamports: '5000',
  rentLamports: '0',
  walletDeltaLamports: '-50005000',
  otherAttributedNetFlowLamports: '0',
  tokenQuantityRaw: '100000000',
  tokenDeltaRaw: '100000000',
  tokenDecimals: 6,
  verifiedExecutedAtMs: Date.now(),
});

function mkExecutor(
  script: () => Promise<ExecutionOutcome>,
  over: { bookkeeperOverride?: InMemoryFillBookkeeper; expenses?: InMemoryFailedTxExpenseStore } = {},
) {
  const killSwitch = new InMemoryKillSwitch();
  const pnl = new InMemoryPnlStore();
  const positions = new InMemoryPositionLedger();
  const executions = new InMemoryExecutionStore();
  const riskEngine = new RiskEngine({ killSwitch, pnl, positions, unresolvedGate: executions });
  const proposals = new InMemoryProposalStore();
  const idempotency = new IdempotencyService(new MockRedis());
  const bookkeeper =
    over.bookkeeperOverride ?? new InMemoryFillBookkeeper(positions, pnl, executions, proposals);
  const expenses = over.expenses ?? new InMemoryFailedTxExpenseStore(pnl);
  const executor = new TradeExecutor({
    riskEngine,
    killSwitch,
    positions,
    proposals,
    executions,
    idempotency,
    provider: new ScriptedProvider(script),
    pnl,
    bookkeeper,
    failedTxExpenses: expenses,
  });
  return { executor, pnl, positions, executions, proposals, expenses, bookkeeper };
}

// ── B-14: failed-transaction expenses ────────────────────────────────────

describe('B-14 — immutable exact expense accounting for verified failed-transaction fees', () => {
  it('a landed-but-FAILED transaction with fee evidence records the expense — and NO position', async () => {
    const recorded: FailedTxExpenseRecord[] = [];
    const expenses = {
      recorded,
      async recordFailedTxExpense(rec: FailedTxExpenseRecord) {
        recorded.push(rec);
      },
      async listFailedTxExpenses() {
        return recorded;
      },
    };
    const env = mkExecutor(
      async () => ({
        txSignature: 'FailedSig111111111111111111111111111111111111111',
        filledAmountSol: 0,
        filledTokenAmount: 0,
        filledPriceUsd: 0,
        status: 'FAILED',
        error: 'ONCHAIN_FAILED',
        failedFeeLamports: '5000',
        verifiedFailedAtMs: Date.UTC(2026, 11, 15, 23, 0, 0),
      }),
      { expenses: expenses as unknown as InMemoryFailedTxExpenseStore },
    );
    const prop = proposal('b14a');
    await env.proposals.save(prop);
    const r = await env.executor.execute(prop);
    expect(r.kind).toBe('FAILED');

    // The exact expense is recorded immutably (verified day, not wall clock).
    expect(recorded).toHaveLength(1);
    expect(recorded[0].feeLamports).toBe('5000');
    expect(recorded[0].txSignature).toBe('FailedSig111111111111111111111111111111111111111');
    expect(recorded[0].accountingDate).toBe('2026-12-15');

    // NO position was ever created for the failed trade.
    expect(await env.positions.getExact(MINT)).toBeNull();
    // The proposal FAILED — never CONFIRMED/EXECUTED.
    const p = await env.proposals.getById('p_b14a');
    expect(p!.status).toBe('FAILED');
  });

  it('a pre-submit FAILED outcome (never broadcast, no fee evidence) records NOTHING', async () => {
    const env = mkExecutor(async () => ({
      txSignature: '',
      filledAmountSol: 0,
      filledTokenAmount: 0,
      filledPriceUsd: 0,
      status: 'FAILED',
      error: 'SEND_REJECTED_BY_RPC',
    }));
    const prop = proposal('b14b');
    await env.proposals.save(prop);
    const r = await env.executor.execute(prop);
    expect(r.kind).toBe('FAILED');
    const list = await env.expenses.listFailedTxExpenses(10);
    expect(list).toHaveLength(0);
    expect(await env.positions.getExact(MINT)).toBeNull();
  });

  it('the in-memory expense store is IDEMPOTENT by signature and mirrors the day aggregate', async () => {
    const pnl = new InMemoryPnlStore();
    const store = new InMemoryFailedTxExpenseStore(pnl);
    const rec: FailedTxExpenseRecord = {
      executionId: 'e1',
      proposalId: 'p1',
      tradeRequestId: 'tr1',
      txSignature: 'sigX',
      feeLamports: '7000',
      verifiedAtMs: Date.now(),
      accountingDate: '2026-12-16',
    };
    await store.recordFailedTxExpense(rec);
    await store.recordFailedTxExpense({ ...rec }); // duplicate observation
    const list = await store.listFailedTxExpenses(10);
    expect(list).toHaveLength(1);
    const day = await pnl.getExact('2026-12-16');
    expect(day.failedTxFeesLamports).toBe(7_000n); // never double-counted
    expect(day.provenance).toBe('RECORDED');
  });
});

// ── B-15: CONFIRMED (network) vs EXECUTED (financial completion) ─────────

describe('B-15 — final accounting status is atomic with the financial mutation', () => {
  it('a successful CONFIRMED+booking ends with the proposal EXECUTED and the position booked', async () => {
    const env = mkExecutor(async () => confirmedOutcome('SigOK15'));
    const prop = proposal('b15a');
    await env.proposals.save(prop);
    const r = await env.executor.execute(prop);
    expect(r.kind).toBe('CONFIRMED');
    const p = await env.proposals.getById('p_b15a');
    expect(p!.status).toBe('EXECUTED');
    const pos = await env.positions.getExact(MINT);
    expect(pos!.quantityRaw).toBe('100000000');
  });

  it('an exception BETWEEN confirmation and booking leaves the proposal CONFIRMED — never EXECUTED', async () => {
    // The bookkeeper throws (simulating a crash/exception after network
    // confirmation): the proposal must NOT be EXECUTED.
    const env = mkExecutor(async () => confirmedOutcome('SigCrash15'), {
      bookkeeperOverride: {
        applyConfirmedFill: async () => {
          throw new Error('DB_CONNECTION_LOST_MID_BOOKING');
        },
      } as unknown as InMemoryFillBookkeeper,
    });
    const prop = proposal('b15b');
    await env.proposals.save(prop);
    const r = await env.executor.execute(prop);
    expect(r.kind).toBe('CONFIRMED'); // network state
    const p = await env.proposals.getById('p_b15b');
    expect(p!.status).toBe('CONFIRMED'); // NOT EXECUTED
    const pos = await env.positions.getExact(MINT);
    expect(pos).toBeNull(); // no money moved
    // The execution row stays in the repair queue (CONFIRMED, unbooked).
    const pending = await env.executions.listPendingBookings(10);
    expect(pending).toHaveLength(1);
  });

  it('the in-memory bookkeeper refuses a non-bookable proposal state before mutating (fail closed, repair queue)', async () => {
    const env = mkExecutor(async () => confirmedOutcome('SigState15'));
    const prop = proposal('b15c');
    await env.proposals.save(prop);
    // Force the proposal to FAILED after approval but before booking could
    // promote it — the bookkeeper's stage-2.5 check must refuse BEFORE any
    // financial mutation. The executor's contract: the booking failure is
    // contained (repair queue), the money never moves.
    const realApply = env.bookkeeper.applyConfirmedFill.bind(env.bookkeeper);
    jest
      .spyOn(env.bookkeeper, 'applyConfirmedFill')
      .mockImplementationOnce(async (input, options) => {
        await env.proposals.updateStatus(input.proposalId, 'FAILED');
        return realApply(input, options);
      });
    const r = await env.executor.execute(prop);
    expect(r.kind).toBe('CONFIRMED'); // network confirmation only
    const pos = await env.positions.getExact(MINT);
    expect(pos).toBeNull(); // NOTHING mutated — the refusal preceded money
    const pending = await env.executions.listPendingBookings(10);
    expect(pending).toHaveLength(1); // CONFIRMED-but-unbooked → repair queue
  });
});
