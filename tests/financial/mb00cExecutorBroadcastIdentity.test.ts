/**
 * MB-00C — the executor's durable pre-broadcast identity (adversarial).
 *
 * Proves the identity chain end-to-end on the in-memory backend:
 * the attempt row EXISTS in PREPARED before the provider is entered,
 * survives crashes and lost responses, preserves returned signatures even
 * when later provider steps throw, never lets a second economically
 * equivalent attempt be created while one may have landed, and feeds the
 * fail-closed risk gate. Deterministic: stub providers, no sleeps.
 */
import { config as originalConfig } from '../../src/config';
import { TradeExecutor } from '../../src/execution/executor';
import { InMemoryFillBookkeeper } from '../../src/execution/fillBookkeeper';
import { ExecutionProvider, ExecutionOutcome, ExecutionRequest } from '../../src/execution/types';
import { RiskEngine } from '../../src/risk/engine';
import { IdempotencyService, RedisLike } from '../../src/infra/idempotency';
import { InMemoryExecutionStore, InMemoryFailedTxExpenseStore } from '../../src/state/executions';
import { InMemoryProposalStore, StoredProposal } from '../../src/state/proposals';
import { InMemoryKillSwitch } from '../../src/state/killSwitch';
import { InMemoryPnlStore } from '../../src/state/dailyPnl';
import { InMemoryPositionLedger } from '../../src/state/positions/inMemoryLedger';
import { InMemoryTransactionAttemptStore, PostgresTransactionAttemptStore } from '../../src/state/txAttempts';
import type { Pool } from 'pg';
import { attemptRecoveryDiagnostics } from '../../src/execution/attemptRecovery';
import { Reconciler, ReconciliationResult } from '../../src/execution/reconciliation';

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
  async del(key: string) { return this.store.delete(key) ? 1 : 0; }

  async exists(key: string) {
    // MB-00C-R1 (C-05 item 4): the non-mutating active-execution probe.
    const cur = this.store.get(key);
    return cur && cur.exp > Date.now() ? 1 : 0;
  }
}

const BUY_EVIDENCE = {
  considerationLamports: '100000000',
  feeLamports: '5000',
  rentLamports: '0',
  walletDeltaLamports: '-100005000',
  otherAttributedNetFlowLamports: '0',
  tokenQuantityRaw: '100000000',
  tokenDeltaRaw: '100000000',
  tokenDecimals: 6,
};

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

type ProviderBehavior = {
  onCall?: (req: ExecutionRequest, attempts: InMemoryTransactionAttemptStore) => void | Promise<void>;
  outcome?: ExecutionOutcome;
  throwAfterSignature?: string;
  throwBeforeOutcome?: boolean;
};

function stubProvider(behavior: ProviderBehavior, attempts: InMemoryTransactionAttemptStore): ExecutionProvider {
  return {
    name: 'stub-live',
    assertEnabled: () => undefined,
    publicIdentity: () => 'StubWalletPubkey1111111111111111111111111',
    async execute(req: ExecutionRequest): Promise<ExecutionOutcome> {
      if (behavior.onCall) await behavior.onCall(req, attempts);
      if (behavior.throwAfterSignature) {
        // Preserve the returned signature on the attempt BEFORE throwing —
        // exactly what the live provider does.
        const attempt = await attempts.getByRequestId(req.tradeRequestId);
        await attempts.recordProgression(attempt!.id, 'SIGNATURE_RETURNED', { signature: behavior.throwAfterSignature }, Date.now());
        throw new Error('CRASH_AFTER_SIGNATURE');
      }
      if (behavior.throwBeforeOutcome) throw new Error('BROADCAST_VANISHED');
      return behavior.outcome ?? {
        txSignature: '',
        filledAmountSol: 0,
        filledTokenAmount: 0,
        filledPriceUsd: 0,
        status: 'FAILED',
        error: 'NO_OUTCOME_CONFIGURED',
      };
    },
  };
}

function mkExecutor(
  makeProvider: (attempts: InMemoryTransactionAttemptStore) => ExecutionProvider,
  o: { failedTxExpenses?: InMemoryFailedTxExpenseStore } = {},
) {
  const killSwitch = new InMemoryKillSwitch();
  const pnl = new InMemoryPnlStore();
  const positions = new InMemoryPositionLedger();
  const executions = new InMemoryExecutionStore();
  const attempts = new InMemoryTransactionAttemptStore(executions);
  const riskEngine = new RiskEngine({
    killSwitch, pnl, positions,
    unresolvedGate: executions,
    attemptGate: attempts,
  });
  const proposals = new InMemoryProposalStore();
  const idempotency = new IdempotencyService(new MockRedis());
  const bookkeeper = new InMemoryFillBookkeeper(positions, pnl, executions, proposals);
  const executor = new TradeExecutor({
    riskEngine, killSwitch, positions, proposals, executions, idempotency,
    provider: makeProvider(attempts), pnl, bookkeeper,
    ...(o.failedTxExpenses ? { failedTxExpenses: o.failedTxExpenses } : {}),
    attempts,
  });
  const execute = async (p: StoredProposal) => {
    await proposals.save(p);
    return executor.execute(p);
  };
  return { executor, execute, proposals, executions, killSwitch, positions, attempts, pnl };
}

const stubReconciler = (result: ReconciliationResult | ((sig: string) => ReconciliationResult)): Reconciler => ({
  name: 'stub',
  async reconcile(execution: { txSignature: string | null }) {
    return typeof result === 'function' ? result(execution.txSignature ?? '') : { ...result };
  },
});

describe('MB-00C executor — the durable identity is persisted BEFORE the broadcast', () => {
  it('the attempt exists in PREPARED at provider entry, and binds terminal CONFIRMED after the outcome', async () => {
    let phaseAtProviderEntry: string | null = null;
    let attemptIdAtEntry: string | null = null;
    const mk = mkExecutor((attempts) => stubProvider({
      onCall: async (req) => {
        const a = await attempts.getByRequestId(req.tradeRequestId);
        phaseAtProviderEntry = a?.phase ?? 'MISSING';
        attemptIdAtEntry = a?.id ?? null;
      },
      outcome: {
        txSignature: 'sig-confirmed-1',
        filledAmountSol: 0.1,
        filledTokenAmount: 100,
        filledPriceUsd: 0,
        status: 'CONFIRMED',
        ...BUY_EVIDENCE,
        verifiedExecutedAtMs: Date.now(),
      },
    }, attempts));
    const r = await mk.execute(safeProposal());
    expect(r.kind).toBe('CONFIRMED');
    // The identity existed BEFORE the provider was entered (pre-broadcast).
    expect(phaseAtProviderEntry).toBe('PREPARED');
    expect(attemptIdAtEntry).toBeTruthy();

    const attempts = await mk.attempts.listByRequestId('sig:sig_1');
    expect(attempts.length).toBe(1);
    const a = attempts[0];
    expect(a.phase).toBe('CONFIRMED');
    expect(a.signature).toBe('sig-confirmed-1');
    expect(a.executionId).toBe((r as { kind: 'CONFIRMED'; execution: { id: string } }).execution.id);
    expect(a.providerName).toBe('stub-live');
    expect(a.tradingMode).toBe('paper');
    expect(a.walletPubkey).toBe('StubWalletPubkey1111111111111111111111111');
    expect(a.idempotencyKey).toBe('exec:sig:sig_1');
    expect(await mk.attempts.countUnresolvedAttempts()).toBe(0);
  });

  it('records NO attempt for pre-submit rejections (kill switch / stale quote) and for shadow trades', async () => {
    const mk = mkExecutor((attempts) => stubProvider({}, attempts));
    await mk.killSwitch.activate('EMERGENCY', '1');
    const r1 = await mk.execute(safeProposal());
    expect(r1.kind).toBe('REJECTED');
    expect((await mk.attempts.listByRequestId('sig:sig_1')).length).toBe(0);

    const stale = safeProposal({ tradeRequestId: 'sig:stale', id: 'prop_2' });
    stale.proposal = { ...stale.proposal, quoteFetchedAt: Date.now() - 60_000 };
    await mk.killSwitch.deactivate('1');
    const r2 = await mk.execute(stale);
    expect(r2.kind).toBe('REJECTED');
    expect((await mk.attempts.listByRequestId('sig:stale')).length).toBe(0);

    // Shadow trades are intercepted before any identity is created.
    const shadow = safeProposal({ tradeRequestId: 'sig:shadow', id: 'prop_3' });
    shadow.proposal = { ...shadow.proposal, isShadow: true };
    const r3 = await mk.executor.execute(shadow);
    expect(r3.kind).toBe('CONFIRMED');
    expect((await mk.attempts.listByRequestId('sig:shadow')).length).toBe(0);
  });
});

describe('MB-00C executor — crash windows and ambiguity', () => {
  it('provider returns a signature then throws: the signature is PRESERVED and the attempt stays an AMBIGUOUS obligation', async () => {
    const mk = mkExecutor((attempts) => stubProvider({ throwAfterSignature: 'sig-lost-then-found' }, attempts));
    const r = await mk.execute(safeProposal());
    expect(r.kind).toBe('UNKNOWN');
    const a = (await mk.attempts.listByRequestId('sig:sig_1'))[0];
    expect(a.phase).toBe('AMBIGUOUS');
    expect(a.signature).toBe('sig-lost-then-found'); // preserved across the crash
    expect(a.outcomeStatus).toBe('UNKNOWN');
    expect(await mk.attempts.countUnresolvedAttempts()).toBe(1);
    // The UNKNOWN execution row (no signature) is visible in the repair path.
    const exec = await mk.executions.getByRequestId('sig:sig_1');
    expect(exec?.status).toBe('UNKNOWN');
  });

  it('provider UNKNOWN (send threw): the attempt is an unresolved obligation, never treated as not-landed', async () => {
    const mk = mkExecutor((attempts) => stubProvider({
      outcome: { txSignature: '', filledAmountSol: 0, filledTokenAmount: 0, filledPriceUsd: 0, status: 'UNKNOWN', error: 'SEND_NETWORK_ERROR:boom' },
    }, attempts));
    const r = await mk.execute(safeProposal());
    expect(r.kind).toBe('UNKNOWN');
    const a = (await mk.attempts.listByRequestId('sig:sig_1'))[0];
    expect(a.phase).toBe('AMBIGUOUS');
    expect(a.signature).toBeNull();
    expect(await mk.attempts.countUnresolvedAttempts()).toBe(1);
  });

  it('provider timeout (SUBMITTED with signature): AMBIGUOUS blocks new exposure until the outcome resolves', async () => {
    const mk = mkExecutor((attempts) => stubProvider({
      outcome: { txSignature: 'sig-inflight', filledAmountSol: 0, filledTokenAmount: 0, filledPriceUsd: 0, status: 'SUBMITTED' },
    }, attempts));
    const r = await mk.execute(safeProposal());
    expect(r.kind).toBe('SUBMITTED');
    const a = (await mk.attempts.listByRequestId('sig:sig_1'))[0];
    expect(a.phase).toBe('AMBIGUOUS');
    expect(a.signature).toBe('sig-inflight');

    // The risk engine (real snapshot through the wired gate) blocks the next
    // BUY. BOTH obligation gates apply — the B-09 accounting gate (the
    // SUBMITTED execution row) fires first, and the MB-00C attempt gate is
    // the second, independent layer (precisely asserted in the recovery
    // suite with isolated stores).
    const engine = new RiskEngine({
      killSwitch: new InMemoryKillSwitch(),
      pnl: mk.pnl,
      positions: mk.positions,
      unresolvedGate: mk.executions,
      attemptGate: mk.attempts,
    });
    const decision = await engine.evaluate(safeProposal().proposal);
    expect(decision.allowed).toBe(false);
    expect(['UNRESOLVED_ACCOUNTING_BLOCKED', 'UNRESOLVED_BROADCAST_ATTEMPT_BLOCKED']).toContain(decision.reason);

    // …and THE reconciliation runner (the real code path) resolves the
    // SUBMITTED execution through the stub reconciler, books it through the
    // canonical bookkeeper (bookingAuthorized) and advances the bound attempt.
    const { ReconciliationRunner } = await import('../../src/execution/reconciliationRunner');
    const { InMemoryFillBookkeeper: BK } = await import('../../src/execution/fillBookkeeper');
    const runner = new ReconciliationRunner(
      mk.executions,
      mk.proposals,
      stubReconciler({
        status: 'CONFIRMED',
        filledAmountSol: 0.1,
        filledTokenAmount: 100,
        filledPriceUsd: 0,
        ...BUY_EVIDENCE,
      } as ReconciliationResult),
      new BK(mk.positions, mk.pnl, mk.executions, mk.proposals),
      { bookingAuthorized: true, attempts: mk.attempts },
    );
    const rr = await runner.runOnce(50);
    expect(rr.attemptsBound).toBeGreaterThanOrEqual(1);
    expect(rr.resolved).toBe(1);
    expect(rr.booked).toBe(1);
    const resolved = (await mk.attempts.listByRequestId('sig:sig_1'))[0];
    expect(resolved.phase).toBe('CONFIRMED');
    // Both obligation gates are now clear — the next BUY is admitted.
    expect(await mk.attempts.countUnresolvedAttempts()).toBe(0);
    const after = await engine.evaluate(safeProposal().proposal);
    expect(after.allowed).toBe(true);
  });
});

describe('MB-00C executor — definitive outcomes and expense parity', () => {
  it('pre-submit provider FAILED (no signature) is a terminal provably-never-broadcast attempt', async () => {
    const mk = mkExecutor((attempts) => stubProvider({
      outcome: { txSignature: '', filledAmountSol: 0, filledTokenAmount: 0, filledPriceUsd: 0, status: 'FAILED', error: 'SIMULATION_REJECTED:{}' },
    }, attempts));
    const r = await mk.execute(safeProposal());
    expect(r.kind).toBe('FAILED');
    const a = (await mk.attempts.listByRequestId('sig:sig_1'))[0];
    expect(a.phase).toBe('FAILED');
    expect(a.signature).toBeNull();
    expect(await mk.attempts.countUnresolvedAttempts()).toBe(0);
    const diag = await attemptRecoveryDiagnostics({ attempts: mk.attempts });
    expect(diag.mayHaveLanded).toBe(0);
    expect(diag.preBroadcast).toBe(0); // terminal — no release-eligible diagnostics
  });

  it('landed-and-FAILED outcome records the exact expense AND a terminal FAILED attempt', async () => {
    const failedTxExpenses = new InMemoryFailedTxExpenseStore(new InMemoryPnlStore());
    const mk = mkExecutor((attempts) => stubProvider({
      outcome: {
        txSignature: 'sig-landed-failed',
        filledAmountSol: 0,
        filledTokenAmount: 0,
        filledPriceUsd: 0,
        status: 'FAILED',
        error: 'ONCHAIN_FAILED',
        failedFeeLamports: '5000',
        verifiedFailedAtMs: Date.now(),
      },
    }, attempts), { failedTxExpenses });
    const r = await mk.execute(safeProposal());
    expect(r.kind).toBe('FAILED');
    const a = (await mk.attempts.listByRequestId('sig:sig_1'))[0];
    expect(a.phase).toBe('FAILED');
    expect(a.signature).toBe('sig-landed-failed');
    const expenses = await failedTxExpenses.listFailedTxExpenses(10);
    expect(expenses.length).toBe(1);
    expect(expenses[0].feeLamports).toBe('5000');
    expect(expenses[0].txSignature).toBe('sig-landed-failed');
  });
});

describe('MB-00C executor — retries, duplicates and contradictions', () => {
  it('refuses a second attempt while an earlier one may have landed — the durable backstop fires when the risk gate cannot see it', async () => {
    // True crash-restart shape: the attempt exists (AMBIGUOUS, may have
    // landed) but NO execution row was ever persisted. The risk engine here
    // is deliberately MISWIRED (a stub attempt gate returning 0) — exactly
    // the miscomposition the executor's durable Stage-5.5 backstop exists
    // for: it refuses the second attempt even when the snapshot cannot.
    const attempts = new InMemoryTransactionAttemptStore();
    const orphan = await attempts.prepareAttempt({
      proposalId: 'prop_1',
      tradeRequestId: 'sig:sig_1',
      providerName: 'stub-live',
      tradingMode: 'paper',
      idempotencyKey: 'exec:sig:sig_1',
      now: Date.now(),
    });
    await attempts.recordProgression(orphan.id, 'MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }, Date.now());
    // MB-00C-R1 (C-04): the broadcast grant requires the durable local
    // signature evidence — the orphan carries it (as every real attempt does).
    await attempts.recordProgression(orphan.id, 'SIGNED', { signature: 'sig-orphan', recentBlockhash: '11111111111111111111111111111111' }, Date.now());
    await attempts.recordProgression(orphan.id, 'BROADCAST_STARTED', undefined, Date.now());
    const mk = mkExecutor(
      (a) => stubProvider({ throwBeforeOutcome: true }, a),
    );
    // Swap in the orphaned ledger and a miswired risk gate.
    (mk.executor as unknown as { deps: { attempts: InMemoryTransactionAttemptStore } }).deps.attempts = attempts;
    const riskEngine = new RiskEngine({
      killSwitch: mk.killSwitch,
      pnl: mk.pnl,
      positions: mk.positions,
      unresolvedGate: mk.executions,
      attemptGate: { countUnresolvedAttempts: async () => 0 }, // MISWIRED
    });
    (mk.executor as unknown as { deps: { riskEngine: RiskEngine } }).deps.riskEngine = riskEngine;
    const second = await mk.execute(safeProposal());
    expect(second.kind).toBe('REJECTED');
    expect(second.kind === 'REJECTED' && second.reason).toBe('ATTEMPT_IDENTITY_REFUSED');
    expect((await attempts.listByRequestId('sig:sig_1')).length).toBe(1);
    // The refusal released the idempotency lock (safe pre-broadcast rejection).
    const third = await mk.executor.execute(safeProposal());
    expect(third.kind).toBe('REJECTED');
    expect(third.kind === 'REJECTED' && third.reason).toBe('ATTEMPT_IDENTITY_REFUSED');
    expect((await attempts.listByRequestId('sig:sig_1')).length).toBe(1);
  });

  it('a duplicate signature quarantines the attempt — two identities claim one transaction', async () => {
    const mk = mkExecutor((attempts) => stubProvider({
      outcome: {
        txSignature: 'sig-claimed-elsewhere',
        filledAmountSol: 0.1,
        filledTokenAmount: 100,
        filledPriceUsd: 0,
        status: 'CONFIRMED',
        ...BUY_EVIDENCE,
      },
    }, attempts));
    // Another trade request already owns this signature — a TERMINAL FAILED
    // row (its obligation is settled; it does not block the entry gates).
    await mk.executions.save({
      id: 'other-exec-row',
      proposalId: 'prop_OTHER',
      tradeRequestId: 'sig:OTHER',
      txSignature: 'sig-claimed-elsewhere',
      status: 'FAILED',
      error: 'ONCHAIN_FAILED',
      executedAt: Date.now(),
    });
    const r = await mk.execute(safeProposal());
    expect(r.kind).toBe('FAILED');
    expect(r.kind === 'FAILED' && r.reason).toBe('DUPLICATE_TX_SIGNATURE');
    const a = (await mk.attempts.listByRequestId('sig:sig_1'))[0];
    expect(a.phase).toBe('QUARANTINED');
    expect(a.quarantineReason).toBe('SIGNATURE_IDENTITY_CONFLICT');
    expect(await mk.executions.getByRequestId('sig:sig_1')).toBeNull(); // nothing persisted for THIS request
  });

  it('duplicate and out-of-order provider progression callbacks are idempotent no-ops', async () => {
    const mk = mkExecutor((attempts) => stubProvider({
      onCall: async (req, store) => {
        const a = await store.getByRequestId(req.tradeRequestId);
        // Simulate the live provider's callbacks firing twice and out of order.
        await store.recordProgression(a!.id, 'MESSAGE_BUILT', { messageHash: 'aa'.repeat(32) }, Date.now());
        await store.recordProgression(a!.id, 'MESSAGE_BUILT', { messageHash: 'aa'.repeat(32) }, Date.now());
        await store.recordProgression(a!.id, 'SIGNED', undefined, Date.now());
        await store.recordProgression(a!.id, 'MESSAGE_BUILT', undefined, Date.now()); // out of order — no-op
      },
      outcome: {
        txSignature: 'sig-orderly',
        filledAmountSol: 0.1,
        filledTokenAmount: 100,
        filledPriceUsd: 0,
        status: 'CONFIRMED',
        ...BUY_EVIDENCE,
      },
    }, attempts));
    const r = await mk.execute(safeProposal());
    expect(r.kind).toBe('CONFIRMED');
    const a = (await mk.attempts.listByRequestId('sig:sig_1'))[0];
    expect(a.phase).toBe('CONFIRMED');
    expect(a.messageHash).toBe('aa'.repeat(32));
  });
});

describe('MB-00C executor — composition-root and live-provider gates', () => {
  it('the paper composition root wires the attempt ledger and every paper execution carries one', async () => {
    const { buildPaperApp } = await import('../../src/app/bootstrap');
    const app = buildPaperApp({ mint: 0.01 });
    const proposal = safeProposal();
    await app.proposals.save(proposal);
    const r = await app.executor.execute(proposal);
    expect(r.kind).toBe('CONFIRMED');
    const attempts = await app.attempts.listByRequestId('sig:sig_1');
    expect(attempts.length).toBe(1);
    expect(attempts[0].phase).toBe('CONFIRMED');
    expect(attempts[0].executionId).toBeTruthy();
    expect(attempts[0].providerName).toBe('paper');
    expect(attempts[0].walletPubkey).toBe('paper-oracle');
    expect(await app.attempts.countUnresolvedAttempts()).toBe(0);
  });

  it('a live provider REFUSES to broadcast without the attempt ledger (fail-closed gate)', async () => {
    jest.resetModules();
    // The file-level config mock is replaced by a LIVE-mode config for this
    // test — assertEnabled must pass the TRADING_MODE/wallet checks and fail
    // on the missing attempt ledger.
    jest.mock('../../src/config', () => ({
      config: { TRADING_MODE: 'live', WALLET_PRIVATE_KEY: 'mocked-nonempty' },
    }));
    const { Keypair } = await import('@solana/web3.js');
    const wallet = Keypair.generate();
    try {
      const { LiveExecutionProvider, parseWalletKey } = await import('../../src/execution/live');
      const { JupiterClient } = await import('../../src/execution/jupiter');
      const { SolanaRpcClient } = await import('../../src/data/solanaRpc');
      const walletKey = parseWalletKey(JSON.stringify(Array.from(wallet.secretKey)));
      const provider = new LiveExecutionProvider({
        jupiter: new JupiterClient('http://localhost:1'),
        rpc: new SolanaRpcClient('http://localhost:1'),
        wallet: walletKey,
        maxQuoteAgeMs: 5000,
        confirmTimeoutMs: 10,
        confirmPollMs: 10,
        // NO attempts store — the misconfigured composition.
      });
      expect(() => provider.assertEnabled()).toThrow('LIVE_BROADCAST_ATTEMPT_LEDGER_REQUIRED');
      // The public identity is callable and carries no secret material.
      expect(typeof provider.publicIdentity()).toBe('string');
      // MB-00C-R1 (C-05 item 10): a NON-DURABLE ledger is refused too — an
      // in-memory identity would evaporate on restart.
      const providerInMemory = new LiveExecutionProvider({
        jupiter: new JupiterClient('http://localhost:1'),
        rpc: new SolanaRpcClient('http://localhost:1'),
        wallet: walletKey,
        maxQuoteAgeMs: 5000,
        confirmTimeoutMs: 10,
        confirmPollMs: 10,
        attempts: new InMemoryTransactionAttemptStore(),
      });
      expect(() => providerInMemory.assertEnabled()).toThrow('LIVE_BROADCAST_ATTEMPT_LEDGER_NOT_DURABLE');
      // The DURABLE (Postgres) ledger satisfies the gate — the pool is never
      // touched by assertEnabled.
      const providerWired = new LiveExecutionProvider({
        jupiter: new JupiterClient('http://localhost:1'),
        rpc: new SolanaRpcClient('http://localhost:1'),
        wallet: walletKey,
        maxQuoteAgeMs: 5000,
        confirmTimeoutMs: 10,
        confirmPollMs: 10,
        attempts: new PostgresTransactionAttemptStore({ query: async () => ({ rowCount: 0, rows: [] }) } as unknown as Pool),
      });
      expect(() => providerWired.assertEnabled()).not.toThrow();
    } finally {
      jest.resetModules();
      // Restore the file-level paper-mode mock for any subsequent import.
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
    }
  });
});


describe('R2 executor durable identity under mocked live-mode configuration (no wallet or RPC)', () => {
  it.each(['returned ambiguous', 'thrown after claim'])('%s retains immutable signature and original execution', async scenario => {
    const config=originalConfig;
    const prior=config.TRADING_MODE;
    config.TRADING_MODE='live';
    try {
      const mk=mkExecutor(attempts => {
        // Test-only durable interface stand-in; no database or network used.
        Object.defineProperty(attempts,'durable',{value:true});
        return stubProvider({
          onCall:async req => {
            if (!req.attemptId) throw new Error('fixture missing identity');
            await attempts.recordProgression(req.attemptId,'MESSAGE_BUILT',{messageHash:'ab'.repeat(32)},Date.now());
            await attempts.recordProgression(req.attemptId,'SIGNED',{signature:'r2-known-local',recentBlockhash:'fixture-hash'},Date.now());
            expect((await attempts.claimBroadcast(req.attemptId,'r2-known-local',Date.now())).granted).toBe(true);
            if (scenario === 'thrown after claim') throw new Error('fixture response lost');
          },
          outcome:{status:'UNKNOWN',txSignature:'',filledAmountSol:0,filledTokenAmount:0,filledPriceUsd:0},
        },attempts);
      });
      expect((await mk.execute(safeProposal())).kind).toBe('UNKNOWN');
      const a=(await mk.attempts.listByRequestId('sig:sig_1'))[0];
      const actual=await mk.executions.getBySignature('r2-known-local');
      expect(actual?.status).toBe('UNKNOWN');
      expect(a.executionId).toBe(actual?.id);
      expect(a.signature).toBe('r2-known-local');
      expect(await mk.executions.countUnresolvedAccounting()).toBe(1);
      expect(await mk.attempts.countUnresolvedAttempts()).toBe(1);
    } finally {config.TRADING_MODE=prior;}
  });

  it('signed live-mode preflight failure releases exact attempt without fabricating a landed failure', async () => {
    const config=originalConfig;
    const prior=config.TRADING_MODE;
    config.TRADING_MODE='live';
    try {
      const mk=mkExecutor(attempts => {
        Object.defineProperty(attempts,'durable',{value:true});
        return stubProvider({
          onCall:async req => {
            if (!req.attemptId) throw new Error('fixture missing identity');
            await attempts.recordProgression(req.attemptId,'MESSAGE_BUILT',{messageHash:'ab'.repeat(32)},Date.now());
            await attempts.recordProgression(req.attemptId,'SIGNED',{signature:'r2-signed-local',recentBlockhash:'fixture-hash'},Date.now());
          },
          outcome:{status:'FAILED',txSignature:'',filledAmountSol:0,filledTokenAmount:0,filledPriceUsd:0,error:'SIMULATION_REJECTED'},
        },attempts);
      });
      expect((await mk.execute(safeProposal())).kind).toBe('FAILED');
      const a=(await mk.attempts.listByRequestId('sig:sig_1'))[0];
      expect(a.phase).toBe('RELEASED');
      expect(a.signature).toBe('r2-signed-local');
      expect(await mk.executions.getBySignature('r2-signed-local')).toBeNull();
      expect(await mk.attempts.countUnresolvedAttempts()).toBe(0);
    } finally {config.TRADING_MODE=prior;}
  });
});
