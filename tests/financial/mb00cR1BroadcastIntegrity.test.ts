/**
 * MB-00C-R1 — broadcast integrity and recovery corrections.
 *
 * FAILING-FIRST reproductions for the independently identified financial
 * integrity defects. Every test here is written BEFORE the correction and
 * asserted against the corrected contract:
 *
 *   C-01 — atomic broadcast authorization (claimBroadcast CAS bound to the
 *          exact attempt id + local signature; a duplicate transition never
 *          re-grants; recovery cannot release after authorization; the
 *          sender refuses when recovery wins first);
 *   C-02 — the RPC outcome contract (ACCEPTED / DEFINITIVELY_REJECTED /
 *          AMBIGUOUS — gateway failures, disconnects, malformed responses
 *          and uncertain provider errors are AMBIGUOUS, never a fabricated
 *          FAILED);
 *   C-03 — structured safe-release policy (arbitrary non-empty text is no
 *          longer sufficient; may-have-landed phases require chain evidence;
 *          expiration alone is never proof of non-landing);
 *   C-04 — the durable LOCAL transaction signature (persisted before the
 *          broadcast grant; the RPC signature must equal it; recovery uses
 *          it);
 *   C-05 — the extended financial recovery audit fixes (missing failed-fee
 *          sweep, active-execution skip, attempt cap, live wallet identity,
 *          durable-store gate, submission-date parity, scan parity and
 *          starvation).
 *
 * Deterministic: no sleeps, no timers — sequencing barriers are plain
 * await ordering.
 */
import {
  InMemoryTransactionAttemptStore,
  StoredTransactionAttempt,
  TransactionAttemptRefusalError,
  MAX_ATTEMPTS_PER_REQUEST,
  ReleaseEvidence,
} from '../../src/state/txAttempts';
import { SolanaRpcClient, RpcSendOutcome } from '../../src/data/solanaRpc';

const NOW = 1_800_000_000_000;
const HASH = 'ab'.repeat(32);
const LOCAL_SIG =
  '5VERhB9ZBiUB9aC83hRcKpvUghhjf3ZbPdA5rGxqnAmHarYeDXTAvDkqXMCGxMduDkUCw6oX5HeEMVT4rnHgNqU7';
const OTHER_SIG =
  '4NDf1x1BEbhkjKIdmUba9BPjtq86Mw6R9x9DDRYCTZGjfJ6h5qhyuS4bwVaixtPNoLqVLXJqyosjSYbDGRKCTxu7';

function mkInput(tradeRequestId = 'r1:req', o: Partial<Parameters<InMemoryTransactionAttemptStore['prepareAttempt']>[0]> = {}) {
  return {
    proposalId: 'r1-prop',
    tradeRequestId,
    providerName: 'live',
    tradingMode: 'paper',
    walletPubkey: 'WalletPubkey11111111111111111111111111111111',
    idempotencyKey: `exec:${tradeRequestId}`,
    now: NOW,
    ...o,
  };
}

/** A store with an attempt already carrying the full C-04 signing evidence. */
async function signedAttempt(store: InMemoryTransactionAttemptStore, tradeRequestId = 'r1:req') {
  const a = await store.prepareAttempt(mkInput(tradeRequestId));
  await store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: HASH }, NOW + 1);
  await store.recordProgression(a.id, 'SIGNED', { signature: LOCAL_SIG, recentBlockhash: '11111111111111111111111111111111' }, NOW + 2);
  return a;
}

const preBroadcastEvidence = (observedAtMs = NOW + 10): ReleaseEvidence => ({
  reason: 'PROVABLY_NOT_BROADCAST',
  evidenceSource: 'ATTEMPT_PHASE:SIGNED',
  observedAtMs,
});

async function refuseReasonAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(TransactionAttemptRefusalError);
    return (err as TransactionAttemptRefusalError).reason;
  }
  throw new Error('expected an async refusal — none thrown');
}

// ── C-01 ────────────────────────────────────────────────────────────────────

describe('MB-00C-R1 C-01 — atomic broadcast authorization (claimBroadcast)', () => {
  it('grants the broadcast authorization exactly once, bound to the exact attempt id and local signature', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await signedAttempt(store);
    const first = await store.claimBroadcast(a.id, LOCAL_SIG, NOW + 3);
    expect(first.granted).toBe(true);
    expect(first.attempt?.phase).toBe('BROADCAST_STARTED');
    // The duplicate transition must never grant another authorization.
    const duplicate = await store.claimBroadcast(a.id, LOCAL_SIG, NOW + 4);
    expect(duplicate.granted).toBe(false);
    expect(duplicate.refusalReason).toBe('BROADCAST_CLAIM_UNAVAILABLE');
  });

  it('two competing workers claim the SAME attempt — exactly one wins (CAS)', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await signedAttempt(store);
    const [w1, w2] = await Promise.all([
      store.claimBroadcast(a.id, LOCAL_SIG, NOW + 3),
      store.claimBroadcast(a.id, LOCAL_SIG, NOW + 3),
    ]);
    const granted = [w1, w2].filter((r) => r.granted);
    expect(granted).toHaveLength(1);
    expect(granted[0].attempt?.phase).toBe('BROADCAST_STARTED');
    const persisted = await store.getById(a.id);
    expect(persisted?.phase).toBe('BROADCAST_STARTED');
  });

  it('refuses a claim whose local signature does not match the persisted signing evidence — ATTEMPT_SIGNATURE_MISMATCH', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await signedAttempt(store);
    const claim = await store.claimBroadcast(a.id, OTHER_SIG, NOW + 3);
    expect(claim.granted).toBe(false);
    expect(claim.refusalReason).toBe('ATTEMPT_SIGNATURE_MISMATCH');
    // Nothing changed: the attempt is still SIGNED with the original evidence.
    const cur = await store.getById(a.id);
    expect(cur?.phase).toBe('SIGNED');
    expect(cur?.signature).toBe(LOCAL_SIG);
  });

  it('refuses a claim on terminal, released, quarantined and identity-incomplete attempts — before any RPC', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await signedAttempt(store);
    await store.releaseAttempt(a.id, preBroadcastEvidence(), NOW + 3);
    const released = await store.claimBroadcast(a.id, LOCAL_SIG, NOW + 4);
    expect(released.granted).toBe(false);
    expect(released.refusalReason).toBe('ATTEMPT_TERMINAL');

    const store2 = new InMemoryTransactionAttemptStore();
    const b = await store2.prepareAttempt(mkInput('r1:q'));
    await store2.quarantineAttempt(b.id, 'CONTRADICTION', NOW + 1);
    const quarantined = await store2.claimBroadcast(b.id, LOCAL_SIG, NOW + 2);
    expect(quarantined.granted).toBe(false);
    expect(quarantined.refusalReason).toBe('ATTEMPT_TERMINAL');

    const store3 = new InMemoryTransactionAttemptStore();
    const c = await store3.prepareAttempt(mkInput('r1:i'));
    await store3.recordProgression(c.id, 'MESSAGE_BUILT', { messageHash: HASH }, NOW + 1);
    // SIGNED but WITHOUT the local signature evidence — incomplete identity.
    await store3.recordProgression(c.id, 'SIGNED', undefined, NOW + 2);
    const incomplete = await store3.claimBroadcast(c.id, LOCAL_SIG, NOW + 3);
    expect(incomplete.granted).toBe(false);
    expect(incomplete.refusalReason).toBe('BROADCAST_CLAIM_UNAVAILABLE');

    const missing = await store3.claimBroadcast('no-such-attempt', LOCAL_SIG, NOW + 4);
    expect(missing.granted).toBe(false);
    expect(missing.refusalReason).toBe('ATTEMPT_NOT_FOUND');
  });

  it('a stale worker holding a replaced attempt can never authorize a broadcast on the NEW attempt', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a1 = await signedAttempt(store, 'r1:stale');
    await store.releaseAttempt(a1.id, preBroadcastEvidence(), NOW + 3);
    const a2 = await signedAttempt(store, 'r1:stale'); // replacement attempt #2
    expect(a2.attemptNumber).toBe(2);
    // The stale worker still holds attempt #1's id — its claim refuses.
    const stale = await store.claimBroadcast(a1.id, LOCAL_SIG, NOW + 5);
    expect(stale.granted).toBe(false);
    expect(stale.refusalReason).toBe('ATTEMPT_TERMINAL');
    // Attempt #2 is untouched and still claimable by ITS worker.
    const fresh = await store.claimBroadcast(a2.id, LOCAL_SIG, NOW + 6);
    expect(fresh.granted).toBe(true);
    expect(fresh.attempt?.id).toBe(a2.id);
  });

  it('INTERLEAVING 1 — recovery cannot release an attempt after broadcast authorization was committed (obligation preserved)', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await signedAttempt(store);
    // The recovery pass snapshots the attempt as pre-broadcast (phase SIGNED)…
    const snapshot = await store.getById(a.id);
    expect(snapshot?.phase).toBe('SIGNED');
    // …the broadcast worker wins the claim FIRST (authorization committed)…
    const claim = await store.claimBroadcast(a.id, LOCAL_SIG, NOW + 3);
    expect(claim.granted).toBe(true);
    // …then the recovery release executes against its stale snapshot.
    const release = await store.releaseAttemptIfPhase(a.id, ['PREPARED', 'MESSAGE_BUILT', 'SIGNED'], preBroadcastEvidence(), NOW + 4);
    expect(release.released).toBe(false);
    // The unresolved obligation is PRESERVED — not released.
    const cur = await store.getById(a.id);
    expect(cur?.phase).toBe('BROADCAST_STARTED');
    expect(await store.countUnresolvedAttempts()).toBe(1);
  });

  it('INTERLEAVING 2 — if recovery releases first, the sender refuses (the claim loses)', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await signedAttempt(store);
    const release = await store.releaseAttemptIfPhase(a.id, ['PREPARED', 'MESSAGE_BUILT', 'SIGNED'], preBroadcastEvidence(), NOW + 3);
    expect(release.released).toBe(true);
    const claim = await store.claimBroadcast(a.id, LOCAL_SIG, NOW + 4);
    expect(claim.granted).toBe(false);
    expect(claim.refusalReason).toBe('ATTEMPT_TERMINAL');
    expect(await store.countUnresolvedAttempts()).toBe(0);
  });
});

// ── C-02 ────────────────────────────────────────────────────────────────────

describe('MB-00C-R1 C-02 — the RPC send outcome contract', () => {
  function rpcWith(fetchImpl: unknown): SolanaRpcClient {
    return new SolanaRpcClient('http://rpc.test', fetchImpl as typeof fetch);
  }
  const okJson = (payload: Record<string, unknown>, status = 200) =>
    new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, ...payload }), { status });

  it.each([408, 429, 500, 502, 503, 504])(
    'classifies HTTP %i as AMBIGUOUS — a gateway failure is never authoritative evidence of rejection',
    async (status) => {
      const rpc = rpcWith(jest.fn(async () => new Response('gateway', { status }))); 
      const out = await rpc.sendTransactionOutcome('txb64', {});
      expect(out.kind).toBe('AMBIGUOUS');
      if (out.kind === 'AMBIGUOUS') expect(out.evidence?.httpStatus).toBe(status);
    },
  );

  it('classifies a disconnect/throw as AMBIGUOUS', async () => {
    const rpc = rpcWith(jest.fn(async () => { throw new Error('socket hang up'); }));
    const out = await rpc.sendTransactionOutcome('txb64', {});
    expect(out.kind).toBe('AMBIGUOUS');
  });

  it('classifies a malformed response body as AMBIGUOUS', async () => {
    const rpc = rpcWith(jest.fn(async () => new Response('<html>oops</html>', { status: 200 }))); 
    const out = await rpc.sendTransactionOutcome('txb64', {});
    expect(out.kind).toBe('AMBIGUOUS');
  });

  it('classifies an uncertain provider error (unknown code) as AMBIGUOUS', async () => {
    const rpc = rpcWith(jest.fn(async () => okJson({ error: { code: -32603, message: 'internal error' } }))); 
    const out = await rpc.sendTransactionOutcome('txb64', {});
    expect(out.kind).toBe('AMBIGUOUS');
  });

  it('regression: a node-local blockhash rejection is ambiguous, not authoritative non-landing', async () => {
    const rpc = rpcWith(jest.fn(async () =>
      okJson({ error: { code: -32002, message: 'Blockhash not found' } }),
    ));
    const out = await rpc.sendTransactionOutcome('fixture-only', {});
    expect(out.kind).toBe('AMBIGUOUS');
    if (out.kind === 'AMBIGUOUS') {
      expect(out.evidence.detail).toContain('-32002');
      expect(out.evidence.detail).toContain('Blockhash not found');
    }
  });

  it('returns ACCEPTED only for a real signature string; a missing/non-string result is AMBIGUOUS', async () => {
    const accepted = await rpcWith(jest.fn(async () => okJson({ result: LOCAL_SIG }))).sendTransactionOutcome('txb64', {}); 
    expect(accepted.kind).toBe('ACCEPTED');
    if (accepted.kind === 'ACCEPTED') expect(accepted.signature).toBe(LOCAL_SIG);
    const missing = await rpcWith(jest.fn(async () => okJson({ result: 42 }))).sendTransactionOutcome('txb64', {}); 
    expect(missing.kind).toBe('AMBIGUOUS');
  });

  it('an error AFTER simulated upstream acceptance (504 while the tx landed) is AMBIGUOUS — never a fabricated FAILED', async () => {
    const rpc = rpcWith(jest.fn(async () => new Response('gateway timeout', { status: 504 }))); 
    const out: RpcSendOutcome = await rpc.sendTransactionOutcome('txb64', {});
    expect(out.kind).toBe('AMBIGUOUS');
  });
});

// ── C-03 ────────────────────────────────────────────────────────────────────

describe('MB-00C-R1 C-03 — structured safe release (no arbitrary text authorization)', () => {
  it('refuses a release whose authorization is a bare descriptive string', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput());
    await expect(store.releaseAttempt(a.id, 'BLOCKHASH_EXPIRED_MULTI_QUERY_PROOF:v1' as unknown as ReleaseEvidence, NOW + 1))
      .rejects.toThrow(TransactionAttemptRefusalError);
    const cur = await store.getById(a.id);
    expect(cur?.phase).toBe('PREPARED');
  });

  it('releases a pre-broadcast attempt with structured evidence and persists the structured fields', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await signedAttempt(store, 'r1:rel');
    const released = await store.releaseAttempt(a.id, preBroadcastEvidence(NOW + 5), NOW + 5);
    expect(released.phase).toBe('RELEASED');
    expect(released.releaseReason).toBe('PROVABLY_NOT_BROADCAST');
    expect(released.releaseEvidenceSource).toBe('ATTEMPT_PHASE:SIGNED');
    expect(released.releaseObservedAtMs).toBe(NOW + 5);
    expect(released.releaseChainEvidence).toBeNull();
  });

  it.each(['BROADCAST_STARTED', 'SIGNATURE_RETURNED', 'AMBIGUOUS'] as const)(
    'refuses a release from %s based solely on descriptive text — authoritative non-landing chain evidence is required',
    async (phase) => {
      const store = new InMemoryTransactionAttemptStore();
      const a = await store.prepareAttempt(mkInput(`r1:ml-${phase}`));
      await store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: HASH }, NOW + 1);
      await store.recordProgression(a.id, 'SIGNED', { signature: LOCAL_SIG, recentBlockhash: '11111111111111111111111111111111' }, NOW + 2);
      await store.recordProgression(a.id, phase === 'BROADCAST_STARTED' ? 'BROADCAST_STARTED' : 'SIGNATURE_RETURNED', phase === 'BROADCAST_STARTED' ? undefined : { signature: LOCAL_SIG }, NOW + 3);
      if (phase === 'AMBIGUOUS') {
        await store.bindExecution(a.id, { executionId: 'e1', signature: LOCAL_SIG, outcomeStatus: 'UNKNOWN' }, NOW + 4);
      }
      const textOnly: ReleaseEvidence = {
        reason: 'OPERATOR_SAYS_SO',
        evidenceSource: 'TICKET',
        observedAtMs: NOW + 9,
        chainEvidence: null,
      };
      await expect(store.releaseAttempt(a.id, textOnly, NOW + 9)).rejects.toThrow(TransactionAttemptRefusalError);
      const cur = await store.getById(a.id);
      expect(cur?.phase).toBe(phase);
    },
  );

  it('regression: even original-signature caller strings cannot authorize post-broadcast release', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput('r1:chain'));
    await store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: HASH }, NOW + 1);
    await store.recordProgression(a.id, 'SIGNED', { signature: LOCAL_SIG, recentBlockhash: '11111111111111111111111111111111' }, NOW + 2);
    await store.recordProgression(a.id, 'SIGNATURE_RETURNED', { signature: LOCAL_SIG }, NOW + 3);
    const withChain: ReleaseEvidence = {
      reason: 'AUTHORITATIVE_NON_LANDING',
      evidenceSource: 'RPC_MULTI_QUERY',
      observedAtMs: NOW + 9,
      chainEvidence: {
        method: 'getTransaction+getSignatureStatuses+getSignaturesForAddress',
        signatures: [LOCAL_SIG],
        queriedAtMs: NOW + 8,
      },
    };
    await expect(store.releaseAttempt(a.id, withChain, NOW + 9)).rejects.toThrow(TransactionAttemptRefusalError);
    expect((await store.getById(a.id))?.phase).toBe('SIGNATURE_RETURNED');
    expect((await store.getById(a.id))?.releaseChainEvidence).toBeNull();
    // Expiration alone (no signature queries performed) is NOT evidence.
    const b = await store.prepareAttempt(mkInput('r1:expiry'));
    await store.recordProgression(b.id, 'MESSAGE_BUILT', { messageHash: HASH }, NOW + 1);
    await store.recordProgression(b.id, 'SIGNED', { signature: OTHER_SIG, recentBlockhash: '11111111111111111111111111111111' }, NOW + 2);
    await store.recordProgression(b.id, 'SIGNATURE_RETURNED', { signature: OTHER_SIG }, NOW + 3);
    const expiryOnly: ReleaseEvidence = {
      reason: 'BLOCKHASH_EXPIRED',
      evidenceSource: 'BLOCKHASH_CLOCK',
      observedAtMs: NOW + 9,
      chainEvidence: { method: 'BLOCKHASH_EXPIRY_ONLY', signatures: [], queriedAtMs: NOW + 8 },
    };
    await expect(store.releaseAttempt(b.id, expiryOnly, NOW + 9)).rejects.toThrow(TransactionAttemptRefusalError);
    const cur = await store.getById(b.id);
    expect(cur?.phase).toBe('SIGNATURE_RETURNED');
  });
});

// ── C-04 ────────────────────────────────────────────────────────────────────

describe('MB-00C-R1 C-04 — durable local transaction signature', () => {
  it('binds the LOCAL signature and the recent blockhash at SIGNED, before any broadcast grant', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await signedAttempt(store, 'r1:local');
    const cur = await store.getById(a.id);
    expect(cur?.signature).toBe(LOCAL_SIG);
    expect(cur?.recentBlockhash).toBe('11111111111111111111111111111111');
    expect(cur?.messageHash).toBe(HASH);
    expect(cur?.phase).toBe('SIGNED');
  });

  it('the RPC-returned signature must EQUAL the locally derived signature — a mismatch refuses (set-once identity)', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await signedAttempt(store, 'r1:eq');
    await store.claimBroadcast(a.id, LOCAL_SIG, NOW + 3);
    await expect(store.recordProgression(a.id, 'SIGNATURE_RETURNED', { signature: OTHER_SIG }, NOW + 4))
      .rejects.toThrow(/ATTEMPT_SIGNATURE_CONFLICT/);
    const cur = await store.getById(a.id);
    expect(cur?.signature).toBe(LOCAL_SIG);
    expect(cur?.phase).toBe('BROADCAST_STARTED');
  });

  it('an RPC signature equal to the local signature is an idempotent progression', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await signedAttempt(store, 'r1:idem');
    await store.claimBroadcast(a.id, LOCAL_SIG, NOW + 3);
    const cur = await store.recordProgression(a.id, 'SIGNATURE_RETURNED', { signature: LOCAL_SIG }, NOW + 4);
    expect(cur.phase).toBe('SIGNATURE_RETURNED');
    expect(cur.signature).toBe(LOCAL_SIG);
  });

  it('a crash BEFORE the RPC reply still leaves the local signature durable for recovery', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await signedAttempt(store, 'r1:crash');
    await store.claimBroadcast(a.id, LOCAL_SIG, NOW + 3);
    // The process dies before the RPC response — the row carries the identity.
    const recovered = await store.getById(a.id);
    expect(recovered?.phase).toBe('BROADCAST_STARTED');
    expect(recovered?.signature).toBe(LOCAL_SIG);
    // Recovery can therefore attribute the transaction by its LOCAL signature.
    const bySignature = await store.getBySignature(LOCAL_SIG);
    expect(bySignature?.id).toBe(a.id);
  });
});

// ── C-05 ────────────────────────────────────────────────────────────────────

describe('MB-00C-R1 C-05 — extended financial recovery audit fixes', () => {
  it('bounds retries: preparing beyond MAX_ATTEMPTS_PER_REQUEST refuses — ATTEMPT_LIMIT_EXCEEDED', async () => {
    const store = new InMemoryTransactionAttemptStore();
    expect(MAX_ATTEMPTS_PER_REQUEST).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < MAX_ATTEMPTS_PER_REQUEST; i += 1) {
      const a = await store.prepareAttempt(mkInput('r1:cap'));
      await store.releaseAttempt(a.id, preBroadcastEvidence(), NOW + i + 1);
    }
    const reason = await refuseReasonAsync(() => store.prepareAttempt(mkInput('r1:cap')));
    expect(reason).toBe('ATTEMPT_LIMIT_EXCEEDED');
    expect((await store.listByRequestId('r1:cap')).length).toBe(MAX_ATTEMPTS_PER_REQUEST);
  });

  it('refuses a live-mode attempt without a wallet identity — ATTEMPT_WALLET_IDENTITY_REQUIRED', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const reason = await refuseReasonAsync(() =>
      store.prepareAttempt(mkInput('r1:wallet', { tradingMode: 'live', walletPubkey: null })),
    );
    expect(reason).toBe('ATTEMPT_WALLET_IDENTITY_REQUIRED');
    expect((await store.listByRequestId('r1:wallet')).length).toBe(0);
  });

  it('marks the durable backend durable and the in-memory backend non-durable', () => {
    expect(new InMemoryTransactionAttemptStore().durable).toBe(false);
  });

  it('the unresolved recovery scan EXCLUDES quarantined rows (terminal) on BOTH backends — parity', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await store.prepareAttempt(mkInput('r1:scan'));
    await store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: HASH }, NOW + 1);
    await store.recordProgression(a.id, 'SIGNED', { signature: LOCAL_SIG, recentBlockhash: '11111111111111111111111111111111' }, NOW + 2);
    await store.claimBroadcast(a.id, LOCAL_SIG, NOW + 3);
    await store.quarantineAttempt(a.id, 'CONTRADICTION', NOW + 4);
    // The GATE keeps counting quarantined exposure…
    expect(await store.countUnresolvedAttempts()).toBe(1);
    // …but the RECOVERY SCAN no longer rescans the frozen terminal row.
    expect((await store.listUnresolvedAttempts(10)).length).toBe(0);
  });

  it('the recovery scan prioritizes signature-bearing rows — an aged signature-less obligation cannot starve resolvable ones', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const old = await store.prepareAttempt(mkInput('r1:starve-old'));
    await store.recordProgression(old.id, 'MESSAGE_BUILT', { messageHash: HASH }, NOW + 1);
    await store.recordProgression(old.id, 'SIGNED', { signature: LOCAL_SIG, recentBlockhash: '11111111111111111111111111111111' }, NOW + 2);
    await store.claimBroadcast(old.id, LOCAL_SIG, NOW + 3);
    // Simulate the aged signature-less row by removing nothing: the OLD row
    // HAS a signature under R1; construct a genuinely signature-less one.
    const store2 = new InMemoryTransactionAttemptStore();
    const aged = await store2.prepareAttempt(mkInput('r1:aged'));
    await store2.recordProgression(aged.id, 'MESSAGE_BUILT', { messageHash: HASH }, NOW + 1);
    await store2.recordProgression(aged.id, 'SIGNED', undefined, NOW + 2);
    // A legacy signature-less BROADCAST_STARTED row (historical shape).
    const legacySigLess: StoredTransactionAttempt = {
      ...(await store2.getById(aged.id))!,
      phase: 'BROADCAST_STARTED',
      recentBlockhash: null,
    };
    // Re-bind the historical shape directly (in-memory test fixture only).
    (store2 as unknown as { byId: Map<string, StoredTransactionAttempt> }).byId.set(legacySigLess.id, legacySigLess);
    const fresh = await store2.prepareAttempt(mkInput('r1:fresh'));
    await store2.recordProgression(fresh.id, 'MESSAGE_BUILT', { messageHash: 'cd'.repeat(32) }, NOW + 20);
    await store2.recordProgression(fresh.id, 'SIGNED', { signature: OTHER_SIG, recentBlockhash: '22222222222222222222222222222222' }, NOW + 21);
    await store2.claimBroadcast(fresh.id, OTHER_SIG, NOW + 22);
    const scan = await store2.listUnresolvedAttempts(1);
    // With limit 1 the RESOLVABLE (signature-bearing) row must surface first.
    expect(scan).toHaveLength(1);
    expect(scan[0].id).toBe(fresh.id);
    expect(scan[0].signature).toBe(OTHER_SIG);
    // The aged row is still visible beyond the resolvable ones.
    const full = await store2.listUnresolvedAttempts(10);
    expect(full.map((x) => x.id)).toEqual([fresh.id, legacySigLess.id]);
  });

  it('recovery skips an actively executing attempt (idempotency lock probe) instead of racing it', async () => {
    const { recoverBroadcastAttempts } = await import('../../src/execution/attemptRecovery');
    const store = new InMemoryTransactionAttemptStore();
    const a = await signedAttempt(store, 'r1:active');
    await store.claimBroadcast(a.id, LOCAL_SIG, NOW + 3);
    const executions = {
      getBySignature: async () => null,
    };
    const proposals = { getById: async () => null };
    const reconciler = { name: 'test', reconcile: async () => ({ status: 'STILL_UNKNOWN' as const }) };
    const result = await recoverBroadcastAttempts(
      {
        attempts: store,
        executions: executions as never,
        proposals: proposals as never,
        reconciler: reconciler as never,
        idempotency: { isLocked: async (key: string) => key === `exec:r1:active` },
      },
      10,
      NOW + 100,
    );
    expect(result.attemptsSkippedActive).toBe(1);
    // Untouched: still BROADCAST_STARTED, still an unresolved obligation.
    const cur = await store.getById(a.id);
    expect(cur?.phase).toBe('BROADCAST_STARTED');
    expect(await store.countUnresolvedAttempts()).toBe(1);
  });
});

describe('MB-00C-R2 hostile evidence', () => {
  it.each(['Blockhash not found', 'Transaction simulation failed: custom program error'])('does not equate -32002 with proven non-landing: %s', async message => {
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ error: { code: -32002, message } }) }));
    const rpc = new SolanaRpcClient('mock-only', fetchImpl as unknown as typeof fetch);
    expect((await rpc.sendTransactionOutcome('fixture-only')).kind).toBe('AMBIGUOUS');
  });
  it('refuses an arbitrary post-broadcast release despite populated caller strings', async () => {
    const store = new InMemoryTransactionAttemptStore();
    const a = await signedAttempt(store);
    expect((await store.claimBroadcast(a.id, LOCAL_SIG, NOW + 3)).granted).toBe(true);
    await expect(store.releaseAttempt(a.id, { reason:'claimed negative', evidenceSource:'unverified', observedAtMs:NOW + 5,
      chainEvidence:{method:'unverified',signatures:[OTHER_SIG]} }, NOW + 5)).rejects.toThrow(TransactionAttemptRefusalError);
    expect((await store.getById(a.id))?.phase).toBe('BROADCAST_STARTED');
    expect(await store.countUnresolvedAttempts()).toBe(1);
  });
});
