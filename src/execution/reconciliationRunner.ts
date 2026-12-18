import { ExecutionStore, StoredExecution, FailedTxExpenseStore, assertFailedExecutionBinding, buildFailedTxExpenseRecord } from '../state/executions';
import { ProposalStore } from '../state/proposals';
import { Reconciler } from './reconciliation';
import { FillBookkeeper, FillBookingInput, buildExecutionEvidence } from './fillBookkeeper';
import { logger } from '../utils/logger';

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

  constructor(
    private readonly executions: ExecutionStore,
    private readonly proposals: ProposalStore,
    private readonly reconciler: Reconciler,
    private readonly bookkeeper: FillBookkeeper,
    options: ReconciliationRunnerOptions = {},
  ) {
    this.bookingAuthorized = isReconciliationBookingAuthorized(options);
    this.failedTxExpenses = options.failedTxExpenses;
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
    };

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

      if (applied.alreadyBooked) {
        // ── MB-00B-R4 (R4-03): CONVERGENCE BEFORE ANY FINALIZATION.
        // The convergence result is verified BEFORE the proposal is
        // promoted to EXECUTED and BEFORE any resolved/booked counter is
        // incremented — a zero-row write can never again be reported as a
        // successful financial resolution.
        //
        //   LEDGER + LEGACY provenance → markLegacyBooked: the typed
        //     convergence verifies the classification durably (rowCount +
        //     persisted post-state re-read).
        //   LEDGER + CANONICAL provenance → CANONICAL LEDGER RECOVERY: the
        //     pre-existing fill is the canonical bookkeeper's own evidence
        //     (position and accounting mutations already committed) with an
        //     incomplete execution stamp — converge the CANONICAL stamp
        //     through markBooked; the fill is NEVER mis-classified
        //     BOOKED_LEGACY.
        //   LEDGER + NULL provenance → unresolved: the fill's provenance
        //     cannot be established — an explicit UNRESOLVED, never a
        //     guessed classification (the repair queue keeps the row).
        //   CANONICAL → the canonical booking service already owns the
        //     completion; markBooked mirrors/converges the stamp with
        //     COALESCE semantics and the result is verified.
        if (applied.evidence === 'LEDGER') {
          if (applied.ledgerProvenance === 'LEGACY') {
            const convergence = await this.executions.markLegacyBooked(exec.id);
            if (convergence.kind !== 'LEGACY_VERIFIED') {
              result.bookingFailures += 1;
              result.errors += 1;
              logger.error(
                {
                  event: 'RECONCILE_LEGACY_CONVERGENCE_REFUSED',
                  tradeRequestId: exec.tradeRequestId,
                  convergence,
                },
                'Legacy convergence did not verify — proposal NOT promoted, no resolution counted, the obligation stays visible',
              );
              return;
            }
            // Financial completion proven. Promote the proposal NOW (never
            // before) and count the resolution (never before durable
            // success).
            await this.promoteProposalAfterVerifiedConvergence(exec, result);
            logger.info(
              { event: 'RECONCILE_BOOKING_IDEMPOTENT_SKIP', tradeRequestId: exec.tradeRequestId, evidence: applied.evidence, convergence: convergence.kind },
              'Fill already booked (legacy ledger convergence verified) — idempotent re-run, nothing double-counted',
            );
            return;
          }
          if (applied.ledgerProvenance === 'CANONICAL') {
            // CANONICAL LEDGER RECOVERY (R4-03 special case): the fill is
            // canonical bookkeeper evidence — require the financial
            // mutations it documents (its full derived amounts were
            // field-compared in stage 2) and converge the canonical stamp.
            const convergence = await this.executions.markBooked(exec.id, evidence, Date.now());
            if (convergence.kind !== 'BOOKED' && convergence.kind !== 'ALREADY_BOOKED') {
              result.bookingFailures += 1;
              result.errors += 1;
              logger.error(
                {
                  event: 'RECONCILE_CANONICAL_RECOVERY_REFUSED',
                  tradeRequestId: exec.tradeRequestId,
                  convergence,
                },
                'Canonical ledger recovery did not verify — proposal NOT promoted, the unresolved state is retained',
              );
              return;
            }
            await this.promoteProposalAfterVerifiedConvergence(exec, result);
            logger.info(
              { event: 'RECONCILE_CANONICAL_LEDGER_RECOVERY', tradeRequestId: exec.tradeRequestId, convergence: convergence.kind },
              'Canonical ledger evidence recovered into the canonical booking stamp — nothing double-applied',
            );
            return;
          }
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
        // CANONICAL verdict: the canonical booking service already owns the
        // completion. The markBooked mirror converges the stamp (COALESCE —
        // byte-identical replays) and its typed result is verified before
        // any finalization.
        const convergence = await this.executions.markBooked(exec.id, evidence, Date.now());
        if (convergence.kind !== 'BOOKED' && convergence.kind !== 'ALREADY_BOOKED') {
          result.bookingFailures += 1;
          result.errors += 1;
          logger.error(
            {
              event: 'RECONCILE_CANONICAL_CONVERGENCE_REFUSED',
              tradeRequestId: exec.tradeRequestId,
              convergence,
            },
            'Canonical booking stamp did not verify — proposal NOT promoted, no resolution counted',
          );
          return;
        }
        await this.promoteProposalAfterVerifiedConvergence(exec, result);
        logger.info(
          { event: 'RECONCILE_BOOKING_IDEMPOTENT_SKIP', tradeRequestId: exec.tradeRequestId, evidence: applied.evidence, convergence: convergence.kind },
          'Fill already booked (canonical booking verified) — idempotent re-run, nothing double-counted',
        );
        return;
      }

      // Fresh booking: the canonical bookkeeper owns the whole financial
      // completion inside ITS transaction (positions, ledger fill, PnL,
      // execution evidence + booked_at + uncertainty, proposal EXECUTED —
      // Postgres). The mirror markBooked is byte-identical (COALESCE); its
      // typed result is verified BEFORE the runner's own status finalization
      // and counters — the runner never independently finalizes financial
      // state outside the verified convergence.
      const convergence = await this.executions.markBooked(exec.id, evidence, Date.now());
      if (convergence.kind !== 'BOOKED' && convergence.kind !== 'ALREADY_BOOKED') {
        result.bookingFailures += 1;
        result.errors += 1;
        logger.error(
          {
            event: 'RECONCILE_BOOKING_CONVERGENCE_REFUSED',
            tradeRequestId: exec.tradeRequestId,
            convergence,
          },
          'Fresh booking did not verify — proposal NOT promoted, no resolution counted, the obligation stays visible',
        );
        return;
      }
      // Store-level status finalization — the network confirmation status is
      // durably CONFIRMED (a rejected convergence above keeps the row in the
      // repair queue while unresolved accounting stays visible).
      await this.executions.updateStatus(exec.id, 'CONFIRMED', r.error);
      // The proposal promotion: only AFTER the verified convergence. The
      // Postgres bookkeeper promoted inside its transaction (updateStatus is
      // then an idempotent re-assert); the in-memory bookkeeper relies on
      // this promotion — either way it never precedes proven completion.
      await this.promoteProposalAfterVerifiedConvergence(exec, result);
      result.booked += 1;
      logger.info(
        {
          event: 'RECONCILE_BOOKED',
          tradeRequestId: exec.tradeRequestId,
          signature: exec.txSignature,
          side: booking.side,
          considerationLamports: booking.considerationLamports,
          tokenQuantityRaw: booking.tokenQuantityRaw,
        },
        'Reconciled execution booked into positions/PnL via canonical bookkeeper (convergence verified)',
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
   * MB-00B-R4 (R4-03): the ONLY proposal-promotion path in the delayed
   * reconciliation flow — called exclusively AFTER the booking convergence
   * has been VERIFIED (BOOKED / ALREADY_BOOKED / LEGACY_VERIFIED). The
   * promotion is guarded (only bookable states promote) and the resolved
   * counter is incremented only here — never before durable financial
   * success.
   */
  private async promoteProposalAfterVerifiedConvergence(
    exec: StoredExecution,
    result: RunnerResult,
  ): Promise<void> {
    const proposal = await this.proposals.getById(exec.proposalId);
    if (!proposal) {
      logger.error(
        { event: 'RECONCILE_PROPOSAL_PROMOTION_REFUSED', tradeRequestId: exec.tradeRequestId, proposalId: exec.proposalId },
        'Financial convergence verified but the proposal does not exist — inspect manually',
      );
      result.resolved += 1;
      return;
    }
    // MB-00B-R2 (B-15) guarded promotion — only bookable states promote; a
    // REJECTED/PENDING proposal is never flipped to EXECUTED by the runner.
    if (['APPROVED', 'SUBMITTED', 'UNKNOWN', 'CONFIRMED'].includes(proposal.status)) {
      await this.proposals.updateStatus(exec.proposalId, 'EXECUTED');
    } else if (proposal.status !== 'EXECUTED') {
      logger.error(
        {
          event: 'RECONCILE_PROPOSAL_PROMOTION_REFUSED',
          tradeRequestId: exec.tradeRequestId,
          proposalId: exec.proposalId,
          proposalState: proposal.status,
        },
        'Financial convergence verified but the proposal is in a non-bookable state — inspect manually',
      );
    }
    result.resolved += 1;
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
  ): Promise<void> {
    if (!r.failedFeeLamports || !exec.txSignature) return; // no verified fee evidence — nothing invented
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
      return;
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
    }
  }
}
