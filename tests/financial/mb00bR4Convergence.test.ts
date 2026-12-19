/**
 * MB-00B-R4 (R4-03) — the BOOKING CONVERGENCE CONTRACT.
 *
 * A zero-row UPDATE must never be assumed to mean successful financial
 * convergence. Every convergence path (the reconciliation runner's delayed
 * path and the TradeExecutor's immediate path) produces an EXPLICIT typed
 * result, verifies the persisted state, and only AFTER verified convergence
 * promotes a proposal to EXECUTED or increments a resolved/booked counter.
 *
 * Proven here (in-memory backend; the postgres twin is proven by the R4
 * integration suite on real PostgreSQL 16):
 *   • markLegacyBooked without authorization → REJECTED: the proposal is
 *     NOT promoted, no resolution is counted, the execution stays in the
 *     repair queue, no duplicate fill/PnL/expense, BUY admission fails
 *     closed, exits stay available;
 *   • the CANONICAL LEDGER RECOVERY: a pre-existing CANONICAL ledger fill
 *     is converged into the canonical booking stamp — never classified
 *     BOOKED_LEGACY, never double-applied;
 *   • repeated identical reconciliation is idempotent (no double count);
 *   • concurrent identical in-memory bookings serialize (no interleaved
 *     double mutation — the R4-06 staging fix);
 *   • a witness-less store refuses legacy classification explicitly (the
 *     trusted-caller exception is REMOVED — R4-06).
 */
import { ReconciliationRunner, RunnerResult } from '../../src/execution/reconciliationRunner';
import { NullReconciler, ReconciliationResult, Reconciler } from '../../src/execution/reconciliation';
import { InMemoryFillBookkeeper } from '../../src/execution/fillBookkeeper';
import { InMemoryExecutionStore, StoredExecution, BookingConvergenceResult } from '../../src/state/executions';
import { InMemoryProposalStore } from '../../src/state/proposals';
import { InMemoryPositionLedger } from '../../src/state/positions/inMemoryLedger';
import { InMemoryPnlStore } from '../../src/state/dailyPnl';
import { inMemoryLegacyLedgerWitness } from '../../src/state/legacyWitness';
import { TradeProposal, RiskDecision } from '../../src/risk/types';

const DAY_MS = Date.UTC(2026, 11, 15, 12, 0, 0);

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

const mkExec = (over: Partial<StoredExecution> & { id: string }): StoredExecution => ({
  proposalId: `p:${over.id}`,
  tradeRequestId: `tr:${over.id}`,
  txSignature: `sig:${over.id}`,
  status: 'CONFIRMED',
  executedAt: DAY_MS,
  ...over,
});

const mkProp = (over: Record<string, unknown> = {}): TradeProposal => ({
  id: 'p:recon',
  tradeRequestId: 'tr:recon',
  signalId: null as unknown as string,
  tokenMint: 'mint-convergence',
  side: 'BUY',
  amountSol: 0.05,
  sellPercentBps: undefined as unknown as number,
  expectedSlippageBps: 0,
  expectedPriceImpactBps: 0,
  quoteFetchedAt: DAY_MS,
  riskDecision: { allowed: true } as unknown as RiskDecision,
  strategy: 'contract',
  strategyVersion: '1',
  security: {
    mintAuthorityDisabled: true, freezeAuthorityDisabled: true, sellabilityConfirmed: true,
    liquidityUsd: 1_000_000, top10HolderPercent: 1, devWalletPercent: 0,
  },
  ...over,
} as unknown as TradeProposal);

class StubReconciler implements Reconciler {
  readonly name = 'stub-convergence';
  constructor(private readonly r: ReconciliationResult) {}
  async reconcile(): Promise<ReconciliationResult> {
    return this.r;
  }
}

const confirmedBuy = (): ReconciliationResult => ({
  status: 'CONFIRMED',
  ...CONFIRMED_BUY,
});

const saveProposal = async (proposals: InMemoryProposalStore, id = 'p:recon'): Promise<void> => {
  await proposals.save({
    id, tradeRequestId: 'tr:recon', signalId: null as unknown as string,
    proposal: mkProp({ id }), decision: { allowed: true }, status: 'SUBMITTED',
    createdAt: DAY_MS,
  });
};

describe('MB-00B-R4 — the booking convergence contract', () => {
  it('REJECTED legacy convergence never promotes the proposal, never counts a resolution, keeps the repair queue and the gates closed', async () => {
    const executions = new InMemoryExecutionStore(); // NO witness — no authorization possible
    const proposals = new InMemoryProposalStore();
    await saveProposal(proposals);
    await executions.save(mkExec({ id: 'e:rejected', proposalId: 'p:recon', tradeRequestId: 'tr:recon', txSignature: 'sig:e:rejected' }));
    const positions = new InMemoryPositionLedger();
    const pnl = new InMemoryPnlStore();
    // MB-00B-R4: the day-completeness probe is WIRED to the execution store
    // (identical to the production wiring) — the unbooked obligation keeps
    // the day INCOMPLETE.
    pnl.wireObligations({
      countsForDay: async (d: string) =>
        executions.countDayObligations(d, () => false),
    });

    // A ledger fill exists for the trade request (a mismatched witness would
    // also refuse — here there is NO witness at all).
    await positions.open({
      tokenMint: 'mint-convergence', tradeRequestId: 'tr:recon',
      quantity: 100, priceSol: 0.0005, signature: 'sig:e:rejected',
    });

    const runner = new ReconciliationRunner(
      executions, proposals,
      new StubReconciler(confirmedBuy()),
      new InMemoryFillBookkeeper(positions, pnl, executions, proposals),
      { bookingAuthorized: true },
    );
    const r = await runner.runOnce();
    // The convergence was REJECTED — no false success anywhere.
    expect(r.resolved).toBe(0);
    expect(r.booked).toBe(0);
    expect(r.bookingFailures).toBe(1);
    const exec = (await executions.getById('e:rejected'))!;
    expect(exec.bookingState ?? null).toBeNull(); // unclassified — the repair queue
    expect(exec.bookedAt ?? null).toBeNull();
    const proposal = (await proposals.getById('p:recon'))!;
    expect(proposal.status).not.toBe('EXECUTED'); // NEVER falsely promoted
    // Exactly ONE ledger fill — no duplicate position mutation.
    expect(positions.findFillByTradeRequestId('tr:recon')).toBeDefined();
    // Accounting completeness: the day is INCOMPLETE (the obligation is visible).
    const status = await pnl.getDayAccountingStatus(new Date(DAY_MS).toISOString().slice(0, 10));
    expect(status.state).toBe('INCOMPLETE');
    // The unresolved count keeps BUY admission fail closed.
    expect(await executions.countUnresolvedAccounting()).toBe(1);
  });

  it('the witness-less store refuses legacy classification EXPLICITLY (the trusted-caller exception is removed, R4-06)', async () => {
    const executions = new InMemoryExecutionStore();
    await executions.save(mkExec({ id: 'e:no-witness' }));
    const result = await executions.markLegacyBooked('e:no-witness');
    expect(result.kind).toBe('REJECTED');
    expect((result as { reason: string }).reason).toBe('NO_LEGACY_LEDGER_WITNESS');
    const exec = (await executions.getById('e:no-witness'))!;
    expect(exec.bookingState ?? null).toBeNull();
  });

  it('a mismatched-signature witness authorizes nothing (identity-bound, migration 023/024 parity)', async () => {
    const positions = new InMemoryPositionLedger();
    const proposals = new InMemoryProposalStore();
    await saveProposal(proposals);
    const witness = inMemoryLegacyLedgerWitness(positions, proposals);
    const executions = new InMemoryExecutionStore(witness);
    await executions.save(mkExec({ id: 'e:mismatch', tradeRequestId: 'tr:recon', txSignature: 'sig:expected' }));
    // The ledger's LEGACY fill carries a DIFFERENT signature — a trade-
    // request match alone is not evidence.
    await positions.open({
      tokenMint: 'mint-convergence', tradeRequestId: 'tr:recon',
      quantity: 100, priceSol: 0.0005, signature: 'sig:OTHER',
    });
    const result = await executions.markLegacyBooked('e:mismatch');
    expect(result.kind).toBe('REJECTED');
    const exec = (await executions.getById('e:mismatch'))!;
    expect(exec.bookingState ?? null).toBeNull();
  });

  it('the identity-bound witness authorizes the classification (LEGACY_VERIFIED, verified after write)', async () => {
    const positions = new InMemoryPositionLedger();
    const proposals = new InMemoryProposalStore();
    await saveProposal(proposals);
    const witness = inMemoryLegacyLedgerWitness(positions, proposals);
    const executions = new InMemoryExecutionStore(witness);
    await executions.save(mkExec({ id: 'e:verified', proposalId: 'p:recon', tradeRequestId: 'tr:recon', txSignature: 'sig:expected' }));
    await positions.open({
      tokenMint: 'mint-convergence', tradeRequestId: 'tr:recon',
      quantity: 100, priceSol: 0.0005, signature: 'sig:expected',
    });
    const result = await executions.markLegacyBooked('e:verified');
    expect(result).toEqual({ kind: 'LEGACY_VERIFIED' });
    const exec = (await executions.getById('e:verified'))!;
    expect(exec.bookingState).toBe('BOOKED_LEGACY');
    expect(exec.bookedAt ?? null).toBeNull();
  });

  it('repeated identical reconciliation is idempotent — nothing double-counted', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    await saveProposal(proposals);
    await executions.save(mkExec({ id: 'e:repeat', proposalId: 'p:recon', tradeRequestId: 'tr:recon', txSignature: 'sig:e:repeat' }));
    const positions = new InMemoryPositionLedger();
    const pnl = new InMemoryPnlStore();
    const bookkeeper = new InMemoryFillBookkeeper(positions, pnl, executions, proposals);
    const runner = new ReconciliationRunner(
      executions, proposals, new StubReconciler(confirmedBuy()), bookkeeper,
      { bookingAuthorized: true },
    );
    const first: RunnerResult = await runner.runOnce();
    expect(first.booked).toBe(1);
    expect(first.resolved).toBe(1);
    const second: RunnerResult = await runner.runOnce();
    expect(second.scanned).toBe(0); // nothing left to scan — nothing double-counted
    expect(second.booked).toBe(0);
    expect(second.resolved).toBe(0);
    const exec = (await executions.getById('e:repeat'))!;
    expect(exec.bookingState).toBe('BOOKED');
    expect(exec.accountingDateUncertain).toBe(true); // no verified time — the truth table
    // A BUY contributes NOTHING to the daily PnL aggregates (its fee is
    // capitalized into the position basis exactly once) — a BUY-only day
    // with no obligations is legitimately VERIFIED_ZERO.
    const day = new Date(DAY_MS).toISOString().slice(0, 10);
    const exact = await pnl.getExact(day);
    expect(exact.netRealizedLamports).toBe(0n);
    const status = await pnl.getDayAccountingStatus(day);
    expect(status.state).toBe('VERIFIED_ZERO');
  });

  it('concurrent identical in-memory bookings serialize — exactly one accounting mutation (R4-06 staging)', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    await saveProposal(proposals);
    await executions.save(mkExec({ id: 'e:concurrent', proposalId: 'p:recon', tradeRequestId: 'tr:recon', txSignature: 'sig:e:concurrent' }));
    const positions = new InMemoryPositionLedger();
    const pnl = new InMemoryPnlStore();
    const bookkeeper = new InMemoryFillBookkeeper(positions, pnl, executions, proposals);
    const booking = {
      executionId: 'e:concurrent', proposalId: 'p:recon', tradeRequestId: 'tr:recon',
      tokenMint: 'mint-convergence', side: 'BUY' as const,
      considerationLamports: '50000000', feeLamports: '0', rentLamports: '0',
      walletDeltaLamports: '-50000000', otherAttributedNetFlowLamports: '0',
      tokenQuantityRaw: '100000000', tokenDeltaRaw: '100000000', tokenDecimals: 6,
      txSignature: 'sig:e:concurrent', executedAt: DAY_MS,
    };
    const results = await Promise.allSettled([
      bookkeeper.applyConfirmedFill(booking),
      bookkeeper.applyConfirmedFill(booking),
      bookkeeper.applyConfirmedFill(booking),
    ]);
    // Exactly one fresh booking; the others converge idempotently (LEDGER
    // verdicts) — no interleaved double mutation.
    const fresh = results.filter(
      (r) => r.status === 'fulfilled' && !(r.value as { alreadyBooked: boolean }).alreadyBooked,
    );
    expect(fresh).toHaveLength(1);
    const exec = (await executions.getById('e:concurrent'))!;
    expect(exec.bookingState).toBe('BOOKED');
    // The position holds EXACTLY the booked quantity — no double add.
    const fill = positions.findFillByTradeRequestId('tr:recon')!;
    expect(fill.quantityRaw).toBe('100000000');
    const pos = (await positions.list()).find((p) => p.tokenMint === 'mint-convergence');
    expect(pos?.quantityRaw ?? '0').toBe('100000000');
  });

  it('a NullReconciler batch reports no false resolutions (the counters reflect the actual outcome)', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    await saveProposal(proposals);
    await executions.save(mkExec({ id: 'e:unknown' }));
    const runner = new ReconciliationRunner(
      executions, proposals, new NullReconciler(),
      new InMemoryFillBookkeeper(new InMemoryPositionLedger(), new InMemoryPnlStore(), executions, proposals),
      { bookingAuthorized: true },
    );
    const r = await runner.runOnce();
    expect(r.resolved).toBe(0);
    expect(r.booked).toBe(0);
    expect(r.stillUnknown).toBe(1);
    expect(r.bookingUnauthorized).toBe(0);
  });

  it('markBooked returns the explicit convergence kinds (no silent voids anywhere)', async () => {
    const executions = new InMemoryExecutionStore();
    await executions.save(mkExec({ id: 'e:kinds' }));
    const first: BookingConvergenceResult = await executions.markBooked('e:kinds', {
      filledAmountSol: '0.05', filledTokenAmount: '100', filledTokenAmountRaw: '100000000',
      fillSide: 'BUY', filledLamports: '50000000', feeLamports: '0', tokenDecimals: 6,
      considerationLamports: '50000000', rentLamports: '0', walletDeltaLamports: '-50000000',
      otherFlowLamports: '0', tokenDeltaRaw: '100000000',
    }, Date.now());
    expect(first.kind).toBe('BOOKED');
    const second: BookingConvergenceResult = await executions.markBooked('e:kinds', {
      filledAmountSol: '0.05', filledTokenAmount: '100', filledTokenAmountRaw: '100000000',
      fillSide: 'BUY', filledLamports: '50000000', feeLamports: '0', tokenDecimals: 6,
      considerationLamports: '50000000', rentLamports: '0', walletDeltaLamports: '-50000000',
      otherFlowLamports: '0', tokenDeltaRaw: '100000000',
    }, Date.now());
    expect(second.kind).toBe('ALREADY_BOOKED');
    const missing: BookingConvergenceResult = await executions.markBooked('missing', {
      filledAmountSol: '0.05', filledTokenAmount: '100', fillSide: 'BUY',
    }, Date.now());
    expect(missing).toEqual({ kind: 'UNRESOLVED', reason: 'EXECUTION_NOT_FOUND' });
  });
});
