import { TradeExecutor } from '../src/execution/executor';
import { InMemoryFillBookkeeper } from '../src/execution/fillBookkeeper';

import {
  PaperExecutionProvider,
  StaticPriceOracle,
} from '../src/execution/paper';
import { RiskEngine } from '../src/risk/engine';
import { IdempotencyService, RedisLike } from '../src/infra/idempotency';
import { InMemoryExecutionStore } from '../src/state/executions';
import { InMemoryProposalStore, StoredProposal } from '../src/state/proposals';
import { InMemoryKillSwitch } from '../src/state/killSwitch';
import { InMemoryPnlStore } from '../src/state/dailyPnl';
import { InMemoryPositionLedger } from '../src/state/positions/inMemoryLedger';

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

const safeProposal = (o: Partial<StoredProposal> = {}): StoredProposal => ({
  id: 'prop_1',
  tradeRequestId: 'sig:sig_1',
  signalId: 'sig_1',
  status: 'APPROVED',
  createdAt: Date.now(),
  decision: { allowed: true },
  proposal: {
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
  },
  ...o,
});

function mkExecutor() {
  const killSwitch = new InMemoryKillSwitch();
  const pnl = new InMemoryPnlStore();
  const positions = new InMemoryPositionLedger();
  const executions = new InMemoryExecutionStore();
  const riskEngine = new RiskEngine({ killSwitch, pnl, positions, unresolvedGate: executions });
  const proposals = new InMemoryProposalStore();
  const idempotency = new IdempotencyService(new MockRedis());
  const provider = new PaperExecutionProvider(
    new StaticPriceOracle({ mint: 0.01 }),
  );
  // MB-00B: the confirm path books through the canonical bookkeeper.
  const bookkeeper = new InMemoryFillBookkeeper(positions, pnl, executions, proposals);
  const executor = new TradeExecutor({
    riskEngine,
    killSwitch,
    positions,
    proposals,
    executions,
    idempotency,
    provider,
    pnl,
    bookkeeper,
  });
  // MB-00B: identity binding requires the proposal to be PERSISTED before
  // the fill books — save first, exactly as the orchestrator does.
  const execute = async (p: StoredProposal) => {
    await proposals.save(p);
    return executor.execute(p);
  };
  return { executor, execute, proposals, executions, killSwitch, positions };
}

describe('TradeExecutor (Rules 11, 14, 24, 25, 34)', () => {
  it('CONFIRMS an approved proposal and increments positions', async () => {
    const { executor: _executor, execute, positions } = mkExecutor();
    const r = await execute(safeProposal());
    expect(r.kind).toBe('CONFIRMED');
    expect(await positions.getOpenCount()).toBe(1);
  });

  it('REJECTS a non-approved proposal', async () => {
    const { executor: _executor, execute } = mkExecutor();
    const r = await execute(safeProposal({ status: 'REJECTED' }));
    expect(r.kind).toBe('REJECTED');
  });

  it('REJECTS when kill switch activates between approval and execution', async () => {
    const { executor: _executor, execute, killSwitch, positions } = mkExecutor();
    await killSwitch.activate('EMERGENCY', '1');
    const r = await execute(safeProposal());
    expect(r.kind).toBe('REJECTED');
    expect(r.kind === 'REJECTED' && r.reason).toBe('KILL_SWITCH_ACTIVE');
    expect(await positions.getOpenCount()).toBe(0);
  });

  it('REJECTS stale quote on risk re-evaluation', async () => {
    const { executor: _executor, execute } = mkExecutor();
    const stale = safeProposal();
    stale.proposal = { ...stale.proposal, quoteFetchedAt: Date.now() - 60_000 };
    const r = await execute(stale);
    expect(r.kind).toBe('REJECTED');
    expect(r.kind === 'REJECTED' && r.reason).toBe('STALE_QUOTE');
  });

  it('second execute with same tradeRequestId returns the persisted outcome', async () => {
    const { executor: _executor, execute } = mkExecutor();
    const first = await execute(safeProposal());
    const second = await execute(safeProposal());
    expect(first.kind).toBe('CONFIRMED');
    // P1-6: rather than a synthetic DUPLICATE wrapper, the executor replays
    // the persisted outcome so the caller learns the true state.
    expect(second.kind).toBe('CONFIRMED');
    expect(second.kind === 'CONFIRMED' && second.execution.id).toBe(
      first.kind === 'CONFIRMED' ? first.execution.id : '',
    );
  });

  it('does not increment positions twice for duplicate attempts', async () => {
    const { executor: _executor, execute, positions } = mkExecutor();
    await execute(safeProposal());
    await execute(safeProposal());
    expect(await positions.getOpenCount()).toBe(1);
  });

  it('DECREMENTS positions on SELL', async () => {
    const { executor: _executor, execute, positions } = mkExecutor();
    // Open one position through the executor (ledger + paper wallet stay
    // consistent), and one directly through the ledger.
    await execute(safeProposal());
    await positions.open({
      tokenMint: 'mintB',
      tradeRequestId: 'tr_b',
      quantity: 0.05,
      priceSol: 1,
      signature: 'sig_b',
    });
    expect(await positions.getOpenCount()).toBe(2);
    const sell = safeProposal({
      id: 'prop_sell',
      tradeRequestId: 'sig:sell_1',
      signalId: 'sig_sell',
      // MB-00A: SELL carries only the sell fraction — no SOL amount.
      proposal: {
        ...safeProposal().proposal,
        side: 'SELL',
        tokenMint: 'mint',
        amountSol: undefined,
        sellPercentBps: 10_000,
      },
    });
    const r = await execute(sell);
    expect(r.kind).toBe('CONFIRMED');
    expect(await positions.getOpenCount()).toBe(1);
  });
});
