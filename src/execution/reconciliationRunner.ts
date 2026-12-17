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

export function isReconciliationBookingAuthorized(
  options: ReconciliationRunnerOptions,
): boolean {
  if (options.bookingAuthorized !== true) return false;
  return process.env.NODE_ENV !== 'production';
}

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

    const pendingBookings = await this.executions.listPendingBookings(limit);
    for (const exec of pendingBookings) {
      result.scanned += 1;
      await this.resolveOne(exec, result, { alreadyConfirmed: true });
    }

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
      const evidence = buildExecutionEvidence(booking);

      const applied = await this.bookkeeper.applyConfirmedFill(booking);
      await this.executions.updateStatus(exec.id, 'CONFIRMED', r.error);
      await this.proposals.updateStatus(exec.proposalId, 'EXECUTED');
      result.resolved += 1;
      if (applied.alreadyBooked) {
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

  private async recordReconciledFailedFee(
    exec: StoredExecution,
    r: { failedFeeLamports?: string; verifiedFailedAtMs?: number },
  ): Promise<void> {
    if (!r.failedFeeLamports || !exec.txSignature) return;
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
