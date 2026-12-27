/**
 * MB-00C — broadcast-attempt recovery: the restart/reconciliation pass.
 *
 * Heals EVERY persisted attempt lifecycle state after a crash or an
 * ambiguous provider response, without ever inventing financial facts:
 *
 *   PREPARED / MESSAGE_BUILT / SIGNED            → safely RELEASED (proof:
 *     the provider records BROADCAST_STARTED BEFORE calling sendTransaction
 *     and refuses to send when that write fails, so a lower phase PROVES the
 *     broadcast call was never started). A signature on a pre-broadcast
 *     phase is a contract violation → QUARANTINED, never released.
 *     MB-00C-R1 (C-01): the release is a CAS on the exact predecessor phase
 *     re-verified under the row lock — an attempt whose broadcast
 *     authorization was committed after the scan CANNOT be released; the
 *     unresolved obligation is preserved. Attempts whose idempotency lock is
 *     still held (actively executing, C-05 item 4) are SKIPPED, never raced.
 *
 *   BROADCAST_STARTED / SIGNATURE_RETURNED / AMBIGUOUS (with signature):
 *     - an executions row already carries the signature → the attempt is
 *       bound/advanced to THAT row's status (CONFIRMED/FAILED terminal;
 *       SUBMITTED/UNKNOWN stay ambiguous observations);
 *     - no executions row → the reconciler resolves the signature and the
 *       execution row is created from the durable attempt identity
 *       (executedAt = the attempt's creation time — the durable submission
 *       basis); booking itself stays with the canonical MB-00B passes
 *       (repair queue + bookingAuthorized) — this module creates NO
 *       accounting evidence of its own;
 *     - the proposal context is missing → QUARANTINED (cannot be attributed);
 *     - the signature belongs to a DIFFERENT trade request/proposal →
 *       QUARANTINED (two identities claim one transaction).
 *
 *   BROADCAST_STARTED without a signature → stays unresolved (aged
 *     diagnostics): without the chain identifier there is no authoritative
 *     resolution and nothing is invented. The documented manual procedure
 *     binds a signature (set-once) and the next pass takes over.
 *
 * Idempotency: every transition is validated against the persisted row
 * (duplicate/out-of-order callbacks are no-ops; concurrent workers
 * serialize — the loser re-reads terminal state and no-ops). No sleep, no
 * retry loops: a pass that cannot resolve leaves the attempt untouched and
 * the unresolved obligation visible to the gate.
 */
import { randomUUID } from 'crypto';
import { ExecutionStore, StoredExecution, FailedTxExpenseStore, assertFailedExecutionBinding, buildFailedTxExpenseRecord } from '../state/executions';
import { ProposalStore } from '../state/proposals';
import {
  StoredTransactionAttempt,
  TransactionAttemptRefusalError,
  buildAttemptDiagnostics,
  AttemptDiagnostics,
  TransactionAttemptStore,
  ReleaseEvidence,
  ReleaseIfPhaseResult,
} from '../state/txAttempts';
import { Reconciler, ReconciliationResult } from './reconciliation';
import { logger } from '../utils/logger';

/**
 * MB-00C-R1 (C-05 item 4): the NON-MUTATING active-execution probe. When an
 * attempt's idempotency key is still LOCKED, an execution for it is actively
 * in flight — the recovery pass leaves it untouched (never races the live
 * worker) and the next pass revisits it.
 */
export interface RecoveryActiveExecutionProbe {
  isLocked(idempotencyKey: string): Promise<boolean>;
}

export interface AttemptRecoveryDeps {
  attempts: TransactionAttemptStore;
  executions: ExecutionStore;
  proposals: ProposalStore;
  reconciler: Reconciler;
  /** MB-00B-R3: immutable failed-fee expense ledger (optional, B-14 parity). */
  failedTxExpenses?: FailedTxExpenseStore;
  /** MB-00C-R1 (C-05 item 4): skip actively-executing attempts when wired. */
  idempotency?: RecoveryActiveExecutionProbe;
}

export interface AttemptRecoveryCounters {
  attemptsScanned: number;
  attemptsReleased: number;
  attemptsBound: number;
  attemptsExecutionsCreated: number;
  attemptsStillUnknown: number;
  attemptsQuarantined: number;
  attemptsErrors: number;
  /** MB-00C-R1 (C-05 item 4): attempts left untouched (actively executing). */
  attemptsSkippedActive: number;
}

export function emptyAttemptRecoveryCounters(): AttemptRecoveryCounters {
  return {
    attemptsScanned: 0,
    attemptsReleased: 0,
    attemptsBound: 0,
    attemptsExecutionsCreated: 0,
    attemptsStillUnknown: 0,
    attemptsQuarantined: 0,
    attemptsErrors: 0,
    attemptsSkippedActive: 0,
  };
}

export function mergeAttemptRecoveryCounters(
  into: AttemptRecoveryCounters,
  from: AttemptRecoveryCounters,
): AttemptRecoveryCounters {
  into.attemptsScanned += from.attemptsScanned;
  into.attemptsReleased += from.attemptsReleased;
  into.attemptsBound += from.attemptsBound;
  into.attemptsExecutionsCreated += from.attemptsExecutionsCreated;
  into.attemptsStillUnknown += from.attemptsStillUnknown;
  into.attemptsQuarantined += from.attemptsQuarantined;
  into.attemptsErrors += from.attemptsErrors;
  into.attemptsSkippedActive += from.attemptsSkippedActive;
  return into;
}

/**
 * One idempotent recovery pass. `limit` bounds the scan; the pass never
 * throws for a single bad attempt (Rule 23: errors are logged and counted;
 * the batch continues).
 */
export async function recoverBroadcastAttempts(
  deps: AttemptRecoveryDeps,
  limit: number,
  now: number = Date.now(),
): Promise<AttemptRecoveryCounters> {
  const result = emptyAttemptRecoveryCounters();

  /** MB-00C-R1 (C-05 item 4): true when an execution is actively in flight. */
  const isActive = async (attempt: StoredTransactionAttempt): Promise<boolean> => {
    if (!deps.idempotency) return false;
    try {
      return await deps.idempotency.isLocked(attempt.idempotencyKey);
    } catch (err) {
      // Probe failure NEVER releases anything (fail closed): the attempt is
      // treated as active and left untouched.
      logger.error(
        { event: 'ATTEMPT_RECOVERY_PROBE_FAILED', attemptId: attempt.id, err },
        'The active-execution probe threw — the attempt is left untouched (fail closed)',
      );
      return true;
    }
  };

  // Pass A: provable pre-broadcast attempts → safe release (documented
  // policy: a phase below BROADCAST_STARTED proves no send was issued).
  // MB-00C-R1 (C-01): the release is a CAS on the exact predecessor phase —
  // a stale pre-broadcast snapshot can never release an attempt whose
  // broadcast authorization was committed after the scan.
  const preBroadcast = await scanPastActive((n, excluded) => deps.attempts.listReleasablePreBroadcastAttempts(n, excluded), isActive, limit, result);
  for (const attempt of preBroadcast) {
    result.attemptsScanned += 1;
    if (await isActive(attempt)) {
      result.attemptsSkippedActive += 1;
      logger.info(
        {
          event: 'ATTEMPT_RECOVERY_SKIPPED_ACTIVE',
          attemptId: attempt.id,
          tradeRequestId: attempt.tradeRequestId,
          phase: attempt.phase,
        },
        'Attempt skipped — its idempotency lock is held (actively executing); the pass never races the live worker',
      );
      continue;
    }
    if (attempt.signature !== null && !(attempt.phase === 'SIGNED' && attempt.messageHash && attempt.recentBlockhash)) {
      // SIGNED with complete durable signing evidence is valid. A signature
      // on an earlier phase or incomplete signed evidence is a contradiction —
      // never released; quarantined for manual investigation.
      await quarantineSafely(deps, attempt, 'PRE_BROADCAST_SIGNATURE_CONTRACT_VIOLATION', result, now);
      continue;
    }
    const evidence: ReleaseEvidence = {
      reason: 'PROVABLY_NOT_BROADCAST',
      evidenceSource: `ATTEMPT_PHASE:${attempt.phase}`,
      observedAtMs: now,
      chainEvidence: null,
    };
    const release = await releaseIfPhaseSafely(deps, attempt, evidence, result, now);
    if (release === 'released') {
      result.attemptsReleased += 1;
    }
  }

  // Pass B: may-have-landed attempts → bind / create executions / quarantine.
  // MB-00C-R1 (C-05 item 4): actively executing attempts are skipped (never
  // raced); the scan already surfaces signature-bearing rows first (C-05
  // item 8) so aged signature-less obligations cannot starve resolvable ones.
  const unresolved = await scanPastActive((n, excluded) => deps.attempts.listUnresolvedAttempts(n, excluded), isActive, limit, result);
  for (const attempt of unresolved) {
    result.attemptsScanned += 1;
    if (await isActive(attempt)) {
      result.attemptsSkippedActive += 1;
      logger.info(
        {
          event: 'ATTEMPT_RECOVERY_SKIPPED_ACTIVE',
          attemptId: attempt.id,
          tradeRequestId: attempt.tradeRequestId,
          phase: attempt.phase,
        },
        'Attempt skipped — its idempotency lock is held (actively executing); the pass never races the live worker',
      );
      continue;
    }
    await resolveMayHaveLandedAttempt(deps, attempt, result, now);
  }

  return result;
}

/** Bounded lookahead: active rows do not consume the requested work slots.
 * Recheck before acting; the claim/release CAS is still the authority. */
async function scanPastActive(
  list: (limit: number, excluded: readonly string[]) => Promise<StoredTransactionAttempt[]>,
  active: (attempt: StoredTransactionAttempt) => Promise<boolean>,
  limit: number,
  result: AttemptRecoveryCounters,
): Promise<StoredTransactionAttempt[]> {
  const selected: StoredTransactionAttempt[] = [];
  const excluded: string[] = [];
  const budget = Math.max(256, limit * 4);
  while (selected.length < limit && excluded.length < budget) {
    const rows = await list(Math.min(limit - selected.length, budget - excluded.length), excluded);
    if (!rows.length) break;
    for (const row of rows) {
      excluded.push(row.id);
      if (await active(row)) {
        result.attemptsScanned += 1;
        result.attemptsSkippedActive += 1;
      } else selected.push(row);
    }
  }
  return selected;
}

/**
 * MB-00C-R1 (C-01): the CAS pre-broadcast release. Returns 'released' when
 * the attempt was released, 'preserved' when the persisted phase had already
 * moved past the provable pre-broadcast class (the unresolved obligation is
 * preserved — the broadcast authorization won the race), or 'error'.
 */
async function releaseIfPhaseSafely(
  deps: AttemptRecoveryDeps,
  attempt: StoredTransactionAttempt,
  evidence: ReleaseEvidence,
  result: AttemptRecoveryCounters,
  now: number,
): Promise<'released' | 'preserved' | 'error'> {
  let outcome: ReleaseIfPhaseResult;
  try {
    outcome = await deps.attempts.releaseAttemptIfPhase(attempt.id, [attempt.phase], evidence, now);
  } catch (err) {
    handleTransitionError(deps, attempt, err, result);
    return 'error';
  }
  if (outcome.released) {
    logger.warn(
      {
        event: 'ATTEMPT_RECOVERY_RELEASED',
        attemptId: attempt.id,
        tradeRequestId: attempt.tradeRequestId,
        phase: attempt.phase,
        reason: evidence.reason,
        evidenceSource: evidence.evidenceSource,
      },
      'Pre-broadcast attempt safely released (CAS predecessor verified) — the broadcast call was provably never started (MB-00C-R1)',
    );
    return 'released';
  }
  if (outcome.refusalReason === 'RELEASE_PREDECESSOR_MISMATCH') {
    // The persisted phase moved past the provable pre-broadcast class between
    // the scan and the release (the broadcast authorization won the race):
    // the unresolved obligation is PRESERVED — never released.
    logger.error(
      {
        event: 'ATTEMPT_RECOVERY_RELEASE_REFUSED_PHASE_MOVED',
        attemptId: attempt.id,
        tradeRequestId: attempt.tradeRequestId,
        currentPhase: outcome.attempt?.phase,
      },
      'The attempt left the provable pre-broadcast class before the CAS release — the broadcast authorization won; the unresolved obligation is preserved (MB-00C-R1 C-01)',
    );
    return 'preserved';
  }
  // ATTEMPT_TERMINAL (a concurrent worker converged/quarantined it) — the
  // loser no-ops; anything else is counted by the next pass.
  return 'preserved';
}

/** Structured diagnostics for unresolved attempts and aged obligations. */
export async function attemptRecoveryDiagnostics(
  deps: Pick<AttemptRecoveryDeps, 'attempts'>,
  now: number = Date.now(),
): Promise<AttemptDiagnostics> {
  const [mayHaveLanded, preBroadcast] = await Promise.all([
    deps.attempts.listUnresolvedAttempts(10_000),
    deps.attempts.listReleasablePreBroadcastAttempts(10_000),
  ]);
  return buildAttemptDiagnostics(mayHaveLanded, preBroadcast, now);
}

async function resolveMayHaveLandedAttempt(
  deps: AttemptRecoveryDeps,
  attempt: StoredTransactionAttempt,
  result: AttemptRecoveryCounters,
  now: number,
): Promise<void> {
  try {
    if (!attempt.signature) {
      // Crash after BROADCAST_STARTED but before the signature was returned
      // (or persisted). Without the chain identifier there is no
      // authoritative resolution: the attempt stays an unresolved, aged
      // obligation — never released, never resubmitted, never replaced.
      result.attemptsStillUnknown += 1;
      logger.error(
        {
          event: 'ATTEMPT_RECOVERY_UNRESOLVED_NO_SIGNATURE',
          attemptId: attempt.id,
          tradeRequestId: attempt.tradeRequestId,
          phase: attempt.phase,
          ageMs: now - attempt.createdAt,
        },
        'Broadcast started but no signature was persisted — the attempt stays an unresolved obligation (aged); manual signature binding is the documented resolution path',
      );
      return;
    }

    // R2: an old ambiguous send can have one already-bound UNKNOWN row
    // whose signature was left NULL. Preserve its immutable ID; never create
    // a competing execution to work around the binding.
    if (attempt.executionId !== null) {
      let bound = await deps.executions.getById(attempt.executionId);
      if (!bound || bound.tradeRequestId !== attempt.tradeRequestId || bound.proposalId !== attempt.proposalId) {
        await quarantineSafely(deps, attempt, 'BOUND_EXECUTION_IDENTITY_CONFLICT', result, now);
        return;
      }
      if (bound.txSignature === null) {
        const repaired = await deps.executions.recoverBoundSignature({
          attemptId: attempt.id, executionId: bound.id, proposalId: attempt.proposalId,
          tradeRequestId: attempt.tradeRequestId, signature: attempt.signature,
        });
        if (!repaired) {
          await quarantineSafely(deps, attempt, 'BOUND_SIGNATURE_RECOVERY_REFUSED', result, now);
          return;
        }
        bound = await deps.executions.getById(attempt.executionId);
      }
      if (!bound || bound.txSignature !== attempt.signature) {
        await quarantineSafely(deps, attempt, 'BOUND_SIGNATURE_CONFLICT', result, now);
        return;
      }
      await convergeAttemptToExecution(deps, attempt, bound, result, now);
      return;
    }

    const existing = await deps.executions.getBySignature(attempt.signature);
    if (existing) {
      await convergeAttemptToExecution(deps, attempt, existing, result, now);
      return;
    }

    // No execution row carries the signature: the crash happened between the
    // broadcast response and the execution persistence. Resolve the outcome
    // through THE existing reconciler, then create the execution row from the
    // durable attempt identity (never a second accounting implementation).
    const proposal = await deps.proposals.getById(attempt.proposalId);
    if (!proposal) {
      await quarantineSafely(deps, attempt, 'PROPOSAL_CONTEXT_MISSING', result, now);
      return;
    }

    const candidateId = randomUUID();
    const candidate: StoredExecution = {
      id: candidateId,
      proposalId: attempt.proposalId,
      tradeRequestId: attempt.tradeRequestId,
      txSignature: attempt.signature,
      status: 'UNKNOWN',
      executedAt: attempt.createdAt,
    };
    const r = await deps.reconciler.reconcile(candidate, {
      tokenMint: proposal.proposal.tokenMint,
      side: proposal.proposal.side,
    });

    if (r.status === 'STILL_UNKNOWN') {
      const exec = await createExecutionFromAttempt(deps, attempt, {
        status: 'UNKNOWN',
        error: r.error ?? 'ATTEMPT_RECOVERY_UNRESOLVED',
        result,
        now,
      });
      // The identity chain stays closed: the created row is bound to the
      // attempt (set-once) so the canonical passes converge via the binding.
      await convergeAttemptToExecution(deps, attempt, exec, result, now);
      return;
    }

    if (r.status === 'FAILED') {
      const exec = await createExecutionFromAttempt(deps, attempt, {
        status: 'FAILED',
        error: r.error ?? 'ONCHAIN_FAILED',
        result,
        now,
      });
      // MB-00B-R2 (B-14) parity: the verified fee of a landed-but-FAILED tx
      // is recorded immutably, BOUND to the genuine FAILED execution identity.
      if (exec.status === 'FAILED') await recordRecoveredFailedFee(deps, attempt, exec, r, now);
      await convergeAttemptToExecution(deps, attempt, exec, result, now);
      return;
    }

    // CONFIRMED — booked only when the exact evidence is complete (the same
    // exactUsable contract the runner enforces); otherwise the row is created
    // UNKNOWN (the repair queue keeps the obligation, nothing is fabricated).
    const exactUsable =
      typeof r.filledAmountSol === 'number' &&
      r.filledAmountSol > 0 &&
      typeof r.filledTokenAmount === 'number' &&
      r.filledTokenAmount > 0 &&
      typeof r.considerationLamports === 'string' &&
      /^\d+$/.test(r.considerationLamports) &&
      BigInt(r.considerationLamports) > 0n &&
      typeof r.walletDeltaLamports === 'string' &&
      /^-?\d+$/.test(r.walletDeltaLamports) &&
      typeof r.otherAttributedNetFlowLamports === 'string' &&
      /^-?\d+$/.test(r.otherAttributedNetFlowLamports) &&
      typeof r.feeLamports === 'string' &&
      /^\d+$/.test(r.feeLamports) &&
      typeof r.rentLamports === 'string' &&
      /^-?\d+$/.test(r.rentLamports) &&
      typeof r.tokenQuantityRaw === 'string' &&
      /^\d+$/.test(r.tokenQuantityRaw) &&
      BigInt(r.tokenQuantityRaw) > 0n &&
      typeof r.tokenDeltaRaw === 'string' &&
      /^-?\d+$/.test(r.tokenDeltaRaw) &&
      Number.isInteger(r.tokenDecimals);
    if (!exactUsable) {
      const exec = await createExecutionFromAttempt(deps, attempt, {
        status: 'UNKNOWN',
        error: 'FILL_AMOUNTS_UNAVAILABLE',
        result,
        now,
      });
      await convergeAttemptToExecution(deps, attempt, exec, result, now);
      return;
    }

    const exec = await createExecutionFromAttempt(deps, attempt, {
      status: 'CONFIRMED',
      result,
      now,
    });
    await convergeAttemptToExecution(deps, attempt, exec, result, now);
  } catch (err) {
    handleTransitionError(deps, attempt, err, result);
  }
}

/**
 * Converges an attempt whose signature already exists on an executions row.
 * A signature bound to a DIFFERENT trade request/proposal is a contradiction
 * — quarantined, never re-pointed.
 */
async function convergeAttemptToExecution(
  deps: AttemptRecoveryDeps,
  attempt: StoredTransactionAttempt,
  exec: StoredExecution,
  result: AttemptRecoveryCounters,
  now: number,
): Promise<void> {
  if (exec.tradeRequestId !== attempt.tradeRequestId || exec.proposalId !== attempt.proposalId) {
    await quarantineSafely(deps, attempt, 'SIGNATURE_IDENTITY_CONFLICT', result, now);
    return;
  }
  if (exec.status === 'CONFIRMED') {
    await bindAttemptOutcome(deps, attempt, exec.id, 'CONFIRMED', undefined, result, now);
    return;
  }
  if (exec.status === 'FAILED') {
    await bindAttemptOutcome(deps, attempt, exec.id, 'FAILED', exec.error ?? 'ONCHAIN_FAILED', result, now);
    return;
  }
  // SUBMITTED / UNKNOWN — bind the identity; the outcome stays an ambiguous
  // observation until the canonical passes resolve the execution.
  await bindAttemptOutcome(deps, attempt, exec.id, exec.status as 'SUBMITTED' | 'UNKNOWN', exec.error, result, now);
  result.attemptsStillUnknown += 1;
}

async function bindAttemptOutcome(
  deps: AttemptRecoveryDeps,
  attempt: StoredTransactionAttempt,
  executionId: string,
  outcomeStatus: 'CONFIRMED' | 'FAILED' | 'SUBMITTED' | 'UNKNOWN',
  outcomeError: string | undefined,
  result: AttemptRecoveryCounters,
  now: number,
): Promise<void> {
  try {
    await deps.attempts.bindExecution(
      attempt.id,
      {
        executionId,
        signature: attempt.signature,
        outcomeStatus,
        ...(outcomeError !== undefined ? { outcomeError } : {}),
      },
      now,
    );
    result.attemptsBound += 1;
    logger.info(
      {
        event: 'ATTEMPT_RECOVERY_BOUND',
        attemptId: attempt.id,
        tradeRequestId: attempt.tradeRequestId,
        executionId,
        outcomeStatus,
      },
      'Attempt converged to its execution identity (MB-00C recovery)',
    );
  } catch (err) {
    // A concurrent worker already converged the attempt (terminal) — the
    // loser re-reads and no-ops; a genuine contradiction quarantines.
    if (err instanceof TransactionAttemptRefusalError && err.reason === 'ATTEMPT_TERMINAL') {
      result.attemptsBound += 0; // idempotent no-op — already converged
      return;
    }
    handleTransitionError(deps, attempt, err, result);
  }
}

async function createExecutionFromAttempt(
  deps: AttemptRecoveryDeps,
  attempt: StoredTransactionAttempt,
  spec: { status: 'CONFIRMED' | 'FAILED' | 'UNKNOWN'; error?: string; result: AttemptRecoveryCounters; now: number },
): Promise<StoredExecution> {
  const candidate: StoredExecution = {
    id: randomUUID(),
    proposalId: attempt.proposalId,
    tradeRequestId: attempt.tradeRequestId,
    txSignature: attempt.signature,
    status: spec.status,
    ...(spec.error !== undefined ? { error: spec.error } : {}),
    // The attempt's creation time is the durable SUBMISSION basis (the
    // crash happened after the broadcast intent was persisted); the
    // accounting-date policy (B-08) is applied downstream by the canonical
    // booking path exactly as for any persisted execution row.
    executedAt: attempt.createdAt,
  };
  await deps.executions.save(candidate);
  // The durable save is idempotent by signature (ON CONFLICT DO NOTHING /
  // silent duplicate no-op): re-read so the binding uses the ACTUAL row —
  // two concurrent recovery workers can never bind a phantom id.
  const persisted = await deps.executions.getBySignature(attempt.signature!);
  if (!persisted) {
    throw new Error(
      `ATTEMPT_RECOVERY_EXECUTION_NOT_PERSISTED(attempt=${attempt.id}): the execution row for the recovered signature is missing after save`,
    );
  }
  if (persisted.proposalId !== attempt.proposalId || persisted.tradeRequestId !== attempt.tradeRequestId) {
    await quarantineSafely(deps, attempt, 'SIGNATURE_IDENTITY_CONFLICT', spec.result, spec.now);
    throw new Error('ATTEMPT_RECOVERY_EXECUTION_IDENTITY_CONFLICT');
  }
  if (persisted.id === candidate.id) spec.result.attemptsExecutionsCreated += 1;
  logger.warn(
    {
      event: 'ATTEMPT_RECOVERY_EXECUTION_CREATED',
      attemptId: attempt.id,
      tradeRequestId: attempt.tradeRequestId,
      executionId: persisted.id,
      status: spec.status,
      signature: attempt.signature,
    },
    'Execution row created from the durable attempt identity — accounting flows through the canonical MB-00B path',
  );
  return persisted;
}

async function recordRecoveredFailedFee(
  deps: AttemptRecoveryDeps,
  attempt: StoredTransactionAttempt,
  exec: StoredExecution,
  r: ReconciliationResult,
  _now: number,
): Promise<void> {
  if (!r.failedFeeLamports || !exec.txSignature) return;
  if (!deps.failedTxExpenses) {
    logger.error(
      {
        event: 'FAILED_TX_EXPENSE_UNRECORDED',
        tradeRequestId: attempt.tradeRequestId,
        txSignature: exec.txSignature,
        feeLamports: r.failedFeeLamports,
      },
      'Recovered failed-tx fee evidence present but no expense ledger is wired — manual accounting required',
    );
    return;
  }
  try {
    await assertFailedExecutionBinding(deps.executions, exec.id, exec.txSignature);
    const record = buildFailedTxExpenseRecord({
      executionId: exec.id,
      proposalId: exec.proposalId,
      tradeRequestId: exec.tradeRequestId,
      txSignature: exec.txSignature,
      feeLamports: r.failedFeeLamports,
      ...(r.verifiedFailedAtMs !== undefined ? { verifiedFailedAtMs: r.verifiedFailedAtMs } : {}),
      submissionTimeMs: exec.executedAt,
    });
    await deps.failedTxExpenses.recordFailedTxExpense(record);
    logger.warn(
      {
        event: 'ATTEMPT_RECOVERY_FAILED_TX_EXPENSE_RECORDED',
        attemptId: attempt.id,
        txSignature: exec.txSignature,
        feeLamports: r.failedFeeLamports,
      },
      'Recovered failed-transaction fee recorded as an immutable expense (no position created)',
    );
  } catch (err) {
    logger.error(
      {
        event: 'ATTEMPT_RECOVERY_FAILED_TX_EXPENSE_RECORD_FAILED',
        attemptId: attempt.id,
        txSignature: exec.txSignature,
        err,
      },
      'Failed to persist the recovered failed-transaction expense — the obligation stays visible to the completeness probe',
    );
  }
}

async function quarantineSafely(
  deps: AttemptRecoveryDeps,
  attempt: StoredTransactionAttempt,
  reason: string,
  result: AttemptRecoveryCounters,
  now: number,
): Promise<void> {
  try {
    await deps.attempts.quarantineAttempt(attempt.id, reason, now);
    result.attemptsQuarantined += 1;
  } catch (err) {
    handleTransitionError(deps, attempt, err, result);
  }
}

/**
 * Typed contract refusals that indicate CONTRADICTION (not benign
 * concurrency) quarantine the attempt; benign concurrency (another worker
 * already converged it) no-ops; everything else is counted as an error and
 * retried by the NEXT pass — never swallowed (Rule 23).
 */
function handleTransitionError(
  _deps: AttemptRecoveryDeps,
  attempt: StoredTransactionAttempt,
  err: unknown,
  result: AttemptRecoveryCounters,
): void {
  const message = String(err instanceof Error ? err.message : err);
  if (err instanceof TransactionAttemptRefusalError) {
    switch (err.reason) {
      case 'ATTEMPT_TERMINAL':
        return; // concurrent worker converged it first — idempotent no-op
      case 'ATTEMPT_SIGNATURE_CONFLICT':
      case 'ATTEMPT_EXECUTION_CONFLICT':
      case 'ATTEMPT_MESSAGE_HASH_CONFLICT':
        result.attemptsQuarantined += 1;
        logger.error(
          {
            event: 'ATTEMPT_QUARANTINED',
            attemptId: attempt.id,
            tradeRequestId: attempt.tradeRequestId,
            reason: err.reason,
          },
          'Attempt quarantined — contradictory identity evidence; the risk gate stays unresolved',
        );
        return;
      default:
        break;
    }
  }
  result.attemptsErrors += 1;
  logger.error(
    {
      event: 'ATTEMPT_RECOVERY_ERROR',
      attemptId: attempt.id,
      tradeRequestId: attempt.tradeRequestId,
      err: message,
    },
    'Attempt recovery threw — the attempt is left untouched and stays an unresolved obligation (retried by the next pass)',
  );
}
