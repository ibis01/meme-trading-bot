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
} from '../state/txAttempts';
import { Reconciler, ReconciliationResult } from './reconciliation';
import { logger } from '../utils/logger';

export interface AttemptRecoveryDeps {
  attempts: TransactionAttemptStore;
  executions: ExecutionStore;
  proposals: ProposalStore;
  reconciler: Reconciler;
  /** MB-00B-R3: immutable failed-fee expense ledger (optional, B-14 parity). */
  failedTxExpenses?: FailedTxExpenseStore;
}

export interface AttemptRecoveryCounters {
  attemptsScanned: number;
  attemptsReleased: number;
  attemptsBound: number;
  attemptsExecutionsCreated: number;
  attemptsStillUnknown: number;
  attemptsQuarantined: number;
  attemptsErrors: number;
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

  // Pass A: provable pre-broadcast attempts → safe release (documented
  // policy: a phase below BROADCAST_STARTED proves no send was issued).
  const preBroadcast = await deps.attempts.listReleasablePreBroadcastAttempts(limit);
  for (const attempt of preBroadcast) {
    result.attemptsScanned += 1;
    if (attempt.signature !== null) {
      // A pre-broadcast phase with a signature is a contract violation —
      // never released; quarantined for manual investigation.
      await quarantineSafely(deps, attempt, 'PRE_BROADCAST_SIGNATURE_CONTRACT_VIOLATION', result, now);
      continue;
    }
    try {
      await deps.attempts.releaseAttempt(attempt.id, `PROVABLY_NOT_BROADCAST:${attempt.phase}`, now);
      result.attemptsReleased += 1;
      logger.warn(
        {
          event: 'ATTEMPT_RECOVERY_RELEASED',
          attemptId: attempt.id,
          tradeRequestId: attempt.tradeRequestId,
          phase: attempt.phase,
          proof: `PROVABLY_NOT_BROADCAST:${attempt.phase}`,
        },
        'Pre-broadcast attempt safely released — the broadcast call was provably never started (MB-00C)',
      );
    } catch (err) {
      handleTransitionError(deps, attempt, err, result);
    }
  }

  // Pass B: may-have-landed attempts → bind / create executions / quarantine.
  const unresolved = await deps.attempts.listUnresolvedAttempts(limit);
  for (const attempt of unresolved) {
    result.attemptsScanned += 1;
    await resolveMayHaveLandedAttempt(deps, attempt, result, now);
  }

  return result;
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
      await bindAttemptOutcome(deps, attempt, exec.id, 'UNKNOWN', r.error ?? 'ATTEMPT_RECOVERY_UNRESOLVED', result, now);
      result.attemptsStillUnknown += 1;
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
      await recordRecoveredFailedFee(deps, attempt, exec, r, now);
      await bindAttemptOutcome(deps, attempt, exec.id, 'FAILED', r.error ?? 'ONCHAIN_FAILED', result, now);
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
      /^\\d+$/.test(r.considerationLamports) &&
      BigInt(r.considerationLamports) > 0n &&
      typeof r.walletDeltaLamports === 'string' &&
      /^-?\\d+$/.test(r.walletDeltaLamports) &&
      typeof r.otherAttributedNetFlowLamports === 'string' &&
      /^-?\\d+$/.test(r.otherAttributedNetFlowLamports) &&
      typeof r.feeLamports === 'string' &&
      /^\\d+$/.test(r.feeLamports) &&
      typeof r.rentLamports === 'string' &&
      /^-?\\d+$/.test(r.rentLamports) &&
      typeof r.tokenQuantityRaw === 'string' &&
      /^\\d+$/.test(r.tokenQuantityRaw) &&
      BigInt(r.tokenQuantityRaw) > 0n &&
      typeof r.tokenDeltaRaw === 'string' &&
      /^-?\\d+$/.test(r.tokenDeltaRaw) &&
      Number.isInteger(r.tokenDecimals);
    if (!exactUsable) {
      const exec = await createExecutionFromAttempt(deps, attempt, {
        status: 'UNKNOWN',
        error: 'FILL_AMOUNTS_UNAVAILABLE',
        result,
        now,
      });
      await bindAttemptOutcome(deps, attempt, exec.id, 'UNKNOWN', 'FILL_AMOUNTS_UNAVAILABLE', result, now);
      result.attemptsStillUnknown += 1;
      return;
    }

    const exec = await createExecutionFromAttempt(deps, attempt, {
      status: 'CONFIRMED',
      result,
      now,
    });
    await bindAttemptOutcome(deps, attempt, exec.id, 'CONFIRMED', undefined, result, now);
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
  spec.result.attemptsExecutionsCreated += 1;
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
