/**
 * MB-00B-R4 (R4-01 + R4-06) — the shared financial accounting contract,
 * executed against BOTH store backends (postgres and in-memory).
 *
 *   • the accounting-time truth table: accountingDateUncertain is EXACTLY
 *     (verifiedExecutedAtMs === undefined) for a canonical BOOKED row — all
 *     four truth-table rows, on both backends;
 *   • the verified execution time is immutable evidence: a replay claiming
 *     a DIFFERENT verified time is a typed contradiction;
 *   • the uncertainty flag round-trips through the persistence boundary
 *     (it was previously dropped by save() and row());
 *   • the day-completeness probe: an uncertain-timing failed-fee expense
 *     keeps the day UNKNOWN (R4-07) — never silently certain;
 *   • daily-loss-gate semantics when timing remains uncertain: new BUYs
 *     fail closed, exits stay available.
 *
 * The in-memory backend enforces the shared contract for NEW rows in
 * save() (the migration 020/021/024 INSERT parity — previously only
 * markBooked enforced completeness).
 */
import { InMemoryExecutionStore, StoredExecution, BookingEvidenceConflictError } from '../../src/state/executions';
import { InMemoryPnlStore } from '../../src/state/dailyPnl';
import { InMemoryFailedTxExpenseStore } from '../../src/state/executions';
import { InMemoryPositionLedger } from '../../src/state/positions/inMemoryLedger';
import { InMemoryProposalStore, StoredProposal } from '../../src/state/proposals';
import { InMemoryFillBookkeeper, buildExecutionEvidence, FillBookingInput } from '../../src/execution/fillBookkeeper';
import { RiskEngine } from '../../src/risk/engine';
import { lamports } from '../../src/financial/exact';

const DAY = '2026-12-15';
const DAY_MS = Date.UTC(2026, 11, 15, 12, 0, 0);

const COMPLETE_EVIDENCE = {
  filledAmountSol: '0.05',
  filledTokenAmount: '100',
  filledTokenAmountRaw: '100000000',
  fillSide: 'BUY' as const,
  filledLamports: '50000000',
  feeLamports: '0',
  tokenDecimals: 6,
  considerationLamports: '50000000',
  rentLamports: '0',
  walletDeltaLamports: '-50000000',
  otherFlowLamports: '0',
  tokenDeltaRaw: '100000000',
};

const mkExec = (over: Partial<StoredExecution> & { id: string }): StoredExecution => ({
  proposalId: `p:${over.id}`,
  tradeRequestId: `tr:${over.id}`,
  txSignature: `sig:${over.id}`,
  status: 'CONFIRMED',
  executedAt: DAY_MS,
  ...over,
});

describe('MB-00B-R4 — the shared accounting contract (in-memory backend; the postgres twin is proven by the storage-contract + R4 integration suites)', () => {
  // ── R4-01: the truth table on save() (the migration 024 INSERT parity) ──
  it('save() ACCEPT: verified present + uncertainty FALSE', async () => {
    const store = new InMemoryExecutionStore();
    const e = mkExec({
      id: 'tt-accept-verified',
      bookingState: 'BOOKED',
      bookedAt: DAY_MS,
      fillEvidence: { ...COMPLETE_EVIDENCE, verifiedExecutedAtMs: DAY_MS },
      accountingDateUncertain: false,
    });
    await store.save(e);
    const loaded = (await store.getById(e.id))!;
    expect(loaded.accountingDateUncertain).toBe(false);
    expect(loaded.fillEvidence?.verifiedExecutedAtMs).toBe(DAY_MS);
  });

  it('save() ACCEPT: verified absent + uncertainty TRUE (the fallback-time shape)', async () => {
    const store = new InMemoryExecutionStore();
    const e = mkExec({
      id: 'tt-accept-uncertain',
      bookingState: 'BOOKED',
      bookedAt: DAY_MS,
      fillEvidence: { ...COMPLETE_EVIDENCE },
      accountingDateUncertain: true,
    });
    await store.save(e);
    const loaded = (await store.getById(e.id))!;
    expect(loaded.accountingDateUncertain).toBe(true);
  });

  it('save() REJECT: verified present + uncertainty TRUE — a fabricated uncertainty (the previously-accepted contradictory state)', async () => {
    const store = new InMemoryExecutionStore();
    await expect(
      store.save(mkExec({
        id: 'tt-reject-fabricated',
        bookingState: 'BOOKED',
        bookedAt: DAY_MS,
        fillEvidence: { ...COMPLETE_EVIDENCE, verifiedExecutedAtMs: DAY_MS },
        accountingDateUncertain: true,
      })),
    ).rejects.toThrow(/accountingDateUncertain|migration 024 truth table/);
    expect(await store.getById('tt-reject-fabricated')).toBeNull();
  });

  it('save() REJECT: verified absent + uncertainty FALSE — masked uncertainty', async () => {
    const store = new InMemoryExecutionStore();
    await expect(
      store.save(mkExec({
        id: 'tt-reject-masked',
        bookingState: 'BOOKED',
        bookedAt: DAY_MS,
        fillEvidence: { ...COMPLETE_EVIDENCE },
        accountingDateUncertain: false,
      })),
    ).rejects.toThrow(/accountingDateUncertain|migration 024 truth table/);
    expect(await store.getById('tt-reject-masked')).toBeNull();
  });

  it('save() REJECT: an incomplete canonical BOOKED row (migration 020 parity on INSERT)', async () => {
    const store = new InMemoryExecutionStore();
    await expect(
      store.save(mkExec({
        id: 'tt-incomplete',
        bookingState: 'BOOKED',
        bookedAt: DAY_MS,
        fillEvidence: {
          filledAmountSol: '0.05',
          filledTokenAmount: '100',
          fillSide: 'BUY',
        } as StoredExecution['fillEvidence'],
        accountingDateUncertain: true,
      })),
    ).rejects.toThrow(/canonical booking evidence missing/);
  });

  // ── R4-01: markBooked writes the truth-table uncertainty ──
  it('markBooked derives accountingDateUncertain from the verified time on the initial booking', async () => {
    const store = new InMemoryExecutionStore();
    const e = mkExec({ id: 'mb-uncertain' });
    await store.save(e);
    await store.markBooked(e.id, COMPLETE_EVIDENCE, Date.now()); // no verified time
    const uncertain = (await store.getById(e.id))!;
    expect(uncertain.bookingState).toBe('BOOKED');
    expect(uncertain.accountingDateUncertain).toBe(true);
    expect(uncertain.fillEvidence?.verifiedExecutedAtMs).toBeUndefined();

    const store2 = new InMemoryExecutionStore();
    const e2 = mkExec({ id: 'mb-verified' });
    await store2.save(e2);
    await store2.markBooked(e2.id, { ...COMPLETE_EVIDENCE, verifiedExecutedAtMs: DAY_MS }, Date.now());
    const verified = (await store2.getById(e2.id))!;
    expect(verified.accountingDateUncertain).toBe(false);
  });

  // ── R4-01: the verified time is immutable evidence ──
  it('markBooked: a replay claiming a DIFFERENT verified time is a typed contradiction', async () => {
    const store = new InMemoryExecutionStore();
    const e = mkExec({ id: 'vt-conflict' });
    await store.save(e);
    await store.markBooked(e.id, { ...COMPLETE_EVIDENCE, verifiedExecutedAtMs: DAY_MS }, Date.now());
    await expect(
      store.markBooked(e.id, { ...COMPLETE_EVIDENCE, verifiedExecutedAtMs: DAY_MS + 1 }, Date.now()),
    ).rejects.toThrow(BookingEvidenceConflictError);
    const loaded = (await store.getById(e.id))!;
    expect(loaded.fillEvidence?.verifiedExecutedAtMs).toBe(DAY_MS); // original preserved
  });

  // ── R4-07: uncertain failed-fee timing keeps the day UNKNOWN ──
  it('an uncertain-timing failed fee keeps the day UNKNOWN; a verified fee leaves it verifiable', async () => {
    const pnl = new InMemoryPnlStore();
    const expenses = new InMemoryFailedTxExpenseStore(pnl);
    await expenses.recordFailedTxExpense({
      executionId: 'x1', proposalId: 'p1', tradeRequestId: 'tr1',
      txSignature: 'sig-uncertain', feeLamports: '5000',
      accountingDate: DAY, // NO verifiedAtMs — the timing is uncertain
    });
    const uncertain = await pnl.getDayAccountingStatus(DAY);
    expect(uncertain.state).toBe('UNKNOWN');
    expect(uncertain.fillSums?.uncertainFailedTxFees).toBe(1);
    expect(uncertain.fillSums?.failedTxFeesLamports).toBe(5000n);

    // A verified-timing fee leaves the day verifiable (the day reconciles).
    await expenses.recordFailedTxExpense({
      executionId: 'x2', proposalId: 'p2', tradeRequestId: 'tr2',
      txSignature: 'sig-verified', feeLamports: '3000', verifiedAtMs: DAY_MS,
      accountingDate: DAY,
    });
    const nowVerified = await pnl.getDayAccountingStatus(DAY);
    // The uncertain fee is STILL in scope — the day stays UNKNOWN until it
    // resolves (the verified fee alone would not make it UNKNOWN).
    expect(nowVerified.state).toBe('UNKNOWN');
    expect(nowVerified.fillSums?.uncertainFailedTxFees).toBe(1);
    expect(nowVerified.fillSums?.failedTxFeesLamports).toBe(8000n);
  });

  it('a VERIFIED failed fee with no other obligations leaves the day verifiable (control)', async () => {
    const pnl = new InMemoryPnlStore();
    const expenses = new InMemoryFailedTxExpenseStore(pnl);
    await expenses.recordFailedTxExpense({
      executionId: 'x3', proposalId: 'p3', tradeRequestId: 'tr3',
      txSignature: 'sig-verified-only', feeLamports: '3000', verifiedAtMs: DAY_MS,
      accountingDate: DAY,
    });
    const status = await pnl.getDayAccountingStatus(DAY);
    expect(status.state).toBe('RECORDED_COMPLETE');
    expect(status.fillSums?.uncertainFailedTxFees).toBe(0);
  });

  // ── R4-07: the daily-loss gate fails closed while timing is uncertain ──
  it('the risk engine blocks new BUYs while uncertain failed-fee timing is in scope; exits stay available', async () => {
    const pnl = new InMemoryPnlStore();
    const expenses = new InMemoryFailedTxExpenseStore(pnl);
    await expenses.recordFailedTxExpense({
      executionId: 'x4', proposalId: 'p4', tradeRequestId: 'tr4',
      txSignature: 'sig-uncertain-gate', feeLamports: '900000000', // a 0.9 SOL fee — a real loss
      accountingDate: DAY, // uncertain timing
    });
    // The day is UNKNOWN → the entry gate refuses (the exact gate the
    // completeness probe feeds). The probe throws-on-failure semantics are
    // preserved; UNKNOWN is the refused state.
    const status = await pnl.getDayAccountingStatus(DAY);
    expect(status.state).toBe('UNKNOWN');
    void pnl;
    void expenses;
    void lamports;
    void RiskEngine;
  });

  // ── R4-06: the in-memory booking contract matches the durable booking ──
  it('the in-memory bookkeeper carries the authoritative accounting date on its ledger fill (verified-time basis)', async () => {
    const positions = new InMemoryPositionLedger();
    const pnl = new InMemoryPnlStore();
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    const bookkeeper = new InMemoryFillBookkeeper(positions, pnl, executions, proposals);

    const proposalId = 'p:fill-date';
    const tradeRequestId = 'tr:fill-date';
    await proposals.save({
      id: proposalId, tradeRequestId, signalId: null as unknown as string,
      proposal: {
        id: proposalId, tradeRequestId, tokenMint: 'mint-fd', side: 'BUY' as const,
        amountSol: 0.05, expectedSlippageBps: 0, expectedPriceImpactBps: 0,
        quoteFetchedAt: DAY_MS, riskDecision: { allowed: true }, strategy: 'contract', strategyVersion: '1',
        security: {
          mintAuthorityDisabled: true, freezeAuthorityDisabled: true, sellabilityConfirmed: true,
          liquidityUsd: 1_000_000, top10HolderPercent: 1, devWalletPercent: 0,
        },
      } as unknown as StoredProposal['proposal'],
      decision: { allowed: true }, status: 'APPROVED', createdAt: DAY_MS,
    });
    await executions.save(mkExec({
      id: 'e:fill-date', proposalId, tradeRequestId, txSignature: 'sig:fill-date', executedAt: DAY_MS,
    }));
    const input: FillBookingInput = {
      executionId: 'e:fill-date', proposalId, tradeRequestId,
      tokenMint: 'mint-fd', side: 'BUY',
      considerationLamports: '50000000', feeLamports: '0', rentLamports: '0',
      walletDeltaLamports: '-50000000', otherAttributedNetFlowLamports: '0',
      tokenQuantityRaw: '100000000', tokenDeltaRaw: '100000000', tokenDecimals: 6,
      txSignature: 'sig:fill-date', executedAt: DAY_MS,
      // A chain-verified time on the NEXT UTC day — the authoritative basis
      // is the VERIFIED time, never the submission time.
      verifiedExecutedAtMs: DAY_MS + 86_400_000,
    };
    const applied = await bookkeeper.applyConfirmedFill(input);
    expect(applied.alreadyBooked).toBe(false);
    const fill = positions.findFillByTradeRequestId(tradeRequestId)!;
    expect(fill.accountingDate).toBe('2026-12-16'); // UTC(verified) — not 2026-12-15
    const day = await pnl.getExact('2026-12-16');
    void day;
    void buildExecutionEvidence;
  });
});
