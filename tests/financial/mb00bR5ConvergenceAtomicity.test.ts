/**
 * MB-00B-R5 — THE ATOMIC RECONCILIATION CONVERGENCE (store-level contract,
 * in-memory backend; the PostgreSQL twin is proven by
 * tests/integration/mb00bR5TransactionalAcceptance.test.ts).
 *
 * R5-01 — ONE authoritative convergence transaction: locks/validates the
 *         execution AND the proposal rows plus the ledger evidence, applies
 *         or verifies the booking classification, promotes the proposal ONLY
 *         after the financial convergence is established, verifies the
 *         affected rows, commits. Any refusal or fault ROLLS BACK — a
 *         classified execution with an unpromoted proposal (the historical
 *         crash window) is never observable.
 * R5-02 — a refused promotion is an explicit typed refusal: never counted as
 *         resolved/booked, the obligation stays visible.
 *
 * Fault stages proven here (in-memory): lock, validate, classification,
 * promotion (the crash-window stage), verify, commit.
 */
import {
  BookingEvidenceConflictError,
  BookingStateMachineViolationError,
  InMemoryExecutionStore,
  ReconciliationConvergenceStage,
  StoredExecution,
} from '../../src/state/executions';
import {
  InMemoryProposalStore,
  StoredProposal,
  synchronousProposalPromotion,
} from '../../src/state/proposals';
import { inMemoryLegacyLedgerWitness } from '../../src/state/legacyWitness';
import { InMemoryPositionLedger } from '../../src/state/positions/inMemoryLedger';
import { ExecutionFillEvidence } from '../../src/state/executions';

const DAY_MS = Date.UTC(2026, 8, 15, 12, 0, 0);

const CANONICAL_EVIDENCE: ExecutionFillEvidence = {
  filledAmountSol: '0.05',
  filledTokenAmount: '100',
  filledTokenAmountRaw: '100000000',
  fillSide: 'BUY',
  filledLamports: '50000000',
  feeLamports: '0',
  tokenDecimals: 6,
  considerationLamports: '50000000',
  rentLamports: '0',
  walletDeltaLamports: '-50000000',
  otherFlowLamports: '0',
  tokenDeltaRaw: '100000000',
};

const mkExec = (id: string, over: Partial<StoredExecution> = {}): StoredExecution => ({
  id,
  proposalId: `p:${id}`,
  tradeRequestId: `tr:${id}`,
  txSignature: `sig:${id}`,
  status: 'CONFIRMED',
  executedAt: DAY_MS,
  ...over,
});

const mkProposal = (id: string, status: StoredProposal['status']): StoredProposal => ({
  id,
  tradeRequestId: `tr:${id.replace(/^p:/, '')}`,
  signalId: 's1',
  proposal: {
    tokenMint: 'mint-conv', side: 'BUY', amountSol: 0.05,
    sellPercentBps: undefined, expectedSlippageBps: 0, expectedPriceImpactBps: 0,
    quoteFetchedAt: DAY_MS,
  },
  decision: {},
  status,
  createdAt: DAY_MS,
} as unknown as StoredProposal);

/** Full observable state snapshot of both stores the convergence touches. */
const snapBoth = async (
  executions: InMemoryExecutionStore,
  proposals: InMemoryProposalStore,
  executionId: string,
  proposalId: string,
) => ({
  execution: await executions.getById(executionId),
  unresolved: await executions.countUnresolvedAccounting(),
  pendingBookings: await executions.listPendingBookings(10),
  proposal: await proposals.getById(proposalId),
});

describe('MB-00B-R5 — the atomic reconciliation convergence (in-memory store contract)', () => {
  describe('R5-01 — LEGACY mode (the classification + promotion crash window)', () => {
    const setupAuthorized = async () => {
      const positions = new InMemoryPositionLedger();
      const proposals = new InMemoryProposalStore();
      await proposals.save(mkProposal('p:e:leg', 'SUBMITTED'));
      await positions.open({
        tokenMint: 'mint-conv', tradeRequestId: 'tr:e:leg',
        quantity: 100, priceSol: 0.0005, signature: 'sig:e:leg',
      });
      const executions = new InMemoryExecutionStore(
        inMemoryLegacyLedgerWitness(positions, proposals),
      );
      await executions.save(mkExec('e:leg'));
      return { positions, proposals, executions };
    };

    it('converges in ONE operation: classification + status CONFIRMED + proposal EXECUTED, verified', async () => {
      const { executions, proposals } = await setupAuthorized();
      const result = await executions.convergeReconciliation(
        { mode: 'LEGACY', executionId: 'e:leg' },
        synchronousProposalPromotion(proposals),
      );
      expect(result).toEqual({ kind: 'CONVERGED', classification: 'LEGACY_VERIFIED', proposalPromoted: true });
      const exec = (await executions.getById('e:leg'))!;
      expect(exec.bookingState).toBe('BOOKED_LEGACY');
      expect(exec.bookedAt ?? null).toBeNull(); // no fabricated timestamp
      expect(exec.status).toBe('CONFIRMED'); // network confirmation durable WITH the classification
      expect((await proposals.getById('p:e:leg'))!.status).toBe('EXECUTED');
    });

    it('a fault between the classification and the promotion rolls BOTH back (the crash window is closed)', async () => {
      for (const stage of ['classification', 'promotion', 'verify', 'commit'] as ReconciliationConvergenceStage[]) {
        const { executions, proposals } = await setupAuthorized();
        const before = await snapBoth(executions, proposals, 'e:leg', 'p:e:leg');
        await expect(
          executions.convergeReconciliation(
            { mode: 'LEGACY', executionId: 'e:leg', faultAt: stage },
            synchronousProposalPromotion(proposals),
          ),
        ).rejects.toThrow(`FAULT_INJECTED:${stage}`);
        const after = await snapBoth(executions, proposals, 'e:leg', 'p:e:leg');
        expect(after).toEqual(before); // execution unclassified, proposal unpromoted
      }
    });

    it('a fault at lock/validate writes nothing and the obligation stays visible', async () => {
      for (const stage of ['lock', 'validate'] as ReconciliationConvergenceStage[]) {
        const { executions, proposals } = await setupAuthorized();
        const before = await snapBoth(executions, proposals, 'e:leg', 'p:e:leg');
        await expect(
          executions.convergeReconciliation(
            { mode: 'LEGACY', executionId: 'e:leg', faultAt: stage },
            synchronousProposalPromotion(proposals),
          ),
        ).rejects.toThrow(`FAULT_INJECTED:${stage}`);
        expect(await snapBoth(executions, proposals, 'e:leg', 'p:e:leg')).toEqual(before);
      }
    });

    it('without a witness the convergence is refused BEFORE any write (R5-02 typed refusal)', async () => {
      const executions = new InMemoryExecutionStore(); // NO witness
      const proposals = new InMemoryProposalStore();
      await proposals.save(mkProposal('p:e:nowit', 'SUBMITTED'));
      await executions.save(mkExec('e:nowit'));
      const before = await snapBoth(executions, proposals, 'e:nowit', 'p:e:nowit');
      const result = await executions.convergeReconciliation(
        { mode: 'LEGACY', executionId: 'e:nowit' },
        synchronousProposalPromotion(proposals),
      );
      expect(result).toEqual({ kind: 'REJECTED', reason: 'NO_LEGACY_LEDGER_WITNESS' });
      expect(await snapBoth(executions, proposals, 'e:nowit', 'p:e:nowit')).toEqual(before);
    });

    it('an unauthorized (ledger-less) classification is refused BEFORE any write', async () => {
      const positions = new InMemoryPositionLedger(); // no fill for the trade request
      const proposals = new InMemoryProposalStore();
      await proposals.save(mkProposal('p:e:nofill', 'SUBMITTED'));
      const executions = new InMemoryExecutionStore(
        inMemoryLegacyLedgerWitness(positions, proposals),
      );
      await executions.save(mkExec('e:nofill'));
      const before = await snapBoth(executions, proposals, 'e:nofill', 'p:e:nofill');
      const result = await executions.convergeReconciliation(
        { mode: 'LEGACY', executionId: 'e:nofill' },
        synchronousProposalPromotion(proposals),
      );
      expect(result).toEqual({ kind: 'REJECTED', reason: 'NO_IDENTITY_BOUND_REGISTERED_LEGACY_EVIDENCE' });
      expect(await snapBoth(executions, proposals, 'e:nofill', 'p:e:nofill')).toEqual(before);
    });

    it('an already-BOOKED_LEGACY row converges idempotently and promotes the proposal', async () => {
      const { executions, proposals } = await setupAuthorized();
      await executions.convergeReconciliation(
        { mode: 'LEGACY', executionId: 'e:leg' },
        synchronousProposalPromotion(proposals),
      );
      // Reset the proposal to SUBMITTED to prove the promotion is re-applied
      // by the idempotent convergence (the crash-window healing shape).
      await proposals.updateStatus('p:e:leg', 'SUBMITTED');
      const result = await executions.convergeReconciliation(
        { mode: 'LEGACY', executionId: 'e:leg' },
        synchronousProposalPromotion(proposals),
      );
      expect(result).toEqual({ kind: 'CONVERGED', classification: 'LEGACY_VERIFIED', proposalPromoted: true });
      expect((await proposals.getById('p:e:leg'))!.status).toBe('EXECUTED');
    });
  });

  describe('R5-01 — CANONICAL mode (the booking stamp + promotion)', () => {
    const setup = async (proposalStatus: StoredProposal['status'] = 'SUBMITTED') => {
      const executions = new InMemoryExecutionStore();
      const proposals = new InMemoryProposalStore();
      await proposals.save(mkProposal('p:e:can', proposalStatus));
      await executions.save(mkExec('e:can'));
      return { executions, proposals };
    };

    it('converges the canonical stamp: booked_at + BOOKED + evidence + CONFIRMED + EXECUTED in one operation', async () => {
      const { executions, proposals } = await setup();
      const result = await executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: 'e:can', evidence: CANONICAL_EVIDENCE, bookedAt: DAY_MS + 5_000 },
        synchronousProposalPromotion(proposals),
      );
      expect(result).toEqual({ kind: 'CONVERGED', classification: 'BOOKED', proposalPromoted: true });
      const exec = (await executions.getById('e:can'))!;
      expect(exec.bookingState).toBe('BOOKED');
      expect(exec.bookedAt).toBe(DAY_MS + 5_000);
      expect(exec.fillEvidence).toEqual(CANONICAL_EVIDENCE);
      expect(exec.status).toBe('CONFIRMED');
      expect(exec.accountingDateUncertain).toBe(true); // the migration-024 truth table
      expect((await proposals.getById('p:e:can'))!.status).toBe('EXECUTED');
    });

    it('a fault at EVERY stage rolls the whole convergence back', async () => {
      for (const stage of ['lock', 'validate', 'classification', 'promotion', 'verify', 'commit'] as ReconciliationConvergenceStage[]) {
        const { executions, proposals } = await setup();
        const before = await snapBoth(executions, proposals, 'e:can', 'p:e:can');
        await expect(
          executions.convergeReconciliation(
            { mode: 'CANONICAL', executionId: 'e:can', evidence: CANONICAL_EVIDENCE, bookedAt: DAY_MS, faultAt: stage },
            synchronousProposalPromotion(proposals),
          ),
        ).rejects.toThrow(`FAULT_INJECTED:${stage}`);
        expect(await snapBoth(executions, proposals, 'e:can', 'p:e:can')).toEqual(before);
      }
    });

    it('an already-booked row converges as ALREADY_BOOKED (promotion idempotent, proposalPromoted=false)', async () => {
      const { executions, proposals } = await setup();
      await executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: 'e:can', evidence: CANONICAL_EVIDENCE, bookedAt: DAY_MS },
        synchronousProposalPromotion(proposals),
      );
      const result = await executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: 'e:can', evidence: CANONICAL_EVIDENCE, bookedAt: DAY_MS },
        synchronousProposalPromotion(proposals),
      );
      expect(result).toEqual({ kind: 'CONVERGED', classification: 'ALREADY_BOOKED', proposalPromoted: false });
    });

    it('a contradictory evidence replay throws the typed conflict and writes NOTHING (rollback)', async () => {
      const { executions, proposals } = await setup();
      // The conflict rule compares against RECORDED evidence — book first,
      // then replay the same execution claiming a DIFFERENT consideration.
      await executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: 'e:can', evidence: CANONICAL_EVIDENCE, bookedAt: DAY_MS },
        synchronousProposalPromotion(proposals),
      );
      await proposals.updateStatus('p:e:can', 'SUBMITTED'); // promotion refusal must also roll back
      const before = await snapBoth(executions, proposals, 'e:can', 'p:e:can');
      await expect(
        executions.convergeReconciliation(
          {
            mode: 'CANONICAL', executionId: 'e:can', bookedAt: DAY_MS,
            evidence: { ...CANONICAL_EVIDENCE, considerationLamports: '42000000' },
          },
          synchronousProposalPromotion(proposals),
        ),
      ).rejects.toThrow(BookingEvidenceConflictError);
      expect(await snapBoth(executions, proposals, 'e:can', 'p:e:can')).toEqual(before);
    });

    it('a canonical stamp on a BOOKED_LEGACY row throws the state-machine violation and writes nothing', async () => {
      const positions = new InMemoryPositionLedger();
      const proposals = new InMemoryProposalStore();
      await proposals.save(mkProposal('p:e:hybrid', 'SUBMITTED'));
      await positions.open({
        tokenMint: 'mint-conv', tradeRequestId: 'tr:e:hybrid',
        quantity: 100, priceSol: 0.0005, signature: 'sig:e:hybrid',
      });
      const executions = new InMemoryExecutionStore(
        inMemoryLegacyLedgerWitness(positions, proposals),
      );
      await executions.save(mkExec('e:hybrid'));
      await executions.convergeReconciliation(
        { mode: 'LEGACY', executionId: 'e:hybrid' },
        synchronousProposalPromotion(proposals),
      );
      const before = await snapBoth(executions, proposals, 'e:hybrid', 'p:e:hybrid');
      await expect(
        executions.convergeReconciliation(
          { mode: 'CANONICAL', executionId: 'e:hybrid', evidence: CANONICAL_EVIDENCE, bookedAt: DAY_MS },
          synchronousProposalPromotion(proposals),
        ),
      ).rejects.toThrow(BookingStateMachineViolationError);
      expect(await snapBoth(executions, proposals, 'e:hybrid', 'p:e:hybrid')).toEqual(before);
    });
  });

  describe('R5-02 — the explicit typed refusals (never a half-applied convergence)', () => {
    it('a MISSING proposal is a typed refusal — nothing written', async () => {
      const executions = new InMemoryExecutionStore();
      const proposals = new InMemoryProposalStore(); // the proposal does NOT exist
      await executions.save(mkExec('e:noprop'));
      const before = await snapBoth(executions, proposals, 'e:noprop', 'p:e:noprop');
      const result = await executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: 'e:noprop', evidence: CANONICAL_EVIDENCE, bookedAt: DAY_MS },
        synchronousProposalPromotion(proposals),
      );
      expect(result).toEqual({ kind: 'REJECTED', reason: 'PROPOSAL_NOT_FOUND' });
      expect(await snapBoth(executions, proposals, 'e:noprop', 'p:e:noprop')).toEqual(before);
    });

    it('a NON-BOOKABLE proposal state (REJECTED/FAILED/PENDING) is a typed refusal — nothing written', async () => {
      for (const status of ['REJECTED', 'FAILED', 'PENDING'] as StoredProposal['status'][]) {
        const executions = new InMemoryExecutionStore();
        const proposals = new InMemoryProposalStore();
        await proposals.save(mkProposal('p:e:nb', status));
        await executions.save(mkExec('e:nb'));
        const before = await snapBoth(executions, proposals, 'e:nb', 'p:e:nb');
        const result = await executions.convergeReconciliation(
          { mode: 'CANONICAL', executionId: 'e:nb', evidence: CANONICAL_EVIDENCE, bookedAt: DAY_MS },
          synchronousProposalPromotion(proposals),
        );
        expect(result).toEqual({ kind: 'REJECTED', reason: `PROPOSAL_NOT_BOOKABLE(status=${status})` });
        expect(await snapBoth(executions, proposals, 'e:nb', 'p:e:nb')).toEqual(before);
      }
    });

    it('a caller WITHOUT the promotion capability is refused fail-closed (no half-applied convergence)', async () => {
      const executions = new InMemoryExecutionStore();
      const proposals = new InMemoryProposalStore();
      await proposals.save(mkProposal('p:e:nocap', 'SUBMITTED'));
      await executions.save(mkExec('e:nocap'));
      const before = await snapBoth(executions, proposals, 'e:nocap', 'p:e:nocap');
      const result = await executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: 'e:nocap', evidence: CANONICAL_EVIDENCE, bookedAt: DAY_MS },
        null, // no promotion capability — the in-memory convergence refuses
      );
      expect(result).toEqual({ kind: 'REJECTED', reason: 'NO_PROMOTION_TARGET' });
      expect(await snapBoth(executions, proposals, 'e:nocap', 'p:e:nocap')).toEqual(before);
    });

    it('a missing execution is UNRESOLVED — nothing inferred', async () => {
      const executions = new InMemoryExecutionStore();
      const proposals = new InMemoryProposalStore();
      const result = await executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: 'e:ghost', evidence: CANONICAL_EVIDENCE, bookedAt: DAY_MS },
        synchronousProposalPromotion(proposals),
      );
      expect(result).toEqual({ kind: 'UNRESOLVED', reason: 'EXECUTION_NOT_FOUND' });
    });

    it('a quarantined row is REJECTED — the quarantine is immutable', async () => {
      const executions = new InMemoryExecutionStore();
      const proposals = new InMemoryProposalStore();
      await proposals.save(mkProposal('p:e:quar', 'SUBMITTED'));
      await executions.save(mkExec('e:quar', { bookingState: 'UNKNOWN' }));
      const before = await snapBoth(executions, proposals, 'e:quar', 'p:e:quar');
      const result = await executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: 'e:quar', evidence: CANONICAL_EVIDENCE, bookedAt: DAY_MS },
        synchronousProposalPromotion(proposals),
      );
      expect(result).toEqual({ kind: 'REJECTED', reason: 'BOOKING_EXECUTION_QUARANTINED' });
      expect(await snapBoth(executions, proposals, 'e:quar', 'p:e:quar')).toEqual(before);
    });
  });
});
