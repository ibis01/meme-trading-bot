import { ExecutionStore, StoredExecution, FailedTxExpenseStore, assertFailedExecutionBinding, buildFailedTxExpenseRecord, ReconciliationConvergenceInput } from '../state/executions';
import { ProposalStore, synchronousProposalPromotion } from '../state/proposals';
import { Reconciler } from './reconciliation';
import { FillBookkeeper, FillBookingInput, buildExecutionEvidence } from './fillBookkeeper';
import { logger } from '../utils/logger';
import {
  TransactionAttemptStore,
  AttemptOutcomeStatus,
} from '../state/txAttempts';
import {
  recoverBroadcastAttempts,
  AttemptRecoveryCounters,
  RecoveryActiveExecutionProbe,
} from './attemptRecovery';

export interface RunnerResult {
  scanned: number;
  resolved: number;
  stillUnknown: number;
  errors: number;
  /** CONFIRMED executions booked into positions/PnL this pass. */
  booked: number;
  /** Booking attempts that failed — the rows stay in the repair queue. */
  bookingFailures: number;
  /**
   * MB-00A (acceptance item A-03): booking attempts REFUSED by the
   * authorization boundary — canonical accounting is prohibited, the rows
   * are left untouched. Every refusal is counted so an operator can see
   * that reconciliation is running in reconcile-only mode.
   */
  bookingUnauthorized: number;
  // ── MB-00C: broadcast-attempt recovery counters (0 when no ledger wired).
  attemptsScanned: number;
  /** Provable pre-broadcast attempts safely released. */
  attemptsReleased: number;
  /** Attempts converged to their execution identity. */
  attemptsBound: number;
  /** Execution rows created FROM the durable attempt identity. */
  attemptsExecutionsCreated: number;
  /** May-have-landed attempts still unresolved (aged obligations). */
  attemptsStillUnknown: number;
  /** Contradictory / unattributable attempts quarantined. */
  attemptsQuarantined: number;
  attemptsErrors: number;
  /** MB-00C-R1 (C-05 item 4): attempts left untouched (actively executing). */
  attemptsSkippedActive: number;
  /** MB-00C-R1 (C-05 items 1–3): FAILED-with-signature rows swept for a missing expense record. */
  failedExpenseScanned: number;
  /** Missing expense records healed this pass (verified fee evidence). */
  failedExpenseRecorded: number;
  /** FAILED rows whose expense could not yet be established — still visible. */
  failedExpenseUnresolved: number;
}

export interface ReconciliationRunnerOptions {
  /**
   * MB-00A (acceptance item A-03): EXPLICIT booking authorization for the
   * reconciliation runner. Default false. Leaving the runner unscheduled is
   * NOT a control — this flag is the control: without it the runner may
   * reconcile statuses but can never write canonical accounting evidence
   * (no applyConfirmedFill, no markBooked/markLegacyBooked, no proposal
   * EXECUTED promotion) through the unfinished reconciliation path.
   *
   * Even an explicit `true` is refused in production (NODE_ENV=production):
   * production automatic booking stays prohibited until MB-00B and MB-00C
   * are independently accepted. Tests may pass `true` to enable isolated
   * fixture execution (jest runs with NODE_ENV=test).
   */
  bookingAuthorized?: boolean;
  /**
   * MB-00B-R3 (finding 5): the immutable failed-transaction expense ledger.
   * When wired, a reconciled landed-but-FAILED transaction with verified
   * meta.fee evidence records an immutable expense BOUND to the genuine
   * FAILED execution identity — missing expense records must never linger
   * invisibly (finding 6: they would otherwise defeat completeness).
   * Expense recording is NOT canonical booking: it is not gated by
   * bookingAuthorized — it writes only the append-only expense ledger.
   */
  failedTxExpenses?: FailedTxExpenseStore;
  /**
   * MB-00C: the durable pre-broadcast transaction-attempt ledger. When
   * wired, runOnce opens with an ATTEMPT RECOVERY pass that safely releases
   * provable pre-broadcast attempts, converges may-have-landed attempts to
   * their execution identities (creating the missing execution rows through
   * the SAME reconciler — never a second accounting implementation), and
   * quarantines contradictions. Attempt lifecycle advancement is identity
   * bookkeeping and is NOT gated by bookingAuthorized; canonical booking
   * still goes exclusively through the gated passes below.
   */
  attempts?: TransactionAttemptStore;
  /**
   * MB-00C-R1 (C-05 item 4): the NON-MUTATING active-execution probe. When
   * wired, the attempt-recovery pass SKIPS attempts whose idempotency lock
   * is still held (an execution is actively in flight) — recovery never
   * races the live worker.
   */
  idempotency?: RecoveryActiveExecutionProbe;
}

/**
 * MB-00A (acceptance item A-03): the fail-closed booking authorization
 * boundary. Authorized only when BOTH hold:
 *   1. `bookingAuthorized: true` was passed EXPLICITLY (never by default),
 *   2. the process is not production.
 * No environment variable, config default or scheduling decision can turn
 * booking on: the flag must appear in code, and production code paths do
 * not pass it until MB-00B/MB-00C acceptance.
 */
export function isReconciliationBookingAuthorized(
  options: ReconciliationRunnerOptions,
): boolean {
  if (options.bookingAuthorized !== true) return false;
  return process.env.NODE_ENV !== 'production';
}

/**
 * P1-7 / Gate 1a: scans for unresolved executions and reconciles each one,
 * then books confirmed fills through THE canonical FillBookkeeper (the same
 * function the immediate confirm path uses).
 *
 * Invariants:
 *  - An execution is NEVER marked CONFIRMED without its fill being booked
 *    (or without knowing booking is impossible — then it stays unresolved).
 *  - MB-00A (acceptance item A-03): booking is FAIL-CLOSED by default. The
 *    runner authorizes canonical accounting only through the explicit
 *    ReconciliationRunnerOptions.bookingAuthorized flag, and never in
 *    production. Unauthorized runs reconcile but leave booking evidence
 *    untouched; every refused attempt is counted (bookingUnauthorized).
 *  - Re-running the runner for the same signature is idempotent: the
 *    bookkeeper's claim makes the second pass a no-op — no duplicate
 *    position fill, no double-counted PnL.
 *  - Booking failures leave the execution CONFIRMED-but-unbooked: the
 *    persistent repair queue. countUnresolved() includes those rows, so
 *    new BUYs stay blocked until the queue drains.
 *  - Rule 23: errors are logged, never swallowed; a single bad execution
 *    does not abort the batch. Rule 11: never resubmits.
 */
export class ReconciliationRunner {
  private readonly bookingAuthorized: boolean;
  private readonly failedTxExpenses?: FailedTxExpenseStore;
  private readonly attempts?: TransactionAttemptStore;
  private readonly idempotency?: RecoveryActiveExecutionProbe;
  private failedExpenseCursor?: { executedAt: number; id: string };

  constructor(
    private readonly executions: ExecutionStore,
    private readonly proposals: ProposalStore,
    private readonly reconciler: Reconciler,
    private readonly bookkeeper: FillBookkeeper,
    options: ReconciliationRunnerOptions = {},
  ) {
    this.bookingAuthorized = isReconciliationBookingAuthorized(options);
    this.failedTxExpenses = options.failedTxExpenses;
    this.attempts = options.attempts;
    this.idempotency = options.idempotency;
  }

  async runOnce(limit: number = 50): Promise<RunnerResult> {
    const result: RunnerResult = {
      scanned: 0,
      resolved: 0,
      stillUnknown: 0,
      errors: 0,
      booked: 0,
      bookingFailures: 0,
      bookingUnauthorized: 0,
      attemptsScanned: 0,
      attemptsReleased: 0,
      attemptsBound: 0,
      attemptsExecutionsCreated: 0,
      attemptsStillUnknown: 0,
      attemptsQuarantined: 0,
      attemptsErrors: 0,
      attemptsSkippedActive: 0,
      failedExpenseScanned: 0,
      failedExpenseRecorded: 0,
      failedExpenseUnresolved: 0,
    };

    // Pass 0 (MB-00C): broadcast-attempt recovery — heal every persisted
    // attempt lifecycle state BEFORE the execution passes so rows created
    // from a durable attempt identity are reconciled and booked in the SAME
    // run. Idempotent: re-running converges nothing twice.
    if (this.attempts) {
      const attemptResult: AttemptRecoveryCounters = await recoverBroadcastAttempts(
        {
          attempts: this.attempts,
          executions: this.executions,
          proposals: this.proposals,
          reconciler: this.reconciler,
          ...(this.failedTxExpenses !== undefined ? { failedTxExpenses: this.failedTxExpenses } : {}),
          ...(this.idempotency !== undefined ? { idempotency: this.idempotency } : {}),
        },
        limit,
      );
      result.scanned += attemptResult.attemptsScanned;
      result.attemptsScanned = attemptResult.attemptsScanned;
      result.attemptsReleased = attemptResult.attemptsReleased;
      result.attemptsBound = attemptResult.attemptsBound;
      result.attemptsExecutionsCreated = attemptResult.attemptsExecutionsCreated;
      result.attemptsStillUnknown = attemptResult.attemptsStillUnknown;
      result.attemptsQuarantined = attemptResult.attemptsQuarantined;
      result.attemptsErrors = attemptResult.attemptsErrors;
      result.attemptsSkippedActive = attemptResult.attemptsSkippedActive;
    }

    // Pass 1: repair-queue sweep — CONFIRMED-but-unbooked rows. These are
    // already final on-chain; they just need their fill booked (or, when
    // fills were never derivable, a fresh derivation attempt).
    const pendingBookings = await this.executions.listPendingBookings(limit);
    for (const exec of pendingBookings) {
      result.scanned += 1;
      await this.resolveOne(exec, result, { alreadyConfirmed: true });
    }

    // Pass 2: unresolved outcomes — SUBMITTED/UNKNOWN.
    const pending = await this.executions.listUnresolved(limit);
    for (const exec of pending) {
      result.scanned += 1;
      await this.resolveOne(exec, result, { alreadyConfirmed: false });
    }

    // Pass 3 (MB-00C-R1, C-05 items 1–3): the failed-fee EXPENSE COMPLETENESS
    // sweep. A crash between the FAILED execution persist and the expense
    // write used to leave a landed-and-failed transaction's fee obligation
    // INVISIBLE forever (listUnresolved excludes FAILED rows and the repair
    // queue is CONFIRMED-only). The sweep revisits every FAILED row carrying
    // a chain signature that has no expense record, re-derives the verified
    // fee through THE existing reconciler, and records it through THE
    // existing immutable expense store (identity-bound, idempotent) — never
    // a second accounting implementation, never an estimated fee. Rows whose
    // fee cannot (yet) be authoritatively established stay visible and
    // unresolved — nothing is invented.
    if (this.failedTxExpenses) {
      let failedRows = await this.executions.listFailedWithSignature(limit, this.failedExpenseCursor);
      if (failedRows.length === 0 && this.failedExpenseCursor !== undefined) {
        this.failedExpenseCursor = undefined;
        failedRows = await this.executions.listFailedWithSignature(limit);
      }
      for (const exec of failedRows) {
        this.failedExpenseCursor = { executedAt: exec.executedAt, id: exec.id };
        result.failedExpenseScanned += 1;
        if (!exec.txSignature) continue;
        try {
          if (await this.failedTxExpenses.hasFailedTxExpense(exec.txSignature)) {
            continue; // obligation already recorded — idempotent no-op
          }
          const proposal = await this.proposals.getById(exec.proposalId);
          const context = proposal
            ? { tokenMint: proposal.proposal.tokenMint, side: proposal.proposal.side }
            : null;
          const r = await this.reconciler.reconcile(exec, context);
          if (r.status === 'FAILED' && r.failedFeeLamports && exec.txSignature) {
            const recorded = await this.recordReconciledFailedFee(exec, r);
            if (recorded) result.failedExpenseRecorded += 1;
            else { result.failedExpenseUnresolved += 1; result.errors += 1; }
            continue;
          }
          if (r.status === 'CONFIRMED') {
            // A FAILED-labeled row whose chain evidence says CONFIRMED is a
            // classification anomaly — the sweep never books (booking stays
            // with the gated passes); the anomaly stays visible.
            logger.error(
              {
                event: 'FAILED_EXPENSE_SWEEP_STATUS_ANOMALY',
                tradeRequestId: exec.tradeRequestId,
                txSignature: exec.txSignature,
              },
              'The failed-expense sweep found chain evidence contradicting the FAILED status — left untouched for the canonical passes (never booked here)',
            );
            result.failedExpenseUnresolved += 1;
            continue;
          }
          result.failedExpenseUnresolved += 1;
          logger.warn(
            {
              event: 'FAILED_EXPENSE_STILL_UNVERIFIABLE',
              tradeRequestId: exec.tradeRequestId,
              txSignature: exec.txSignature,
            },
            'The failed-fee expense could not (yet) be authoritatively established — the obligation stays visible and unresolved (never estimated)',
          );
        } catch (err) {
          result.failedExpenseUnresolved += 1;
          result.errors += 1;
          logger.error(
            { event: 'FAILED_EXPENSE_SWEEP_ERROR', tradeRequestId: exec.tradeRequestId, err },
            'The failed-fee expense sweep threw for one row — the obligation stays visible (retried by the next pass)',
          );
        }
      }
    }

    return result;
  }

  private async resolveOne(
    exec: StoredExecution,
    result: RunnerResult,
    opts: { alreadyConfirmed: boolean },
  ): Promise<void> {
    try {
      const proposal = await this.proposals.getById(exec.proposalId);
      const context = proposal
        ? { tokenMint: proposal.proposal.tokenMint, side: proposal.proposal.side }
        : null;

      const r = await this.reconciler.reconcile(exec, context);

      if (r.status === 'STILL_UNKNOWN') {
        result.stillUnknown += 1;
        if (opts.alreadyConfirmed && r.error) {
          logger.warn(
            { event: 'RECONCILE_REPAIR_UNRESOLVED', tradeRequestId: exec.tradeRequestId, error: r.error },
            'Booked-pending execution could not be re-resolved — stays in repair queue',
          );
        }
        return;
      }

      if (r.status === 'FAILED') {
        // MB-00B-R3 (finding 5): the FAILED status is written FIRST so the
        // expense binds to a genuine FAILED execution identity.
        await this.executions.updateStatus(exec.id, 'FAILED', r.error);
        await this.proposals.updateStatus(exec.proposalId, 'FAILED');
        await this.recordReconciledFailedFee(exec, r);
        // MB-00C: a bound attempt is advanced to its now-definitive outcome
        // (identity bookkeeping — the obligation leaves the attempt gate).
        await this.advanceBoundAttempt(exec.id, 'FAILED', r.error);
        result.resolved += 1;
        logger.info(
          { event: 'RECONCILED', tradeRequestId: exec.tradeRequestId, status: 'FAILED' },
          'Execution reconciled',
        );
        return;
      }

      // CONFIRMED — but without derivable EXACT fills we do NOT accept it.
      // Marking CONFIRMED without booking positions/PnL is exactly the bug
      // this gate eliminates. MB-00B: booking requires the exact integer
      // amounts (lamports / base units) — a reconciler that cannot derive
      // them keeps the execution unresolved (no float booking, ever).
      // MB-00B-R1 (B-02): the AUTHORITATIVE SIGNED wallet delta (and the
      // attributed other flow and the SIGNED token delta) are required —
      // magnitude reconstructions are not accepted.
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
        result.stillUnknown += 1;
        if (!opts.alreadyConfirmed) {
          await this.executions.updateStatus(
            exec.id,
            'UNKNOWN',
            'FILL_AMOUNTS_UNAVAILABLE',
          );
        }
        logger.error(
          { event: 'RECONCILE_FILL_UNAVAILABLE', tradeRequestId: exec.tradeRequestId, error: r.error },
          'Confirmed on-chain but exact fills not derivable — kept unresolved, no fabricated booking',
        );
        return;
      }

      // ── MB-00A (acceptance item A-03): fail-closed booking authorization
      // boundary. Canonical accounting through the unfinished reconciliation
      // runner is PROHIBITED unless explicitly authorized (and impossible
      // in production regardless). The refusal happens BEFORE any store
      // write: the execution keeps its current status, stays visible in the
      // repair/unresolved queue, and carries no booking evidence.
      if (!this.bookingAuthorized) {
        result.bookingUnauthorized += 1;
        logger.error(
          {
            event: 'RECONCILE_BOOKING_UNAUTHORIZED',
            tradeRequestId: exec.tradeRequestId,
            stage: opts.alreadyConfirmed ? 'repair-queue' : 'unresolved',
          },
          'Booking authorization boundary: canonical accounting via the unfinished reconciliation runner is PROHIBITED — row left untouched (MB-00A A-03; production booking gated on MB-00B/MB-00C acceptance)',
        );
        return;
      }

      const booking: FillBookingInput = {
        executionId: exec.id,
        proposalId: exec.proposalId,
        tradeRequestId: exec.tradeRequestId,
        tokenMint: context!.tokenMint,
        side: context!.side,
        considerationLamports: r.considerationLamports!,
        feeLamports: r.feeLamports!,
        rentLamports: r.rentLamports!,
        walletDeltaLamports: r.walletDeltaLamports!,
        otherAttributedNetFlowLamports: r.otherAttributedNetFlowLamports!,
        tokenQuantityRaw: r.tokenQuantityRaw!,
        tokenDeltaRaw: r.tokenDeltaRaw!,
        tokenDecimals: r.tokenDecimals!,
        txSignature: exec.txSignature,
        executedAt: exec.executedAt,
        ...(r.verifiedExecutedAtMs !== undefined
          ? { verifiedExecutedAtMs: r.verifiedExecutedAtMs }
          : {}),
      };
      // The exact execution evidence is derived ONCE from the booking input
      // (buildExecutionEvidence) so the bookkeeper's in-transaction write
      // and any markBooked replay are byte-identical (A-02 conflict rules
      // compare exact text).
      const evidence = buildExecutionEvidence(booking);

      const applied = await this.bookkeeper.applyConfirmedFill(booking);

      // ── MB-00B-R5 (R5-01): THE ONE AUTHORITATIVE CONVERGENCE TRANSACTION.
      // Every convergence path below goes through executions.converge-
      // Reconciliation(): ONE transaction (or one event-loop-atomic block in
      // memory) that locks and validates the execution AND the proposal rows
      // plus the relevant ledger evidence, applies or verifies the booking
      // classification, promotes the proposal ONLY after the financial
      // convergence is established, verifies the affected rows, and commits.
      // Any refusal or failure ROLLS THE WHOLE CONVERGENCE BACK — the
      // historical crash window (a classified execution with an unpromoted
      // proposal) is closed, and R5-02 holds: a refused promotion is NEVER
      // reported resolved; success is counted only after committed
      // convergence.
      let convergenceInput: ReconciliationConvergenceInput;
      let freshBooking = false;
      if (applied.alreadyBooked) {
        //   LEDGER + LEGACY provenance → converge the legacy classification.
        //   LEDGER + CANONICAL provenance → CANONICAL LEDGER RECOVERY: the
        //     pre-existing fill is the canonical bookkeeper's own evidence
        //     (position and accounting mutations already committed) with an
        //     incomplete execution stamp — converge the CANONICAL stamp; the
        //     fill is NEVER mis-classified BOOKED_LEGACY.
        //   LEDGER + NULL provenance → unresolved: the fill's provenance
        //     cannot be established — an explicit UNRESOLVED, never a
        //     guessed classification (the repair queue keeps the row).
        //   CANONICAL → the canonical booking service already owns the
        //     completion; the convergence verifies the persisted stamp.
        if (applied.evidence === 'LEDGER') {
          if (applied.ledgerProvenance === 'LEGACY') {
            convergenceInput = { mode: 'LEGACY', executionId: exec.id };
          } else if (applied.ledgerProvenance === 'CANONICAL') {
            convergenceInput = { mode: 'CANONICAL', executionId: exec.id, evidence, bookedAt: Date.now() };
          } else {
            // NULL provenance: the fill's provenance cannot be established —
            // fail closed into the repair queue (never guessed).
            result.bookingFailures += 1;
            result.errors += 1;
            logger.error(
              {
                event: 'RECONCILE_LEDGER_PROVENANCE_UNKNOWN',
                tradeRequestId: exec.tradeRequestId,
              },
              'Ledger evidence provenance cannot be established — no classification, no promotion, the obligation stays visible',
            );
            return;
          }
        } else {
          convergenceInput = { mode: 'CANONICAL', executionId: exec.id, evidence, bookedAt: Date.now() };
        }
      } else {
        // Fresh booking: the canonical bookkeeper owns the whole FINANCIAL
        // completion inside ITS transaction (positions, ledger fill, PnL,
        // execution evidence + booked_at + uncertainty, proposal EXECUTED —
        // Postgres). The convergence below is the authoritative completion
        // verification: it re-verifies the persisted state and closes any
        // residual finalization atomically with the promotion — never
        // duplicating the accounting or applying the fill twice.
        freshBooking = true;
        convergenceInput = { mode: 'CANONICAL', executionId: exec.id, evidence, bookedAt: Date.now() };
      }

      const convergence = await this.executions.convergeReconciliation(
        convergenceInput,
        synchronousProposalPromotion(this.proposals),
      );
      if (convergence.kind !== 'CONVERGED') {
        // MB-00B-R5 (R5-02): an explicit typed refusal — the proposal was
        // NOT promoted (missing proposal, non-bookable state, unauthorized
        // classification, quarantine). NOTHING is counted as resolved or
        // booked: the unresolved obligation stays visible and the
        // diagnostics carry the typed reason.
        result.bookingFailures += 1;
        result.errors += 1;
        logger.error(
          {
            event: 'RECONCILE_CONVERGENCE_REFUSED',
            tradeRequestId: exec.tradeRequestId,
            convergence,
          },
          'Reconciliation convergence refused — proposal NOT promoted, no resolution counted, the obligation stays visible',
        );
        return;
      }
      // Committed convergence — the ONLY place these counters are
      // incremented for a booking (R5-02: never before durable success).
      if (freshBooking) result.booked += 1;
      result.resolved += 1;
      // MB-00C: the execution is now CONFIRMED (booked) — a bound attempt
      // leaves the unresolved-obligation gate with its definitive outcome.
      await this.advanceBoundAttempt(exec.id, 'CONFIRMED');
      logger.info(
        {
          event: freshBooking ? 'RECONCILE_BOOKED' : 'RECONCILE_BOOKING_IDEMPOTENT_SKIP',
          tradeRequestId: exec.tradeRequestId,
          signature: exec.txSignature,
          side: booking.side,
          considerationLamports: booking.considerationLamports,
          tokenQuantityRaw: booking.tokenQuantityRaw,
          convergence: convergence.classification,
        },
        freshBooking
          ? 'Reconciled execution booked into positions/PnL via canonical bookkeeper (convergence committed)'
          : 'Fill already booked (convergence committed, nothing double-counted)',
      );
    } catch (err) {
      if (String(err instanceof Error ? err.message : err).startsWith('BOOKING_')) {
        result.bookingFailures += 1;
        result.errors += 1;
        logger.error(
          { event: 'REPAIR_QUEUE_BOOKING_FAILED', tradeRequestId: exec.tradeRequestId, err },
          'Booking failed — execution stays in the persistent repair queue; new BUYs blocked',
        );
        return;
      }
      result.errors += 1;
      logger.error(
        { event: 'RECONCILE_ERROR', tradeRequestId: exec.tradeRequestId, err },
        'Reconciliation threw',
      );
    }
  }

  /**
   * MB-00C: advances the attempt bound to this execution (if any) to the
   * execution's now-definitive outcome. Identity bookkeeping — best-effort
   * (logged, never thrown): a failure leaves the attempt non-terminal and
   * the NEXT recovery pass converges it from the persisted rows.
   */
  private async advanceBoundAttempt(
    executionId: string,
    outcomeStatus: 'CONFIRMED' | 'FAILED',
    outcomeError?: string,
  ): Promise<void> {
    if (!this.attempts) return;
    try {
      const attempt = await this.attempts.getByExecutionId(executionId);
      if (!attempt) return;
      await this.attempts.advanceToExecutionOutcome(
        attempt.id,
        { outcomeStatus: outcomeStatus as AttemptOutcomeStatus, ...(outcomeError !== undefined ? { outcomeError } : {}) },
        Date.now(),
      );
    } catch (err) {
      logger.error(
        {
          event: 'ATTEMPT_ADVANCE_FAILED',
          executionId,
          outcomeStatus,
          err,
        },
        'Attempt outcome advancement failed — the attempt stays an unresolved obligation (idempotently retried by the next recovery pass)',
      );
    }
  }

  /**
   * MB-00B-R3 (findings 3+5): immutable expense accounting for a reconciled
   * landed-but-FAILED transaction. Only verified exact fee evidence (the
   * failed tx's meta.fee) is recorded, BOUND to the genuine FAILED
   * execution identity; the accounting date follows the B-08 policy (the
   * chain-verified TOP-LEVEL blockTime when supplied, else the persisted
   * submission time — the observation time is never labeled chain-verified).
   * A binding refusal or a contradictory replay is logged and leaves the
   * immutable ledger untouched — the missing/contradicted obligation stays
   * visible to the completeness probe.
   */
  private async recordReconciledFailedFee(
    exec: StoredExecution,
    r: { failedFeeLamports?: string; verifiedFailedAtMs?: number },
  ): Promise<boolean> {
    if (!r.failedFeeLamports || !exec.txSignature) return false; // no verified fee evidence — nothing invented
    if (!this.failedTxExpenses) {
      logger.error(
        {
          event: 'FAILED_TX_EXPENSE_UNRECORDED',
          tradeRequestId: exec.tradeRequestId,
          txSignature: exec.txSignature,
          feeLamports: r.failedFeeLamports,
        },
        'Reconciled failed-transaction fee evidence present but no expense ledger is wired — manual accounting required',
      );
      return false;
    }
    try {
      await assertFailedExecutionBinding(this.executions, exec.id, exec.txSignature);
      const record = buildFailedTxExpenseRecord({
        executionId: exec.id,
        proposalId: exec.proposalId,
        tradeRequestId: exec.tradeRequestId,
        txSignature: exec.txSignature,
        feeLamports: r.failedFeeLamports,
        ...(r.verifiedFailedAtMs !== undefined ? { verifiedFailedAtMs: r.verifiedFailedAtMs } : {}),
        submissionTimeMs: exec.executedAt,
      });
      await this.failedTxExpenses.recordFailedTxExpense(record);
      logger.warn(
        {
          event: 'RECONCILE_FAILED_TX_EXPENSE_RECORDED',
          tradeRequestId: exec.tradeRequestId,
          txSignature: exec.txSignature,
          feeLamports: r.failedFeeLamports,
        },
        'Reconciled failed-transaction fee recorded as an immutable expense (no position created)',
      );
      return true;
    } catch (err) {
      logger.error(
        {
          event: 'RECONCILE_FAILED_TX_EXPENSE_RECORD_FAILED',
          tradeRequestId: exec.tradeRequestId,
          txSignature: exec.txSignature,
          err,
        },
        'Failed to persist the reconciled failed-transaction expense — the obligation stays visible to the completeness probe',
      );
      return false;
    }
  }
}
