import { InMemoryExecutionStore, StoredExecution } from '../../src/state/executions';
import { BOOKED_BUY_EVIDENCE } from '../helpers/storageContract';
import { InMemoryPnlStore } from '../../src/state/dailyPnl';
import { lamports } from '../../src/financial/exact';
import { RiskEngine } from '../../src/risk/engine';
import { TradeProposal, RiskDecision } from '../../src/risk/types';

/**
 * MB-00B-R3 (finding 6) — the accounting-obligation probe.
 *
 * A day must NOT be VERIFIED_ZERO merely because both the fill journal and
 * the daily PnL table are empty. Every OPEN financial obligation that could
 * still belong to the probed day (submission date ≤ the day) makes the day
 * INCOMPLETE or UNKNOWN:
 *
 *   • open          — SUBMITTED/UNKNOWN outcomes and CONFIRMED-unbooked
 *                     repair rows (their money has not landed in the ledger);
 *   • quarantined   — booking_state UNKNOWN financial events (amounts
 *                     unknowable, days unverifiable → the day is UNKNOWN);
 *   • missingExpenses — landed-FAILED executions with a real (non-simulation)
 *                     transaction signature and NO immutable expense record
 *                     (a known fee obligation with no expense evidence).
 *
 * The probe is wired into the completeness probe (dailyPnl) and from there
 * into the RiskEngine: new BUY exposure fails closed while an obligation is
 * outstanding; exits stay available (risk-reducing).
 */

const DAY = '2026-12-15';
const DAY_MS = Date.UTC(2026, 11, 15, 12, 0, 0); // a moment inside DAY
const NEXT_DAY_MS = Date.UTC(2026, 11, 16, 12, 0, 0);

function mkExecution(over: Partial<StoredExecution> & { id: string }): StoredExecution {
  return {
    proposalId: 'proposal',
    tradeRequestId: `tr:${over.id}`,
    txSignature: `sig_${over.id}`,
    status: 'CONFIRMED',
    executedAt: DAY_MS,
    ...over,
  };
}

describe('MB-00B-R3 — countDayObligations (in-memory execution store)', () => {
  const noExpenses = (): boolean => false;

  it('counts open obligations: SUBMITTED, UNKNOWN outcomes and CONFIRMED-unbooked-unclassified repair rows', async () => {
    const store = new InMemoryExecutionStore();
    await store.save(mkExecution({ id: 'submitted', status: 'SUBMITTED' }));
    await store.save(mkExecution({ id: 'outcome-unknown', status: 'UNKNOWN' }));
    await store.save(mkExecution({ id: 'repair-row', status: 'CONFIRMED' })); // no booking stamp at all
    const counts = store.countDayObligations(DAY, noExpenses);
    expect(counts.open).toBe(3);
    expect(counts.quarantined).toBe(0);
    expect(counts.missingExpenses).toBe(0);
  });

  it('CONFIRMED rows with a booking stamp (BOOKED/BOOKED_LEGACY) are NOT open obligations', async () => {
    const store = new InMemoryExecutionStore();
    // MB-00B-R4 (R4-01/R4-06 parity): the canonical BOOKED fixture carries
    // the complete canonical evidence, a verified chain time (uncertainty
    // FALSE — the truth table) and a finite booking timestamp — the only
    // shape the persistence contract accepts for a non-grandfathered row.
    await store.save(mkExecution({
      id: 'booked', status: 'CONFIRMED', bookedAt: DAY_MS, bookingState: 'BOOKED',
      fillEvidence: { ...BOOKED_BUY_EVIDENCE, verifiedExecutedAtMs: DAY_MS },
      accountingDateUncertain: false,
    }));
    await store.save(mkExecution({ id: 'legacy-booked', status: 'CONFIRMED', bookingState: 'BOOKED_LEGACY' }));
    const counts = store.countDayObligations(DAY, noExpenses);
    expect(counts.open).toBe(0);
  });

  it('counts quarantined financial events (booking_state UNKNOWN)', async () => {
    const store = new InMemoryExecutionStore();
    await store.save(mkExecution({ id: 'quarantined', status: 'CONFIRMED', bookingState: 'UNKNOWN' }));
    const counts = store.countDayObligations(DAY, noExpenses);
    expect(counts.quarantined).toBe(1);
    expect(counts.open).toBe(0); // quarantined rows are never double-counted as open
  });

  it('counts landed-FAILED executions with a real signature and NO expense record', async () => {
    const store = new InMemoryExecutionStore();
    await store.save(mkExecution({ id: 'failed', status: 'FAILED' }));
    expect(store.countDayObligations(DAY, noExpenses).missingExpenses).toBe(1);
    // With the expense recorded the obligation is discharged.
    const sig = `sig_failed`;
    expect(store.countDayObligations(DAY, (s) => s === sig).missingExpenses).toBe(0);
  });

  it('paper-simulation FAILED executions carry NO expense obligation', async () => {
    const store = new InMemoryExecutionStore();
    await store.save(mkExecution({ id: 'paperfail', status: 'FAILED', txSignature: 'paper_fail_sim' }));
    // (the prefix check is on the raw signature — paper_fail_* starts with paper_)
    const counts = store.countDayObligations(DAY, noExpenses);
    expect(counts.missingExpenses).toBe(0);
  });

  it('obligations submitted AFTER the probed day are out of scope (submission-date scoping)', async () => {
    const store = new InMemoryExecutionStore();
    await store.save(mkExecution({ id: 'later', status: 'SUBMITTED', executedAt: NEXT_DAY_MS }));
    await store.save(mkExecution({ id: 'later-failed', status: 'FAILED', executedAt: NEXT_DAY_MS }));
    const counts = store.countDayObligations(DAY, noExpenses);
    expect(counts.open).toBe(0);
    expect(counts.missingExpenses).toBe(0);
    // The NEXT day does see them.
    const nextDay = store.countDayObligations('2026-12-16', noExpenses);
    expect(nextDay.open).toBe(1);
    expect(nextDay.missingExpenses).toBe(1);
  });
});

describe('MB-00B-R3 — the obligation probe drives day completeness (in-memory, wired)', () => {
  function mkWired(): { pnl: InMemoryPnlStore; executions: InMemoryExecutionStore; recordExpense: (sig: string) => void } {
    const pnl = new InMemoryPnlStore();
    const executions = new InMemoryExecutionStore();
    // The production wiring (productionBootstrap, memory backend): the probe
    // consults the immutable expense ledger for landed-FAILED signatures.
    const recordedSignatures = new Set<string>();
    pnl.wireObligations({
      async countsForDay(accountingDate: string) {
        return executions.countDayObligations(accountingDate, (sig) => recordedSignatures.has(sig));
      },
    });
    return { pnl, executions, recordExpense: (sig: string) => recordedSignatures.add(sig) };
  }

  it('a clean day with no obligations is VERIFIED_ZERO', async () => {
    const env = mkWired();
    const status = await env.pnl.getDayAccountingStatus(DAY);
    expect(status.state).toBe('VERIFIED_ZERO');
    expect(status.provenance).toBe('NO_RECORD');
  });

  it('a day with an OPEN obligation is INCOMPLETE — never VERIFIED_ZERO (empty tables are not complete state)', async () => {
    const env = mkWired();
    await env.executions.save(mkExecution({ id: 'open', status: 'SUBMITTED' }));
    const status = await env.pnl.getDayAccountingStatus(DAY);
    expect(status.state).toBe('INCOMPLETE');
    expect(status.provenance).toBe('NO_RECORD');
  });

  it('a day with a QUARANTINED financial event is UNKNOWN', async () => {
    const env = mkWired();
    await env.executions.save(mkExecution({ id: 'quarantined', status: 'CONFIRMED', bookingState: 'UNKNOWN' }));
    const status = await env.pnl.getDayAccountingStatus(DAY);
    expect(status.state).toBe('UNKNOWN');
  });

  it('a MISSING failed-fee expense record makes the day INCOMPLETE until the expense is recorded', async () => {
    const env = mkWired();
    await env.executions.save(mkExecution({ id: 'failed', status: 'FAILED' }));
    expect((await env.pnl.getDayAccountingStatus(DAY)).state).toBe('INCOMPLETE');
    env.recordExpense('sig_failed'); // the immutable expense ledger now holds the signature
    expect((await env.pnl.getDayAccountingStatus(DAY)).state).toBe('VERIFIED_ZERO');
  });

  it('a RECORDED day with an outstanding obligation is INCOMPLETE; discharged obligations restore RECORDED_COMPLETE', async () => {
    const env = mkWired();
    await env.pnl.bookExact({
      accountingDate: DAY,
      grossProceedsLamports: lamports(42_000_000n),
      grossRealizedPnlLamports: 9_996_000n,
      feesLamports: lamports(5_000n),
      netRealizedLamports: 9_991_000n,
    });
    await env.executions.save(mkExecution({ id: 'open', status: 'SUBMITTED' }));
    expect((await env.pnl.getDayAccountingStatus(DAY)).state).toBe('INCOMPLETE');
    await env.executions.save(mkExecution({
      id: 'resolved', status: 'CONFIRMED', bookedAt: DAY_MS, bookingState: 'BOOKED',
      fillEvidence: { ...BOOKED_BUY_EVIDENCE, verifiedExecutedAtMs: DAY_MS },
      accountingDateUncertain: false,
    }));
    // The SUBMITTED outcome is still open — the day stays incomplete...
    expect((await env.pnl.getDayAccountingStatus(DAY)).state).toBe('INCOMPLETE');
    // ...until the outcome resolves into a classified booking.
    const open = await env.executions.getByRequestId(`tr:open`);
    await env.executions.updateStatus(open!.id, 'CONFIRMED');
    await env.executions.markBooked(
      open!.id,
      {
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
      },
      DAY_MS,
    );
    expect((await env.pnl.getDayAccountingStatus(DAY)).state).toBe('RECORDED_COMPLETE');
  });
});

describe('MB-00B-R3 — the obligation probe fails the BUY gate closed, exits stay available', () => {
  const buyProposal = (): TradeProposal => ({
    tokenMint: 'Mint11111111111111111111111111111111111111111',
    side: 'BUY',
    amountSol: 0.05,
    expectedSlippageBps: 100,
    expectedPriceImpactBps: 100,
    quoteFetchedAt: Date.now(),
    security: {
      tokenMint: 'Mint11111111111111111111111111111111111111111',
      mintAuthorityDisabled: true,
      freezeAuthorityDisabled: true,
      top10HolderPercent: 20,
      devWalletPercent: 2,
      liquidityUsd: 100_000,
      sellabilityConfirmed: true,
      fetchedAt: Date.now(),
      source: 'mock',
    },
  });
  const exitProposal = (): TradeProposal => ({
    tokenMint: 'Mint11111111111111111111111111111111111111111',
    side: 'SELL',
    sellPercentBps: 10_000,
    expectedSlippageBps: 100,
    expectedPriceImpactBps: 100,
    quoteFetchedAt: Date.now(),
    security: {
      tokenMint: 'Mint11111111111111111111111111111111111111111',
      mintAuthorityDisabled: true,
      freezeAuthorityDisabled: true,
      top10HolderPercent: 20,
      devWalletPercent: 2,
      liquidityUsd: 100_000,
      sellabilityConfirmed: true,
      fetchedAt: Date.now(),
      source: 'mock',
    },
  });

  function mkEngine(): { engine: RiskEngine; executions: InMemoryExecutionStore; pnl: InMemoryPnlStore; recordExpense: (sig: string) => void } {
    const pnl = new InMemoryPnlStore();
    const executions = new InMemoryExecutionStore();
    const recorded = new Set<string>();
    pnl.wireObligations({
      async countsForDay(accountingDate: string) {
        return executions.countDayObligations(accountingDate, (sig) => recorded.has(sig));
      },
    });
    const engine = new RiskEngine({
      killSwitch: {
        get: async () => ({ active: false }),
        activate: async () => undefined,
        deactivate: async () => undefined,
      },
      pnl: pnl as never,
      positions: { getOpenCount: async () => 0 },
      unresolvedGate: {
        countUnresolvedAccounting: async () => executions.countUnresolvedAccounting(),
        countUncertainTiming: async () => 0,
      },
    });
    return { engine, executions, pnl, recordExpense: (sig: string) => recorded.add(sig) };
  }

  it('a landed-FAILED execution with a missing expense blocks NEW exposure (real probe → real gate)', async () => {
    const env = mkEngine();
    await env.executions.save(mkExecution({ id: 'failed', status: 'FAILED' }));
    const r = await env.engine.evaluate(buyProposal());
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('ACCOUNTING_INCOMPLETE');
    // The exit stays available (risk-reducing; provider/state failures aside).
    const exit: RiskDecision = await env.engine.evaluate(exitProposal());
    expect(`${exit.allowed}:${exit.reason ?? ''}`).toBe('true:');
  });

  it('recording the immutable expense discharges the obligation and the BUY gate opens', async () => {
    const env = mkEngine();
    await env.executions.save(mkExecution({ id: 'failed', status: 'FAILED' }));
    expect((await env.engine.evaluate(buyProposal())).allowed).toBe(false);
    // The immutable expense ledger records the verified fee (idempotent by
    // signature) — the probe's missingExpenses count drops to zero and the
    // entry gate opens again.
    env.recordExpense('sig_failed');
    const r = await env.engine.evaluate(buyProposal());
    expect(r.allowed).toBe(true);
  });
});
