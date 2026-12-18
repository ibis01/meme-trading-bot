/**
 * MB-00B-R5 — FAILING REGRESSION TESTS (written BEFORE the implementation,
 * per the acceptance discipline: a red test pins every finding, then the fix
 * turns it green without weakening anything else).
 *
 * Findings pinned here (in-memory backend; the PostgreSQL twins are proven
 * by tests/integration/mb00bR5TransactionalAcceptance.test.ts):
 *
 *   R5-01  the reconciliation convergence must be ONE authoritative
 *          transaction: a refused proposal promotion must ROLL BACK the
 *          classification — a classified execution with an unpromoted
 *          proposal must never be observable (the crash-window state).
 *   R5-02  the runner must NEVER increment `resolved` when the proposal
 *          promotion is refused (missing proposal / non-bookable state):
 *          explicit typed refusal, the unresolved obligation stays visible.
 *   R5-03  the daily accounting probe must scope UNCERTAIN failed expenses
 *          with an explicit one-day uncertainty window (the fee could
 *          belong to the adjacent UTC day), consistent with the existing
 *          uncertain-SELL policy — both potentially affected day checks
 *          must block new exposure.
 *   R5-04  the in-memory accounting operation must be failure-safe: an
 *          injected failure at every mutation boundary leaves the FULL
 *          observable state snapshot unchanged (rollback, not just
 *          serialization).
 */
import { ReconciliationRunner, RunnerResult } from '../../src/execution/reconciliationRunner';
import { ReconciliationResult, Reconciler } from '../../src/execution/reconciliation';
import { InMemoryFillBookkeeper } from '../../src/execution/fillBookkeeper';
import {
  InMemoryExecutionStore,
  InMemoryFailedTxExpenseStore,
  StoredExecution,
  buildFailedTxExpenseRecord,
} from '../../src/state/executions';
import { InMemoryProposalStore, StoredProposal } from '../../src/state/proposals';
import { InMemoryPositionLedger } from '../../src/state/positions/inMemoryLedger';
import { InMemoryPnlStore } from '../../src/state/dailyPnl';
import { inMemoryLegacyLedgerWitness } from '../../src/state/legacyWitness';
import { evaluateRisk } from '../../src/risk/evaluate';
import { RiskSnapshot, TradeProposal, RiskDecision } from '../../src/risk/types';

const DAY_MS = Date.UTC(2026, 5, 15, 12, 0, 0);
const DAY = '2026-06-15';
const DAY_PLUS_1 = '2026-06-16';
const DAY_MINUS_1 = '2026-06-14';

const CONFIRMED_BUY = {
  filledAmountSol: 0.05,
  filledTokenAmount: 100,
  filledTokenAmountRaw: '100000000',
  considerationLamports: '50000000',
  feeLamports: '0',
  rentLamports: '0',
  walletDeltaLamports: '-50000000',
  otherAttributedNetFlowLamports: '0',
  tokenQuantityRaw: '100000000',
  tokenDeltaRaw: '100000000',
  tokenDecimals: 6,
};

const confirmedBuy = (): ReconciliationResult => ({
  status: 'CONFIRMED',
  ...CONFIRMED_BUY,
});

class StubReconciler implements Reconciler {
  readonly name = 'stub-r5-regression';
  constructor(private readonly r: ReconciliationResult) {}
  async reconcile(): Promise<ReconciliationResult> {
    return this.r;
  }
}

const mkExec = (over: Partial<StoredExecution> & { id: string }): StoredExecution => ({
  proposalId: `p:${over.id}`,
  tradeRequestId: `tr:${over.id}`,
  txSignature: `sig:${over.id}`,
  status: 'CONFIRMED',
  executedAt: DAY_MS,
  ...over,
});

const mkProposalRow = (
  id: string,
  status: StoredProposal['status'],
  side: 'BUY' | 'SELL' = 'BUY',
): Omit<StoredProposal, 'proposal' | 'decision'> & {
  proposal: TradeProposal;
  decision: RiskDecision;
} => ({
  id,
  tradeRequestId: `tr:${id.replace(/^p:/, 'e:')}`,
  signalId: null as unknown as string,
  proposal: {
    id,
    tradeRequestId: `tr:${id.replace(/^p:/, 'e:')}`,
    signalId: null as unknown as string,
    tokenMint: 'mint-r5',
    side,
    amountSol: side === 'BUY' ? 0.05 : undefined,
    sellPercentBps: side === 'SELL' ? 10_000 : undefined,
    expectedSlippageBps: 0,
    expectedPriceImpactBps: 0,
    quoteFetchedAt: DAY_MS,
    riskDecision: { allowed: true } as unknown as RiskDecision,
    strategy: 'r5-regression',
    strategyVersion: '1',
    security: {
      mintAuthorityDisabled: true, freezeAuthorityDisabled: true, sellabilityConfirmed: true,
      liquidityUsd: 1_000_000, top10HolderPercent: 1, devWalletPercent: 0,
    },
  } as unknown as TradeProposal,
  decision: { allowed: true },
  status,
  createdAt: DAY_MS,
});

describe('MB-00B-R5 REGRESSIONS (red before the fix)', () => {
  describe('R5-01 + R5-02 — a refused proposal promotion is never a resolved convergence', () => {
    it('a REJECTED proposal refuses the whole convergence: no classification, no resolved count, the obligation stays visible', async () => {
      const positions = new InMemoryPositionLedger();
      const proposals = new InMemoryProposalStore();
      const executions = new InMemoryExecutionStore(
        inMemoryLegacyLedgerWitness(positions, proposals),
      );
      await proposals.save(mkProposalRow('p:e:refused', 'REJECTED'));
      await executions.save(mkExec({ id: 'e:refused', proposalId: 'p:e:refused', tradeRequestId: 'tr:e:refused' }));
      // The pre-existing LEGACY ledger fill (the historical confirm path's
      // shape) — the alreadyBooked LEDGER+LEGACY convergence path.
      await positions.open({
        tokenMint: 'mint-r5', tradeRequestId: 'tr:e:refused',
        quantity: 100, priceSol: 0.0005, signature: 'sig:e:refused',
      });
      const pnl = new InMemoryPnlStore();
      pnl.wireObligations({
        countsForDay: async (d: string) => executions.countDayObligations(d, () => false),
      });

      const runner = new ReconciliationRunner(
        executions, proposals, new StubReconciler(confirmedBuy()),
        new InMemoryFillBookkeeper(positions, pnl, executions, proposals),
        { bookingAuthorized: true },
      );
      const r: RunnerResult = await runner.runOnce();

      // R5-02: the refused promotion is NEVER a resolution.
      expect(r.resolved).toBe(0);
      expect(r.booked).toBe(0);
      expect(r.bookingFailures).toBe(1);
      // R5-01: the classification must NOT persist while the promotion was
      // refused — one atomic convergence, refused as a whole (no crash-
      // window state: classified execution + unpromoted proposal).
      const exec = (await executions.getById('e:refused'))!;
      expect(exec.bookingState ?? null).toBeNull();
      expect(exec.bookedAt ?? null).toBeNull();
      const proposal = (await proposals.getById('p:e:refused'))!;
      expect(proposal.status).toBe('REJECTED');
      // The unresolved obligation stays visible: the gate keeps BUYs blocked
      // and the day stays INCOMPLETE.
      expect(await executions.countUnresolvedAccounting()).toBe(1);
      expect((await pnl.getDayAccountingStatus(DAY)).state).toBe('INCOMPLETE');
    });

    it('CONTROL: a bookable proposal converges the legacy classification and promotes — resolved counted once', async () => {
      const positions = new InMemoryPositionLedger();
      const proposals = new InMemoryProposalStore();
      const executions = new InMemoryExecutionStore(
        inMemoryLegacyLedgerWitness(positions, proposals),
      );
      await proposals.save(mkProposalRow('p:e:control', 'SUBMITTED'));
      await executions.save(mkExec({ id: 'e:control', proposalId: 'p:e:control', tradeRequestId: 'tr:e:control' }));
      await positions.open({
        tokenMint: 'mint-r5', tradeRequestId: 'tr:e:control',
        quantity: 100, priceSol: 0.0005, signature: 'sig:e:control',
      });
      const pnl = new InMemoryPnlStore();

      const runner = new ReconciliationRunner(
        executions, proposals, new StubReconciler(confirmedBuy()),
        new InMemoryFillBookkeeper(positions, pnl, executions, proposals),
        { bookingAuthorized: true },
      );
      const r: RunnerResult = await runner.runOnce();
      expect(r.resolved).toBe(1);
      expect(r.booked).toBe(0); // converged, not re-booked
      expect(r.bookingFailures).toBe(0);
      const exec = (await executions.getById('e:control'))!;
      expect(exec.bookingState).toBe('BOOKED_LEGACY');
      expect(exec.bookedAt ?? null).toBeNull();
      expect((await proposals.getById('p:e:control'))!.status).toBe('EXECUTED');
    });
  });

  describe('R5-03 — the uncertain failed-fee timing window', () => {
    it('an uncertain failed fee blocks BOTH potentially affected days (recorded day and the adjacent day)', async () => {
      const pnl = new InMemoryPnlStore();
      const executions = new InMemoryExecutionStore();
      // Submitted 23:59:59.5 UTC on 2026-06-15, observed after midnight,
      // NO verified block time — the B-08 policy records 2026-06-15 with
      // explicit uncertainty. The fee could belong to 06-15 OR 06-16.
      const expenses = new InMemoryFailedTxExpenseStore(pnl);
      await expenses.recordFailedTxExpense(
        buildFailedTxExpenseRecord({
          executionId: 'e:fee', proposalId: 'p:fee', tradeRequestId: 'tr:fee',
          txSignature: 'failed_sig_1',
          feeLamports: '5000',
          submissionTimeMs: Date.UTC(2026, 5, 15, 23, 59, 59, 500),
          // no verifiedFailedAtMs — timing uncertainty preserved
        }),
      );
      void executions;

      // Recorded day: UNKNOWN (the fee may be ours) — R4-07 behavior.
      expect((await pnl.getDayAccountingStatus(DAY)).state).toBe('UNKNOWN');
      // R5-03: the ADJACENT day must ALSO be UNKNOWN — the fee could sit
      // there; it must never be silently treated as zero.
      expect((await pnl.getDayAccountingStatus(DAY_PLUS_1)).state).toBe('UNKNOWN');
      // The day BEFORE the recorded date is not potentially affected
      // (a failure can never precede its submission).
      expect((await pnl.getDayAccountingStatus(DAY_MINUS_1)).state).toBe('VERIFIED_ZERO');

      // Both potentially affected day checks BLOCK NEW EXPOSURE through the
      // entry gate (the same fail-closed contract the RiskEngine consumes).
      const validBuyProposal = {
        ...mkProposalRow('p:engine', 'APPROVED').proposal,
        quoteFetchedAt: Date.now(), // fresh quote — only the day gate may refuse
      };
      for (const day of [DAY, DAY_PLUS_1]) {
        const status = await pnl.getDayAccountingStatus(day);
        const snapshot: RiskSnapshot = {
          killSwitchActive: false,
          dailyPnLSol: 0,
          currentOpenPositions: 0,
          now: Date.now(),
          // The other accounting gates are clean — the DAY-STATE gate is the
          // one that must refuse (the probe is what R5-03 changed).
          unresolvedAccountingCount: 0,
          uncertainTimingCount: 0,
          dayAccountingStatus: { state: status.state, provenance: status.provenance },
        };
        const decision = evaluateRisk(validBuyProposal, snapshot);
        expect(decision.allowed).toBe(false);
        expect(decision.reason).toBe('ACCOUNTING_INCOMPLETE');
      }
    });

    it('CONTROL: a chain-VERIFIED failed fee marks only its own day — no spillover', async () => {
      const pnl = new InMemoryPnlStore();
      const expenses = new InMemoryFailedTxExpenseStore(pnl);
      await expenses.recordFailedTxExpense(
        buildFailedTxExpenseRecord({
          executionId: 'e:fee2', proposalId: 'p:fee2', tradeRequestId: 'tr:fee2',
          txSignature: 'failed_sig_2',
          feeLamports: '5000',
          verifiedFailedAtMs: Date.UTC(2026, 5, 15, 23, 59, 59, 500),
          submissionTimeMs: Date.UTC(2026, 5, 15, 10, 0, 0),
        }),
      );
      // Verified timing: the recorded day is RECORDED_COMPLETE (the sum is
      // exact and certain) and the adjacent day stays VERIFIED_ZERO.
      expect((await pnl.getDayAccountingStatus(DAY)).state).toBe('RECORDED_COMPLETE');
      expect((await pnl.getDayAccountingStatus(DAY_PLUS_1)).state).toBe('VERIFIED_ZERO');
      expect((await pnl.getDayAccountingStatus(DAY_MINUS_1)).state).toBe('VERIFIED_ZERO');
    });
  });

  describe('R5-04 — the in-memory accounting operation is failure-safe at every mutation boundary', () => {
    const DAY_TS = DAY_MS;

    /** Full OBSERVABLE state snapshot of every store the booking touches. */
    const snapshotAll = async (
      positions: InMemoryPositionLedger,
      pnl: InMemoryPnlStore,
      executions: InMemoryExecutionStore,
      proposals: InMemoryProposalStore,
      mint: string,
      tradeRequestId: string,
      executionId: string,
      proposalId: string,
    ) => ({
      openPositions: await positions.list(),
      exactPosition: await positions.getExact(mint),
      ledgerFill: positions.findFillByTradeRequestId(tradeRequestId),
      pnlDay: await pnl.getExact(DAY),
      pnlStatus: await pnl.getDayAccountingStatus(DAY),
      execution: await executions.getById(executionId),
      unresolved: await executions.countUnresolvedAccounting(),
      proposal: await proposals.getById(proposalId),
    });

    const bookkeeperBooking = (executionId: string, tradeRequestId: string, side: 'BUY' | 'SELL') => ({
      executionId,
      proposalId: `p:${executionId}`,
      tradeRequestId,
      tokenMint: 'mint-r5',
      side,
      considerationLamports: '50000000',
      feeLamports: '0',
      rentLamports: '0',
      walletDeltaLamports: side === 'BUY' ? '-50000000' : '50000000',
      otherAttributedNetFlowLamports: '0',
      tokenQuantityRaw: '100000000',
      tokenDeltaRaw: side === 'BUY' ? '100000000' : '-100000000',
      tokenDecimals: 6,
      txSignature: `sig:${executionId}`,
      executedAt: DAY_TS,
    });

    const setupSell = async (
      positions: InMemoryPositionLedger,
    ) => {
      // A booked BUY establishes the EXACT position the SELL closes.
      await positions.openExact({
        tokenMint: 'mint-r5', tradeRequestId: 'tr:seed',
        quantityRaw: '100000000', considerationLamports: '50000000',
        feeLamports: '0', rentLamports: '0', walletDeltaLamports: '-50000000',
        otherAttributedNetFlowLamports: '0', tokenDeltaRaw: '100000000',
        tokenDecimals: 6, signature: 'sig:seed', executedAt: DAY_TS,
        accountingDate: DAY,
      });
    };

    it('BUY: a failure at the PnL boundary rolls the position mutation back — full snapshot unchanged', async () => {
      const positions = new InMemoryPositionLedger();
      const pnl = new InMemoryPnlStore();
      const executions = new InMemoryExecutionStore();
      const proposals = new InMemoryProposalStore();
      await proposals.save(mkProposalRow('p:e:fbuy', 'SUBMITTED'));
      await executions.save(mkExec({ id: 'e:fbuy', proposalId: 'p:e:fbuy', tradeRequestId: 'tr:e:fbuy' }));

      const bookkeeper = new InMemoryFillBookkeeper(positions, pnl, executions, proposals);
      const before = await snapshotAll(positions, pnl, executions, proposals, 'mint-r5', 'tr:e:fbuy', 'e:fbuy', 'p:e:fbuy');

      await expect(
        bookkeeper.applyConfirmedFill(bookkeeperBooking('e:fbuy', 'tr:e:fbuy', 'BUY'), { faultAt: 'pnl' }),
      ).rejects.toThrow('FAULT_INJECTED:pnl');

      const after = await snapshotAll(positions, pnl, executions, proposals, 'mint-r5', 'tr:e:fbuy', 'e:fbuy', 'p:e:fbuy');
      expect(after).toEqual(before);
    });

    it('BUY: a failure at the EVIDENCE boundary rolls position+PnL back — full snapshot unchanged', async () => {
      const positions = new InMemoryPositionLedger();
      const pnl = new InMemoryPnlStore();
      const executions = new InMemoryExecutionStore();
      const proposals = new InMemoryProposalStore();
      await proposals.save(mkProposalRow('p:e:fbev', 'SUBMITTED'));
      await executions.save(mkExec({ id: 'e:fbev', proposalId: 'p:e:fbev', tradeRequestId: 'tr:e:fbev' }));

      const bookkeeper = new InMemoryFillBookkeeper(positions, pnl, executions, proposals);
      const before = await snapshotAll(positions, pnl, executions, proposals, 'mint-r5', 'tr:e:fbev', 'e:fbev', 'p:e:fbev');

      await expect(
        bookkeeper.applyConfirmedFill(bookkeeperBooking('e:fbev', 'tr:e:fbev', 'BUY'), { faultAt: 'evidence' }),
      ).rejects.toThrow('FAULT_INJECTED:evidence');

      const after = await snapshotAll(positions, pnl, executions, proposals, 'mint-r5', 'tr:e:fbev', 'e:fbev', 'p:e:fbev');
      expect(after).toEqual(before);
    });

    it('BUY: a failure at the STATUS boundary rolls position+PnL+execution back — full snapshot unchanged', async () => {
      const positions = new InMemoryPositionLedger();
      const pnl = new InMemoryPnlStore();
      const executions = new InMemoryExecutionStore();
      const proposals = new InMemoryProposalStore();
      await proposals.save(mkProposalRow('p:e:fbst', 'SUBMITTED'));
      await executions.save(mkExec({ id: 'e:fbst', proposalId: 'p:e:fbst', tradeRequestId: 'tr:e:fbst' }));

      const bookkeeper = new InMemoryFillBookkeeper(positions, pnl, executions, proposals);
      const before = await snapshotAll(positions, pnl, executions, proposals, 'mint-r5', 'tr:e:fbst', 'e:fbst', 'p:e:fbst');

      await expect(
        bookkeeper.applyConfirmedFill(bookkeeperBooking('e:fbst', 'tr:e:fbst', 'BUY'), { faultAt: 'status' }),
      ).rejects.toThrow('FAULT_INJECTED:status');

      const after = await snapshotAll(positions, pnl, executions, proposals, 'mint-r5', 'tr:e:fbst', 'e:fbst', 'p:e:fbst');
      expect(after).toEqual(before);
    });

    it('SELL: a failure at every mutation boundary rolls the close, PnL, execution and proposal back', async () => {
      for (const faultAt of ['pnl', 'evidence', 'status'] as const) {
        const positions = new InMemoryPositionLedger();
        const pnl = new InMemoryPnlStore();
        const executions = new InMemoryExecutionStore();
        const proposals = new InMemoryProposalStore();
        await proposals.save(mkProposalRow('p:e:fsell', 'SUBMITTED', 'SELL'));
        await executions.save(mkExec({ id: 'e:fsell', proposalId: 'p:e:fsell', tradeRequestId: 'tr:e:fsell' }));
        await setupSell(positions);

        const bookkeeper = new InMemoryFillBookkeeper(positions, pnl, executions, proposals);
        const before = await snapshotAll(positions, pnl, executions, proposals, 'mint-r5', 'tr:e:fsell', 'e:fsell', 'p:e:fsell');

        await expect(
          bookkeeper.applyConfirmedFill(bookkeeperBooking('e:fsell', 'tr:e:fsell', 'SELL'), { faultAt }),
        ).rejects.toThrow(`FAULT_INJECTED:${faultAt}`);

        const after = await snapshotAll(positions, pnl, executions, proposals, 'mint-r5', 'tr:e:fsell', 'e:fsell', 'p:e:fsell');
        expect(after).toEqual(before);
      }
    });
  });
});
