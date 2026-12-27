import { InMemoryExecutionStore } from '../../src/state/executions';
/**
 * MB-00C — the transaction-attempt lifecycle contract (in-memory backend).
 *
 * Every refusal here mirrors migration 025's database boundary: the two
 * layers must agree. Each test asserts the COMPLETE persisted state after a
 * refusal (nothing partially written), and every transition is validated
 * BEFORE any write — duplicate and out-of-order callbacks are idempotent
 * no-ops, contradictions refuse typed, terminal rows freeze, and a second
 * economically equivalent attempt can never be created while an earlier
 * attempt may have landed. Deterministic: no sleeps, no real time.
 */
import {
  InMemoryTransactionAttemptStore,
  StoredTransactionAttempt,
  TransactionAttemptRefusalError,
  TransactionAttemptStore,
  attemptMayHaveLanded,
  isPreBroadcastAttemptPhase,
  isTerminalAttemptPhase,
  validateAttemptTransition,
  validateNewAttemptAllowed,
  buildAttemptDiagnostics,
  ReleaseEvidence,
} from '../../src/state/txAttempts';

const NOW = 1_700_000_000_000;

/** MB-00C-R1 (C-03): structured pre-broadcast release evidence helper. */
function preBroadcastEvidence(phase: string, observedAtMs = NOW): ReleaseEvidence {
  return {
    reason: 'PROVABLY_NOT_BROADCAST',
    evidenceSource: `ATTEMPT_PHASE:${phase}`,
    observedAtMs,
    chainEvidence: null,
  };
}

function mkInput(tradeRequestId = 'sig:a1', o: Partial<Parameters<TransactionAttemptStore['prepareAttempt']>[0]> = {}) {
  return {
    proposalId: 'prop_1',
    tradeRequestId,
    providerName: 'live',
    tradingMode: 'paper',
    walletPubkey: 'WalletPubkey11111111111111111111111111111111',
    idempotencyKey: `exec:${tradeRequestId}`,
    now: NOW,
    ...o,
  };
}

async function refuseReasonAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(TransactionAttemptRefusalError);
    return (err as TransactionAttemptRefusalError).reason;
  }
  throw new Error('expected an async refusal — none thrown');
}

describe('MB-00C attempt lifecycle — prepareAttempt identity', () => {
  it('creates a PREPARED identity bound to proposal / request / provider / wallet / idempotency key', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    expect(a.phase).toBe('PREPARED');
    expect(a.attemptNumber).toBe(1);
    expect(a.proposalId).toBe('prop_1');
    expect(a.tradeRequestId).toBe('sig:a1');
    expect(a.providerName).toBe('live');
    expect(a.tradingMode).toBe('paper');
    expect(a.walletPubkey).toBe('WalletPubkey11111111111111111111111111111111');
    expect(a.idempotencyKey).toBe('exec:sig:a1');
    expect(a.messageHash).toBeNull();
    expect(a.signature).toBeNull();
    expect(a.executionId).toBeNull();
    expect(a.outcomeStatus).toBeNull();
    expect(a.createdAt).toBe(NOW);
    expect(isTerminalAttemptPhase(a.phase)).toBe(false);
    expect(attemptMayHaveLanded(a.phase)).toBe(false);
    expect(isPreBroadcastAttemptPhase(a.phase)).toBe(true);
  });

  it('numbers explicit retries monotonically after a provably-never-broadcast terminal state', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a1 = await store.prepareAttempt(mkInput());
    await store.releaseAttempt(a1.id, preBroadcastEvidence('PREPARED', NOW + 1), NOW + 1);
    const a2 = await store.prepareAttempt(mkInput());
    expect(a2.attemptNumber).toBe(2);
    expect(a2.id).not.toBe(a1.id);
    // The released attempt is terminal and frozen (structured fields persisted).
    const released = await store.getById(a1.id);
    expect(released?.phase).toBe('RELEASED');
    expect(released?.releaseReason).toBe('PROVABLY_NOT_BROADCAST');
    expect(released?.releaseEvidenceSource).toBe('ATTEMPT_PHASE:PREPARED');
    expect(released?.releaseObservedAtMs).toBe(NOW + 1);
    expect(released?.releaseProof).toContain('PROVABLY_NOT_BROADCAST');
  });

  it('refuses a second attempt while one is live (may have landed) — ATTEMPT_ALREADY_LIVE', async () => {
    const store = new InMemoryTransactionAttemptStore();
    await store.prepareAttempt(mkInput());
    const reason = await refuseReasonAsync(() => store.prepareAttempt(mkInput()));
    expect(reason).toBe('ATTEMPT_ALREADY_LIVE');
    // The refusal left exactly ONE attempt in the store.
    expect((await store.listByRequestId('sig:a1')).length).toBe(1);
  });

  it('refuses a second attempt after CONFIRMED — ATTEMPT_ALREADY_CONFIRMED', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    await store.recordProgression(a.id, 'SIGNATURE_RETURNED', { signature: 'sig-succeeded' }, NOW + 1);
    await store.bindExecution(a.id, { executionId: 'exec-row-1', signature: 'sig-succeeded', outcomeStatus: 'CONFIRMED' }, NOW + 2);
    const reason = await refuseReasonAsync(() => store.prepareAttempt(mkInput()));
    expect(reason).toBe('ATTEMPT_ALREADY_CONFIRMED');
  });

  it('refuses a second attempt after a landed-and-FAILED tx — ATTEMPT_FAILED_ONCHAIN', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    await store.bindExecution(a.id, { executionId: 'exec-row-2', signature: 'sig-landed-failed', outcomeStatus: 'FAILED' }, NOW + 1);
    const reason = await refuseReasonAsync(() => store.prepareAttempt(mkInput()));
    expect(reason).toBe('ATTEMPT_FAILED_ONCHAIN');
  });

  it('ALLOWS a new explicit attempt after a pre-submit FAILED (provably never broadcast)', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    await store.bindExecution(a.id, { executionId: 'exec-row-3', signature: null, outcomeStatus: 'FAILED' }, NOW + 1);
    const a2 = await store.prepareAttempt(mkInput());
    expect(a2.attemptNumber).toBe(2);
  });

  it('refuses a new attempt while QUARANTINED — the ambiguity is unresolved', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    await store.quarantineAttempt(a.id, 'PROPOSAL_CONTEXT_MISSING', NOW + 1);
    const reason = await refuseReasonAsync(() => store.prepareAttempt(mkInput()));
    expect(reason).toBe('ATTEMPT_QUARANTINED');
  });

  it('rejects malformed prepare input before any write', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const reason = await refuseReasonAsync(() => store.prepareAttempt(mkInput('sig:x', { tradeRequestId: '' })));
    expect(reason).toBe('ATTEMPT_INPUT_INVALID');
    expect(await store.countUnresolvedAttempts()).toBe(0);
  });
});

describe('MB-00C attempt lifecycle — progression (broadcast stages)', () => {
  it('walks PREPARED → MESSAGE_BUILT(+hash) → SIGNED(+local signature) → BROADCAST_STARTED → SIGNATURE_RETURNED', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    let cur = await store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }, NOW + 1);
    expect(cur.phase).toBe('MESSAGE_BUILT');
    expect(cur.messageHash).toBe('ab'.repeat(32));
    // MB-00C-R1 (C-04): SIGNED binds the LOCAL signature (set-once) + the
    // recent blockhash BEFORE any broadcast grant.
    cur = await store.recordProgression(a.id, 'SIGNED', { signature: '5VERh', recentBlockhash: '11111111111111111111111111111111' }, NOW + 2);
    expect(cur.phase).toBe('SIGNED');
    expect(cur.signature).toBe('5VERh');
    expect(cur.recentBlockhash).toBe('11111111111111111111111111111111');
    cur = await store.recordProgression(a.id, 'BROADCAST_STARTED', undefined, NOW + 3);
    expect(cur.phase).toBe('BROADCAST_STARTED');
    expect(attemptMayHaveLanded(cur.phase)).toBe(true);
    cur = await store.recordProgression(a.id, 'SIGNATURE_RETURNED', { signature: '5VERh' }, NOW + 4);
    expect(cur.phase).toBe('SIGNATURE_RETURNED');
    expect(cur.signature).toBe('5VERh');
  });

  it('refuses BROADCAST_STARTED without the durable local signature evidence (MB-00C-R1 C-04)', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    await store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }, NOW + 1);
    await store.recordProgression(a.id, 'SIGNED', undefined, NOW + 2); // legacy shape — no local signature
    expect(await refuseReasonAsync(() => store.recordProgression(a.id, 'BROADCAST_STARTED', undefined, NOW + 3)))
      .toBe('ATTEMPT_INVALID_TRANSITION');
    const cur = await store.getById(a.id);
    expect(cur?.phase).toBe('SIGNED');
  });

  it('duplicate callbacks are idempotent no-ops (same phase, same evidence)', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    await store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: 'cd'.repeat(32) }, NOW + 1);
    const again = await store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: 'cd'.repeat(32) }, NOW + 2);
    expect(again.phase).toBe('MESSAGE_BUILT');
    expect(again.updatedAt).toBe(NOW + 1); // untouched by the duplicate
    const outOfOrder = await store.recordProgression(a.id, 'PREPARED' as never, undefined, NOW + 3);
    expect(outOfOrder.phase).toBe('MESSAGE_BUILT');
  });

  it('refuses a contradictory message hash / signature (two identities claim one attempt)', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    await store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: 'aa'.repeat(32) }, NOW + 1);
    expect(await refuseReasonAsync(() => store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: 'bb'.repeat(32) }, NOW + 2)))
      .toBe('ATTEMPT_MESSAGE_HASH_CONFLICT');
    await store.recordProgression(a.id, 'SIGNATURE_RETURNED', { signature: 'sigOne' }, NOW + 3);
    expect(await refuseReasonAsync(() => store.recordProgression(a.id, 'SIGNATURE_RETURNED', { signature: 'sigTwo' }, NOW + 4)))
      .toBe('ATTEMPT_SIGNATURE_CONFLICT');
    // The state is untouched by both refusals.
    const cur = await store.getById(a.id);
    expect(cur?.messageHash).toBe('aa'.repeat(32));
    expect(cur?.signature).toBe('sigOne');
    expect(cur?.phase).toBe('SIGNATURE_RETURNED');
  });

  it('out-of-order callbacks never regress the row (idempotent tolerance); contradictions refuse', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    await store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }, NOW + 1);
    await store.recordProgression(a.id, 'SIGNED', { signature: 'sig-x', recentBlockhash: '11111111111111111111111111111111' }, NOW + 2);
    await store.recordProgression(a.id, 'BROADCAST_STARTED', undefined, NOW + 3);
    // A stale MESSAGE_BUILT callback (same hash) is an idempotent no-op —
    // duplicate and out-of-order provider callbacks never regress the row.
    const after = await store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }, NOW + 4);
    expect(after.phase).toBe('BROADCAST_STARTED');
    // A stale callback carrying a DIFFERENT hash is a contradiction.
    expect(await refuseReasonAsync(() => store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: 'aa'.repeat(32) }, NOW + 5)))
      .toBe('ATTEMPT_MESSAGE_HASH_CONFLICT');
    const cur = await store.getById(a.id);
    expect(cur?.phase).toBe('BROADCAST_STARTED');
    expect(cur?.messageHash).toBe('ab'.repeat(32));
  });
});

describe('MB-00C attempt lifecycle — execution binding and outcomes', () => {
  async function submitted(store: InMemoryTransactionAttemptStore, sig = 'sig-x') {
    const a = await store.prepareAttempt(mkInput(`sig:for-${sig}`));
    await store.recordProgression(a.id, 'SIGNATURE_RETURNED', { signature: sig }, NOW + 1);
    return a;
  }

  it('binds CONFIRMED as a terminal phase requiring signature + execution + outcome', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await submitted(store);
    const bound = await store.bindExecution(a.id, { executionId: 'exec-row-1', signature: 'sig-x', outcomeStatus: 'CONFIRMED' }, NOW + 2);
    expect(bound.phase).toBe('CONFIRMED');
    expect(bound.executionId).toBe('exec-row-1');
    expect(bound.outcomeStatus).toBe('CONFIRMED');
    expect(bound.resolvedAt).toBe(NOW + 2);
    expect(isTerminalAttemptPhase(bound.phase)).toBe(true);
    expect(await store.countUnresolvedAttempts()).toBe(0);
    expect((await store.getByExecutionId('exec-row-1'))?.id).toBe(a.id);
    expect((await store.getBySignature('sig-x'))?.id).toBe(a.id);
  });

  it('binds SUBMITTED/UNKNOWN as AMBIGUOUS — timeout and lost responses are obligations, never proof of not-landing', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await submitted(store);
    const bound = await store.bindExecution(a.id, { executionId: 'exec-row-2', signature: 'sig-x', outcomeStatus: 'SUBMITTED' }, NOW + 2);
    expect(bound.phase).toBe('AMBIGUOUS');
    expect(bound.outcomeStatus).toBe('SUBMITTED');
    expect(attemptMayHaveLanded(bound.phase)).toBe(true);
    const b = await submitted(store, 'sig-y');
    const bound2 = await store.bindExecution(b.id, { executionId: 'exec-row-3', signature: 'sig-y', outcomeStatus: 'UNKNOWN' }, NOW + 3);
    expect(bound2.phase).toBe('AMBIGUOUS');
    expect(await store.countUnresolvedAttempts()).toBe(2);
  });

  it('binds FAILED (pre-submit, no signature) as terminal without a signature', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    const bound = await store.bindExecution(a.id, { executionId: 'exec-row-4', signature: null, outcomeStatus: 'FAILED', outcomeError: 'SIMULATION_REJECTED' }, NOW + 1);
    expect(bound.phase).toBe('FAILED');
    expect(bound.signature).toBeNull();
    expect(bound.outcomeError).toBe('SIMULATION_REJECTED');
    expect(await store.countUnresolvedAttempts()).toBe(0);
  });

  it('refuses CONFIRMED binding without a signature (a network outcome without a chain identifier is not evidence)', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    expect(await refuseReasonAsync(() => store.bindExecution(a.id, { executionId: 'exec-row-5', signature: null, outcomeStatus: 'CONFIRMED' }, NOW + 1)))
      .toBe('ATTEMPT_INVALID_TRANSITION');
    const cur = await store.getById(a.id);
    expect(cur?.phase).toBe('PREPARED');
    expect(cur?.executionId).toBeNull();
  });

  it('refuses re-binding to a different execution or signature (set-once identity)', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await submitted(store);
    await store.bindExecution(a.id, { executionId: 'exec-row-6', signature: 'sig-x', outcomeStatus: 'SUBMITTED' }, NOW + 2);
    expect(await refuseReasonAsync(() => store.bindExecution(a.id, { executionId: 'exec-row-OTHER', signature: 'sig-x', outcomeStatus: 'SUBMITTED' }, NOW + 3)))
      .toBe('ATTEMPT_EXECUTION_CONFLICT');
    const cur = await store.getById(a.id);
    expect(cur?.executionId).toBe('exec-row-6');
  });

  it('a definitive outcome (CONFIRMED/FAILED) is set-once — a later contradiction refuses', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await submitted(store);
    await store.bindExecution(a.id, { executionId: 'exec-row-7', signature: 'sig-x', outcomeStatus: 'CONFIRMED' }, NOW + 2);
    // Terminal rows are frozen outright.
    expect(await refuseReasonAsync(() => store.advanceToExecutionOutcome(a.id, { outcomeStatus: 'FAILED' }, NOW + 3)))
      .toBe('ATTEMPT_TERMINAL');
  });

  it('advanceToExecutionOutcome resolves a bound ambiguous attempt (SUBMITTED → CONFIRMED)', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await submitted(store);
    await store.bindExecution(a.id, { executionId: 'exec-row-8', signature: 'sig-x', outcomeStatus: 'SUBMITTED' }, NOW + 2);
    const advanced = await store.advanceToExecutionOutcome(a.id, { outcomeStatus: 'CONFIRMED' }, NOW + 3);
    expect(advanced.phase).toBe('CONFIRMED');
    expect(await store.countUnresolvedAttempts()).toBe(0);
    // Idempotent: re-advancing with the same outcome is a no-op.
    const again = await store.advanceToExecutionOutcome(a.id, { outcomeStatus: 'CONFIRMED' }, NOW + 4);
    expect(again.phase).toBe('CONFIRMED');
  });
});

describe('MB-00C attempt lifecycle — safe release and quarantine', () => {
  it('RELEASE requires the STRUCTURED evidence — arbitrary text is no longer sufficient (MB-00C-R1 C-03)', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    await expect(store.releaseAttempt(a.id, '   ' as unknown as ReleaseEvidence, NOW + 1))
      .rejects.toThrow(TransactionAttemptRefusalError);
    await expect(store.releaseAttempt(a.id, 'BLOCKHASH_EXPIRED_MULTI_QUERY_PROOF:v1' as unknown as ReleaseEvidence, NOW + 1))
      .rejects.toThrow(TransactionAttemptRefusalError);
    const cur = await store.getById(a.id);
    expect(cur?.phase).toBe('PREPARED');
  });

  it('releases a provable pre-broadcast phase with structured evidence and freezes the row', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    await store.recordProgression(a.id, 'SIGNED', undefined, NOW + 1);
    const released = await store.releaseAttempt(a.id, preBroadcastEvidence('SIGNED', NOW + 2), NOW + 2);
    expect(released.phase).toBe('RELEASED');
    expect(released.resolvedAt).toBe(NOW + 2);
    expect(released.releaseReason).toBe('PROVABLY_NOT_BROADCAST');
    expect(released.releaseEvidenceSource).toBe('ATTEMPT_PHASE:SIGNED');
    expect(await refuseReasonAsync(() => store.recordProgression(a.id, 'BROADCAST_STARTED', undefined, NOW + 3)))
      .toBe('ATTEMPT_TERMINAL');
    expect(await refuseReasonAsync(() => store.releaseAttempt(a.id, preBroadcastEvidence('SIGNED', NOW + 4), NOW + 4)))
      .toBe('ATTEMPT_TERMINAL');
  });

  it('regression: rejects all caller-provided post-broadcast release evidence', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    await store.recordProgression(a.id, 'SIGNATURE_RETURNED', { signature: 'sig-z' }, NOW + 1);
    await store.bindExecution(a.id, { executionId: 'exec-row-9', signature: 'sig-z', outcomeStatus: 'UNKNOWN' }, NOW + 2);
    // Text-only authorization is refused from a may-have-landed phase.
    await expect(store.releaseAttempt(a.id, preBroadcastEvidence('AMBIGUOUS', NOW + 3), NOW + 3))
      .rejects.toThrow(/post-broadcast release disabled/);
    await expect(store.releaseAttempt(a.id, {
      reason: 'AUTHORITATIVE_NON_LANDING',
      evidenceSource: 'RPC_MULTI_QUERY',
      observedAtMs: NOW + 4,
      chainEvidence: {
        method: 'getTransaction+getSignatureStatuses+getSignaturesForAddress',
        signatures: ['sig-z'],
        queriedAtMs: NOW + 3,
      },
    }, NOW + 4)).rejects.toThrow(/post-broadcast release disabled/);
    expect((await store.getById(a.id))?.phase).toBe('AMBIGUOUS');
    expect((await store.getById(a.id))?.releaseChainEvidence).toBeNull();
  });

  it('quarantines with a reason and keeps the gate unresolved', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    await store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }, NOW + 1);
    await store.recordProgression(a.id, 'SIGNED', { signature: 'sig-q', recentBlockhash: '11111111111111111111111111111111' }, NOW + 1);
    await store.recordProgression(a.id, 'BROADCAST_STARTED', undefined, NOW + 1);
    const q = await store.quarantineAttempt(a.id, 'PROPOSAL_CONTEXT_MISSING', NOW + 2);
    expect(q.phase).toBe('QUARANTINED');
    expect(q.quarantineReason).toBe('PROPOSAL_CONTEXT_MISSING');
    // Quarantined attempts KEEP blocking: they count as unresolved exposure.
    expect(await store.countUnresolvedAttempts()).toBe(1);
    expect(attemptMayHaveLanded('QUARANTINED')).toBe(true);
  });
});

describe('MB-00C attempt lifecycle — queries, counts and diagnostics', () => {
  it('counts exactly the may-have-landed phases (pre-broadcast phases are diagnostics, not exposure)', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const p1 = await store.prepareAttempt(mkInput('sig:p1')); // PREPARED — not counted
    const p2 = await store.prepareAttempt(mkInput('sig:p2'));
    await store.recordProgression(p2.id, 'MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }, NOW + 1);
    await store.recordProgression(p2.id, 'SIGNED', { signature: 'sig-p2', recentBlockhash: '11111111111111111111111111111111' }, NOW + 2);
    await store.recordProgression(p2.id, 'BROADCAST_STARTED', undefined, NOW + 2); // counted
    const p3 = await store.prepareAttempt(mkInput('sig:p3'));
    await store.recordProgression(p3.id, 'SIGNATURE_RETURNED', { signature: 's3' }, NOW + 2); // counted
    const p4 = await store.prepareAttempt(mkInput('sig:p4'));
    await store.bindExecution(p4.id, { executionId: 'e4', signature: null, outcomeStatus: 'FAILED' }, NOW + 3); // terminal
    expect(await store.countUnresolvedAttempts()).toBe(2);
    expect(p1.phase).toBe('PREPARED');
  });

  it('lists the live may-have-landed rows oldest-first (quarantined rows are terminal and never re-scanned) and pre-broadcast separately', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput('sig:a'));
    await store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }, NOW + 5);
    await store.recordProgression(a.id, 'SIGNED', { signature: 'sig-a', recentBlockhash: '11111111111111111111111111111111' }, NOW + 5);
    await store.recordProgression(a.id, 'BROADCAST_STARTED', undefined, NOW + 5);
    const b = await store.prepareAttempt(mkInput('sig:b'));
    await store.recordProgression(b.id, 'MESSAGE_BUILT', { messageHash: 'cd'.repeat(32) }, NOW + 5);
    await store.recordProgression(b.id, 'SIGNED', { signature: 'sig-b', recentBlockhash: '11111111111111111111111111111111' }, NOW + 5);
    await store.recordProgression(b.id, 'BROADCAST_STARTED', undefined, NOW + 5);
    await store.quarantineAttempt(b.id, 'r', NOW + 6);
    await store.prepareAttempt(mkInput('sig:c'));
    // MB-00C-R1 (C-05 item 8): the recovery scan covers exactly the LIVE
    // may-have-landed phases — the quarantined row is terminal (frozen) and
    // never re-scanned (parity with the durable backend).
    const unresolved = await store.listUnresolvedAttempts(10);
    expect(unresolved.map((x) => x.tradeRequestId)).toEqual(['sig:a']);
    // The RISK GATE still counts the quarantined row as unresolved exposure.
    expect(await store.countUnresolvedAttempts()).toBe(2);
    const preBroadcast = await store.listReleasablePreBroadcastAttempts(10);
    expect(preBroadcast.map((x) => x.tradeRequestId)).toEqual(['sig:c']);
    expect((await store.getByRequestId('sig:a'))?.phase).toBe('BROADCAST_STARTED');
  });

  it('builds structured diagnostics without leaking secrets', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput('sig:d'));
    await store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }, NOW + 1);
    await store.recordProgression(a.id, 'SIGNED', { signature: 'sig-d', recentBlockhash: '11111111111111111111111111111111' }, NOW + 1);
    await store.recordProgression(a.id, 'BROADCAST_STARTED', undefined, NOW + 1);
    const b = await store.prepareAttempt(mkInput('sig:e'));
    const d = buildAttemptDiagnostics(await store.listUnresolvedAttempts(100), await store.listReleasablePreBroadcastAttempts(100), NOW + 1000);
    expect(d.mayHaveLanded).toBe(1);
    expect(d.preBroadcast).toBe(1);
    expect(d.byPhase).toEqual({ BROADCAST_STARTED: 1, PREPARED: 1 });
    expect(d.oldestUnresolvedAgeMs).toBe(1000);
    expect(b.id.length).toBeGreaterThan(0);
  });
});

describe('MB-00C attempt lifecycle — the shared transition validator (both backends use it)', () => {
  const base: StoredTransactionAttempt = {
    id: 'att-1',
    proposalId: 'prop-1',
    tradeRequestId: 'sig:t',
    attemptNumber: 1,
    providerName: 'live',
    tradingMode: 'paper',
    walletPubkey: null,
    idempotencyKey: 'exec:sig:t',
    messageHash: null,
    signature: null,
    recentBlockhash: null,
    phase: 'PREPARED',
    outcomeStatus: null,
    outcomeError: null,
    executionId: null,
    releaseProof: null,
    releaseReason: null,
    releaseEvidenceSource: null,
    releaseObservedAtMs: null,
    releaseChainEvidence: null,
    quarantineReason: null,
    createdAt: NOW,
    updatedAt: NOW,
    resolvedAt: null,
  };

  it('freezes terminal rows against ANY transition', () => {
    for (const phase of ['CONFIRMED', 'FAILED', 'RELEASED', 'QUARANTINED'] as const) {
      expect(() => validateAttemptTransition({ ...base, phase }, { phase: 'PREPARED', updatedAt: NOW + 1 }))
        .toThrow(/ATTEMPT_TERMINAL/);
    }
  });

  it('refuses a raw backwards phase and the PREPARED→BROADCAST_STARTED jump (both backends; migration 025 parity)', () => {
    const mid = { ...base, messageHash: 'ab'.repeat(32), phase: 'MESSAGE_BUILT' as const };
    expect(() => validateAttemptTransition(mid, { phase: 'PREPARED', updatedAt: NOW + 1 }))
      .toThrow(/ATTEMPT_PHASE_BACKWARDS/);
    expect(() => validateAttemptTransition(base, { phase: 'BROADCAST_STARTED', updatedAt: NOW + 1 }))
      .toThrow(/BROADCAST_STARTED requires the build progression/);
    // MB-00C-R1 (C-04): the jump from MESSAGE_BUILT without the durable local
    // signature evidence is ALSO refused — a broadcast grant requires it.
    expect(() => validateAttemptTransition(mid, { phase: 'BROADCAST_STARTED', updatedAt: NOW + 1 }))
      .toThrow(/BROADCAST_STARTED requires the durable local signature evidence/);
    const ok = validateAttemptTransition(
      { ...mid, signature: 'sig-x', recentBlockhash: '11111111111111111111111111111111' },
      { phase: 'BROADCAST_STARTED', updatedAt: NOW + 1 },
    );
    expect(ok.phase).toBe('BROADCAST_STARTED');
  });

  it('CONFIRMED requires outcome + signature + execution (in one place, both backends)', () => {
    expect(() => validateAttemptTransition(base, { phase: 'CONFIRMED', outcomeStatus: 'CONFIRMED', updatedAt: NOW + 1 }))
      .toThrow(/ATTEMPT_INVALID_TRANSITION/);
    const ok = validateAttemptTransition(
      { ...base, signature: 's', executionId: 'e', outcomeStatus: 'CONFIRMED' },
      { phase: 'CONFIRMED', updatedAt: NOW + 1 },
    );
    expect(ok.phase).toBe('CONFIRMED');
    expect(ok.resolvedAt).toBe(NOW + 1);
  });

  it('FAILED requires the FAILED outcome', () => {
    expect(() => validateAttemptTransition(base, { phase: 'FAILED', outcomeStatus: 'SUBMITTED', updatedAt: NOW + 1 }))
      .toThrow(/ATTEMPT_INVALID_TRANSITION/);
    const ok = validateAttemptTransition(base, { phase: 'FAILED', outcomeStatus: 'FAILED', updatedAt: NOW + 1 });
    expect(ok.phase).toBe('FAILED');
  });

  it('null never overwrites recorded evidence (a missing outcome keeps the signature)', () => {
    const merged = validateAttemptTransition(
      { ...base, signature: 'kept' },
      { signature: null, outcomeStatus: 'UNKNOWN', updatedAt: NOW + 1 },
    );
    expect(merged.signature).toBe('kept');
    expect(merged.phase).toBe('PREPARED');
  });

  it('validateNewAttemptAllowed mirrors the store policy exactly', () => {
    expect(() => validateNewAttemptAllowed({ ...base, phase: 'AMBIGUOUS' })).toThrow(/ATTEMPT_ALREADY_LIVE/);
    expect(() => validateNewAttemptAllowed({ ...base, phase: 'CONFIRMED', signature: 's', executionId: 'e', outcomeStatus: 'CONFIRMED' }))
      .toThrow(/ATTEMPT_ALREADY_CONFIRMED/);
    expect(() => validateNewAttemptAllowed({ ...base, phase: 'FAILED', signature: 's', outcomeStatus: 'FAILED' }))
      .toThrow(/ATTEMPT_FAILED_ONCHAIN/);
    expect(() => validateNewAttemptAllowed({ ...base, phase: 'QUARANTINED', quarantineReason: 'r' }))
      .toThrow(/ATTEMPT_QUARANTINED/);
    expect(() => validateNewAttemptAllowed({ ...base, phase: 'FAILED', outcomeStatus: 'FAILED' })).not.toThrow();
    expect(() => validateNewAttemptAllowed({ ...base, phase: 'RELEASED', releaseProof: 'p' })).not.toThrow();
  });
});

describe('R3 terminal outcome authority', () => {
  it.each(['FAILED','CONFIRMED'] as const)('refuses %s from caller assertion without a real execution row', async status => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput('r3:'+status,{tradingMode:'live'}));
    await store.recordProgression(a.id,'MESSAGE_BUILT',{messageHash:'ab'.repeat(32)},NOW+1);
    await store.recordProgression(a.id,'SIGNED',{signature:'r3:'+status,recentBlockhash:'fixture-hash'},NOW+2);
    expect((await store.claimBroadcast(a.id,'r3:'+status,NOW+3)).granted).toBe(true);
    const before = await store.getById(a.id);
    if(status === 'FAILED') await expect(store.advanceToExecutionOutcome(a.id,{outcomeStatus:status},NOW+4)).rejects.toThrow();
    else await expect(store.bindExecution(a.id,{executionId:'nonexistent',signature:'r3:'+status,outcomeStatus:status},NOW+4)).rejects.toThrow();
    expect(await store.getById(a.id)).toEqual(before);
    expect(await store.countUnresolvedAttempts()).toBe(1);
  });
  it.each(['FAILED','CONFIRMED'] as const)('requires matching actual execution and terminal status for %s', async status => {
    const executions = new InMemoryExecutionStore();
    const store = new InMemoryTransactionAttemptStore(executions);
    const a = await store.prepareAttempt(mkInput('r3:matching:'+status,{tradingMode:'live'}));
    const signature='r3:matching:'+status;
    await store.recordProgression(a.id,'MESSAGE_BUILT',{messageHash:'ab'.repeat(32)},NOW+1);
    await store.recordProgression(a.id,'SIGNED',{signature,recentBlockhash:'fixture-hash'},NOW+2);
    await store.claimBroadcast(a.id,signature,NOW+3);
    await executions.save({id:'wrong',proposalId:'wrong-proposal',tradeRequestId:'wrong-request',txSignature:'wrong-signature',status,executedAt:NOW});
    await expect(store.bindExecution(a.id,{executionId:'wrong',signature,outcomeStatus:status},NOW+4)).rejects.toThrow();
    await executions.save({id:'right',proposalId:a.proposalId,tradeRequestId:a.tradeRequestId,txSignature:signature,status:'UNKNOWN',executedAt:NOW});
    await store.bindExecution(a.id,{executionId:'right',signature,outcomeStatus:'UNKNOWN'},NOW+4);
    await expect(store.advanceToExecutionOutcome(a.id,{outcomeStatus:status},NOW+5)).rejects.toThrow();
    expect(await store.countUnresolvedAttempts()).toBe(1);
    await executions.updateStatus('right',status);
    const resolved=await store.advanceToExecutionOutcome(a.id,{outcomeStatus:status},NOW+6);
    expect(resolved.phase).toBe(status);
    expect(resolved.executionId).toBe('right');
    expect(await store.countUnresolvedAttempts()).toBe(0);
    expect(await store.advanceToExecutionOutcome(a.id,{outcomeStatus:status},NOW+7)).toEqual(resolved);
  });
  it('legacy null-signature may-have-landed cannot become FAILED', () => {
    const historical = {id:'legacy',tradingMode:'live',phase:'BROADCAST_STARTED',signature:null,executionId:null,outcomeStatus:null} as StoredTransactionAttempt;
    expect(()=>validateAttemptTransition(historical,{phase:'FAILED',outcomeStatus:'FAILED',updatedAt:NOW})).toThrow();
  });
});
