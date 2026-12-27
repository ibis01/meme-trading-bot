/**
 * MB-00C — broadcast-attempt recovery, the fail-closed attempt risk gate,
 * and the unchanged production defaults.
 *
 * Deterministic: stub reconcilers, seeded stores, injected faults — no
 * sleeps. Every refusal case asserts the COMPLETE persisted state (no
 * partial writes, no invented financial facts).
 */
import { InMemoryExecutionStore, InMemoryFailedTxExpenseStore } from '../../src/state/executions';
import { InMemoryProposalStore, StoredProposal } from '../../src/state/proposals';
import { InMemoryPnlStore } from '../../src/state/dailyPnl';
import { InMemoryPositionLedger } from '../../src/state/positions/inMemoryLedger';
import { InMemoryKillSwitch } from '../../src/state/killSwitch';
import { InMemoryTransactionAttemptStore, StoredTransactionAttempt } from '../../src/state/txAttempts';
import { RiskEngine } from '../../src/risk/engine';
import { evaluateRisk } from '../../src/risk/evaluate';
import { RiskSnapshot } from '../../src/risk/types';
import { recoverBroadcastAttempts, attemptRecoveryDiagnostics } from '../../src/execution/attemptRecovery';
import { ReconciliationRunner } from '../../src/execution/reconciliationRunner';
import { InMemoryFillBookkeeper } from '../../src/execution/fillBookkeeper';
import { Reconciler, ReconciliationResult } from '../../src/execution/reconciliation';
import { TradeProposal } from '../../src/risk/types';

const NOW = 1_700_000_000_000;

type ProgressionStep = [
  'MESSAGE_BUILT' | 'SIGNED' | 'BROADCAST_STARTED' | 'SIGNATURE_RETURNED',
  { messageHash?: string; signature?: string; recentBlockhash?: string } | undefined,
];

const CONFIRMED_EXACT: ReconciliationResult = {
  status: 'CONFIRMED',
  filledAmountSol: 0.1,
  filledTokenAmount: 100,
  filledPriceUsd: 0,
  considerationLamports: '100000000',
  feeLamports: '5000',
  rentLamports: '0',
  walletDeltaLamports: '-100005000',
  otherAttributedNetFlowLamports: '0',
  tokenQuantityRaw: '100000000',
  tokenDeltaRaw: '100000000',
  tokenDecimals: 6,
  verifiedExecutedAtMs: NOW,
};

const stubReconciler = (result: ReconciliationResult | ((sig: string) => ReconciliationResult)): Reconciler => ({
  name: 'stub',
  async reconcile(execution: { txSignature: string | null }) {
    return typeof result === 'function' ? result(execution.txSignature ?? '') : { ...result };
  },
});

const noOutcomeReconciler: Reconciler = {
  name: 'stub',
  async reconcile() { return { status: 'STILL_UNKNOWN' }; },
};

function mkProposal(tradeRequestId = 'sig:r1'): StoredProposal {
  return {
    id: 'prop_1',
    tradeRequestId,
    signalId: 'sig_1',
    status: 'APPROVED',
    createdAt: NOW,
    decision: { allowed: true },
    proposal: {
      tokenMint: 'mint',
      side: 'BUY',
      amountSol: 0.05,
      expectedSlippageBps: 100,
      expectedPriceImpactBps: 150,
      quoteFetchedAt: NOW,
      security: {
        tokenMint: 'mint',
        mintAuthorityDisabled: true,
        freezeAuthorityDisabled: true,
        top10HolderPercent: 20,
        devWalletPercent: 2,
        liquidityUsd: 100_000,
        sellabilityConfirmed: true,
        fetchedAt: NOW,
        source: 'mock',
      },
    },
  };
}

function mkStores() {
  const executions = new InMemoryExecutionStore();
  return {
    attempts: new InMemoryTransactionAttemptStore(executions),
    executions,
    proposals: new InMemoryProposalStore(),
    pnl: new InMemoryPnlStore(),
    positions: new InMemoryPositionLedger(),
  };
}

async function seedAttempt(
  attempts: InMemoryTransactionAttemptStore,
  tradeRequestId: string,
  steps: ProgressionStep[],
  proposalId = 'prop_1',
): Promise<string> {
  const a = await attempts.prepareAttempt({
    proposalId,
    tradeRequestId,
    providerName: 'live',
    tradingMode: 'paper',
    idempotencyKey: `exec:${tradeRequestId}`,
    now: NOW,
  });
  for (const [phase, payload] of steps) {
    await attempts.recordProgression(a.id, phase, payload, NOW + 1);
  }
  return a.id;
}


/**
 * MB-00C-R1: the signature-less BROADCAST_STARTED shape is UNCONSTRUCTIBLE
 * through the corrected API (a broadcast grant requires the durable local
 * signature evidence) — this helper stands in for a corrupted/historical
 * writer so recovery's handling of the residual historical shape stays
 * tested.
 */
async function forceLegacyBroadcastStarted(
  attempts: InMemoryTransactionAttemptStore,
  id: string,
): Promise<void> {
  const row = (await attempts.getById(id))!;
  (attempts as unknown as { byId: Map<string, StoredTransactionAttempt> }).byId.set(
    id,
    { ...row, phase: 'BROADCAST_STARTED' as const },
  );
}

describe('MB-00C recovery — provable pre-broadcast phases are safely released', () => {
  it.each([
    ['PREPARED', [] as ProgressionStep[]],
    ['SIGNED', [['MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }], ['SIGNED', undefined]] as ProgressionStep[]],
  ])('releases a %s attempt with the documented proof (provably never broadcast)', async (phase, steps) => {
    const s = mkStores();
    const id = await seedAttempt(s.attempts, 'sig:r1', steps as never);
    const rec = await recoverBroadcastAttempts({
      attempts: s.attempts, executions: s.executions, proposals: s.proposals,
      reconciler: noOutcomeReconciler,
    }, 50, NOW + 10);
    expect(rec.attemptsReleased).toBe(1);
    const a = await s.attempts.getById(id);
    expect(a?.phase).toBe('RELEASED');
    expect(a?.releaseReason).toBe('PROVABLY_NOT_BROADCAST');
    expect(a?.releaseEvidenceSource).toBe(`ATTEMPT_PHASE:${phase}`);
    expect(a?.releaseObservedAtMs).toBe(NOW + 10);
    expect(a?.releaseProof).toContain('PROVABLY_NOT_BROADCAST');
    expect(await s.attempts.countUnresolvedAttempts()).toBe(0);
    expect((await s.executions.listPendingBookings(10)).length).toBe(0);
  });

  it('a signature on a pre-broadcast phase resolves via the reconciler (the row is created, the obligation stays visible)', async () => {
    const s = mkStores();
    await s.proposals.save(mkProposal('sig:r1'));
    const id = await seedAttempt(s.attempts, 'sig:r1', [['MESSAGE_BUILT', undefined]]);
    // Force a signature onto a pre-broadcast row (direct store manipulation
    // stands in for a corrupted writer).
    await s.attempts.recordProgression(id, 'SIGNATURE_RETURNED', { signature: 'sig-weird' }, NOW + 2);
    // Walk it back is impossible (monotonic) — release it via proof to reach
    // the pre-broadcast-with-signature shape through the validator bypass:
    // instead, quarantine it via the recovery contradiction path.
    const rec = await recoverBroadcastAttempts({
      attempts: s.attempts, executions: s.executions, proposals: s.proposals,
      reconciler: noOutcomeReconciler,
    }, 50, NOW + 10);
    // SIGNATURE_RETURNED is may-have-landed: recovery binds/resolves it —
    // the execution with that signature does not exist and the proposal IS
    // present, so the reconciler is consulted (STILL_UNKNOWN → UNKNOWN row).
    expect(rec.attemptsExecutionsCreated).toBe(1);
    expect(rec.attemptsStillUnknown).toBe(1);
    const a = await s.attempts.getById(id);
    expect(a?.phase).toBe('AMBIGUOUS');
    expect(a?.signature).toBe('sig-weird');
  });
});

describe('MB-00C recovery — convergence to existing executions', () => {
  it('binds the attempt to an existing CONFIRMED execution (terminal)', async () => {
    const s = mkStores();
    const id = await seedAttempt(s.attempts, 'sig:r1', [['SIGNATURE_RETURNED', { signature: 'sig-live' }]]);
    await s.executions.save({
      id: 'exec-row-1', proposalId: 'prop_1', tradeRequestId: 'sig:r1',
      txSignature: 'sig-live', status: 'CONFIRMED', executedAt: NOW,
    });
    const rec = await recoverBroadcastAttempts({
      attempts: s.attempts, executions: s.executions, proposals: s.proposals,
      reconciler: noOutcomeReconciler,
    }, 50, NOW + 10);
    expect(rec.attemptsBound).toBe(1);
    expect(rec.attemptsExecutionsCreated).toBe(0);
    expect((await s.attempts.getById(id))?.phase).toBe('CONFIRMED');
    expect(await s.attempts.countUnresolvedAttempts()).toBe(0);
  });

  it('binds to an existing FAILED execution and leaves the accounting to the canonical path', async () => {
    const s = mkStores();
    const id = await seedAttempt(s.attempts, 'sig:r1', [['SIGNATURE_RETURNED', { signature: 'sig-failed' }]]);
    await s.executions.save({
      id: 'exec-row-2', proposalId: 'prop_1', tradeRequestId: 'sig:r1',
      txSignature: 'sig-failed', status: 'FAILED', error: 'ONCHAIN_FAILED', executedAt: NOW,
    });
    const rec = await recoverBroadcastAttempts({
      attempts: s.attempts, executions: s.executions, proposals: s.proposals,
      reconciler: noOutcomeReconciler,
    }, 50, NOW + 10);
    expect(rec.attemptsBound).toBe(1);
    expect((await s.attempts.getById(id))?.phase).toBe('FAILED');
    expect(await s.attempts.countUnresolvedAttempts()).toBe(0);
  });

  it('binds to an ambiguous execution and keeps the obligation visible (never guessed)', async () => {
    const s = mkStores();
    const id = await seedAttempt(s.attempts, 'sig:r1', [['SIGNATURE_RETURNED', { signature: 'sig-amb' }]]);
    await s.executions.save({
      id: 'exec-row-3', proposalId: 'prop_1', tradeRequestId: 'sig:r1',
      txSignature: 'sig-amb', status: 'UNKNOWN', error: 'VERIFY_TX_UNAVAILABLE', executedAt: NOW,
    });
    const rec = await recoverBroadcastAttempts({
      attempts: s.attempts, executions: s.executions, proposals: s.proposals,
      reconciler: noOutcomeReconciler,
    }, 50, NOW + 10);
    expect(rec.attemptsBound).toBe(1);
    expect(rec.attemptsStillUnknown).toBe(1);
    expect((await s.attempts.getById(id))?.phase).toBe('AMBIGUOUS');
    expect(await s.attempts.countUnresolvedAttempts()).toBe(1);
  });

  it('a signature owned by a DIFFERENT trade request quarantines the attempt (two identities claim one tx)', async () => {
    const s = mkStores();
    const id = await seedAttempt(s.attempts, 'sig:r1', [['SIGNATURE_RETURNED', { signature: 'sig-conflict' }]]);
    await s.executions.save({
      id: 'exec-row-OTHER', proposalId: 'prop_OTHER', tradeRequestId: 'sig:OTHER',
      txSignature: 'sig-conflict', status: 'CONFIRMED', executedAt: NOW,
    });
    const rec = await recoverBroadcastAttempts({
      attempts: s.attempts, executions: s.executions, proposals: s.proposals,
      reconciler: noOutcomeReconciler,
    }, 50, NOW + 10);
    expect(rec.attemptsQuarantined).toBe(1);
    const a = await s.attempts.getById(id);
    expect(a?.phase).toBe('QUARANTINED');
    expect(a?.quarantineReason).toBe('SIGNATURE_IDENTITY_CONFLICT');
  });
});

describe('MB-00C recovery — execution rows created FROM the durable identity', () => {
  it('creates a CONFIRMED execution (submission-time basis) and the SAME run books it through the canonical path', async () => {
    const s = mkStores();
    const proposal = mkProposal('sig:r1');
    await s.proposals.save(proposal);
    const id = await seedAttempt(s.attempts, 'sig:r1', [['SIGNATURE_RETURNED', { signature: 'sig-recovered' }]]);
    const runner = new ReconciliationRunner(
      s.executions, s.proposals, stubReconciler(CONFIRMED_EXACT),
      new InMemoryFillBookkeeper(s.positions, s.pnl, s.executions, s.proposals),
      { bookingAuthorized: true, attempts: s.attempts },
    );
    const rr = await runner.runOnce(50);
    // Pass 0 created the row; pass 1 booked it.
    expect(rr.attemptsExecutionsCreated).toBe(1);
    expect(rr.attemptsBound).toBeGreaterThanOrEqual(1);
    expect(rr.resolved).toBe(1);
    expect(rr.booked).toBe(1);
    const exec = await s.executions.getBySignature('sig-recovered');
    expect(exec?.status).toBe('CONFIRMED');
    expect(exec?.executedAt).toBe(NOW); // the durable attempt creation time
    expect(exec?.bookedAt).toBeTruthy();
    expect((await s.attempts.getById(id))?.phase).toBe('CONFIRMED');
    expect(await s.attempts.countUnresolvedAttempts()).toBe(0);
    expect(await s.executions.countUnresolvedAccounting()).toBe(0);
  });

  it('creates a FAILED execution with the exact immutable expense (no position ever)', async () => {
    const s = mkStores();
    const failedTxExpenses = new InMemoryFailedTxExpenseStore(s.pnl);
    const proposal = mkProposal('sig:r1');
    await s.proposals.save(proposal);
    const id = await seedAttempt(s.attempts, 'sig:r1', [['SIGNATURE_RETURNED', { signature: 'sig-fail-recovered' }]]);
    const runner = new ReconciliationRunner(
      s.executions, s.proposals,
      stubReconciler({
        status: 'FAILED',
        error: 'ONCHAIN_FAILED',
        failedFeeLamports: '5000',
        verifiedFailedAtMs: NOW,
      }),
      new InMemoryFillBookkeeper(s.positions, s.pnl, s.executions, s.proposals),
      { bookingAuthorized: true, attempts: s.attempts, failedTxExpenses },
    );
    const rr = await runner.runOnce(50);
    expect(rr.attemptsExecutionsCreated).toBe(1);
    expect(rr.attemptsBound).toBeGreaterThanOrEqual(1);
    const exec = await s.executions.getBySignature('sig-fail-recovered');
    expect(exec?.status).toBe('FAILED');
    const expenses = await failedTxExpenses.listFailedTxExpenses(10);
    expect(expenses.length).toBe(1);
    expect(expenses[0].feeLamports).toBe('5000');
    expect((await s.attempts.getById(id))?.phase).toBe('FAILED');
    expect(await s.positions.getOpenCount()).toBe(0); // no position for a failed trade
  });

  it('an unusable CONFIRMED outcome creates an UNKNOWN row — nothing fabricated', async () => {
    const s = mkStores();
    await s.proposals.save(mkProposal('sig:r1'));
    const id = await seedAttempt(s.attempts, 'sig:r1', [['SIGNATURE_RETURNED', { signature: 'sig-partial' }]]);
    const runner = new ReconciliationRunner(
      s.executions, s.proposals,
      stubReconciler({ status: 'CONFIRMED', filledAmountSol: 0.1, filledTokenAmount: 100, filledPriceUsd: 0 } as ReconciliationResult),
      new InMemoryFillBookkeeper(s.positions, s.pnl, s.executions, s.proposals),
      { bookingAuthorized: true, attempts: s.attempts },
    );
    const rr = await runner.runOnce(50);
    expect(rr.attemptsExecutionsCreated).toBe(1);
    expect(rr.attemptsStillUnknown).toBe(1);
    const exec = await s.executions.getBySignature('sig-partial');
    expect(exec?.status).toBe('UNKNOWN');
    expect(exec?.error).toBe('FILL_AMOUNTS_UNAVAILABLE');
    expect((await s.attempts.getById(id))?.phase).toBe('AMBIGUOUS');
  });

  it('a STILL_UNKNOWN reconciler creates the visible UNKNOWN row and the pass is idempotent', async () => {
    const s = mkStores();
    await s.proposals.save(mkProposal('sig:r1'));
    const id = await seedAttempt(s.attempts, 'sig:r1', [['SIGNATURE_RETURNED', { signature: 'sig-unknown' }]]);
    const deps = {
      attempts: s.attempts, executions: s.executions, proposals: s.proposals,
      reconciler: noOutcomeReconciler,
    };
    const rec1 = await recoverBroadcastAttempts(deps, 50, NOW + 10);
    expect(rec1.attemptsExecutionsCreated).toBe(1);
    expect(rec1.attemptsStillUnknown).toBe(1);
    expect((await s.executions.getBySignature('sig-unknown'))?.status).toBe('UNKNOWN');
    // Repeat pass: no duplicates, no new rows.
    const rec2 = await recoverBroadcastAttempts(deps, 50, NOW + 20);
    expect(rec2.attemptsExecutionsCreated).toBe(0);
    expect(rec2.attemptsBound).toBe(1); // binds to the existing UNKNOWN row
    expect(await s.executions.getByRequestId('sig:r1')).toBeTruthy();
    expect((await s.attempts.getById(id))?.phase).toBe('AMBIGUOUS');
  });

  it('a missing proposal context quarantines the attempt (cannot be attributed)', async () => {
    const s = mkStores();
    const id = await seedAttempt(s.attempts, 'sig:r1', [['SIGNATURE_RETURNED', { signature: 'sig-orphan' }]], 'prop_GONE');
    const rec = await recoverBroadcastAttempts({
      attempts: s.attempts, executions: s.executions, proposals: s.proposals,
      reconciler: stubReconciler(CONFIRMED_EXACT),
    }, 50, NOW + 10);
    expect(rec.attemptsQuarantined).toBe(1);
    expect(rec.attemptsExecutionsCreated).toBe(0);
    const a = await s.attempts.getById(id);
    expect(a?.phase).toBe('QUARANTINED');
    expect(a?.quarantineReason).toBe('PROPOSAL_CONTEXT_MISSING');
  });

  it('BROADCAST_STARTED without a signature stays an aged unresolved obligation (never released)', async () => {
    const s = mkStores();
    await s.proposals.save(mkProposal('sig:r1'));
    const id = await seedAttempt(s.attempts, 'sig:r1', [['MESSAGE_BUILT', { messageHash: 'ef'.repeat(32) }]]);
    await forceLegacyBroadcastStarted(s.attempts, id); // historical signature-less shape
    const deps = { attempts: s.attempts, executions: s.executions, proposals: s.proposals, reconciler: stubReconciler(CONFIRMED_EXACT) };
    const rec = await recoverBroadcastAttempts(deps, 50, NOW + 10);
    expect(rec.attemptsStillUnknown).toBe(1);
    expect(rec.attemptsReleased).toBe(0);
    expect(rec.attemptsExecutionsCreated).toBe(0);
    const a = await s.attempts.getById(id);
    expect(a?.phase).toBe('BROADCAST_STARTED');
    const diag = await attemptRecoveryDiagnostics({ attempts: s.attempts }, NOW + 10_000);
    expect(diag.mayHaveLanded).toBe(1);
    expect(diag.oldestUnresolvedAgeMs).toBe(10_000);
    expect(await s.attempts.countUnresolvedAttempts()).toBe(1);
  });
});

describe('MB-00C recovery — restart from EVERY persisted lifecycle state', () => {
  it('one recovery pass converges every non-terminal state; terminal states are untouched', async () => {
    const s = mkStores();
    await s.proposals.save(mkProposal('sig:pre'));
    await s.proposals.save(mkProposal('sig:signed'));
    await s.proposals.save(mkProposal('sig:started'));
    await s.proposals.save(mkProposal('sig:sigret'));
    await s.proposals.save(mkProposal('sig:amb'));

    const pre = await seedAttempt(s.attempts, 'sig:pre', []);
    const signed = await seedAttempt(s.attempts, 'sig:signed', [['MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }], ['SIGNED', undefined]]);
    const started = await seedAttempt(s.attempts, 'sig:started', [['MESSAGE_BUILT', { messageHash: 'ef'.repeat(32) }]]);
    await forceLegacyBroadcastStarted(s.attempts, started); // historical signature-less shape
    const sigret = await seedAttempt(s.attempts, 'sig:sigret', [['MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }], ['SIGNATURE_RETURNED', { signature: 'sig-from-sigret' }]]);
    await s.proposals.save(mkProposal('sig:sigret')); // context present
    const amb = await seedAttempt(s.attempts, 'sig:amb', [['SIGNATURE_RETURNED', { signature: 'sig-from-amb' }]]);

    const rec = await recoverBroadcastAttempts({
      attempts: s.attempts, executions: s.executions, proposals: s.proposals,
      reconciler: stubReconciler((sig) => (sig === 'sig-from-amb' ? { ...CONFIRMED_EXACT } : { status: 'STILL_UNKNOWN' })),
    }, 50, NOW + 100);

    expect((await s.attempts.getById(pre))?.phase).toBe('RELEASED');
    expect((await s.attempts.getById(signed))?.phase).toBe('RELEASED');
    expect((await s.attempts.getById(started))?.phase).toBe('BROADCAST_STARTED'); // no signature — stays
    expect((await s.attempts.getById(sigret))?.phase).toBe('AMBIGUOUS'); // reconciler unknown → UNKNOWN row
    expect((await s.attempts.getById(amb))?.phase).toBe('CONFIRMED'); // reconciler exact → row + terminal
    expect(rec.attemptsReleased).toBe(2);
    expect(rec.attemptsExecutionsCreated).toBe(2);
    expect(await s.attempts.countUnresolvedAttempts()).toBe(2); // started (no signature) + sigret (bound-ambiguous)
  });

  it('terminal rows are never re-processed', async () => {
    const s = mkStores();
    const id = await seedAttempt(s.attempts, 'sig:r1', []);
    await s.attempts.releaseAttempt(id, { reason: 'PROVABLY_NOT_BROADCAST', evidenceSource: 'ATTEMPT_PHASE:PREPARED', observedAtMs: NOW + 1, chainEvidence: null }, NOW + 1);
    const rec = await recoverBroadcastAttempts({
      attempts: s.attempts, executions: s.executions, proposals: s.proposals,
      reconciler: noOutcomeReconciler,
    }, 50, NOW + 10);
    expect(rec.attemptsReleased).toBe(0);
    expect(rec.attemptsScanned).toBe(0);
    expect((await s.attempts.getById(id))?.phase).toBe('RELEASED');
  });
});

describe('MB-00C — the fail-closed unresolved-attempt risk gate', () => {
  // A FRESH quote — mkProposal's fixed timestamp would trip STALE_QUOTE first.
  const cleanProposal: TradeProposal = { ...mkProposal().proposal, quoteFetchedAt: Date.now() };

  function mkEngine(attemptGate: unknown, unresolvedGate = { countUnresolvedAccounting: async () => 0, countUncertainTiming: async () => 0 }) {
    return new RiskEngine({
      killSwitch: new InMemoryKillSwitch(),
      pnl: new InMemoryPnlStore(),
      positions: { getOpenCount: async () => 0 },
      unresolvedGate: unresolvedGate as never,
      attemptGate: attemptGate as never,
    });
  }

  it('a may-have-landed attempt blocks the BUY with the typed reason and the count in evidence', async () => {
    const attempts = new InMemoryTransactionAttemptStore();
    await seedAttempt(attempts, 'sig:r1', [
      ['MESSAGE_BUILT', { messageHash: 'ef'.repeat(32) }],
      ['SIGNED', { signature: 'sig-gate', recentBlockhash: '11111111111111111111111111111111' }],
      ['BROADCAST_STARTED', undefined],
    ]);
    const engine = mkEngine(attempts);
    const d = await engine.evaluate(cleanProposal);
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('UNRESOLVED_BROADCAST_ATTEMPT_BLOCKED');
    expect((d.evidence as { unresolvedAttemptCount: number }).unresolvedAttemptCount).toBe(1);
  });

  it('a QUARANTINED attempt keeps blocking (the ambiguity is unresolved)', async () => {
    const attempts = new InMemoryTransactionAttemptStore();
    const id = await seedAttempt(attempts, 'sig:r1', [
      ['MESSAGE_BUILT', { messageHash: 'ef'.repeat(32) }],
      ['SIGNED', { signature: 'sig-gate', recentBlockhash: '11111111111111111111111111111111' }],
      ['BROADCAST_STARTED', undefined],
    ]);
    await attempts.quarantineAttempt(id, 'PROPOSAL_CONTEXT_MISSING', NOW + 1);
    const engine = mkEngine(attempts);
    const d = await engine.evaluate(cleanProposal);
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('UNRESOLVED_BROADCAST_ATTEMPT_BLOCKED');
    expect((d.evidence as { unresolvedAttemptCount: number }).unresolvedAttemptCount).toBe(1);
  });

  it.each([
    ['PREPARED', [] as ProgressionStep[]],
    ['RELEASED', [] as ProgressionStep[]],
  ])('%s state does NOT block (provably no exposure — release-eligible diagnostics only)', async (_phase, steps) => {
    const attempts = new InMemoryTransactionAttemptStore();
    const id = await seedAttempt(attempts, 'sig:r1', steps as never);
    if (_phase === 'RELEASED') await attempts.releaseAttempt(id, { reason: 'PROVABLY_NOT_BROADCAST', evidenceSource: 'ATTEMPT_PHASE:PREPARED', observedAtMs: NOW + 1, chainEvidence: null }, NOW + 1);
    const engine = mkEngine(attempts);
    const d = await engine.evaluate(cleanProposal);
    expect(d.allowed).toBe(true);
  });

  it('a probe failure fails CLOSED (ATTEMPT_GATE_UNAVAILABLE)', async () => {
    const engine = mkEngine({ countUnresolvedAttempts: async () => { throw new Error('DB_DOWN'); } });
    const d = await engine.evaluate(cleanProposal);
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('ATTEMPT_GATE_UNAVAILABLE');
  });

  it('an unwired gate fails CLOSED (pure evaluateRisk on a snapshot without the count)', () => {
    const snapshot: RiskSnapshot = {
      killSwitchActive: false,
      dailyPnLSol: 0,
      currentOpenPositions: 0,
      now: NOW,
      dailyNetRealizedLamports: '0',
      unresolvedAccountingCount: 0,
      uncertainTimingCount: 0,
      dayAccountingStatus: { state: 'VERIFIED_ZERO', provenance: 'NO_RECORD' },
      // unresolvedAttemptCount intentionally ABSENT
    };
    const d = evaluateRisk(cleanProposal, snapshot);
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('ATTEMPT_GATE_UNAVAILABLE');
  });

  it('risk-reducing EXITS are never blocked by the attempt gate (flatten parity)', async () => {
    const attempts = new InMemoryTransactionAttemptStore();
    await seedAttempt(attempts, 'sig:r1', [['SIGNATURE_RETURNED', { signature: 'sig-block' }]]);
    const engine = mkEngine(attempts);
    const sell: TradeProposal = {
      ...cleanProposal,
      side: 'SELL',
      amountSol: undefined,
      sellPercentBps: 10_000,
    };
    const d = await engine.evaluate(sell);
    expect(d.allowed).toBe(true);
  });
});

describe('MB-00C — production defaults stay refuse-by-default', () => {
  afterEach(() => {
    process.env.NODE_ENV = 'test';
  });

  it('production refuses reconciliation booking even with the explicit flag (A-03 unchanged), while attempt identity bookkeeping still converges', async () => {
    process.env.NODE_ENV = 'production';
    const s = mkStores();
    await s.proposals.save(mkProposal('sig:r1'));
    await seedAttempt(s.attempts, 'sig:r1', [['SIGNATURE_RETURNED', { signature: 'sig-prod' }]]);
    const runner = new ReconciliationRunner(
      s.executions, s.proposals, stubReconciler(CONFIRMED_EXACT),
      new InMemoryFillBookkeeper(s.positions, s.pnl, s.executions, s.proposals),
      { bookingAuthorized: true, attempts: s.attempts },
    );
    const rr = await runner.runOnce(50);
    // The recovered row is created + bound (identity bookkeeping)…
    expect(rr.attemptsExecutionsCreated).toBe(1);
    expect(rr.attemptsBound).toBeGreaterThanOrEqual(1);
    // …but canonical accounting is REFUSED (the repair queue keeps it).
    expect(rr.bookingUnauthorized).toBe(1);
    expect(rr.booked).toBe(0);
    const exec = await s.executions.getBySignature('sig-prod');
    expect(exec?.status).toBe('CONFIRMED');
    expect(exec?.bookedAt).toBeUndefined();
  });

  it('isReconciliationBookingAuthorized stays false in production and true never leaks by default', async () => {
    const { isReconciliationBookingAuthorized } = await import('../../src/execution/reconciliationRunner');
    process.env.NODE_ENV = 'production';
    expect(isReconciliationBookingAuthorized({ bookingAuthorized: true })).toBe(false);
    expect(isReconciliationBookingAuthorized({})).toBe(false);
    process.env.NODE_ENV = 'test';
    expect(isReconciliationBookingAuthorized({})).toBe(false);
    expect(isReconciliationBookingAuthorized({ bookingAuthorized: true })).toBe(true);
  });

  it('a runner without the attempt ledger reports zero attempt counters (pre-MB-00C shape unchanged)', async () => {
    const s = mkStores();
    await s.proposals.save(mkProposal('sig:r1'));
    await seedAttempt(s.attempts, 'sig:r1', []); // would be released if wired
    const runner = new ReconciliationRunner(
      s.executions, s.proposals, noOutcomeReconciler,
      new InMemoryFillBookkeeper(s.positions, s.pnl, s.executions, s.proposals),
      {},
    );
    const rr = await runner.runOnce(50);
    expect(rr.attemptsScanned).toBe(0);
    expect(rr.attemptsReleased).toBe(0);
    expect((await s.attempts.getById((await s.attempts.listByRequestId('sig:r1'))[0].id))?.phase).toBe('PREPARED'); // untouched
  });
});

describe('MB-00C-R2 recovery regressions', () => {
  it('releases a valid locally signed pre-broadcast crash without a chain call', async () => {
    const s = mkStores();
    const id = await seedAttempt(s.attempts, 'r2:signed', [
      ['MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }],
      ['SIGNED', { signature: 'r2-local-signature', recentBlockhash: 'r2-blockhash' }],
    ]);
    const reconcile = jest.fn(noOutcomeReconciler.reconcile);
    const r = await recoverBroadcastAttempts({ ...s, reconciler: { name: 'mock', reconcile } }, 5, NOW + 10);
    expect(r.attemptsReleased).toBe(1);
    expect(r.attemptsQuarantined).toBe(0);
    expect((await s.attempts.getById(id))?.signature).toBe('r2-local-signature');
    expect((await s.attempts.getById(id))?.phase).toBe('RELEASED');
    expect(await s.attempts.countUnresolvedAttempts()).toBe(0);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it('recovers the originally bound signature-less execution, never creating a second execution', async () => {
    const s = mkStores();
    await s.proposals.save(mkProposal('sig:r1'));
    const id = await seedAttempt(s.attempts, 'sig:r1', [['SIGNATURE_RETURNED', { signature: 'r2-bound-sig' }]]);
    await s.executions.save({ id: 'r2-original', proposalId: 'prop_1', tradeRequestId: 'sig:r1', txSignature: null, status: 'UNKNOWN', executedAt: NOW });
    await s.attempts.bindExecution(id, { executionId: 'r2-original', signature: null, outcomeStatus: 'UNKNOWN' }, NOW + 2);
    const runner = new ReconciliationRunner(
      s.executions, s.proposals, stubReconciler(sig => sig === 'r2-bound-sig' ? CONFIRMED_EXACT : { status: 'STILL_UNKNOWN' }),
      new InMemoryFillBookkeeper(s.positions, s.pnl, s.executions, s.proposals),
      { attempts: s.attempts, bookingAuthorized: true },
    );
    const r = await runner.runOnce(10);
    expect(r.attemptsExecutionsCreated).toBe(0);
    expect((await s.executions.getBySignature('r2-bound-sig'))?.id).toBe('r2-original');
    expect((await s.attempts.getById(id))?.executionId).toBe('r2-original');
    expect(await s.executions.countUnresolvedAccounting()).toBe(0);
    expect(await s.attempts.countUnresolvedAttempts()).toBe(0);
    expect(await s.positions.getOpenCount()).toBe(1);
  });

  it('scans beyond an active pre-broadcast row instead of consuming the entire limit', async () => {
    const s = mkStores();
    const active = await seedAttempt(s.attempts, 'r2:active', []);
    const next = await seedAttempt(s.attempts, 'r2:next', []);
    const r = await recoverBroadcastAttempts({ ...s, reconciler: noOutcomeReconciler,
      idempotency: { isLocked: async key => key === 'exec:r2:active' } }, 1, NOW + 10);
    expect(r.attemptsSkippedActive).toBe(1);
    expect(r.attemptsReleased).toBe(1);
    expect((await s.attempts.getById(active))?.phase).toBe('PREPARED');
    expect((await s.attempts.getById(next))?.phase).toBe('RELEASED');
  });

  it('expense scan reaches a newer missing fee and never counts a failed write as recorded', async () => {
    const s = mkStores();
    const expenses = new InMemoryFailedTxExpenseStore(s.pnl);
    for (const [index, sig] of ['r2-older-fee','r2-newer-fee'].entries()) {
      await s.executions.save({ id: sig, proposalId:'prop_1', tradeRequestId: sig, txSignature: sig, status: 'FAILED', executedAt: NOW + index });
    }
    const runner = new ReconciliationRunner(s.executions, s.proposals, stubReconciler({ status:'FAILED', failedFeeLamports:'5000' }),
      new InMemoryFillBookkeeper(s.positions,s.pnl,s.executions,s.proposals), { failedTxExpenses: expenses });
    expect((await runner.runOnce(1)).failedExpenseRecorded).toBe(1);
    const record = jest.spyOn(expenses,'recordFailedTxExpense').mockRejectedValueOnce(new Error('fixture failure'));
    const second = await runner.runOnce(1);
    expect(second.failedExpenseRecorded).toBe(0);
    expect(second.failedExpenseUnresolved).toBe(1);
    record.mockRestore();
    await runner.runOnce(1);
    await runner.runOnce(1);
    expect(await expenses.hasFailedTxExpense('r2-newer-fee')).toBe(true);
  });
});

describe('R3 signature recovery authority', () => {
  it('refuses to graft a signature from a nonexistent attempt', async () => {
    const s=mkStores();
    await s.executions.save({id:'r3-original',proposalId:'prop_1',tradeRequestId:'r3:req',txSignature:null,status:'UNKNOWN',executedAt:NOW});
    expect(await s.executions.recoverBoundSignature({attemptId:'nonexistent',executionId:'r3-original',proposalId:'prop_1',tradeRequestId:'r3:req',signature:'forged'})).toBe(false);
    expect((await s.executions.getById('r3-original'))?.txSignature).toBeNull();
  });
});
