import { evaluateRisk } from '../src/risk/evaluate';
import { validateTradeSizing } from '../src/risk/sizing';
import { RiskSnapshot, TradeProposal } from '../src/risk/types';
import { TokenSecurityEvidence } from '../src/security';
import type { Signal } from '../src/strategy/types';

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

const safeSecurity: TokenSecurityEvidence = {
  tokenMint: 'So11111111111111111111111111111111111111112',
  mintAuthorityDisabled: true,
  freezeAuthorityDisabled: true,
  top10HolderPercent: 20,
  devWalletPercent: 2,
  liquidityUsd: 100_000,
  sellabilityConfirmed: true,
  fetchedAt: Date.now(),
  source: 'mock',
};

const proposal = (o: Partial<TradeProposal> = {}): TradeProposal => ({
  tokenMint: safeSecurity.tokenMint,
  side: 'BUY',
  amountSol: 0.05,
  expectedSlippageBps: 100,
  expectedPriceImpactBps: 150,
  quoteFetchedAt: Date.now(),
  security: { ...safeSecurity },
  ...o,
});

const snapshot = (o: Partial<RiskSnapshot> = {}): RiskSnapshot => ({
  killSwitchActive: false,
  dailyPnLSol: -0.1,
  // MB-00B: exact lamport view is the authoritative gate input.
  dailyNetRealizedLamports: '-100000000',
  // MB-00B-R1 (B-09): authoritative unresolved-accounting count (no open
  // accounting in these fixtures).
  unresolvedAccountingCount: 0,
  // MB-00B-R2 (B-11/B-08-R): completeness and timing gates — verified-clean
  // in these fixtures; fail-closed behavior is exercised in riskEngine.test.ts.
  dayAccountingStatus: { state: 'VERIFIED_ZERO' as const, provenance: 'NO_RECORD' as const },
  uncertainTimingCount: 0,
  unresolvedAttemptCount: 0,
  currentOpenPositions: 1,
  now: Date.now(),
  ...o,
});

describe('validateTradeSizing — side-discriminated contract (MB-00A audit C4)', () => {
  it('accepts a valid BUY sizing (positive SOL, no sell fraction)', () => {
    expect(validateTradeSizing({ side: 'BUY', amountSol: 0.05 })).toBeNull();
  });

  it('accepts a valid SELL sizing (no SOL, integer bps in [1,10000])', () => {
    expect(validateTradeSizing({ side: 'SELL', sellPercentBps: 10_000 })).toBeNull();
    expect(validateTradeSizing({ side: 'SELL', sellPercentBps: 1 })).toBeNull();
  });

  it('rejects BUY without / zero / negative / non-finite SOL amount', () => {
    expect(validateTradeSizing({ side: 'BUY' })).toBe('INVALID_AMOUNT_SOL');
    expect(validateTradeSizing({ side: 'BUY', amountSol: 0 })).toBe('INVALID_AMOUNT_SOL');
    expect(validateTradeSizing({ side: 'BUY', amountSol: -0.01 })).toBe('INVALID_AMOUNT_SOL');
    expect(validateTradeSizing({ side: 'BUY', amountSol: Number.NaN })).toBe('INVALID_AMOUNT_SOL');
    expect(validateTradeSizing({ side: 'BUY', amountSol: Number.POSITIVE_INFINITY })).toBe(
      'INVALID_AMOUNT_SOL',
    );
  });

  it('rejects SELL with a SOL amount (SELL is sized by fraction only)', () => {
    expect(validateTradeSizing({ side: 'SELL', amountSol: 0 })).toBe('CONTRADICTORY_SIZING');
    expect(validateTradeSizing({ side: 'SELL', amountSol: 0.05, sellPercentBps: 10_000 })).toBe(
      'CONTRADICTORY_SIZING',
    );
  });

  it('rejects SELL without / with out-of-range or non-integer bps', () => {
    expect(validateTradeSizing({ side: 'SELL' })).toBe('INVALID_SELL_PERCENT_BPS');
    expect(validateTradeSizing({ side: 'SELL', sellPercentBps: 0 })).toBe('INVALID_SELL_PERCENT_BPS');
    expect(validateTradeSizing({ side: 'SELL', sellPercentBps: 10_001 })).toBe('INVALID_SELL_PERCENT_BPS');
    expect(validateTradeSizing({ side: 'SELL', sellPercentBps: -5 })).toBe('INVALID_SELL_PERCENT_BPS');
    expect(validateTradeSizing({ side: 'SELL', sellPercentBps: 1500.5 })).toBe('INVALID_SELL_PERCENT_BPS');
  });

  it('rejects a BUY carrying a sell fraction (contradictory sizing)', () => {
    expect(validateTradeSizing({ side: 'BUY', amountSol: 0.05, sellPercentBps: 10_000 })).toBe(
      'CONTRADICTORY_SIZING',
    );
  });
});

describe('evaluateRisk admission of the sizing contract (Rule 6 — final authority)', () => {
  it('admits a contract-valid BUY', () => {
    expect(evaluateRisk(proposal(), snapshot()).allowed).toBe(true);
  });

  it('admits a contract-valid SELL (full close)', () => {
    const r = evaluateRisk(
      proposal({ side: 'SELL', amountSol: undefined, sellPercentBps: 10_000 }),
      snapshot(),
    );
    expect(r.allowed).toBe(true);
  });

  it('rejects a zero-SOL BUY at admission (INVALID_AMOUNT_SOL)', () => {
    expect(evaluateRisk(proposal({ amountSol: 0 }), snapshot()).reason).toBe('INVALID_AMOUNT_SOL');
    expect(evaluateRisk(proposal({ amountSol: undefined }), snapshot()).reason).toBe(
      'INVALID_AMOUNT_SOL',
    );
  });

  it('rejects a SELL carrying an SOL amount (CONTRADICTORY_SIZING)', () => {
    expect(
      evaluateRisk(proposal({ side: 'SELL', amountSol: 0.05, sellPercentBps: 10_000 }), snapshot())
        .reason,
    ).toBe('CONTRADICTORY_SIZING');
    expect(evaluateRisk(proposal({ side: 'SELL', amountSol: 0 }), snapshot()).reason).toBe(
      'CONTRADICTORY_SIZING',
    );
  });

  it('rejects a SELL without a fraction or with malformed bps', () => {
    expect(evaluateRisk(proposal({ side: 'SELL', amountSol: undefined }), snapshot()).reason).toBe(
      'INVALID_SELL_PERCENT_BPS',
    );
    expect(
      evaluateRisk(
        proposal({ side: 'SELL', amountSol: undefined, sellPercentBps: 10_001 }),
        snapshot(),
      ).reason,
    ).toBe('INVALID_SELL_PERCENT_BPS');
  });

  it('rejects a BUY carrying a sell fraction (CONTRADICTORY_SIZING)', () => {
    expect(
      evaluateRisk(proposal({ sellPercentBps: 10_000 }), snapshot()).reason,
    ).toBe('CONTRADICTORY_SIZING');
  });
});

describe('Orchestrator admission of the sizing contract (MB-00A §4)', () => {
  let orchestratorMod: typeof import('../src/orchestrator/orchestrator');
  let engineMod: typeof import('../src/risk/engine');
  let securityMod: typeof import('../src/security');
  let idemMod: typeof import('../src/infra/idempotency');
  let proposalsMod: typeof import('../src/state/proposals');
  let signalsMod: typeof import('../src/state/signals');
  let killSwitchMod: typeof import('../src/state/killSwitch');
  let pnlMod: typeof import('../src/state/dailyPnl');
  let positionsMod: typeof import('../src/state/positions/countStore');

  beforeAll(async () => {
    orchestratorMod = await import('../src/orchestrator/orchestrator');
    engineMod = await import('../src/risk/engine');
    securityMod = await import('../src/security');
    idemMod = await import('../src/infra/idempotency');
    proposalsMod = await import('../src/state/proposals');
    signalsMod = await import('../src/state/signals');
    killSwitchMod = await import('../src/state/killSwitch');
    pnlMod = await import('../src/state/dailyPnl');
    positionsMod = await import('../src/state/positions/countStore');
  });

  class MockRedis {
    private store = new Map<string, { v: string; exp: number }>();
    async set(key: string, value: string, _m: 'PX', ttl: number, _f: 'NX') {
      const now = Date.now();
      const cur = this.store.get(key);
      if (cur && cur.exp > now) return null;
      this.store.set(key, { v: value, exp: now + ttl });
      return 'OK' as const;
    }
    async del(key: string) { return this.store.delete(key) ? 1 : 0; }
  }

  const mkSignal = (overrides: Partial<import('../src/strategy/types').Signal> = {}) => ({
    id: 'sig_1',
    tokenMint: 'mint',
    strategy: 'TELEGRAM_MANUAL',
    strategyVersion: '1.0.0',
    createdAt: Date.now(),
    side: 'BUY' as const,
    score: 0,
    proposedAmountSol: 0.05,
    proposedSlippageBps: 100,
    proposedPriceImpactBps: 150,
    evidence: { indicators: {}, entryReason: 'test signal' },
    ...overrides,
  });

  function mkOrch() {
    const killSwitch = new killSwitchMod.InMemoryKillSwitch();
    const riskEngine = new engineMod.RiskEngine({
      killSwitch,
      pnl: new pnlMod.InMemoryPnlStore(),
      positions: new positionsMod.InMemoryPositionStore(),
      // MB-00B-R1 (B-09): the risk engine requires the persistent
      // unresolved-accounting gate; this fixture has no open accounting.
      unresolvedGate: { countUnresolvedAccounting: async () => 0, countUncertainTiming: async () => 0 },
      attemptGate: { countUnresolvedAttempts: async () => 0 },
    });
    const proposals = new proposalsMod.InMemoryProposalStore();
    const signals = new signalsMod.InMemorySignalStore();
    const rejections: Array<{ tradeRequestId: string; reasonCode: string }> = [];
    const orch = new orchestratorMod.ProposalOrchestrator({
      riskEngine,
      security: new securityMod.MockSecurityProvider(),
      idempotency: new idemMod.IdempotencyService(new MockRedis() as never),
      proposals,
      signals,
      rejectionStore: {
        saveRejection: async (input) => {
          rejections.push({ tradeRequestId: input.tradeRequestId, reasonCode: input.reasonCode });
        },
      },
    });
    return { orch, proposals, rejections };
  }

  it('rejects a SELL signal carrying a fabricated zero SOL amount — nothing persisted', async () => {
    const { orch, proposals, rejections } = mkOrch();
    const r = await orch.process(mkSignal({ id: 'sig_sell0', side: 'SELL', proposedAmountSol: 0 }));
    expect(r.kind).toBe('REJECTED');
    expect(r.kind === 'REJECTED' && r.stored.decision.reason).toBe('CONTRADICTORY_SIZING');
    // The contract-violating proposal row is NOT persisted (Rule 20 evidence
    // lives in the rejection audit record instead).
    expect(await proposals.getByRequestId('sig:sig_sell0')).toBeNull();
    expect(rejections).toContainEqual({
      tradeRequestId: 'sig:sig_sell0',
      reasonCode: 'CONTRADICTORY_SIZING',
    });
  });

  it('rejects a SELL signal without a sell fraction (INVALID_SELL_PERCENT_BPS)', async () => {
    const { orch } = mkOrch();
    const r = await orch.process(
      mkSignal({ id: 'sig_sellnofrac', side: 'SELL', proposedAmountSol: undefined }),
    );
    expect(r.kind).toBe('REJECTED');
    expect(r.kind === 'REJECTED' && r.stored.decision.reason).toBe('INVALID_SELL_PERCENT_BPS');
  });

  it('persists a contract-valid SELL (sellPercentBps only) through the full pipeline', async () => {
    const { orch, proposals } = mkOrch();
    const r = await orch.process(
      mkSignal({
        id: 'sig_sell_ok',
        side: 'SELL',
        proposedAmountSol: undefined,
        sellPercentBps: 5_000,
      }),
    );
    expect(r.kind).toBe('APPROVED');
    const stored = await proposals.getByRequestId('sig:sig_sell_ok');
    expect(stored).not.toBeNull();
    expect(stored!.proposal.side).toBe('SELL');
    expect(stored!.proposal.amountSol).toBeUndefined();
    expect(stored!.proposal.sellPercentBps).toBe(5_000);
  });

  it('persists a contract-valid BUY through the full pipeline', async () => {
    const { orch, proposals } = mkOrch();
    const r = await orch.process(mkSignal({ id: 'sig_buy_ok' }));
    expect(r.kind).toBe('APPROVED');
    const stored = await proposals.getByRequestId('sig:sig_buy_ok');
    expect(stored).not.toBeNull();
    expect(stored!.proposal.side).toBe('BUY');
    expect(stored!.proposal.amountSol).toBeCloseTo(0.05, 12);
    expect(stored!.proposal.sellPercentBps).toBeUndefined();
  });

  it('signal type check: strategy signals keep the optional BUY sizing field', () => {
    const sig = mkSignal();
    const typed: Signal = sig;
    expect(typed.proposedAmountSol).toBeCloseTo(0.05, 12);
  });
});
