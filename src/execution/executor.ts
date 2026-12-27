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
import { config } from '../config';
import { ExecutionProvider, ExecutionStatus } from './types';
import { FillBookkeeper, FillBookingInput, buildExecutionEvidence } from './fillBookkeeper';
import { synchronousProposalPromotion } from '../state/proposals';
import { logger } from '../utils/logger';
import {
  TransactionAttemptStore,
  StoredTransactionAttempt,
  PRE_BROADCAST_PHASES,
  attemptMayHaveLanded,
} from '../state/txAttempts';

export interface TradeExecutorDeps {
  riskEngine: RiskEngine;
  killSwitch: KillSwitchStore;
  positions: PositionLedger;
  proposals: ProposalStore;
  executions: ExecutionStore;
  idempotency: IdempotencyService;
  provider: ExecutionProvider;
  pnl: PnlStore;
  /**
   * MB-00B: THE canonical fill bookkeeper — the immediate confirm path
   * books through the SAME accounting engine as the reconciliation runner
   * (one atomic transaction, identity binding, exact integers).
   */
  bookkeeper: FillBookkeeper;
  /**
   * MB-00B-R2 (B-14): immutable exact expense ledger for VERIFIED
   * failed-transaction fees (the fee a landed-but-failed tx still paid).
   * Absent = expenses are not recorded (an error is logged when fee
   * evidence exists) — wiring the store is part of production bootstrap.
   */
  failedTxExpenses?: FailedTxExpenseStore;
  /**
   * MB-00C: the durable pre-broadcast transaction-attempt ledger. When
   * wired, the executor persists an immutable attempt identity BEFORE the
   * broadcast call (Stage 5.5), binds it to the persisted execution row and
   * records the observed outcome — a crash between submit-start and the
   * provider response can no longer leave an invisible obligation. The
   * composition roots ALWAYS wire it; a live provider refuses to broadcast
   * without it (assertEnabled). Unwired (legacy/test constructions) = the
   * pre-MB-00C behavior, unchanged.
   */
  attempts?: TransactionAttemptStore;
}

export type ExecuteResult =
  | { kind: 'CONFIRMED'; execution: StoredExecution }
  | { kind: 'SUBMITTED'; execution: StoredExecution }
  | { kind: 'UNKNOWN'; execution: StoredExecution }
  | { kind: 'UNKNOWN_ATTEMPT'; attemptId: string; reason: string }
  | { kind: 'REJECTED'; reason: string }
  | { kind: 'DUPLICATE'; execution: StoredExecution }
  | { kind: 'FAILED'; reason: string };

/**
 * Rule 11: executor honors a four-state submission model.
 * Rule 24: pre-submit failures release the idempotency lock (safe to retry).
 *          post-submit failures NEVER release the lock (retry could double-submit).
 */
export class TradeExecutor {
  constructor(private readonly deps: TradeExecutorDeps) {}

  private execKey(tradeRequestId: string): string {
    return `exec:${tradeRequestId}`;
  }

  async execute(proposal: StoredProposal): Promise<ExecuteResult> {
    // Stage 0: shadow proposals (Phase 1 scaffold) simulate with NO side
    // effects — no idempotency, no stores, no provider. NOTE: this runs
    // before the APPROVED check by design; nothing may set isShadow on a
    // live-trading path until that ordering is explicitly reviewed and
    // covered by tests.
    if (proposal.proposal.isShadow) {
      logger.info(
        {
          event: 'SHADOW_TRADE_SIMULATED',
          tokenMint: proposal.proposal.tokenMint,
          side: proposal.proposal.side,
        },
        'Shadow trade intercepted and logged',
      );
      return {
        kind: 'CONFIRMED',
        execution: {
          id: randomUUID(),
          proposalId: proposal.id,
          tradeRequestId: proposal.tradeRequestId,
          txSignature: 'shadow_sim',
          status: 'CONFIRMED',
          executedAt: Date.now(),
        },
      };
    }

    // Stage 1: VALIDATE (no side effects)
    if (proposal.status !== 'APPROVED') {
      return {
        kind: 'REJECTED',
        reason: `PROPOSAL_NOT_APPROVED:${proposal.status}`,
      };
    }

    // Stage 2: idempotency acquire
    const firstTime = await this.deps.idempotency.acquire(
      this.execKey(proposal.tradeRequestId),
    );
    if (!firstTime) {
      const existing = await this.deps.executions.getByRequestId(
        proposal.tradeRequestId,
      );
      if (existing) {
        if (existing.status === 'CONFIRMED')
          return { kind: 'CONFIRMED', execution: existing };
        if (existing.status === 'SUBMITTED')
          return { kind: 'SUBMITTED', execution: existing };
        if (existing.status === 'UNKNOWN')
          return { kind: 'UNKNOWN', execution: existing };
        return { kind: 'DUPLICATE', execution: existing };
      }
      return { kind: 'FAILED', reason: 'DUPLICATE_IN_FLIGHT' };
    }

    // Anything from here until `submitStarted = true` is pre-submit and safe
    // to release the lock on rejection. After that, the lock is NEVER released
    // automatically — a retry could double-submit.
    let submitStarted = false;
    /** MB-00C: the durable pre-broadcast attempt identity (null when unwired). */
    let attempt: StoredTransactionAttempt | null = null;

    try {
      // Stage 3: kill switch recheck (Rule 14) — side-aware (audit fix C2):
      // the switch blocks new risk (BUYs); SELLs stay available so /pause or
      // /emergency can never trap open positions with no way to flatten.
      if (proposal.proposal.side === 'BUY') {
        const ks = await this.deps.killSwitch.get();
        if (ks.active) {
          await this.deps.idempotency.release(
            this.execKey(proposal.tradeRequestId),
          );
          logger.warn(
            {
              event: 'EXECUTION_BLOCKED',
              tradeRequestId: proposal.tradeRequestId,
              reason: 'KILL_SWITCH_ACTIVE',
            },
            'Execution blocked by kill switch',
          );
          return { kind: 'REJECTED', reason: 'KILL_SWITCH_ACTIVE' };
        }
      }

      // Stage 4: risk re-evaluation (catches stale quotes)
      const fresh = await this.deps.riskEngine.evaluate(proposal.proposal);
      if (!fresh.allowed) {
        await this.deps.idempotency.release(
          this.execKey(proposal.tradeRequestId),
        );
        logger.warn(
          {
            event: 'EXECUTION_BLOCKED',
            tradeRequestId: proposal.tradeRequestId,
            reason: fresh.reason,
          },
          'Execution blocked by risk re-evaluation',
        );
        return { kind: 'REJECTED', reason: fresh.reason ?? 'RISK_REJECTED' };
      }

      // Stage 4.5 (SELL): resolve the position BEFORE submission so the
      // provider knows the exact token quantity to sell. Failing here is a
      // pre-submit rejection (safe to retry later, unlike a fill with no
      // position on record).
      let sellTokenAmount: number | undefined;
      let sellTokenAmountRaw: string | undefined;
      if (proposal.proposal.side === 'SELL') {
        // MB-00B: sizing is computed from the AUTHORITATIVE exact position
        // (integer base units) by exact bps arithmetic — floor, never
        // oversell. A position whose units cannot be established
        // (LEGACY_AMBIGUOUS) refuses to trade rather than being sized from
        // a float of unknown unit.
        const exactPosition = await this.deps.positions.getExact(
          proposal.proposal.tokenMint,
        );
        if (
          !exactPosition ||
          exactPosition.costBasisState !== 'EXACT' ||
          BigInt(exactPosition.quantityRaw) <= 0n
        ) {
          await this.deps.idempotency.release(
            this.execKey(proposal.tradeRequestId),
          );
          logger.warn(
            {
              event: 'SELL_NO_POSITION',
              tradeRequestId: proposal.tradeRequestId,
              tokenMint: proposal.proposal.tokenMint,
              ambiguous: exactPosition ? exactPosition.costBasisState : null,
            },
            'Sell rejected — no open position on record (or units ambiguous)',
          );
          return {
            kind: 'REJECTED',
            reason: exactPosition && exactPosition.costBasisState !== 'EXACT'
              ? 'POSITION_UNITS_AMBIGUOUS'
              : 'NO_OPEN_POSITION',
          };
        }
        // MB-00A (audit C4): fail closed. The sizing contract guarantees an
        // integer 1..10000 sellPercentBps on every SELL proposal; a missing
        // or out-of-range value is a contract violation and is REJECTED —
        // it is never silently defaulted to a full close here.
        const pct = proposal.proposal.sellPercentBps;
        if (pct === undefined || !Number.isInteger(pct) || pct < 1 || pct > 10_000) {
          await this.deps.idempotency.release(
            this.execKey(proposal.tradeRequestId),
          );
          logger.warn(
            {
              event: 'EXECUTION_BLOCKED',
              tradeRequestId: proposal.tradeRequestId,
              reason: 'INVALID_SELL_PERCENT_BPS',
              sellPercentBps: pct,
            },
            'Sell rejected — proposal violates the SELL sizing contract',
          );
          return { kind: 'REJECTED', reason: 'INVALID_SELL_PERCENT_BPS' };
        }
        const heldRaw = BigInt(exactPosition.quantityRaw);
        sellTokenAmountRaw = ((heldRaw * BigInt(pct)) / 10_000n).toString();
        // Display float for the legacy provider interface (derived, exact
        // raw remains authoritative via tokenAmountRaw).
        sellTokenAmount =
          Number(exactPosition.quantityRaw) > Number.MAX_SAFE_INTEGER
            ? undefined
            : Number(sellTokenAmountRaw) / 10 ** exactPosition.tokenDecimals;
      }

      // Stage 5: provider safety gate (Rule 34)
      this.deps.provider.assertEnabled();

      // ── Stage 5.5 (MB-00C): durable pre-broadcast identity. ────────────
      // The attempt row is persisted BEFORE the provider is invoked, so a
      // crash at ANY later point (mid-build, mid-sign, mid-send, before the
      // provider response) leaves a durable identity that names the
      // proposal, trade request, wallet/provider, idempotency key and
      // attempt number. A refusal here is PRE-broadcast (nothing was ever
      // sent): the idempotency lock is released and the rejection is safe
      // to retry — never a fabricated financial event.
      if (this.deps.attempts) {
        // MB-00C-R1 (C-05 item 10, defense in depth): a LIVE broadcast can
        // never run on a NON-DURABLE attempt ledger — an in-memory identity
        // would evaporate on restart and re-open the MB-00C blind spot.
        if (config.TRADING_MODE === 'live' && this.deps.attempts.durable !== true) {
          await this.deps.idempotency.release(
            this.execKey(proposal.tradeRequestId),
          );
          logger.error(
            {
              event: 'ATTEMPT_STORE_NOT_DURABLE',
              tradeRequestId: proposal.tradeRequestId,
            },
            'Live mode requires the DURABLE attempt ledger — refusing to prepare an identity that would not survive a restart',
          );
          return { kind: 'REJECTED', reason: 'ATTEMPT_STORE_NOT_DURABLE' };
        }
        try {
          attempt = await this.deps.attempts.prepareAttempt({
            proposalId: proposal.id,
            tradeRequestId: proposal.tradeRequestId,
            providerName: this.deps.provider.name,
            tradingMode: config.TRADING_MODE,
            walletPubkey: this.deps.provider.publicIdentity?.() ?? null,
            idempotencyKey: this.execKey(proposal.tradeRequestId),
            now: Date.now(),
          });
        } catch (err) {
          await this.deps.idempotency.release(
            this.execKey(proposal.tradeRequestId),
          );
          logger.error(
            {
              event: 'ATTEMPT_PREPARE_REFUSED',
              tradeRequestId: proposal.tradeRequestId,
              err,
            },
            'Durable attempt identity refused (a live attempt may already exist, the retry cap may be exhausted, or a live-mode attempt lacked its wallet identity) — no broadcast was started, the rejection is safe',
          );
          return { kind: 'REJECTED', reason: 'ATTEMPT_IDENTITY_REFUSED' };
        }
        logger.info(
          {
            event: 'ATTEMPT_PREPARED',
            attemptId: attempt.id,
            tradeRequestId: proposal.tradeRequestId,
            attemptNumber: attempt.attemptNumber,
            provider: attempt.providerName,
          },
          'Durable pre-broadcast attempt identity created (MB-00C)',
        );
      }

      // === POINT OF NO RETURN ===
      // From this line onward we DO NOT release the idempotency lock, even on
      // rejection, because a submission attempt may have reached the network.
      submitStarted = true;

      // Stage 6: SUBMIT — the ExecutionRequest carries the EXACT immutable
      // attempt id (MB-00C-R1 C-01): the provider claims the broadcast on
      // THIS attempt and every progression writes THIS row; the authority is
      // never resolved through a tradeRequestId lookup.
      let outcome = await this.deps.provider.execute({
        tradeRequestId: proposal.tradeRequestId,
        ...(attempt ? { attemptId: attempt.id } : {}),
        tokenMint: proposal.proposal.tokenMint,
        side: proposal.proposal.side,
        // MB-00A: amountSol is BUY sizing only — SELL requests carry no SOL
        // amount at all (the sizing contract was re-validated in Stage 4).
        amountSol:
          proposal.proposal.side === 'BUY'
            ? proposal.proposal.amountSol
            : undefined,
        tokenAmount: sellTokenAmount,
        // MB-00B: EXACT integer base units when the position is EXACT —
        // providers must prefer this over the float tokenAmount.
        tokenAmountRaw: sellTokenAmountRaw,
        maxSlippageBps: proposal.proposal.expectedSlippageBps,
        maxPriceImpactBps: proposal.proposal.expectedPriceImpactBps,
        quoteFetchedAt: proposal.proposal.quoteFetchedAt,
      });

      // R2: only persisted broadcast authority decides if a live outcome
      // represents a chain fact. A normal pre-submit refusal safely releases
      // its exact attempt (including a locally signed transaction). The local
      // signature is NOT landing evidence until the claim succeeded.
      let preBroadcastReleased = false;
      if (attempt?.tradingMode === 'live' && this.deps.attempts) {
        const current = await this.deps.attempts.getById(attempt.id);
        if (!current) throw new Error('ATTEMPT_IDENTITY_MISSING');
        if (PRE_BROADCAST_PHASES.includes(current.phase)) {
          if (outcome.status !== 'FAILED' || outcome.txSignature) {
            throw new Error('ATTEMPT_OUTCOME_REQUIRES_BROADCAST');
          }
          const now = Date.now();
          const release = await this.deps.attempts.releaseAttemptIfPhase(current.id, [current.phase], {
            reason: 'PROVABLY_NOT_BROADCAST',
            evidenceSource: `ATTEMPT_PHASE:${current.phase}`, observedAtMs: now,
          }, now);
          if (!release.released) throw new Error('ATTEMPT_RELEASE_PREDECESSOR_MOVED');
          preBroadcastReleased = true;
        } else if (attemptMayHaveLanded(current.phase)) {
          if (!current.signature) throw new Error('ATTEMPT_BROADCAST_IDENTITY_MISSING');
          if (outcome.txSignature !== current.signature) {
            // Never create a signature-less row or book a mismatched response.
            if (outcome.txSignature) await this.deps.attempts.quarantineAttempt(current.id, 'SIGNATURE_IDENTITY_CONFLICT', Date.now());
            outcome = { ...outcome, txSignature: current.signature, status: 'UNKNOWN', error: 'OUTCOME_SIGNATURE_UNVERIFIED' };
          }
        } else {
          throw new Error('ATTEMPT_OUTCOME_TERMINAL_CONFLICT');
        }
      }

      // Stage 7: Persist execution record. MB-00C-R1 (C-05 item 9): the
      // accounting date is the DURABLE SUBMISSION BASIS (the attempt's
      // creation time — the same basis the crash-recovery path uses), so a
      // transaction that lands carries the SAME accounting date whether or
      // not the process crashed: submission, preparation and verified chain
      // execution can never disagree across the two paths.
      const stored: StoredExecution = {
        id: randomUUID(),
        proposalId: proposal.id,
        tradeRequestId: proposal.tradeRequestId,
        txSignature: outcome.txSignature || null,
        status: outcome.status,
        error: outcome.error,
        executedAt: attempt ? attempt.createdAt : Date.now(),
      };

      // Duplicate signature guard (Rule 24)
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
          // MB-00C: the signature already belongs to ANOTHER execution — two
          // identities claim one transaction. The attempt is quarantined
          // (best-effort, never silent): the contradiction stays visible and
          // the risk gate stays unresolved.
          if (attempt && this.deps.attempts) {
            try {
              await this.deps.attempts.quarantineAttempt(
                attempt.id,
                'SIGNATURE_IDENTITY_CONFLICT',
                Date.now(),
              );
            } catch (qErr) {
              logger.error(
                {
                  event: 'ATTEMPT_QUARANTINE_FAILED',
                  attemptId: attempt.id,
                  err: qErr,
                },
                'Failed to quarantine the duplicate-signature attempt — the contradiction stays an unresolved obligation (recovery retried)',
              );
            }
          }
          // Keep the lock: this submission reached the network and produced a signature.
          return { kind: 'FAILED', reason: 'DUPLICATE_TX_SIGNATURE' };
        }
      }

      await this.deps.executions.save(stored);
      if (attempt?.tradingMode === 'live' && stored.txSignature) {
        const actual = await this.deps.executions.getBySignature(stored.txSignature);
        if (!actual || actual.id !== stored.id) throw new Error('ATTEMPT_EXECUTION_PERSISTENCE_CONFLICT');
      }

      // MB-00C: bind the durable attempt identity to its persisted execution
      // row and record the observed outcome. CONFIRMED/FAILED are terminal;
      // SUBMITTED/UNKNOWN stay ambiguous obligations (the recovery pass and
      // the reconciliation runner converge them from persisted state).
      if (attempt && !preBroadcastReleased) {
        await this.bindAttemptToExecution(attempt, stored, outcome);
      }

      // MB-00B-R2 (B-14): a transaction that landed and FAILED on-chain
      // still paid its network fee — the exact verified expense is recorded
      // immutably (idempotent by signature). NO position is ever created
      // for a failed trade: booking runs exclusively on CONFIRMED outcomes.
      if (outcome.status === 'FAILED') {
        await this.recordFailedTxExpense(proposal, stored, outcome);
      }

      if (outcome.status === 'CONFIRMED') {
        // MB-00B-R2 (B-15): network confirmation is NOT financial completion.
        // The proposal is marked CONFIRMED (landed on-chain, fill not yet
        // booked); EXECUTED is applied by the canonical bookkeeper ATOMICALLY
        // with the financial mutation — a crash between confirmation and
        // booking can never leave a proposal EXECUTED with unbooked money.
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
        // Pre-submit exception: safe to release the lock.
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

      // Post-submit exception: NEVER release the lock.
      logger.error(
        {
          event: 'EXECUTION_ERROR_POST_SUBMIT',
          tradeRequestId: proposal.tradeRequestId,
          err,
        },
        'Post-submit error — recording as UNKNOWN',
      );
      // R2: an exception after provider entry does not discard the
      // immutable signature of a may-have-landed attempt, and does not
      // create a second execution when a row was already persisted.
      let durableSignature: string | null = null;
      if (attempt?.tradingMode === 'live' && this.deps.attempts) {
        try {
          const current = await this.deps.attempts.getById(attempt.id);
          if (!current) throw new Error('ATTEMPT_IDENTITY_MISSING');
          if (PRE_BROADCAST_PHASES.includes(current.phase)) {
            const now = Date.now();
            const release = await this.deps.attempts.releaseAttemptIfPhase(current.id, [current.phase], {
              reason: 'PROVABLY_NOT_BROADCAST', evidenceSource: `ATTEMPT_PHASE:${current.phase}`, observedAtMs: now,
            }, now);
            if (release.released) return { kind: 'FAILED', reason };
          }
          const latest = await this.deps.attempts.getById(attempt.id);
          durableSignature = latest && attemptMayHaveLanded(latest.phase) ? latest.signature : null;
          const persisted = durableSignature
            ? await this.deps.executions.getBySignature(durableSignature)
            : latest?.executionId ? await this.deps.executions.getById(latest.executionId) : null;
          if (persisted && persisted.proposalId === proposal.id && persisted.tradeRequestId === proposal.tradeRequestId) {
            return { kind: 'DUPLICATE', execution: persisted };
          }
          if (!durableSignature || persisted) {
            // The attempt ledger already retains the obligation. Refuse to
            // invent a second row or bind an execution to an unknown signature.
            return { kind: 'UNKNOWN_ATTEMPT', attemptId: attempt.id, reason: 'ATTEMPT_RECOVERY_REQUIRED' };
          }
        } catch (recoveryErr) {
          logger.error({ event: 'ATTEMPT_RECOVERY_REQUIRED', attemptId: attempt.id, err: recoveryErr }, 'Durable identity retained; cannot safely persist another execution');
          return { kind: 'UNKNOWN_ATTEMPT', attemptId: attempt.id, reason: 'ATTEMPT_RECOVERY_REQUIRED' };
        }
      }
      const unknownStored: StoredExecution = {
        id: randomUUID(),
        proposalId: proposal.id,
        tradeRequestId: proposal.tradeRequestId,
        txSignature: durableSignature,
        status: 'UNKNOWN',
        error: reason,
        executedAt: attempt ? attempt.createdAt : Date.now(),
      };
      try {
        await this.deps.executions.save(unknownStored);
        if (attempt?.tradingMode === 'live' && unknownStored.txSignature) {
          const actual = await this.deps.executions.getBySignature(unknownStored.txSignature);
          if (!actual || actual.id !== unknownStored.id) throw new Error('ATTEMPT_EXECUTION_PERSISTENCE_CONFLICT');
        }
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
        if (attempt?.tradingMode === 'live') return { kind: 'UNKNOWN_ATTEMPT', attemptId: attempt.id, reason: 'ATTEMPT_RECOVERY_REQUIRED' };
      }
      // MB-00C: the attempt (created before the broadcast) is bound to the
      // UNKNOWN row and marked ambiguous — a crash or lost response is never
      // proof that the transaction did not land; the identity survives the
      // restart and the recovery pass resumes investigation with it.
      if (attempt) {
        await this.bindAttemptToExecution(attempt, unknownStored, {
          txSignature: durableSignature ?? '',
          status: 'UNKNOWN',
          error: reason,
        });
      }
      return { kind: 'UNKNOWN', execution: unknownStored };
    }
  }

  /**
   * MB-00C: binds the durable attempt identity to its persisted execution
   * row. Best-effort by design (Rule 23: logged, never swallowed, never
   * re-thrown): the execution row is already persisted with its accounting
   * obligations visible; a binding failure leaves the attempt non-terminal
   * and the idempotent recovery pass converges it from the persisted rows.
   */
  private async bindAttemptToExecution(
    attempt: StoredTransactionAttempt,
    execution: StoredExecution,
    outcome: { txSignature: string; status: ExecutionStatus; error?: string },
  ): Promise<void> {
    if (!this.deps.attempts) return;
    try {
      await this.deps.attempts.bindExecution(
        attempt.id,
        {
          executionId: execution.id,
          signature: outcome.txSignature || null,
          outcomeStatus: outcome.status,
          ...(outcome.error !== undefined ? { outcomeError: outcome.error } : {}),
        },
        Date.now(),
      );
    } catch (err) {
      logger.error(
        {
          event: 'ATTEMPT_BIND_FAILED',
          attemptId: attempt.id,
          tradeRequestId: execution.tradeRequestId,
          executionId: execution.id,
          err,
        },
        'Attempt binding failed — the execution row is persisted and visible; the attempt stays an unresolved obligation and the recovery pass converges it',
      );
    }
  }

  /**
   * MB-00B: the confirm path books through THE canonical FillBookkeeper —
   * the same atomic, identity-bound, exact-integer accounting engine the
   * reconciliation runner uses. There is no competing ledger write anymore.
   *
   * Failure model: a booking failure (including a CONFIRMED outcome without
   * exact amounts — never booked from floats) leaves the execution
   * CONFIRMED-but-unbooked: the persistent repair queue. Nothing is
   * clamped, nothing is fabricated.
   */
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
        // Fail-closed: a CONFIRMED fill without the complete authoritative
        // signed evidence cannot be booked — it stays in the repair queue
        // instead of a fabricated position.
        throw new Error(
          'UNUSABLE_FILL_AMOUNTS(signed fill evidence missing) — refusing to book a fabricated position',
        );
      }

      // MB-00B-R1 (B-02): the consideration-plus-fee reconstruction fallback
      // is REMOVED. The authoritative SIGNED wallet delta comes from the
      // provider (chain pre/post balances); the canonical bookkeeper
      // validates the signed balance equation
      //   walletDelta = tradeFlow − fees − signedRent + otherAttributedNetFlow
      // before any financial mutation. Missing or inconsistent evidence
      // never books.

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
        // ── MB-00B-R5 (R5-01): the SAME ONE AUTHORITATIVE CONVERGENCE
        // TRANSACTION the reconciliation runner uses — no separate
        // classification-then-promotion operations. The convergence locks
        // and validates the execution and the proposal rows plus the ledger
        // evidence, applies or verifies the booking classification, promotes
        // the proposal only after the financial convergence is established,
        // verifies the affected rows and commits; any refusal rolls the
        // whole convergence back (the execution stays unclassified in the
        // persistent repair queue — never a false financial completion).
        //   LEGACY    → converge the legacy classification.
        //   CANONICAL → the CANONICAL LEDGER RECOVERY: converge the canonical
        //               booking stamp; a pre-existing canonical fill is NEVER
        //               mis-classified BOOKED_LEGACY.
        //   NULL      → unresolved: the provenance cannot be established —
        //               the execution stays unclassified (repair queue).
        if (applied.evidence === 'LEDGER') {
          let convergence;
          if (applied.ledgerProvenance === 'LEGACY') {
            convergence = await this.deps.executions.convergeReconciliation(
              { mode: 'LEGACY', executionId: execution.id },
              synchronousProposalPromotion(this.deps.proposals),
            );
          } else if (applied.ledgerProvenance === 'CANONICAL') {
            convergence = await this.deps.executions.convergeReconciliation(
              {
                mode: 'CANONICAL',
                executionId: execution.id,
                evidence: buildExecutionEvidence(booking),
                bookedAt: Date.now(),
              },
              synchronousProposalPromotion(this.deps.proposals),
            );
          } else {
            logger.error(
              {
                event: 'BOOKING_LEDGER_PROVENANCE_UNKNOWN',
                tradeRequestId: proposal.tradeRequestId,
              },
              'Ledger evidence provenance cannot be established — execution stays unclassified in the repair queue',
            );
            return;
          }
          if (convergence.kind !== 'CONVERGED') {
            logger.error(
              {
                event: 'BOOKING_CONVERGENCE_REFUSED',
                tradeRequestId: proposal.tradeRequestId,
                convergence,
              },
              'Immediate-path convergence refused — execution stays unclassified in the repair queue, nothing counted',
            );
            return;
          }
        }
        logger.info(
          {
            event: 'BOOKING_IDEMPOTENT_SKIP',
            tradeRequestId: proposal.tradeRequestId,
            evidence: applied.evidence,
            ledgerProvenance: applied.ledgerProvenance ?? undefined,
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

  /**
   * MB-00B-R2 (B-14): immutable exact expense accounting for VERIFIED
   * failed-transaction fees. Only a landed-but-FAILED transaction with its
   * on-chain meta.fee evidence qualifies; a pre-submit failure (never
   * broadcast) or unavailable fee evidence records NOTHING — the expense is
   * never estimated. MB-00C: the durable pre-broadcast identity now exists
   * (Stage 5.5) — a crash between submit-start and the provider response
   * leaves a resumable attempt identity instead of an invisible obligation.
   */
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
      return; // no verified fee evidence — nothing is recorded, nothing invented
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
      // MB-00B-R3 (finding 5): the expense binds to a GENUINE FAILED
      // execution identity — the persisted execution row must exist with
      // status FAILED and carry the SAME transaction signature.
      await assertFailedExecutionBinding(this.deps.executions, execution.id, outcome.txSignature);
      // MB-00B-R3 (finding 3): the accounting date follows the authoritative
      // B-08 policy — the chain-verified failure time when the RPC supplied
      // the TOP-LEVEL blockTime, else the execution's persisted SUBMISSION
      // time. Date.now() (observation time) is NEVER labeled chain-verified.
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
