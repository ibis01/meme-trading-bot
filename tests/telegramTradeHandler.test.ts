import { TelegramTradeHandler } from '../src/telegram/tradeHandlers';
import { ProposalOrchestrator } from '../src/orchestrator/orchestrator';
import { TradeExecutor } from '../src/execution/executor';
import { InMemoryFillBookkeeper } from '../src/execution/fillBookkeeper';

import { RiskEngine } from '../src/risk/engine';
import { MockSecurityProvider } from '../src/security';
import { IdempotencyService, RedisLike } from '../src/infra/idempotency';
import { InMemoryExecutionStore } from '../src/state/executions';
import { InMemoryProposalStore } from '../src/state/proposals';
import { InMemorySignalStore } from '../src/state/signals';
import { InMemoryKillSwitch } from '../src/state/killSwitch';
import { InMemoryPnlStore } from '../src/state/dailyPnl';
import { InMemoryPositionLedger } from '../src/state/positions/inMemoryLedger';
import {
  PaperExecutionProvider,
  StaticPriceOracle,
} from '../src/execution/paper';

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

const MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';

function build() {
  const killSwitch = new InMemoryKillSwitch();
  const pnl = new InMemoryPnlStore();
  const positions = new InMemoryPositionLedger();
  const sharedExecutions = new InMemoryExecutionStore();
  const riskEngine = new RiskEngine({ killSwitch, pnl, positions, unresolvedGate: sharedExecutions });
  // MB-00B: the orchestrator and the executor's canonical bookkeeper MUST
  // share ONE persisted proposal/execution store — identity binding reads it.
  const sharedProposals = new InMemoryProposalStore();
  const orchestrator = new ProposalOrchestrator({
    riskEngine,
    security: new MockSecurityProvider(),
    idempotency: new IdempotencyService(new MockRedis()),
    proposals: sharedProposals,
    signals: new InMemorySignalStore(),
  });
  const handlerIdempotency = new IdempotencyService(new MockRedis());
  const bookkeeper = new InMemoryFillBookkeeper(positions, pnl, sharedExecutions, sharedProposals);
  const executor = new TradeExecutor({
    riskEngine,
    killSwitch,
    positions,
    proposals: sharedProposals,
    executions: sharedExecutions,
    idempotency: handlerIdempotency,
    provider: new PaperExecutionProvider(
      new StaticPriceOracle({ [MINT]: 0.01 }),
    ),
    pnl,
    bookkeeper,
  });
  const handler = new TelegramTradeHandler({
    orchestrator,
    executor,
    positions,
  });
  return { handler, killSwitch, positions };
}

describe('TelegramTradeHandler (P1-12)', () => {
  it('BUY executes through the full pipeline', async () => {
    const { handler, positions } = build();
    const r = await handler.handle({
      userId: 1,
      kind: 'BUY',
      tokenMint: MINT,
      amountSol: 0.05,
    });
    expect(r.ok).toBe(true);
    expect(await positions.getOpenCount()).toBe(1);
  });

  it('rejects a non-positive amount before building a Signal', async () => {
    const { handler } = build();
    const r = await handler.handle({
      userId: 1,
      kind: 'BUY',
      tokenMint: MINT,
      amountSol: 0,
    });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/positive/i);
  });

  it('rejects an invalid mint', async () => {
    const { handler } = build();
    const r = await handler.handle({
      userId: 1,
      kind: 'BUY',
      tokenMint: 'not-a-mint',
      amountSol: 0.05,
    });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/invalid token/i);
  });

  it('is blocked by the kill switch (Rule 14)', async () => {
    const { handler, killSwitch, positions } = build();
    await killSwitch.activate('EMERGENCY', '1');
    const r = await handler.handle({
      userId: 1,
      kind: 'BUY',
      tokenMint: MINT,
      amountSol: 0.05,
    });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/KILL_SWITCH/);
    expect(await positions.getOpenCount()).toBe(0);
  });

  it('is rejected by the Risk Engine when position exceeds max', async () => {
    const { handler, positions } = build();
    const r = await handler.handle({
      userId: 1,
      kind: 'BUY',
      tokenMint: MINT,
      amountSol: 999,
    });
    expect(r.ok).toBe(false);
    expect(await positions.getOpenCount()).toBe(0);
  });

  it('SELL closes a previously-opened BUY position', async () => {
    const { handler, positions } = build();
    await handler.handle({
      userId: 1,
      kind: 'BUY',
      tokenMint: MINT,
      amountSol: 0.05,
    });
    expect(await positions.getOpenCount()).toBe(1);
    const r = await handler.handle({
      userId: 1,
      kind: 'SELL',
      tokenMint: MINT,
    });
    expect(r.ok).toBe(true);
    expect(await positions.getOpenCount()).toBe(0);
  });

  it('closeAll sells every open position', async () => {
    const { handler, positions } = build();
    const MINT2 = 'So11111111111111111111111111111111111111112';
    await handler.handle({
      userId: 1,
      kind: 'BUY',
      tokenMint: MINT,
      amountSol: 0.05,
    });
    await handler.handle({
      userId: 1,
      kind: 'BUY',
      tokenMint: MINT2,
      amountSol: 0.05,
    });
    expect(await positions.getOpenCount()).toBe(2);

    const r = await handler.closeAll(1);
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/2 closed, 0 failed/);
    expect(await positions.getOpenCount()).toBe(0);
  });

  it('closeAll on empty portfolio is a no-op', async () => {
    const { handler } = build();
    const r = await handler.closeAll(1);
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/No open positions/);
  });
});
// --- Audit fixes C2 / M7: partial sells + kill-switch side-awareness ---

describe('TelegramTradeHandler — partial sells + KS side-awareness', () => {
  it('a 50% SELL closes half the position and leaves the rest open', async () => {
    const { handler, positions } = build();
    await handler.handle({
      userId: 1,
      kind: 'BUY',
      tokenMint: MINT,
      amountSol: 0.05,
    });
    const before = await positions.get(MINT);
    const r = await handler.handle({
      userId: 1,
      kind: 'SELL',
      tokenMint: MINT,
      sellPercentBps: 5_000,
    });
    expect(r.ok).toBe(true);
    const after = await positions.get(MINT);
    expect(after!.quantity).toBeCloseTo(before!.quantity / 2, 6);
    expect(await positions.getOpenCount()).toBe(1);
  });

  it('a SELL still executes while the kill switch is active (exits are risk-reducing)', async () => {
    const { handler, killSwitch, positions } = build();
    await handler.handle({
      userId: 1,
      kind: 'BUY',
      tokenMint: MINT,
      amountSol: 0.05,
    });
    expect(await positions.getOpenCount()).toBe(1);
    await killSwitch.activate('EMERGENCY', 'operator');
    const r = await handler.handle({
      userId: 1,
      kind: 'SELL',
      tokenMint: MINT,
    });
    expect(r.ok).toBe(true);
    expect(await positions.getOpenCount()).toBe(0);
  });

  it('closeAll still flattens while the kill switch is active', async () => {
    const { handler, killSwitch, positions } = build();
    await handler.handle({
      userId: 1,
      kind: 'BUY',
      tokenMint: MINT,
      amountSol: 0.05,
    });
    await killSwitch.activate('EMERGENCY', 'operator');
    const r = await handler.closeAll(1);
    expect(r.ok).toBe(true);
    expect(await positions.getOpenCount()).toBe(0);
  });

  it('realized PnL flows through the pipeline: ledger preserves quantity semantics', async () => {
    const { handler, positions } = build();
    await handler.handle({
      userId: 1,
      kind: 'BUY',
      tokenMint: MINT,
      amountSol: 0.05,
    });
    const p = await positions.get(MINT);
    expect(p!.quantity).toBeGreaterThan(0); // token units, not 0.05 SOL notional
    expect(p!.avgCostSol).toBeGreaterThan(0);
  });
});
