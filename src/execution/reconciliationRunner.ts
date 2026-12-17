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
      // Store-level status finalization (the Postgres bookkeeper already did
      // this inside its transaction; the in-memory bookkeeper does not own
      // the stores). Both values are idempotent.
      await this.executions.updateStatus(exec.id, 'CONFIRMED', r.error);
      await this.proposals.updateStatus(exec.proposalId, 'EXECUTED');
      result.resolved += 1;
      if (applied.alreadyBooked) {
        // MB-00A: converge the classification with the evidence the
        // bookkeeper just verified.
        //   LEDGER    — a position_fills row from the legacy confirm path:
        //               record BOOKED_LEGACY WITHOUT any fabricated booking
        //               timestamp or financial data.
        //   CANONICAL — the bookkeeper had already booked this fill. The
        //               Postgres bookkeeper wrote booked_at + fill evidence
        //               inside its own transaction; markBooked mirrors that
        //               onto the execution row with COALESCE semantics, so
        //               the original evidence is preserved verbatim and the
        //               in-memory bookkeeper (which does not own the stores)
        //               still lands on the execution record.
        if (applied.evidence === 'LEDGER') {
          await this.executions.markLegacyBooked(exec.id);
        } else {
          await this.executions.markBooked(exec.id, evidence, Date.now());
        }
        logger.info(
          { event: 'RECONCILE_BOOKING_IDEMPOTENT_SKIP', tradeRequestId: exec.tradeRequestId, evidence: applied.evidence },
          'Fill already booked — idempotent re-run, nothing double-counted',
        );
        return;
      }
      // MB-00B: record the canonical booking evidence on the execution row
      // (the in-memory bookkeeper does not own the stores; the Postgres
      // bookkeeper wrote the same values inside its transaction — markBooked
      // uses COALESCE semantics and never overwrites real evidence).
      await this.executions.markBooked(exec.id, evidence, Date.now());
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
        'Reconciled execution booked into positions/PnL via canonical bookkeeper',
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
