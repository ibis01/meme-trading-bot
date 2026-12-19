/**
 * MB-00C — Durable pre-broadcast transaction-attempt identity.
 *
 * The MB-00B acceptance review left one documented dependency open
 * (executor.ts, MB-00B note): the execution row is persisted only AFTER the
 * provider returns, so a crash between submit-start and the provider response
 * leaves NO durable identity at all — only an expiring Redis idempotency
 * lock. MB-00C closes that gap: every broadcast attempt gets an immutable
 * identity row BEFORE the broadcast call is issued, and the signing /
 * broadcast progression is persisted durably so a restart can resume
 * investigation using the SAME identity.
 *
 * THE LIFECYCLE (one row per broadcast attempt of a trade request):
 *
 *   PREPARED(0)          — intent persisted before provider.execute(); the
 *                          broadcast call has NOT been started.
 *   MESSAGE_BUILT(1)     — the unsigned transaction message was built; its
 *                          sha256 hash is bound (set-once). Nothing sent.
 *   SIGNED(2)            — signed locally. The signed material itself is
 *                          NEVER logged, serialized or persisted (Rule 12);
 *                          only the fact of signing is recorded.
 *   BROADCAST_STARTED(3) — persisted BEFORE the send call. From here the
 *                          transaction MAY have landed: the attempt is an
 *                          unresolved obligation.
 *   SIGNATURE_RETURNED(4)— the RPC accepted the submission and returned a
 *                          signature (set-once, preserved even when later
 *                          provider steps fail).
 *   AMBIGUOUS(5)         — outcome unresolved (timeout, crash, lost or
 *                          missing response). A timeout, a process crash, a
 *                          missing provider response or an absent signature
 *                          is NEVER proof that a transaction did not land.
 *
 *   Terminal (frozen):
 *   CONFIRMED   — authoritative chain evidence: landed + succeeded
 *                 (signature + bound execution). Accounting flows through
 *                 the canonical MB-00B booking path only.
 *   FAILED      — definitive: either pre-submit (provably never sent:
 *                 phase below BROADCAST_STARTED and no signature) or
 *                 landed-and-failed (exact fee evidence via the MB-00B
 *                 expense path).
 *   RELEASED    — safe-released under a documented proof: the ONLY release
 *                 path. Automated releases require a PROVABLE phase
 *                 (PREPARED / MESSAGE_BUILT / SIGNED — the provider records
 *                 BROADCAST_STARTED BEFORE calling sendTransaction and
 *                 refuses to send when that write fails, so a lower phase
 *                 proves no send was ever issued). A signature-bearing
 *                 ambiguous attempt is released ONLY with explicit
 *                 authoritative proof recorded in releaseProof.
 *   QUARANTINED — evidence incomplete, contradictory or unattributable.
 *                 Keeps the risk gate unresolved until manual resolution.
 *
 * INVARIANTS ENFORCED HERE AND AT THE DATABASE BOUNDARY (migration 025):
 *   - ONE live (non-terminal) attempt per trade request: a second
 *     economically equivalent attempt can never be created while an earlier
 *     attempt may have landed.
 *   - A new attempt is allowed only after a provably-never-broadcast
 *     terminal state (FAILED without signature, RELEASED). CONFIRMED,
 *     FAILED-with-signature and QUARANTINED trade requests refuse new
 *     attempts.
 *   - Identity fields (proposal, trade request, attempt number, provider,
 *     trading mode, wallet pubkey, idempotency key, created_at) are
 *     immutable; messageHash / signature / executionId are set-once.
 *   - The phase progression is monotonic (duplicate / out-of-order callbacks
 *     are idempotent no-ops; a backwards phase is refused); terminal rows
 *     are frozen; DELETE is refused.
 *   - Duplicate callbacks and repeated reconciliation are idempotent.
 *
 * PARITY NOTE (MB-00B-R7): the attempt ledger deliberately does NOT join the
 * in-memory accounting-gate cluster. It is not part of any booking envelope's
 * snapshot/mutate/restore window: its writes are independent durable identity
 * records, every transition is a single validated mutation (one SQL
 * transaction on the durable backend; one synchronous validation block in
 * memory), and the crash windows between attempt writes and execution writes
 * are healed by the idempotent recovery pass (binding is re-derived from the
 * persisted rows, never from in-flight memory). The durable backend's
 * isolation is the SQL transaction itself.
 */
import { Pool } from 'pg';
import { logger } from '../utils/logger';

// ── Types ───────────────────────────────────────────────────────────────────

export type TransactionAttemptPhase =
  | 'PREPARED'
  | 'MESSAGE_BUILT'
  | 'SIGNED'
  | 'BROADCAST_STARTED'
  | 'SIGNATURE_RETURNED'
  | 'AMBIGUOUS'
  | 'CONFIRMED'
  | 'FAILED'
  | 'RELEASED'
  | 'QUARANTINED';

export type AttemptOutcomeStatus = 'SUBMITTED' | 'UNKNOWN' | 'CONFIRMED' | 'FAILED';

/** The lifecycle phases that prove the broadcast call was never started. */
const PRE_BROADCAST_PHASES: readonly TransactionAttemptPhase[] = [
  'PREPARED',
  'MESSAGE_BUILT',
  'SIGNED',
];

/** The lifecycle phases where the transaction MAY have landed. */
const MAY_HAVE_LANDED_PHASES: readonly TransactionAttemptPhase[] = [
  'BROADCAST_STARTED',
  'SIGNATURE_RETURNED',
  'AMBIGUOUS',
  'QUARANTINED',
];

const TERMINAL_PHASES: readonly TransactionAttemptPhase[] = [
  'CONFIRMED',
  'FAILED',
  'RELEASED',
  'QUARANTINED',
];

const PHASE_RANK: Record<TransactionAttemptPhase, number> = {
  PREPARED: 0,
  MESSAGE_BUILT: 1,
  SIGNED: 2,
  BROADCAST_STARTED: 3,
  SIGNATURE_RETURNED: 4,
  AMBIGUOUS: 5,
  CONFIRMED: 100,
  FAILED: 100,
  RELEASED: 100,
  QUARANTINED: 100,
};

export function attemptPhaseRank(phase: TransactionAttemptPhase): number {
  return PHASE_RANK[phase];
}

export function isPreBroadcastAttemptPhase(phase: TransactionAttemptPhase): boolean {
  return PRE_BROADCAST_PHASES.includes(phase);
}

export function attemptMayHaveLanded(phase: TransactionAttemptPhase): boolean {
  return MAY_HAVE_LANDED_PHASES.includes(phase);
}

export function isTerminalAttemptPhase(phase: TransactionAttemptPhase): boolean {
  return TERMINAL_PHASES.includes(phase);
}

export interface StoredTransactionAttempt {
  id: string;
  proposalId: string;
  tradeRequestId: string;
  /** 1-based per trade request; UNIQUE(trade_request_id, attempt_number). */
  attemptNumber: number;
  providerName: string;
  /** The configured TRADING_MODE at prepare time (provider/wallet context). */
  tradingMode: string;
  /** The PUBLIC wallet/provider identity — never a secret (Rule 12). */
  walletPubkey: string | null;
  /** The executor's idempotency key (e.g. `exec:<tradeRequestId>`). */
  idempotencyKey: string;
  /** sha256 of the unsigned transaction message bytes (set-once). */
  messageHash: string | null;
  /** The chain signature returned by the broadcast (set-once). */
  signature: string | null;
  phase: TransactionAttemptPhase;
  outcomeStatus: AttemptOutcomeStatus | null;
  outcomeError: string | null;
  /** The bound executions row (set-once) — the accounting obligation. */
  executionId: string | null;
  /** The documented proof that justifies a RELEASED terminal state. */
  releaseProof: string | null;
  /** Why the attempt was quarantined (unattributable / contradictory). */
  quarantineReason: string | null;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
}

export interface PrepareAttemptInput {
  proposalId: string;
  tradeRequestId: string;
  providerName: string;
  tradingMode: string;
  walletPubkey?: string | null;
  idempotencyKey: string;
  now: number;
}

export interface AttemptProgressionPayload {
  messageHash?: string;
  signature?: string;
}

export interface AttemptExecutionBinding {
  executionId: string;
  /** null = no signature from this outcome; an already-recorded one is kept. */
  signature: string | null;
  outcomeStatus: AttemptOutcomeStatus;
  outcomeError?: string;
}

/** MB-00C: the fail-closed risk-gate surface for unresolved broadcast attempts. */
export interface AttemptUnresolvedGate {
  /**
   * The count of attempts whose transaction MAY have landed and whose
   * lifecycle is not definitively resolved (BROADCAST_STARTED,
   * SIGNATURE_RETURNED, AMBIGUOUS, QUARANTINED). Provable pre-broadcast
   * phases are NOT counted (they are release-eligible diagnostics, not
   * exposure). A probe failure surfaces as a rejection upstream — never as 0.
   */
  countUnresolvedAttempts(): Promise<number>;
}

export interface TransactionAttemptStore extends AttemptUnresolvedGate {
  /**
   * Creates the durable PREPARED identity BEFORE any broadcast call.
   * Computes the next attempt number atomically and refuses when a live or
   * landed attempt already exists for the trade request.
   */
  prepareAttempt(input: PrepareAttemptInput): Promise<StoredTransactionAttempt>;
  /**
   * Records a lifecycle progression (MESSAGE_BUILT / SIGNED /
   * BROADCAST_STARTED / SIGNATURE_RETURNED). Monotonic forward-or-noop:
   * duplicate and out-of-order callbacks are idempotent; set-once payload
   * fields conflict-refuse on contradiction.
   */
  recordProgression(
    attemptId: string,
    phase: 'MESSAGE_BUILT' | 'SIGNED' | 'BROADCAST_STARTED' | 'SIGNATURE_RETURNED',
    payload: AttemptProgressionPayload | undefined,
    now: number,
  ): Promise<StoredTransactionAttempt>;
  /** Binds the persisted execution row and records the observed outcome. */
  bindExecution(
    attemptId: string,
    binding: AttemptExecutionBinding,
    now: number,
  ): Promise<StoredTransactionAttempt>;
  /** Advances a bound attempt when the execution's outcome later resolves. */
  advanceToExecutionOutcome(
    attemptId: string,
    outcome: { outcomeStatus: AttemptOutcomeStatus; outcomeError?: string },
    now: number,
  ): Promise<StoredTransactionAttempt>;
  /** Terminal safe release — requires the documented release proof. */
  releaseAttempt(attemptId: string, releaseProof: string, now: number): Promise<StoredTransactionAttempt>;
  /** Terminal quarantine — evidence incomplete, contradictory or unattributable. */
  quarantineAttempt(attemptId: string, reason: string, now: number): Promise<StoredTransactionAttempt>;
  getById(attemptId: string): Promise<StoredTransactionAttempt | null>;
  /** The most recent attempt of a trade request (any phase). */
  getByRequestId(tradeRequestId: string): Promise<StoredTransactionAttempt | null>;
  getBySignature(signature: string): Promise<StoredTransactionAttempt | null>;
  getByExecutionId(executionId: string): Promise<StoredTransactionAttempt | null>;
  listByRequestId(tradeRequestId: string): Promise<StoredTransactionAttempt[]>;
  /**
   * Attempts whose transaction MAY have landed and are not definitively
   * resolved (BROADCAST_STARTED / SIGNATURE_RETURNED / AMBIGUOUS), oldest
   * first — the reconciliation input.
   */
  listUnresolvedAttempts(limit: number): Promise<StoredTransactionAttempt[]>;
  /**
   * Provable pre-broadcast attempts (PREPARED / MESSAGE_BUILT / SIGNED) —
   * release-eligible diagnostics, oldest first.
   */
  listReleasablePreBroadcastAttempts(limit: number): Promise<StoredTransactionAttempt[]>;
}

export interface AttemptDiagnostics {
  mayHaveLanded: number;
  preBroadcast: number;
  byPhase: Record<string, number>;
  /** Age of the oldest may-have-landed unresolved attempt, or null. */
  oldestUnresolvedAgeMs: number | null;
}

// ── Typed refusals ──────────────────────────────────────────────────────────

/**
 * A typed contract refusal of the attempt ledger. Every refusal leaves the
 * persisted state unchanged (validated BEFORE any write).
 */
export class TransactionAttemptRefusalError extends Error {
  constructor(
    readonly reason:
      | 'ATTEMPT_ALREADY_LIVE'
      | 'ATTEMPT_ALREADY_CONFIRMED'
      | 'ATTEMPT_FAILED_ONCHAIN'
      | 'ATTEMPT_QUARANTINED'
      | 'ATTEMPT_NOT_FOUND'
      | 'ATTEMPT_TERMINAL'
      | 'ATTEMPT_PHASE_BACKWARDS'
      | 'ATTEMPT_MESSAGE_HASH_CONFLICT'
      | 'ATTEMPT_SIGNATURE_CONFLICT'
      | 'ATTEMPT_EXECUTION_CONFLICT'
      | 'ATTEMPT_OUTCOME_CONFLICT'
      | 'ATTEMPT_INVALID_TRANSITION'
      | 'ATTEMPT_RELEASE_PROOF_REQUIRED'
      | 'ATTEMPT_NUMBER_RACE'
      | 'ATTEMPT_INPUT_INVALID',
    message: string,
  ) {
    super(message);
    this.name = 'TransactionAttemptRefusalError';
  }
}

function refusal(
  reason: ConstructorParameters<typeof TransactionAttemptRefusalError>[0],
  message: string,
): TransactionAttemptRefusalError {
  return new TransactionAttemptRefusalError(reason, message);
}

// ── THE shared transition validator (single definition, both backends) ─────

/**
 * Validates one proposed transition of an attempt. Pure — no I/O. Both the
 * in-memory store and the Postgres store call this BEFORE any write, and
 * migration 025's triggers enforce the same rules at the database boundary.
 * Returns the corrected next row, or throws a typed refusal.
 */
export function validateAttemptTransition(
  current: StoredTransactionAttempt,
  next: {
    phase?: TransactionAttemptPhase;
    messageHash?: string | null;
    signature?: string | null;
    executionId?: string | null;
    outcomeStatus?: AttemptOutcomeStatus | null;
    outcomeError?: string | null;
    releaseProof?: string | null;
    quarantineReason?: string | null;
    updatedAt: number;
    resolvedAt?: number | null;
  },
): StoredTransactionAttempt {
  if (isTerminalAttemptPhase(current.phase)) {
    throw refusal('ATTEMPT_TERMINAL', `ATTEMPT_TERMINAL(${current.id}): phase ${current.phase} is frozen — no transition is legal`);
  }

  const merged: StoredTransactionAttempt = { ...current };

  // Set-once identity evidence — same value is an idempotent no-op, a
  // different value is a contradiction (two identities claiming one attempt).
  for (const field of ['messageHash', 'signature', 'executionId'] as const) {
    const incoming = next[field];
    if (incoming === undefined) continue;
    if (incoming === null) continue; // null never overwrites (keeps evidence)
    if (current[field] === null || current[field] === undefined) {
      merged[field] = incoming;
    } else if (current[field] !== incoming) {
      const reason = field === 'messageHash'
        ? 'ATTEMPT_MESSAGE_HASH_CONFLICT'
        : field === 'signature'
          ? 'ATTEMPT_SIGNATURE_CONFLICT'
          : 'ATTEMPT_EXECUTION_CONFLICT';
      throw refusal(reason, `${reason}(${current.id}): ${field} already bound to a different value — two identities claim one attempt`);
    }
  }

  // Outcome status: SUBMITTED/UNKNOWN observations may be superseded;
  // CONFIRMED/FAILED are definitive set-once.
  if (next.outcomeStatus !== undefined) {
    if (current.outcomeStatus === 'CONFIRMED' || current.outcomeStatus === 'FAILED') {
      if (next.outcomeStatus !== current.outcomeStatus) {
        throw refusal('ATTEMPT_OUTCOME_CONFLICT', `ATTEMPT_OUTCOME_CONFLICT(${current.id}): definitive outcome ${current.outcomeStatus} cannot become ${next.outcomeStatus}`);
      }
    }
    merged.outcomeStatus = next.outcomeStatus;
  }
  if (next.outcomeError !== undefined) {
    merged.outcomeError = next.outcomeError;
  }

  // Phase: monotonic forward (equal = idempotent), terminal only from
  // non-terminal, with per-terminal semantic requirements.
  if (next.phase !== undefined && next.phase !== current.phase) {
    const nextRank = attemptPhaseRank(next.phase);
    const currentRank = attemptPhaseRank(current.phase);
    if (!isTerminalAttemptPhase(next.phase)) {
      if (nextRank < currentRank) {
        throw refusal('ATTEMPT_PHASE_BACKWARDS', `ATTEMPT_PHASE_BACKWARDS(${current.id}): ${current.phase} → ${next.phase} is illegal (the lifecycle never regresses)`);
      }
    }
    if (next.phase === 'CONFIRMED') {
      if (merged.outcomeStatus !== 'CONFIRMED') {
        throw refusal('ATTEMPT_INVALID_TRANSITION', `ATTEMPT_INVALID_TRANSITION(${current.id}): CONFIRMED requires outcomeStatus CONFIRMED`);
      }
      if (merged.signature === null) {
        throw refusal('ATTEMPT_INVALID_TRANSITION', `ATTEMPT_INVALID_TRANSITION(${current.id}): CONFIRMED requires a signature`);
      }
      if (merged.executionId === null) {
        throw refusal('ATTEMPT_INVALID_TRANSITION', `ATTEMPT_INVALID_TRANSITION(${current.id}): CONFIRMED requires a bound execution`);
      }
    }
    if (next.phase === 'FAILED' && merged.outcomeStatus !== 'FAILED') {
      throw refusal('ATTEMPT_INVALID_TRANSITION', `ATTEMPT_INVALID_TRANSITION(${current.id}): FAILED requires outcomeStatus FAILED`);
    }
    if (next.phase === 'RELEASED') {
      const proof = next.releaseProof ?? merged.releaseProof;
      if (!proof || proof.trim() === '') {
        throw refusal('ATTEMPT_RELEASE_PROOF_REQUIRED', `ATTEMPT_RELEASE_PROOF_REQUIRED(${current.id}): a safe release requires the documented authoritative proof`);
      }
      merged.releaseProof = proof;
    }
    if (next.phase === 'QUARANTINED') {
      const reason2 = next.quarantineReason ?? merged.quarantineReason;
      if (!reason2 || reason2.trim() === '') {
        throw refusal('ATTEMPT_INVALID_TRANSITION', `ATTEMPT_INVALID_TRANSITION(${current.id}): QUARANTINED requires a reason`);
      }
      merged.quarantineReason = reason2;
    }
    // A broadcast implies a BUILT message: the jump PREPARED →
    // BROADCAST_STARTED is illegal (migration 025's lifecycle trigger
    // enforces the same rule — the two layers must agree). The live provider
    // always records MESSAGE_BUILT (with the message hash) before
    // BROADCAST_STARTED.
    if (next.phase === 'BROADCAST_STARTED' && current.phase === 'PREPARED') {
      throw refusal('ATTEMPT_INVALID_TRANSITION', `ATTEMPT_INVALID_TRANSITION(${current.id}): BROADCAST_STARTED requires the build progression (MESSAGE_BUILT/SIGNED) — a broadcast implies a built message`);
    }
    merged.phase = next.phase;
  }

  if (next.releaseProof !== undefined) merged.releaseProof = next.releaseProof;
  if (next.quarantineReason !== undefined) merged.quarantineReason = next.quarantineReason;

  merged.updatedAt = next.updatedAt;
  merged.resolvedAt = isTerminalAttemptPhase(merged.phase)
    ? (next.resolvedAt ?? merged.resolvedAt ?? next.updatedAt)
    : null;
  return merged;
}

/** Shared prepare-time policy: is a NEW attempt legal for this trade request? */
export function validateNewAttemptAllowed(existing: StoredTransactionAttempt): void {
  if (!isTerminalAttemptPhase(existing.phase)) {
    throw refusal('ATTEMPT_ALREADY_LIVE', `ATTEMPT_ALREADY_LIVE(tradeRequest=${existing.tradeRequestId}): attempt #${existing.attemptNumber} is ${existing.phase} — a second economically equivalent attempt can never be created while an earlier attempt may have landed (MB-00C)`);
  }
  if (existing.phase === 'CONFIRMED') {
    throw refusal('ATTEMPT_ALREADY_CONFIRMED', `ATTEMPT_ALREADY_CONFIRMED(tradeRequest=${existing.tradeRequestId}): the transaction landed and succeeded — a second attempt is economically equivalent and refused`);
  }
  if (existing.phase === 'FAILED' && existing.signature !== null) {
    throw refusal('ATTEMPT_FAILED_ONCHAIN', `ATTEMPT_FAILED_ONCHAIN(tradeRequest=${existing.tradeRequestId}): the transaction landed and failed (its fee is accounted) — a retry is a NEW submission and requires a NEW trade request`);
  }
  if (existing.phase === 'QUARANTINED') {
    throw refusal('ATTEMPT_QUARANTINED', `ATTEMPT_QUARANTINED(tradeRequest=${existing.tradeRequestId}): an unresolved ambiguity is open — manual resolution required before any new attempt`);
  }
  // FAILED without signature (provably pre-submit) and RELEASED allow a new
  // explicit attempt (attemptNumber increments — explicit, bounded retries).
}

function assertValidPrepareInput(input: PrepareAttemptInput): void {
  const bad =
    !input.proposalId ||
    !input.tradeRequestId ||
    !input.providerName ||
    !input.tradingMode ||
    !input.idempotencyKey ||
    !Number.isFinite(input.now);
  if (bad) {
    throw refusal('ATTEMPT_INPUT_INVALID', 'ATTEMPT_INPUT_INVALID: prepareAttempt requires proposalId, tradeRequestId, providerName, tradingMode, idempotencyKey and a finite timestamp');
  }
}

function deepCloneAttempt(a: StoredTransactionAttempt): StoredTransactionAttempt {
  return { ...a };
}

export function buildAttemptDiagnostics(
  mayHaveLanded: StoredTransactionAttempt[],
  preBroadcast: StoredTransactionAttempt[],
  now: number,
): AttemptDiagnostics {
  const byPhase: Record<string, number> = {};
  for (const a of [...mayHaveLanded, ...preBroadcast]) {
    byPhase[a.phase] = (byPhase[a.phase] ?? 0) + 1;
  }
  const oldest = mayHaveLanded.length > 0
    ? Math.min(...mayHaveLanded.map((a) => a.createdAt))
    : null;
  return {
    mayHaveLanded: mayHaveLanded.length,
    preBroadcast: preBroadcast.length,
    byPhase,
    oldestUnresolvedAgeMs: oldest === null ? null : Math.max(0, now - oldest),
  };
}

// ── In-memory backend ───────────────────────────────────────────────────────

export class InMemoryTransactionAttemptStore implements TransactionAttemptStore {
  private readonly byId = new Map<string, StoredTransactionAttempt>();
  private readonly order: string[] = [];

  async prepareAttempt(input: PrepareAttemptInput): Promise<StoredTransactionAttempt> {
    assertValidPrepareInput(input);
    const existing = this.listByRequestIdSync(input.tradeRequestId);
    for (const e of existing) validateNewAttemptAllowed(e);
    const attemptNumber = existing.reduce((m, e) => Math.max(m, e.attemptNumber), 0) + 1;
    const attempt: StoredTransactionAttempt = {
      id: globalThis.crypto.randomUUID(),
      proposalId: input.proposalId,
      tradeRequestId: input.tradeRequestId,
      attemptNumber,
      providerName: input.providerName,
      tradingMode: input.tradingMode,
      walletPubkey: input.walletPubkey ?? null,
      idempotencyKey: input.idempotencyKey,
      messageHash: null,
      signature: null,
      phase: 'PREPARED',
      outcomeStatus: null,
      outcomeError: null,
      executionId: null,
      releaseProof: null,
      quarantineReason: null,
      createdAt: input.now,
      updatedAt: input.now,
      resolvedAt: null,
    };
    this.byId.set(attempt.id, attempt);
    this.order.push(attempt.id);
    logger.info(
      {
        event: 'ATTEMPT_PREPARED',
        attemptId: attempt.id,
        tradeRequestId: attempt.tradeRequestId,
        attemptNumber: attempt.attemptNumber,
        provider: attempt.providerName,
      },
      'Durable pre-broadcast attempt identity created (MB-00C)',
    );
    return deepCloneAttempt(attempt);
  }

  async recordProgression(
    attemptId: string,
    phase: 'MESSAGE_BUILT' | 'SIGNED' | 'BROADCAST_STARTED' | 'SIGNATURE_RETURNED',
    payload: AttemptProgressionPayload | undefined,
    now: number,
  ): Promise<StoredTransactionAttempt> {
    const current = this.byId.get(attemptId);
    if (!current) throw refusal('ATTEMPT_NOT_FOUND', `ATTEMPT_NOT_FOUND(${attemptId})`);
    // Idempotent out-of-order tolerance: an older/equal progression with no
    // new payload is a no-op (duplicate callbacks never regress the row).
    if (
      attemptPhaseRank(phase) <= attemptPhaseRank(current.phase) &&
      !isTerminalAttemptPhase(current.phase) &&
      (payload?.messageHash === undefined || current.messageHash !== null) &&
      (payload?.signature === undefined || current.signature !== null)
    ) {
      if (
        payload?.messageHash !== undefined && current.messageHash !== null && current.messageHash !== payload.messageHash
      ) {
        throw refusal('ATTEMPT_MESSAGE_HASH_CONFLICT', `ATTEMPT_MESSAGE_HASH_CONFLICT(${attemptId}): message hash already bound to a different value`);
      }
      if (payload?.signature !== undefined && current.signature !== null && current.signature !== payload.signature) {
        throw refusal('ATTEMPT_SIGNATURE_CONFLICT', `ATTEMPT_SIGNATURE_CONFLICT(${attemptId}): signature already bound to a different value`);
      }
      return deepCloneAttempt(current);
    }
    const merged = validateAttemptTransition(current, {
      phase,
      messageHash: payload?.messageHash,
      signature: payload?.signature,
      updatedAt: now,
    });
    this.byId.set(attemptId, merged);
    return deepCloneAttempt(merged);
  }

  async bindExecution(
    attemptId: string,
    binding: AttemptExecutionBinding,
    now: number,
  ): Promise<StoredTransactionAttempt> {
    const current = this.byId.get(attemptId);
    if (!current) throw refusal('ATTEMPT_NOT_FOUND', `ATTEMPT_NOT_FOUND(${attemptId})`);
    if (!binding.executionId) {
      throw refusal('ATTEMPT_INPUT_INVALID', `ATTEMPT_INPUT_INVALID(${attemptId}): bindExecution requires an executionId`);
    }
    const phase: TransactionAttemptPhase =
      binding.outcomeStatus === 'CONFIRMED'
        ? 'CONFIRMED'
        : binding.outcomeStatus === 'FAILED'
          ? 'FAILED'
          : 'AMBIGUOUS';
    const merged = validateAttemptTransition(current, {
      phase,
      executionId: binding.executionId,
      signature: binding.signature,
      outcomeStatus: binding.outcomeStatus,
      outcomeError: binding.outcomeError ?? null,
      updatedAt: now,
    });
    this.byId.set(attemptId, merged);
    logger.info(
      {
        event: 'ATTEMPT_BOUND',
        attemptId,
        executionId: binding.executionId,
        outcomeStatus: binding.outcomeStatus,
        phase: merged.phase,
      },
      'Attempt bound to its execution row (MB-00C identity chain)',
    );
    return deepCloneAttempt(merged);
  }

  async advanceToExecutionOutcome(
    attemptId: string,
    outcome: { outcomeStatus: AttemptOutcomeStatus; outcomeError?: string },
    now: number,
  ): Promise<StoredTransactionAttempt> {
    const current = this.byId.get(attemptId);
    if (!current) throw refusal('ATTEMPT_NOT_FOUND', `ATTEMPT_NOT_FOUND(${attemptId})`);
    // Idempotent: re-reporting the SAME definitive outcome on an already
    // terminal row is a no-op (duplicate reconciliation callbacks never
    // contradict — anything else is refused below).
    if (
      isTerminalAttemptPhase(current.phase) &&
      current.outcomeStatus === outcome.outcomeStatus &&
      (current.phase === 'CONFIRMED' || current.phase === 'FAILED')
    ) {
      return deepCloneAttempt(current);
    }
    const phase: TransactionAttemptPhase =
      outcome.outcomeStatus === 'CONFIRMED'
        ? 'CONFIRMED'
        : outcome.outcomeStatus === 'FAILED'
          ? 'FAILED'
          : 'AMBIGUOUS';
    const merged = validateAttemptTransition(current, {
      phase,
      outcomeStatus: outcome.outcomeStatus,
      outcomeError: outcome.outcomeError ?? null,
      updatedAt: now,
    });
    if (merged.phase === current.phase && merged.outcomeStatus === current.outcomeStatus) {
      return deepCloneAttempt(merged); // idempotent
    }
    this.byId.set(attemptId, merged);
    return deepCloneAttempt(merged);
  }

  async releaseAttempt(attemptId: string, releaseProof: string, now: number): Promise<StoredTransactionAttempt> {
    const current = this.byId.get(attemptId);
    if (!current) throw refusal('ATTEMPT_NOT_FOUND', `ATTEMPT_NOT_FOUND(${attemptId})`);
    const merged = validateAttemptTransition(current, {
      phase: 'RELEASED',
      releaseProof,
      updatedAt: now,
    });
    this.byId.set(attemptId, merged);
    logger.warn(
      { event: 'ATTEMPT_RELEASED', attemptId, tradeRequestId: current.tradeRequestId, proof: releaseProof },
      'Attempt safely released with documented proof (MB-00C) — provably never landed',
    );
    return deepCloneAttempt(merged);
  }

  async quarantineAttempt(attemptId: string, reason: string, now: number): Promise<StoredTransactionAttempt> {
    const current = this.byId.get(attemptId);
    if (!current) throw refusal('ATTEMPT_NOT_FOUND', `ATTEMPT_NOT_FOUND(${attemptId})`);
    const merged = validateAttemptTransition(current, {
      phase: 'QUARANTINED',
      quarantineReason: reason,
      updatedAt: now,
    });
    this.byId.set(attemptId, merged);
    logger.error(
      { event: 'ATTEMPT_QUARANTINED', attemptId, tradeRequestId: current.tradeRequestId, reason },
      'Attempt quarantined — evidence incomplete, contradictory or unattributable; the risk gate stays unresolved',
    );
    return deepCloneAttempt(merged);
  }

  async getById(attemptId: string): Promise<StoredTransactionAttempt | null> {
    const a = this.byId.get(attemptId);
    return a ? deepCloneAttempt(a) : null;
  }

  async getByRequestId(tradeRequestId: string): Promise<StoredTransactionAttempt | null> {
    const list = this.listByRequestIdSync(tradeRequestId);
    return list.length > 0 ? deepCloneAttempt(list[list.length - 1]) : null;
  }

  async getBySignature(signature: string): Promise<StoredTransactionAttempt | null> {
    for (const id of this.order) {
      const a = this.byId.get(id);
      if (a && a.signature === signature) return deepCloneAttempt(a);
    }
    return null;
  }

  async getByExecutionId(executionId: string): Promise<StoredTransactionAttempt | null> {
    for (const id of this.order) {
      const a = this.byId.get(id);
      if (a && a.executionId === executionId) return deepCloneAttempt(a);
    }
    return null;
  }

  async listByRequestId(tradeRequestId: string): Promise<StoredTransactionAttempt[]> {
    return this.listByRequestIdSync(tradeRequestId).map(deepCloneAttempt);
  }

  async listUnresolvedAttempts(limit: number): Promise<StoredTransactionAttempt[]> {
    return this.order
      .map((id) => this.byId.get(id))
      .filter((a): a is StoredTransactionAttempt => !!a && attemptMayHaveLanded(a.phase))
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, Math.max(0, limit))
      .map(deepCloneAttempt);
  }

  async listReleasablePreBroadcastAttempts(limit: number): Promise<StoredTransactionAttempt[]> {
    return this.order
      .map((id) => this.byId.get(id))
      .filter((a): a is StoredTransactionAttempt => !!a && isPreBroadcastAttemptPhase(a.phase))
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, Math.max(0, limit))
      .map(deepCloneAttempt);
  }

  async countUnresolvedAttempts(): Promise<number> {
    let n = 0;
    for (const id of this.order) {
      const a = this.byId.get(id);
      if (a && attemptMayHaveLanded(a.phase)) n += 1;
    }
    return n;
  }

  private listByRequestIdSync(tradeRequestId: string): StoredTransactionAttempt[] {
    return this.order
      .map((id) => this.byId.get(id))
      .filter((a): a is StoredTransactionAttempt => !!a && a.tradeRequestId === tradeRequestId)
      .sort((a, b) => a.attemptNumber - b.attemptNumber);
  }
}

// ── Postgres backend ────────────────────────────────────────────────────────

/** Test-only fault injection points (MB-00B faultAt pattern). */
export type AttemptStoreFaultStage = 'before-write' | 'after-write' | 'commit';

export interface PostgresAttemptStoreOptions {
  faultAt?: AttemptStoreFaultStage;
}

function throwFault(stage: AttemptStoreFaultStage): void {
  throw new Error(`FAULT_INJECTED:${stage}`);
}

interface AttemptRow {
  id: string;
  proposal_id: string;
  trade_request_id: string;
  attempt_number: string;
  provider_name: string;
  trading_mode: string;
  wallet_pubkey: string | null;
  idempotency_key: string;
  message_hash: string | null;
  signature: string | null;
  phase: TransactionAttemptPhase;
  outcome_status: AttemptOutcomeStatus | null;
  outcome_error: string | null;
  execution_id: string | null;
  release_proof: string | null;
  quarantine_reason: string | null;
  created_at: Date;
  updated_at: Date;
  resolved_at: Date | null;
}

function rowToAttempt(r: AttemptRow): StoredTransactionAttempt {
  return {
    id: r.id,
    proposalId: r.proposal_id,
    tradeRequestId: r.trade_request_id,
    attemptNumber: Number(r.attempt_number),
    providerName: r.provider_name,
    tradingMode: r.trading_mode,
    walletPubkey: r.wallet_pubkey,
    idempotencyKey: r.idempotency_key,
    messageHash: r.message_hash,
    signature: r.signature,
    phase: r.phase,
    outcomeStatus: r.outcome_status,
    outcomeError: r.outcome_error,
    executionId: r.execution_id,
    releaseProof: r.release_proof,
    quarantineReason: r.quarantine_reason,
    createdAt: r.created_at.getTime(),
    updatedAt: r.updated_at.getTime(),
    resolvedAt: r.resolved_at ? r.resolved_at.getTime() : null,
  };
}

const ATTEMPT_COLUMNS = `id, proposal_id, trade_request_id, attempt_number, provider_name, trading_mode,
  wallet_pubkey, idempotency_key, message_hash, signature, phase, outcome_status, outcome_error,
  execution_id, release_proof, quarantine_reason, created_at, updated_at, resolved_at`;

export class PostgresTransactionAttemptStore implements TransactionAttemptStore {
  constructor(
    private readonly pool: Pool,
    private readonly options: PostgresAttemptStoreOptions = {},
  ) {}

  private fault(stage: AttemptStoreFaultStage): void {
    if (this.options.faultAt === stage) throwFault(stage);
  }

  private async lockByRequest(client: PoolClientLike, tradeRequestId: string): Promise<void> {
    // Serialize attempt lifecycle decisions per trade request (prepare /
    // release / recovery races). One row-level lock on the existing rows; the
    // partial UNIQUE index on live phases backstops the empty case.
    await client.query(
      `SELECT id FROM transaction_attempts WHERE trade_request_id = $1 ORDER BY attempt_number FOR UPDATE`,
      [tradeRequestId],
    );
  }

  async prepareAttempt(input: PrepareAttemptInput): Promise<StoredTransactionAttempt> {
    assertValidPrepareInput(input);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      this.fault('before-write');
      await this.lockByRequest(client, input.tradeRequestId);
      const existing = await client.query<AttemptRow>(
        `SELECT ${ATTEMPT_COLUMNS} FROM transaction_attempts WHERE trade_request_id = $1 ORDER BY attempt_number ASC`,
        [input.tradeRequestId],
      );
      for (const row of existing.rows) {
        validateNewAttemptAllowed(rowToAttempt(row));
      }
      const attemptNumber = existing.rows.reduce((m, r) => Math.max(m, Number(r.attempt_number)), 0) + 1;
      const inserted = await client.query<AttemptRow>(
        `INSERT INTO transaction_attempts
           (proposal_id, trade_request_id, attempt_number, provider_name, trading_mode,
            wallet_pubkey, idempotency_key, phase, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'PREPARED', to_timestamp($8/1000.0), to_timestamp($8/1000.0))
         RETURNING ${ATTEMPT_COLUMNS}`,
        [
          input.proposalId,
          input.tradeRequestId,
          attemptNumber,
          input.providerName,
          input.tradingMode,
          input.walletPubkey ?? null,
          input.idempotencyKey,
          input.now,
        ],
      );
      this.fault('after-write');
      await client.query('COMMIT');
      logger.info(
        {
          event: 'ATTEMPT_PREPARED',
          attemptId: inserted.rows[0].id,
          tradeRequestId: input.tradeRequestId,
          attemptNumber,
          provider: input.providerName,
        },
        'Durable pre-broadcast attempt identity created (MB-00C)',
      );
      return rowToAttempt(inserted.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw translatePgError(err, input.tradeRequestId);
    } finally {
      client.release();
    }
  }

  async recordProgression(
    attemptId: string,
    phase: 'MESSAGE_BUILT' | 'SIGNED' | 'BROADCAST_STARTED' | 'SIGNATURE_RETURNED',
    payload: AttemptProgressionPayload | undefined,
    now: number,
  ): Promise<StoredTransactionAttempt> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      this.fault('before-write');
      const current = await this.lockById(client, attemptId);
      if (
        attemptPhaseRank(phase) <= attemptPhaseRank(current.phase) &&
        (payload?.messageHash === undefined || current.messageHash !== null) &&
        (payload?.signature === undefined || current.signature !== null)
      ) {
        if (payload?.messageHash !== undefined && current.messageHash !== null && current.messageHash !== payload.messageHash) {
          throw refusal('ATTEMPT_MESSAGE_HASH_CONFLICT', `ATTEMPT_MESSAGE_HASH_CONFLICT(${attemptId}): message hash already bound to a different value`);
        }
        if (payload?.signature !== undefined && current.signature !== null && current.signature !== payload.signature) {
          throw refusal('ATTEMPT_SIGNATURE_CONFLICT', `ATTEMPT_SIGNATURE_CONFLICT(${attemptId}): signature already bound to a different value`);
        }
        await client.query('COMMIT');
        return current;
      }
      const merged = validateAttemptTransition(current, {
        phase,
        messageHash: payload?.messageHash,
        signature: payload?.signature,
        updatedAt: now,
      });
      const updated = await client.query<AttemptRow>(
        `UPDATE transaction_attempts SET
           phase = $2, message_hash = $3, signature = $4, updated_at = to_timestamp($5/1000.0),
           resolved_at = CASE WHEN $2 IN ('CONFIRMED','FAILED','RELEASED','QUARANTINED')
                              THEN COALESCE(resolved_at, to_timestamp($5/1000.0)) ELSE resolved_at END
         WHERE id = $1
         RETURNING ${ATTEMPT_COLUMNS}`,
        [attemptId, merged.phase, merged.messageHash, merged.signature, now],
      );
      if (updated.rowCount !== 1) {
        throw new Error(`ATTEMPT_CONVERGENCE_NOT_PERSISTED(${attemptId}): the progression update wrote zero rows`);
      }
      this.fault('after-write');
      this.fault('commit');
      await client.query('COMMIT');
      return rowToAttempt(updated.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw translatePgError(err);
    } finally {
      client.release();
    }
  }

  async bindExecution(
    attemptId: string,
    binding: AttemptExecutionBinding,
    now: number,
  ): Promise<StoredTransactionAttempt> {
    if (!binding.executionId) {
      throw refusal('ATTEMPT_INPUT_INVALID', `ATTEMPT_INPUT_INVALID(${attemptId}): bindExecution requires an executionId`);
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      this.fault('before-write');
      const current = await this.lockById(client, attemptId);
      const phase: TransactionAttemptPhase =
        binding.outcomeStatus === 'CONFIRMED'
          ? 'CONFIRMED'
          : binding.outcomeStatus === 'FAILED'
            ? 'FAILED'
            : 'AMBIGUOUS';
      const merged = validateAttemptTransition(current, {
        phase,
        executionId: binding.executionId,
        signature: binding.signature,
        outcomeStatus: binding.outcomeStatus,
        outcomeError: binding.outcomeError ?? null,
        updatedAt: now,
      });
      const updated = await client.query<AttemptRow>(
        `UPDATE transaction_attempts SET
           phase = $2, execution_id = $3, signature = COALESCE($4, signature),
           outcome_status = $5, outcome_error = $6, updated_at = to_timestamp($7/1000.0),
           resolved_at = CASE WHEN $2 IN ('CONFIRMED','FAILED')
                              THEN COALESCE(resolved_at, to_timestamp($7/1000.0)) ELSE resolved_at END
         WHERE id = $1
         RETURNING ${ATTEMPT_COLUMNS}`,
        [attemptId, merged.phase, merged.executionId, merged.signature, merged.outcomeStatus, merged.outcomeError, now],
      );
      if (updated.rowCount !== 1) {
        throw new Error(`ATTEMPT_CONVERGENCE_NOT_PERSISTED(${attemptId}): the binding update wrote zero rows`);
      }
      this.fault('after-write');
      this.fault('commit');
      await client.query('COMMIT');
      const bound = rowToAttempt(updated.rows[0]);
      logger.info(
        {
          event: 'ATTEMPT_BOUND',
          attemptId,
          executionId: binding.executionId,
          outcomeStatus: binding.outcomeStatus,
          phase: bound.phase,
        },
        'Attempt bound to its execution row (MB-00C identity chain)',
      );
      return bound;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw translatePgError(err);
    } finally {
      client.release();
    }
  }

  async advanceToExecutionOutcome(
    attemptId: string,
    outcome: { outcomeStatus: AttemptOutcomeStatus; outcomeError?: string },
    now: number,
  ): Promise<StoredTransactionAttempt> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      this.fault('before-write');
      const current = await this.lockById(client, attemptId);
      // Idempotent: re-reporting the SAME definitive outcome on an already
      // terminal row is a no-op (see the in-memory backend).
      if (
        isTerminalAttemptPhase(current.phase) &&
        current.outcomeStatus === outcome.outcomeStatus &&
        (current.phase === 'CONFIRMED' || current.phase === 'FAILED')
      ) {
        await client.query('COMMIT');
        return current;
      }
      const phase: TransactionAttemptPhase =
        outcome.outcomeStatus === 'CONFIRMED'
          ? 'CONFIRMED'
          : outcome.outcomeStatus === 'FAILED'
            ? 'FAILED'
            : 'AMBIGUOUS';
      const merged = validateAttemptTransition(current, {
        phase,
        outcomeStatus: outcome.outcomeStatus,
        outcomeError: outcome.outcomeError ?? null,
        updatedAt: now,
      });
      if (merged.phase === current.phase && merged.outcomeStatus === current.outcomeStatus) {
        await client.query('COMMIT');
        return current;
      }
      const updated = await client.query<AttemptRow>(
        `UPDATE transaction_attempts SET
           phase = $2, outcome_status = $3, outcome_error = $4, updated_at = to_timestamp($5/1000.0),
           resolved_at = CASE WHEN $2 IN ('CONFIRMED','FAILED')
                              THEN COALESCE(resolved_at, to_timestamp($5/1000.0)) ELSE resolved_at END
         WHERE id = $1
         RETURNING ${ATTEMPT_COLUMNS}`,
        [attemptId, merged.phase, merged.outcomeStatus, merged.outcomeError, now],
      );
      if (updated.rowCount !== 1) {
        throw new Error(`ATTEMPT_CONVERGENCE_NOT_PERSISTED(${attemptId}): the outcome update wrote zero rows`);
      }
      this.fault('after-write');
      this.fault('commit');
      await client.query('COMMIT');
      return rowToAttempt(updated.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw translatePgError(err);
    } finally {
      client.release();
    }
  }

  async releaseAttempt(attemptId: string, releaseProof: string, now: number): Promise<StoredTransactionAttempt> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      this.fault('before-write');
      const current = await this.lockById(client, attemptId);
      const merged = validateAttemptTransition(current, {
        phase: 'RELEASED',
        releaseProof,
        updatedAt: now,
      });
      const updated = await client.query<AttemptRow>(
        `UPDATE transaction_attempts SET
           phase = 'RELEASED', release_proof = $2, updated_at = to_timestamp($3/1000.0),
           resolved_at = COALESCE(resolved_at, to_timestamp($3/1000.0))
         WHERE id = $1
         RETURNING ${ATTEMPT_COLUMNS}`,
        [attemptId, merged.releaseProof, now],
      );
      if (updated.rowCount !== 1) {
        throw new Error(`ATTEMPT_CONVERGENCE_NOT_PERSISTED(${attemptId}): the release update wrote zero rows`);
      }
      this.fault('after-write');
      this.fault('commit');
      await client.query('COMMIT');
      logger.warn(
        { event: 'ATTEMPT_RELEASED', attemptId, tradeRequestId: current.tradeRequestId, proof: releaseProof },
        'Attempt safely released with documented proof (MB-00C) — provably never landed',
      );
      return rowToAttempt(updated.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw translatePgError(err);
    } finally {
      client.release();
    }
  }

  async quarantineAttempt(attemptId: string, reason: string, now: number): Promise<StoredTransactionAttempt> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      this.fault('before-write');
      const current = await this.lockById(client, attemptId);
      const merged = validateAttemptTransition(current, {
        phase: 'QUARANTINED',
        quarantineReason: reason,
        updatedAt: now,
      });
      const updated = await client.query<AttemptRow>(
        `UPDATE transaction_attempts SET
           phase = 'QUARANTINED', quarantine_reason = $2, updated_at = to_timestamp($3/1000.0),
           resolved_at = COALESCE(resolved_at, to_timestamp($3/1000.0))
         WHERE id = $1
         RETURNING ${ATTEMPT_COLUMNS}`,
        [attemptId, merged.quarantineReason, now],
      );
      if (updated.rowCount !== 1) {
        throw new Error(`ATTEMPT_CONVERGENCE_NOT_PERSISTED(${attemptId}): the quarantine update wrote zero rows`);
      }
      this.fault('after-write');
      this.fault('commit');
      await client.query('COMMIT');
      logger.error(
        { event: 'ATTEMPT_QUARANTINED', attemptId, tradeRequestId: current.tradeRequestId, reason },
        'Attempt quarantined — evidence incomplete, contradictory or unattributable; the risk gate stays unresolved',
      );
      return rowToAttempt(updated.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw translatePgError(err);
    } finally {
      client.release();
    }
  }

  async getById(attemptId: string): Promise<StoredTransactionAttempt | null> {
    const r = await this.pool.query<AttemptRow>(
      `SELECT ${ATTEMPT_COLUMNS} FROM transaction_attempts WHERE id = $1`,
      [attemptId],
    );
    return r.rows.length > 0 ? rowToAttempt(r.rows[0]) : null;
  }

  async getByRequestId(tradeRequestId: string): Promise<StoredTransactionAttempt | null> {
    const r = await this.pool.query<AttemptRow>(
      `SELECT ${ATTEMPT_COLUMNS} FROM transaction_attempts WHERE trade_request_id = $1 ORDER BY attempt_number DESC LIMIT 1`,
      [tradeRequestId],
    );
    return r.rows.length > 0 ? rowToAttempt(r.rows[0]) : null;
  }

  async getBySignature(signature: string): Promise<StoredTransactionAttempt | null> {
    const r = await this.pool.query<AttemptRow>(
      `SELECT ${ATTEMPT_COLUMNS} FROM transaction_attempts WHERE signature = $1 LIMIT 1`,
      [signature],
    );
    return r.rows.length > 0 ? rowToAttempt(r.rows[0]) : null;
  }

  async getByExecutionId(executionId: string): Promise<StoredTransactionAttempt | null> {
    const r = await this.pool.query<AttemptRow>(
      `SELECT ${ATTEMPT_COLUMNS} FROM transaction_attempts WHERE execution_id = $1 LIMIT 1`,
      [executionId],
    );
    return r.rows.length > 0 ? rowToAttempt(r.rows[0]) : null;
  }

  async listByRequestId(tradeRequestId: string): Promise<StoredTransactionAttempt[]> {
    const r = await this.pool.query<AttemptRow>(
      `SELECT ${ATTEMPT_COLUMNS} FROM transaction_attempts WHERE trade_request_id = $1 ORDER BY attempt_number ASC`,
      [tradeRequestId],
    );
    return r.rows.map(rowToAttempt);
  }

  async listUnresolvedAttempts(limit: number): Promise<StoredTransactionAttempt[]> {
    const r = await this.pool.query<AttemptRow>(
      `SELECT ${ATTEMPT_COLUMNS} FROM transaction_attempts
        WHERE phase IN ('BROADCAST_STARTED','SIGNATURE_RETURNED','AMBIGUOUS')
        ORDER BY created_at ASC LIMIT $1`,
      [Math.max(0, limit)],
    );
    return r.rows.map(rowToAttempt);
  }

  async listReleasablePreBroadcastAttempts(limit: number): Promise<StoredTransactionAttempt[]> {
    const r = await this.pool.query<AttemptRow>(
      `SELECT ${ATTEMPT_COLUMNS} FROM transaction_attempts
        WHERE phase IN ('PREPARED','MESSAGE_BUILT','SIGNED')
        ORDER BY created_at ASC LIMIT $1`,
      [Math.max(0, limit)],
    );
    return r.rows.map(rowToAttempt);
  }

  async countUnresolvedAttempts(): Promise<number> {
    const r = await this.pool.query(
      `SELECT COUNT(*)::text AS n FROM transaction_attempts
        WHERE phase IN ('BROADCAST_STARTED','SIGNATURE_RETURNED','AMBIGUOUS','QUARANTINED')`,
    );
    return Number(r.rows[0].n);
  }

  private async lockById(client: PoolClientLike, attemptId: string): Promise<StoredTransactionAttempt> {
    const r = await client.query<AttemptRow>(
      `SELECT ${ATTEMPT_COLUMNS} FROM transaction_attempts WHERE id = $1 FOR UPDATE`,
      [attemptId],
    );
    if (r.rows.length === 0) {
      throw refusal('ATTEMPT_NOT_FOUND', `ATTEMPT_NOT_FOUND(${attemptId})`);
    }
    return rowToAttempt(r.rows[0]);
  }
}

/** Minimal structural type so the store compiles without importing pg client types. */
interface PoolClientLike {
  query<T = unknown>(sql: string, values?: unknown[]): Promise<{ rowCount: number | null; rows: T[] }>;
}

/**
 * Translates raw PostgreSQL errors into the typed refusal surface where the
 * durable boundary (migration 025) refused a transition the application layer
 * also refuses — the two layers must agree, and the typed error makes the
 * caller's failure lane deterministic.
 */
function translatePgError(err: unknown, tradeRequestId?: string): Error {
  const message = err instanceof Error ? err.message : String(err);
  if (
    message.includes('transaction_attempts_live_unique') ||
    message.includes('transaction_attempts_identity_immutable') ||
    message.includes('transaction_attempts_lifecycle') ||
    message.includes('transaction_attempts_no_delete') ||
    message.includes('transaction_attempts_request_number_unique')
  ) {
    return new TransactionAttemptRefusalError(
      'ATTEMPT_INVALID_TRANSITION',
      `ATTEMPT_DURABLE_BOUNDARY_REFUSED${tradeRequestId ? `(tradeRequest=${tradeRequestId})` : ``}: ${message}`,
    );
  }
  if (err instanceof TransactionAttemptRefusalError) return err;
  return err instanceof Error ? err : new Error(message);
}
