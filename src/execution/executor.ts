import { randomUUID } from 'crypto';
import { RiskEngine } from '../risk/engine';
import { KillSwitchStore } from '../state/killSwitch';
import { PositionLedger } from '../state/positions/types';
import { ProposalStore, StoredProposal } from '../state/proposals';
import {
  ExecutionStore,
  StoredExecution,
  FailedTxExpenseStore,
  assertFailedExecutionBinding,
  buildFailedTxExpenseRecord,
} from '../state/executions';
import { PnlStore } from '../state/dailyPnl';
import { IdempotencyService } from '../infra/idempotency';
import { ExecutionProvider } from './types';
import { FillBookkeeper, FillBookingInput } from './fillBookkeeper';
import { logger } from '../utils/logger';

export interface TradeExecutorDeps {
  riskEngine: RiskEngine;
  killSwitch: KillSwitchStore;
  positions: PositionLedger;
  proposals: ProposalStore;
  executions: ExecutionStore;
  idempotency: IdempotencyService;
  provider: ExecutionProvider;
  pnl: PnlStore;
  bookkeeper: FillBookkeeper;
  failedTxExpenses?: FailedTxExpenseStore;
}

export type ExecuteResult =
  | { kind: 'CONFIRMED'; execution: StoredExecution }
  | { kind: 'SUBMITTED'; execution: StoredExecution }
  | { kind: 'UNKNOWN'; execution: StoredExecution }
  | { kind: 'FAILED'; reason: string };

export class TradeExecutor {
  constructor(private readonly deps: TradeExecutorDeps) {}

  private execKey(tradeRequestId: string): string {
    return `exec:${tradeRequestId}`;
  }

  async execute(proposal: StoredProposal): Promise<ExecuteResult> {
    const lock = await this.deps.idempotency.acquire(
      this.execKey(proposal.tradeRequestId),
      60_000,
    );
    if (!lock) {
      return { kind: 'FAILED', reason: 'EXECUTION_ALREADY_IN_PROGRESS' };
    }
    let submitStarted = false;
    try {
      const riskDecision = await this.deps.riskEngine.evaluate(proposal.proposal);
      if (!riskDecision.allowed) {
        await this.deps.idempotency.release(this.execKey(proposal.tradeRequestId));
        return { kind: 'FAILED', reason: riskDecision.reason ?? 'RISK_REJECTED' };
      }
      if (this.deps.killSwitch.isActive()) {
        await this.deps.idempotency.release(this.execKey(proposal.tradeRequestId));
        return { kind: 'FAILED', reason: 'KILL_SWITCH_ACTIVE' };
      }

      this.deps.provider.assertEnabled();

      submitStarted = true;
      const outcome = await this.deps.provider.execute({
        tradeRequestId: proposal.tradeRequestId,
        tokenMint: proposal.proposal.tokenMint,
        side: proposal.proposal.side,
        amountSol: proposal.proposal.amountSol,
        maxSlippageBps: proposal.proposal.expectedSlippageBps,
        maxPriceImpactBps: proposal.proposal.expectedPriceImpactBps,
      });

      const stored: StoredExecution = {
        id: randomUUID(),
        proposalId: proposal.id,
        tradeRequestId: proposal.tradeRequestId,
        txSignature: outcome.txSignature ?? null,
        status: outcome.status,
        error: outcome.error,
        executedAt: Date.now(),
      };

      if (outcome.txSignature) {
        const clash = await this.deps.executions.getBySignature(
          outcome.txSignature,
        );
        if (clash) {
          logger.error(
            {
              event: 'DUPLICATE_SIGNATURE',
              tradeRequestId: proposal.tradeRequestId,
              txSignature: outcome.txSignature,
            },
            'Duplicate tx signature — refusing to persist',
          );
          return { kind: 'FAILED', reason: 'DUPLICATE_TX_SIGNATURE' };
        }
      }

      await this.deps.executions.save(stored);

      if (outcome.status === 'FAILED') {
        await this.recordFailedTxExpense(proposal, stored, outcome);
      }

      if (outcome.status === 'CONFIRMED') {
        await this.deps.proposals.updateStatus(proposal.id, 'CONFIRMED');
        await this.bookConfirmedFill(proposal, stored, outcome);
        logger.info(
          {
            event: 'EXECUTION_CONFIRMED',
            tradeRequestId: proposal.tradeRequestId,
            txSignature: outcome.txSignature,
            provider: this.deps.provider.name,
          },
          'Execution confirmed',
        );
        return { kind: 'CONFIRMED', execution: stored };
      }

      if (outcome.status === 'SUBMITTED') {
        await this.deps.proposals.updateStatus(proposal.id, 'SUBMITTED');
        logger.info(
          {
            event: 'EXECUTION_SUBMITTED',
            tradeRequestId: proposal.tradeRequestId,
            txSignature: outcome.txSignature,
          },
          'Execution submitted — awaiting confirmation (reconcile later)',
        );
        return { kind: 'SUBMITTED', execution: stored };
      }

      if (outcome.status === 'UNKNOWN') {
        await this.deps.proposals.updateStatus(proposal.id, 'UNKNOWN');
        logger.error(
          {
            event: 'EXECUTION_UNKNOWN',
            tradeRequestId: proposal.tradeRequestId,
            error: outcome.error,
          },
          'Execution state UNKNOWN — lock retained, manual reconciliation required',
        );
        return { kind: 'UNKNOWN', execution: stored };
      }

      await this.deps.proposals.updateStatus(proposal.id, 'FAILED');
      logger.error(
        {
          event: 'EXECUTION_FAILED',
          tradeRequestId: proposal.tradeRequestId,
          error: outcome.error,
        },
        'Execution failed at provider',
      );
      return { kind: 'FAILED', reason: outcome.error ?? 'PROVIDER_FAILED' };
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'UNKNOWN';

      if (!submitStarted) {
        await this.deps.idempotency.release(
          this.execKey(proposal.tradeRequestId),
        );
        logger.error(
          {
            event: 'EXECUTION_ERROR_PRE_SUBMIT',
            tradeRequestId: proposal.tradeRequestId,
            err,
          },
          'Pre-submit error',
        );
        return { kind: 'FAILED', reason };
      }

      logger.error(
        {
          event: 'EXECUTION_ERROR_POST_SUBMIT',
          tradeRequestId: proposal.tradeRequestId,
          err,
        },
        'Post-submit error — recording as UNKNOWN',
      );
      const unknownStored: StoredExecution = {
        id: randomUUID(),
        proposalId: proposal.id,
        tradeRequestId: proposal.tradeRequestId,
        txSignature: null,
        status: 'UNKNOWN',
        error: reason,
        executedAt: Date.now(),
      };
      try {
        await this.deps.executions.save(unknownStored);
        await this.deps.proposals.updateStatus(proposal.id, 'UNKNOWN');
      } catch (saveErr) {
        logger.error(
          {
            event: 'UNKNOWN_PERSIST_FAILED',
            tradeRequestId: proposal.tradeRequestId,
            saveErr,
          },
          'Failed to persist UNKNOWN execution — this is severe, manual reconciliation needed',
        );
      }
      return { kind: 'UNKNOWN', execution: unknownStored };
    }
  }

  private async bookConfirmedFill(
    proposal: StoredProposal,
    execution: StoredExecution,
    outcome: {
      txSignature: string;
      considerationLamports?: string;
      feeLamports?: string;
      rentLamports?: string;
      walletDeltaLamports?: string;
      otherAttributedNetFlowLamports?: string;
      tokenQuantityRaw?: string;
      tokenDeltaRaw?: string;
      tokenDecimals?: number;
      verifiedExecutedAtMs?: number;
      status: string;
    },
  ): Promise<void> {
    try {
      if (
        outcome.considerationLamports === undefined ||
        outcome.feeLamports === undefined ||
        outcome.rentLamports === undefined ||
        outcome.walletDeltaLamports === undefined ||
        outcome.otherAttributedNetFlowLamports === undefined ||
        outcome.tokenDeltaRaw === undefined ||
        outcome.tokenQuantityRaw === undefined ||
        outcome.tokenDecimals === undefined ||
        BigInt(outcome.considerationLamports) <= 0n ||
        BigInt(outcome.tokenQuantityRaw) <= 0n
      ) {
        throw new Error(
          'UNUSABLE_FILL_AMOUNTS(signed fill evidence missing) — refusing to book a fabricated position',
        );
      }

      const booking: FillBookingInput = {
        executionId: execution.id,
        proposalId: proposal.id,
        tradeRequestId: proposal.tradeRequestId,
        tokenMint: proposal.proposal.tokenMint,
        side: proposal.proposal.side,
        considerationLamports: outcome.considerationLamports,
        feeLamports: outcome.feeLamports,
        rentLamports: outcome.rentLamports,
        walletDeltaLamports: outcome.walletDeltaLamports,
        otherAttributedNetFlowLamports: outcome.otherAttributedNetFlowLamports,
        tokenQuantityRaw: outcome.tokenQuantityRaw,
        tokenDeltaRaw: outcome.tokenDeltaRaw,
        tokenDecimals: outcome.tokenDecimals,
        txSignature: outcome.txSignature || execution.txSignature,
        executedAt: execution.executedAt,
        ...(outcome.verifiedExecutedAtMs !== undefined
          ? { verifiedExecutedAtMs: outcome.verifiedExecutedAtMs }
          : {}),
      };

      const applied = await this.deps.bookkeeper.applyConfirmedFill(booking);
      if (applied.alreadyBooked) {
        if (applied.evidence === 'LEDGER') {
          await this.deps.executions.markLegacyBooked(execution.id);
        }
        logger.info(
          {
            event: 'BOOKING_IDEMPOTENT_SKIP',
            tradeRequestId: proposal.tradeRequestId,
            evidence: applied.evidence,
          },
          'Fill already booked — idempotent re-run, nothing double-counted',
        );
        return;
      }
      logger.info(
        {
          event: 'FILL_BOOKED',
          tradeRequestId: proposal.tradeRequestId,
          side: proposal.proposal.side,
          considerationLamports: booking.considerationLamports,
          tokenQuantityRaw: booking.tokenQuantityRaw,
        },
        'Confirmed fill booked via canonical bookkeeper (exact accounting)',
      );
    } catch (err) {
      logger.error(
        {
          event: 'LEDGER_RECONCILE_FAILED',
          tradeRequestId: proposal.tradeRequestId,
          err,
        },
        'Booking failed — execution stays CONFIRMED-but-unbooked (persistent repair queue; new BUYs blocked until drained)',
      );
    }
  }

  private async recordFailedTxExpense(
    proposal: StoredProposal,
    execution: StoredExecution,
    outcome: { txSignature: string; failedFeeLamports?: string; verifiedFailedAtMs?: number },
  ): Promise<void> {
    if (
      !outcome.failedFeeLamports ||
      !/^\d+$/.test(outcome.failedFeeLamports) ||
      !outcome.txSignature ||
      outcome.txSignature === ''
    ) {
      return;
    }
    if (!this.deps.failedTxExpenses) {
      logger.error(
        {
          event: 'FAILED_TX_EXPENSE_UNRECORDED',
          tradeRequestId: proposal.tradeRequestId,
          txSignature: outcome.txSignature,
          feeLamports: outcome.failedFeeLamports,
        },
        'Verified failed-tx fee evidence present but no expense ledger is wired — manual accounting required',
      );
      return;
    }
    try {
      await assertFailedExecutionBinding(this.deps.executions, execution.id, outcome.txSignature);
      const record = buildFailedTxExpenseRecord({
        executionId: execution.id,
        proposalId: proposal.id,
        tradeRequestId: proposal.tradeRequestId,
        txSignature: outcome.txSignature,
        feeLamports: outcome.failedFeeLamports,
        ...(outcome.verifiedFailedAtMs !== undefined ? { verifiedFailedAtMs: outcome.verifiedFailedAtMs } : {}),
        submissionTimeMs: execution.executedAt,
      });
      await this.deps.failedTxExpenses.recordFailedTxExpense(record);
      logger.warn(
        {
          event: 'FAILED_TX_EXPENSE_RECORDED',
          tradeRequestId: proposal.tradeRequestId,
          txSignature: outcome.txSignature,
          feeLamports: outcome.failedFeeLamports,
          verifiedTime: record.verifiedAtMs !== undefined ? 'chain-verified' : 'uncertain(submission-date policy)',
        },
        'Verified failed-transaction fee recorded as an immutable expense (no position created)',
      );
    } catch (err) {
      logger.error(
        {
          event: 'FAILED_TX_EXPENSE_RECORD_FAILED',
          tradeRequestId: proposal.tradeRequestId,
          err,
        },
        'Failed to persist the failed-transaction expense — the execution row still records the failure',
      );
    }
  }
}
