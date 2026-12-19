/**
 * MB-00B-R6 — TRANSACTION ISOLATION REGRESSIONS (written BEFORE the
 * implementation, per the acceptance discipline: a red test pins every
 * finding, then the fix turns it green without weakening anything else).
 *
 * Finding R6-01 — the R5 in-memory rollback implementation restores WHOLE
 * STORE snapshots and serializes only the bookkeeper's OWN bookings
 * (per-instance bookingChain). An unrelated concurrent operation that
 * commits a legitimate mutation into a shared store between the snapshot
 * capture and the rollback is ERASED by the restore. Per-instance
 * serialization does not protect:
 *   • direct execution-store mutations (executor status writes),
 *   • independent proposal updates,
 *   • failed-fee accounting (the immutable expense ledger's day mirror),
 *   • reconciliation convergence writes (classification + promotion),
 *   • a second bookkeeper instance operating on the same stores,
 *   • readers, who can observe a partially applied transaction.
 *
 * Determinism: no sleeps, no probabilistic stress. Controlled promises and
 * a first-call-only barrier inside the booking envelope pin the exact
 * interleaving: the unrelated writer commits while the booking is suspended
 * after its rollback snapshots were captured.
 *
 * Production overlap this models (source references):
 *   ExitMonitor.start() timer  → executor.execute() → proposals/executions/
 *     failed-fee writes + applyConfirmedFill (src/app/exitMonitor.ts:254)
 *   SignalLoop timer           → executor.execute() on the SAME stores
 *     (src/app/signalLoop.ts:65)
 *   ReconciliationRunner       → updateStatus/convergence writes on the SAME
 *     stores (src/execution/reconciliationRunner.ts:162-329)
 * All three share the same four in-memory stores and one bookkeeper
 * (src/app/bootstrap.ts, src/app/productionBootstrap.ts).
 */
import { InMemoryFillBookkeeper } from '../../src/execution/fillBookkeeper';
import {
  InMemoryExecutionStore,
  InMemoryFailedTxExpenseStore,
  StoredExecution,
  buildFailedTxExpenseRecord,
  ReconciliationConvergenceInput,
} from '../../src/state/executions';
import { InMemoryProposalStore, StoredProposal, synchronousProposalPromotion } from '../../src/state/proposals';
import { InMemoryPositionLedger } from '../../src/state/positions/inMemoryLedger';
import { InMemoryPnlStore } from '../../src/state/dailyPnl';
import { inMemoryLegacyLedgerWitness } from '../../src/state/legacyWitness';
import { TradeProposal, RiskDecision } from '../../src/risk/types';
import { evaluateRisk } from '../../src/risk/evaluate';
import { RiskSnapshot } from '../../src/risk/types';
import type { FillBookingInput } from '../../src/execution/fillBookkeeper';

const DAY_MS = Date.UTC(2026, 5, 15, 12, 0, 0);
const DAY = '2026-06-15';

const BUY_EVIDENCE = {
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

interface Cluster {
  positions: InMemoryPositionLedger;
  pnl: InMemoryPnlStore;
  executions: InMemoryExecutionStore;
  proposals: InMemoryProposalStore;
  expenses: InMemoryFailedTxExpenseStore;
}

function buildCluster(): Cluster {
  const positions = new InMemoryPositionLedger();
  const proposals = new InMemoryProposalStore();
  // Production wiring (src/app/bootstrap.ts, src/app/productionBootstrap.ts):
  // the execution store derives its legacy witness from the SAME stores, and
  // the PnL day-completeness probe is wired to the real obligation counts.
  const executions = new InMemoryExecutionStore(
    inMemoryLegacyLedgerWitness(positions, proposals),
  );
  const pnl = new InMemoryPnlStore();
  const expenses = new InMemoryFailedTxExpenseStore(pnl);
  pnl.wireObligations({
    countsForDay: async (d: string) => {
      const recorded = new Set(
        (await expenses.listFailedTxExpenses(10_000)).map((e) => e.txSignature),
      );
      return executions.countDayObligations(d, (sig) => recorded.has(sig));
    },
  });
  return { positions, pnl, executions, proposals, expenses };
}

function mkProposalRow(
  id: string,
  status: StoredProposal['status'],
  side: 'BUY' | 'SELL' = 'BUY',
  tradeRequestId = `tr:${id}`,
  tokenMint = 'mint-r6',
): Omit<StoredProposal, 'proposal' | 'decision'> & { proposal: TradeProposal; decision: RiskDecision } {
  return {
    id,
    tradeRequestId,
    signalId: null as unknown as string,
    proposal: {
      id,
      tradeRequestId,
      signalId: null as unknown as string,
      tokenMint,
      side,
      amountSol: side === 'BUY' ? 0.05 : undefined,
      sellPercentBps: side === 'SELL' ? 10_000 : undefined,
      expectedSlippageBps: 0,
      expectedPriceImpactBps: 0,
      quoteFetchedAt: DAY_MS,
      riskDecision: { allowed: true } as unknown as RiskDecision,
      strategy: 'r6-isolation',
      strategyVersion: '1',
      security: {
        mintAuthorityDisabled: true, freezeAuthorityDisabled: true, sellabilityConfirmed: true,
        liquidityUsd: 1_000_000, top10HolderPercent: 1, devWalletPercent: 0,
      },
    } as unknown as TradeProposal,
    decision: { allowed: true },
    status,
    createdAt: DAY_MS,
  };
}

/** Deterministic controlled promise (Promise.withResolvers equivalent for the repo's TS lib target). */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

function mkExec(id: string, over: Partial<StoredExecution> = {}): StoredExecution {
  const base: StoredExecution = {
    id,
    proposalId: `p:${id}`,
    tradeRequestId: `tr:${id}`,
    txSignature: `sig:${id}`,
    status: 'CONFIRMED',
    executedAt: DAY_MS,
  };
  return { ...base, ...over, id: over.id ?? id };
}

function buyInput(id: string, over: Partial<FillBookingInput> = {}): FillBookingInput {
  return {
    executionId: id,
    proposalId: `p:${id}`,
    tradeRequestId: `tr:${id}`,
    tokenMint: 'mint-r6',
    side: 'BUY',
    ...BUY_EVIDENCE,
    txSignature: `sig:${id}`,
    executedAt: DAY_MS,
    ...over,
  };
}

/**
 * First-call-only barrier: the FIRST openExact/closeExact call through this
 * store instance suspends on `barrier` before delegating; every later call
 * delegates immediately. This pauses booking A exactly after the rollback
 * snapshots are captured (the capture precedes stage 3, the position
 * mutation) — the deterministic suspension point the review identified.
 */
function armFirstCallBarrier(
  store: InMemoryPositionLedger,
  method: 'openExact' | 'closeExact',
  barrier: Promise<void>,
  onSuspended?: () => void,
): void {
  const original = InMemoryPositionLedger.prototype[method] as unknown as (
    this: InMemoryPositionLedger,
    input: Parameters<InMemoryPositionLedger[typeof method]>[0],
  ) => Promise<unknown>;
  let armed = true;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (store as any)[method] = async function (this: InMemoryPositionLedger, input: unknown) {
    if (armed) {
      armed = false;
      onSuspended?.();
      await barrier;
    }
    return original.call(this, input as never);
  };
}

/** Deterministic drain: lets every pending microtask (and one macrotask turn) run. */
async function drainEventLoopTurns(turns = 3): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe('MB-00B-R6 TRANSACTION ISOLATION (red before the fix)', () => {
  describe('B1 — an unrelated execution-store mutation survives a failed booking', () => {
    it('the executor-style CONFIRMED status write committed during the booking window is NOT erased by the rollback', async () => {
      const c = buildCluster();
      const bookkeeper = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      await c.proposals.save(mkProposalRow('p:e1', 'CONFIRMED'));
      await c.executions.save(mkExec('e1'));

      // Unrelated execution e2 — the executor's independent flow mutates the
      // SHARED execution store while booking A is suspended.
      await c.proposals.save(mkProposalRow('p:e2', 'CONFIRMED'));
      await c.executions.save(mkExec('e2', { proposalId: 'p:e2', tradeRequestId: 'tr:e2' }));

      const barrier = deferred();
      let aSuspended = false;
      armFirstCallBarrier(c.positions, 'openExact', barrier.promise, () => { aSuspended = true; });

      const bookingA = bookkeeper
        .applyConfirmedFill(buyInput('e1'), { faultAt: 'evidence' })
        .then(
          () => 'RESOLVED' as const,
          () => 'FAILED' as const,
        );

      await drainEventLoopTurns(2);
      expect(aSuspended).toBe(true); // A is paused after its snapshots were captured

      // Independent writer B — a legitimate execution-store mutation from
      // outside the booking (the executor marking another execution CONFIRMED).
      let bSettledDuringWindow = false;
      const writerB = (async () => {
        await c.executions.updateStatus('e2', 'CONFIRMED', 'executor-write');
      })().finally(() => { bSettledDuringWindow = true; });

      await drainEventLoopTurns(3); // baseline: B commits INSIDE A's window
      const bCommittedBeforeAResumed = bSettledDuringWindow;

      barrier.resolve();
      const aOutcome = await bookingA;
      await writerB;

      // A failed and rolled ITS OWN changes back (R5-04 contract holds).
      expect(aOutcome).toBe('FAILED');
      const e1 = (await c.executions.getById('e1'))!;
      expect(e1.bookingState ?? null).toBeNull();
      expect(e1.bookedAt ?? null).toBeNull();
      expect(await c.positions.findFillByTradeRequestId('tr:e1')).toBeNull();

      // THE ISOLATION INVARIANT: B's committed change survives A's rollback.
      const e2 = (await c.executions.getById('e2'))!;
      expect(e2.status).toBe('CONFIRMED');
      expect(e2.error).toBe('executor-write');
      // The window must never observe an independent completion (post-fix
      // the writer is serialized behind the whole transaction).
      expect(bCommittedBeforeAResumed).toBe(false);
    });
  });

  describe('B2 — an independent proposal transition survives a failed booking', () => {
    it('the booking restore must not resurrect an obsolete proposal status', async () => {
      const c = buildCluster();
      const bookkeeper = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      await c.proposals.save(mkProposalRow('p:e1', 'CONFIRMED'));
      await c.executions.save(mkExec('e1'));
      await c.proposals.save(mkProposalRow('p:e2', 'CONFIRMED'));
      await c.executions.save(mkExec('e2', { proposalId: 'p:e2', tradeRequestId: 'tr:e2' }));

      const barrier = deferred();
      armFirstCallBarrier(c.positions, 'openExact', barrier.promise);

      const bookingA = bookkeeper
        .applyConfirmedFill(buyInput('e1'), { faultAt: 'evidence' })
        .catch(() => 'FAILED' as const);

      await drainEventLoopTurns(2);
      // Independent proposal transition: the executor's proposal update for
      // another flow (or the reconciliation FAILED path) — a legitimate
      // committed change OUTSIDE booking A.
      const writerB = c.proposals.updateStatus('p:e2', 'SUBMITTED');
      await drainEventLoopTurns(3);

      barrier.resolve();
      await bookingA;
      await writerB;

      const p2 = (await c.proposals.getById('p:e2'))!;
      expect(p2.status).toBe('SUBMITTED'); // must NOT be restored to CONFIRMED
    });
  });

  describe('B3 — failed-fee accounting survives a failed booking', () => {
    it('an expense recorded during the window keeps its immutable record AND its day mirror', async () => {
      const c = buildCluster();
      const bookkeeper = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      await c.proposals.save(mkProposalRow('p:e1', 'CONFIRMED'));
      await c.executions.save(mkExec('e1'));

      const barrier = deferred();
      armFirstCallBarrier(c.positions, 'openExact', barrier.promise);

      const bookingA = bookkeeper
        .applyConfirmedFill(buyInput('e1'), { faultAt: 'evidence' })
        .catch(() => 'FAILED' as const);

      await drainEventLoopTurns(2);
      // A landed-but-FAILED transaction's fee is recorded through the real
      // accounting pathway (expense ledger + day mirror) while A is paused.
      const writerB = c.expenses.recordFailedTxExpense(
        buildFailedTxExpenseRecord({
          executionId: 'e:fee',
          proposalId: 'p:fee',
          tradeRequestId: 'tr:fee',
          txSignature: 'failed_sig_r6',
          feeLamports: '5000',
          submissionTimeMs: DAY_MS,
        }),
      );
      await drainEventLoopTurns(3);

      barrier.resolve();
      await bookingA;
      await writerB;

      // The immutable ledger record survives…
      const fees = await c.expenses.listFailedTxExpenses(100);
      expect(fees.map((f) => f.txSignature)).toContain('failed_sig_r6');
      // …AND its day aggregate mirror survives (baseline: the PnL restore
      // erases the mirror while the record persists — the two diverge).
      const day = await c.pnl.getExact(DAY);
      expect(day.failedTxFeesLamports).toBe(5000n);
    });
  });

  describe('B4 — two bookkeepers sharing the same stores', () => {
    it('concurrent identical replays produce exactly one fill', async () => {
      const c = buildCluster();
      const bookkeeperA = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      const bookkeeperB = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      await c.proposals.save(mkProposalRow('p:e1', 'CONFIRMED'));
      await c.executions.save(mkExec('e1'));

      const barrier = deferred();
      armFirstCallBarrier(c.positions, 'openExact', barrier.promise);

      const resA = bookkeeperA.applyConfirmedFill(buyInput('e1')).then(
        () => 'A:fresh' as const,
        () => 'A:failed' as const,
      );
      await drainEventLoopTurns(2);
      const resB = bookkeeperB.applyConfirmedFill(buyInput('e1')).then(
        (r) => `B:${r.alreadyBooked ? 'already' : 'fresh'}` as const,
        () => 'B:failed' as const,
      );
      await drainEventLoopTurns(3); // baseline: B passes duplicate detection against the pre-A state

      barrier.resolve();
      const [outA, outB] = await Promise.all([resA, resB]);

      const position = await c.positions.get('mint-r6');
      expect(position).not.toBeNull();
      const fills = await c.positions.getFills(position!.id!);
      const sameRequest = fills.filter((f) => f.tradeRequestId === 'tr:e1');
      expect(sameRequest).toHaveLength(1);
      const quantity = BigInt(position!.quantityRaw!);
      const fillQuantitySum = sameRequest.reduce(
        (acc, f) => acc + BigInt(f.quantityRaw ?? '0'),
        0n,
      );
      expect(quantity).toBe(fillQuantitySum);
      // Exactly one booking must own the completion; the replay is a no-op.
      expect(outA).toBe('A:fresh');
      expect(outB).toBe('B:already');
    });

    it('concurrent contradictory evidence: exactly one claim wins, the loser is refused', async () => {
      const c = buildCluster();
      const bookkeeperA = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      const bookkeeperB = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      await c.proposals.save(mkProposalRow('p:e1', 'CONFIRMED'));
      await c.executions.save(mkExec('e1'));

      const barrier = deferred();
      armFirstCallBarrier(c.positions, 'openExact', barrier.promise);

      const resA = bookkeeperA.applyConfirmedFill(buyInput('e1')).then(
        () => 'A:committed' as const,
        (e) => `A:${String(e instanceof Error ? e.message : e).slice(0, 24)}`,
      );
      await drainEventLoopTurns(2);
      // A internally-consistent but contradictory claim for the SAME trade
      // request (different consideration, matching signed balance equation —
      // the walletDelta rule keeps the claim individually valid so only the
      // ledger evidence can arbitrate).
      const contradictory = buyInput('e1', {
        considerationLamports: '99000000',
        walletDeltaLamports: '-99000000',
      });
      const resB = bookkeeperB.applyConfirmedFill(contradictory).then(
        () => 'B:committed' as const,
        (e) => `B:${String(e instanceof Error ? e.message : e).slice(0, 24)}`,
      );
      await drainEventLoopTurns(3);

      barrier.resolve();
      const [outA, outB] = await Promise.all([resA, resB]);

      const positionA = await c.positions.get('mint-r6');
      expect(positionA).not.toBeNull();
      const fills = await c.positions.getFills(positionA!.id!);
      const persisted = fills.filter((f) => f.tradeRequestId === 'tr:e1');
      expect(persisted).toHaveLength(1);
      // Exactly one winner.
      expect([outA, outB].filter((o) => o.endsWith('committed'))).toHaveLength(1);
      expect(persisted[0]!.considerationLamports).toBe('50000000');
    });

    it('one successful and one failed booking: the failure erases nothing of the success', async () => {
      const c = buildCluster();
      const bookkeeperA = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      const bookkeeperB = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      // A books mint-a; B books mint-b. A fails at the evidence stage.
      await c.proposals.save(mkProposalRow('p:eA', 'CONFIRMED', 'BUY', 'tr:eA', 'mint-a'));
      await c.executions.save(mkExec('eA'));
      await c.proposals.save(mkProposalRow('p:eB', 'CONFIRMED', 'BUY', 'tr:eB', 'mint-b'));
      await c.executions.save(mkExec('eB'));

      const barrier = deferred();
      armFirstCallBarrier(c.positions, 'openExact', barrier.promise);

      const resA = bookkeeperA
        .applyConfirmedFill(buyInput('eA', { tokenMint: 'mint-a', txSignature: 'sig:eA' }), { faultAt: 'evidence' })
        .catch(() => 'A:failed' as const);
      await drainEventLoopTurns(2);
      const resB = bookkeeperB
        .applyConfirmedFill(buyInput('eB', { tokenMint: 'mint-b', txSignature: 'sig:eB' }))
        .then(() => 'B:committed' as const);
      await drainEventLoopTurns(3);

      barrier.resolve();
      const [outA, outB] = await Promise.all([resA, resB]);
      expect(outA).toBe('A:failed');
      expect(outB).toBe('B:committed');

      // B's committed position survived A's rollback — the whole-store
      // restore must not erase an independently committed operation.
      const positionB = await c.positions.get('mint-b');
      expect(positionB).not.toBeNull();
      expect(positionB!.quantityRaw).toBe(BUY_EVIDENCE.tokenQuantityRaw);
      const fillB = c.positions.findFillByTradeRequestId('tr:eB');
      expect(fillB).not.toBeNull();
      const execB = (await c.executions.getById('eB'))!;
      expect(execB.bookingState).toBe('BOOKED');
      // A's own mutation is rolled back.
      expect(await c.positions.get('mint-a')).toBeNull();
    });
  });

  describe('B5 — booking and reconciliation convergence on shared state', () => {
    it("a committed convergence for another execution is not erased by a failing booking's restore", async () => {
      const c = buildCluster();
      const bookkeeper = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      // Booking A: fresh BUY for e1 (suspended mid-envelope, fails later).
      await c.proposals.save(mkProposalRow('p:e1', 'CONFIRMED'));
      await c.executions.save(mkExec('e1'));

      // Reconciliation convergence target e2: a pre-existing LEGACY ledger
      // fill (the runner's LEDGER+LEGACY convergence path).
      await c.proposals.save(mkProposalRow('p:e2', 'SUBMITTED'));
      await c.executions.save(mkExec('e2', { proposalId: 'p:e2', tradeRequestId: 'tr:e2' }));
      await c.positions.open({
        tokenMint: 'mint-r6', tradeRequestId: 'tr:e2',
        quantity: 100, priceSol: 0.0005, signature: 'sig:e2',
      });

      const barrier = deferred();
      armFirstCallBarrier(c.positions, 'openExact', barrier.promise);

      const bookingA = bookkeeper
        .applyConfirmedFill(buyInput('e1'), { faultAt: 'evidence' })
        .catch(() => 'A:failed' as const);
      await drainEventLoopTurns(2);

      // The reconciliation convergence (classification + promotion) for e2
      // runs while A is suspended — the runner overlaps the executor.
      const convergenceInput: ReconciliationConvergenceInput = { mode: 'LEGACY', executionId: 'e2' };
      const convergence = c.executions
        .convergeReconciliation(convergenceInput, synchronousProposalPromotion(c.proposals))
        .then((r) => `C:${r.kind}` as const);
      await drainEventLoopTurns(3);

      barrier.resolve();
      const [outA, outC] = await Promise.all([bookingA, convergence]);
      expect(outA).toBe('A:failed');
      expect(outC).toBe('C:CONVERGED');

      // The committed convergence survives the failed booking's restore.
      const e2 = (await c.executions.getById('e2'))!;
      expect(e2.bookingState).toBe('BOOKED_LEGACY');
      expect(e2.status).toBe('CONFIRMED');
      expect((await c.proposals.getById('p:e2'))!.status).toBe('EXECUTED');
    });

    it('CONTROL: without the injected failure the booking and the convergence both persist', async () => {
      const c = buildCluster();
      const bookkeeper = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      await c.proposals.save(mkProposalRow('p:e1', 'CONFIRMED'));
      await c.executions.save(mkExec('e1'));
      await c.proposals.save(mkProposalRow('p:e2', 'SUBMITTED'));
      await c.executions.save(mkExec('e2', { proposalId: 'p:e2', tradeRequestId: 'tr:e2' }));
      await c.positions.open({
        tokenMint: 'mint-r6', tradeRequestId: 'tr:e2',
        quantity: 100, priceSol: 0.0005, signature: 'sig:e2',
      });

      const barrier = deferred();
      armFirstCallBarrier(c.positions, 'openExact', barrier.promise);

      const bookingA = bookkeeper.applyConfirmedFill(buyInput('e1')).then(() => 'A:committed' as const);
      await drainEventLoopTurns(2);
      const convergence = c.executions
        .convergeReconciliation({ mode: 'LEGACY', executionId: 'e2' }, synchronousProposalPromotion(c.proposals))
        .then((r) => `C:${r.kind}` as const);
      await drainEventLoopTurns(3);

      barrier.resolve();
      const [outA, outC] = await Promise.all([bookingA, convergence]);
      expect(outA).toBe('A:committed');
      expect(outC).toBe('C:CONVERGED');
      expect((await c.executions.getById('e1'))!.bookingState).toBe('BOOKED');
      expect((await c.executions.getById('e2'))!.bookingState).toBe('BOOKED_LEGACY');
      expect((await c.proposals.getById('p:e1'))!.status).toBe('EXECUTED');
      expect((await c.proposals.getById('p:e2'))!.status).toBe('EXECUTED');
      // Both fills present, no lost update.
      const p1 = await c.positions.get('mint-r6');
      expect(p1).not.toBeNull();
      const bothFills = await c.positions.getFills(p1!.id!);
      expect(bothFills.map((f) => f.tradeRequestId).sort())
        .toEqual(['tr:e1', 'tr:e2']);
    });
  });

  describe('B6 — read isolation: no partially applied transaction is observable as committed state', () => {
    it('a reader during the window sees only a fully committed boundary state', async () => {
      const c = buildCluster();
      const bookkeeper = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      await c.proposals.save(mkProposalRow('p:e1', 'CONFIRMED'));
      await c.executions.save(mkExec('e1'));

      expect(await c.positions.get('mint-r6')).toBeNull();
      expect(((await c.executions.getById('e1'))!).bookingState ?? null).toBeNull();

      // Suspend AFTER the position mutation but BEFORE the booking evidence:
      // the second store call boundary (markBooked is the evidence stage).
      const barrier = deferred();
      const originalOpen = InMemoryPositionLedger.prototype.openExact.bind(c.positions);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (c.positions as any).openExact = async (input: unknown) => {
        const r = await originalOpen(input as never);
        await barrier.promise; // window: position mutated, execution NOT stamped
        return r;
      };

      const bookingA = bookkeeper.applyConfirmedFill(buyInput('e1')).then(
        () => 'committed' as const,
        () => 'failed' as const,
      );
      await drainEventLoopTurns(2);

      // A reader (risk engine / accounting probe / exit monitor) observes the
      // shared stores. Started INSIDE the window; under the fix it is
      // serialized behind the transaction and observes a COMMITTED state.
      let readSettledDuringWindow = false;
      const readPromise = (async () => {
        return {
          position: await c.positions.get('mint-r6'),
          exec: (await c.executions.getById('e1'))!,
          proposal: (await c.proposals.getById('p:e1'))!,
        };
      })().finally(() => { readSettledDuringWindow = true; });
      await drainEventLoopTurns(3);
      // BASELINE: the read completed INSIDE the window and observed partial
      // state (red). FIXED: the reader is queued behind the transaction.
      const observedDuringWindow = readSettledDuringWindow;

      barrier.resolve();
      const observed = await readPromise;
      expect(await bookingA).toBe('committed');

      // The observed triple must be a COMMITTED BOUNDARY STATE: fully pre
      // (no position, unbooked) or fully post (position + BOOKED evidence).
      const fullyPre =
        observed.position === null &&
        (observed.exec.bookingState ?? null) === null;
      const fullyPost =
        observed.position !== null &&
        observed.exec.bookingState === 'BOOKED' &&
        observed.proposal.status === 'EXECUTED';
      expect(fullyPre || fullyPost).toBe(true);
      // Post-fix the reader can never complete inside a transaction window.
      expect(observedDuringWindow).toBe(false);
    });

    it('CONTROL: evaluateRisk authorizes only from committed boundary states (never from a partial state)', async () => {
      const c = buildCluster();
      const bookkeeper = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      await c.proposals.save(mkProposalRow('p:e1', 'CONFIRMED'));
      await c.executions.save(mkExec('e1'));

      const barrier = deferred();
      const originalOpen = InMemoryPositionLedger.prototype.openExact.bind(c.positions);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (c.positions as any).openExact = async (input: unknown) => {
        const r = await originalOpen(input as never);
        await barrier.promise;
        return r;
      };

      const bookingA = bookkeeper.applyConfirmedFill(buyInput('e1'));
      await drainEventLoopTurns(2);

      // The entry gate's probes are started INSIDE the window and complete
      // against a committed boundary state (baseline: mid-window pre-commit;
      // fixed: queued to post-commit).
      let probeSettledDuringWindow = false;
      const probePromise = (async () => {
        return {
          unresolved: await c.executions.countUnresolvedAccounting(),
          status: await c.pnl.getDayAccountingStatus(DAY),
        };
      })().finally(() => { probeSettledDuringWindow = true; });
      await drainEventLoopTurns(3);
      const probedDuringWindow = probeSettledDuringWindow;

      barrier.resolve();
      const observed = await probePromise;
      await bookingA.catch(() => undefined);

      // The observed gate inputs must be a COMMITTED BOUNDARY STATE: the
      // pre-commit shape (the CONFIRMED-but-unbooked execution keeps the
      // gate CLOSED) or the post-commit shape (booked, nothing unresolved).
      const preShape = observed.unresolved === 1 && observed.status.state === 'INCOMPLETE';
      const postShape = observed.unresolved === 0;
      expect(preShape || postShape).toBe(true);

      // FAIL-CLOSED RULE: an incomplete/unresolved observation can never
      // authorize new exposure — the entry gate refuses.
      const snapshot: RiskSnapshot = {
        killSwitchActive: false,
        dailyPnLSol: 0,
        currentOpenPositions: 0,
        now: Date.now(),
        unresolvedAccountingCount: observed.unresolved,
        uncertainTimingCount: 0,
        dayAccountingStatus: { state: observed.status.state, provenance: observed.status.provenance },
      };
      const decision = evaluateRisk(mkProposalRow('p:new', 'APPROVED').proposal, snapshot);
      if (observed.unresolved > 0 || observed.status.state !== 'VERIFIED_ZERO') {
        expect(decision.allowed).toBe(false);
      }
      // Post-fix the probes can never complete inside a transaction window.
      expect(probedDuringWindow).toBe(false);
    });
  });

  describe('B7 — rollback failure behavior', () => {
    it('a failing restore never leaves a half-restored cluster and never swallows the original error; the bookkeeper then refuses further unsafe bookings', async () => {
      const c = buildCluster();
      const bookkeeper = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      await c.proposals.save(mkProposalRow('p:e1', 'CONFIRMED'));
      await c.executions.save(mkExec('e1'));

      // Make the PnL restore throw ONCE (the rollback itself fails).
      const originalRestore = InMemoryPnlStore.prototype.restoreRollbackState.bind(c.pnl);
      let restoreArmed = true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (c.pnl as any).restoreRollbackState = (state: unknown) => {
        if (restoreArmed) {
          restoreArmed = false;
          throw new Error('RESTORE_MECHANISM_FAILURE');
        }
        return originalRestore(state);
      };

      const bookingA = await bookkeeper
        .applyConfirmedFill(buyInput('e1'), { faultAt: 'evidence' })
        .then(
          () => 'RESOLVED' as const,
          (e) => String(e instanceof Error ? e.message : e),
        );

      // The ORIGINAL booking fault must surface (not the restore failure).
      expect(bookingA).toBe('FAULT_INJECTED:evidence');
      // NO store may remain mutated: the rollback must complete for every
      // store even though one restore threw.
      expect(await c.positions.get('mint-r6')).toBeNull();
      expect(await c.positions.findFillByTradeRequestId('tr:e1')).toBeNull();
      const exec = (await c.executions.getById('e1'))!;
      expect(exec.bookingState ?? null).toBeNull();
      expect(exec.bookedAt ?? null).toBeNull();
      expect((await c.proposals.getById('p:e1'))!.status).toBe('CONFIRMED');
      const day = await c.pnl.getExact(DAY);
      expect(day.provenance).toBe('NO_RECORD');

      // The system must refuse FURTHER unsafe operations after a compromised
      // rollback (fail-closed, typed refusal).
      const next = await bookkeeper.applyConfirmedFill(buyInput('e1')).then(
        () => 'RESOLVED' as const,
        (e) => String(e instanceof Error ? e.message : e),
      );
      expect(next).toContain('BOOKING_ROLLBACK_COMPROMISED');
      // The refused booking wrote nothing.
      expect(await c.positions.get('mint-r6')).toBeNull();
    });
  });
});
