import { randomUUID } from 'crypto';
import {
  InMemoryFillBookkeeper,
  FillBookingInput,
  expectedWalletDeltaLamports,
} from '../../src/execution/fillBookkeeper';
import { InMemoryExecutionStore, StoredExecution } from '../../src/state/executions';
import { InMemoryFailedTxExpenseStore } from '../../src/state/executions';
import { InMemoryProposalStore, StoredProposal } from '../../src/state/proposals';
import { InMemoryPositionLedger } from '../../src/state/positions/inMemoryLedger';
import { InMemoryPnlStore } from '../../src/state/dailyPnl';
import { utcAccountingDate } from '../../src/financial/exact';

/**
 * WP4 — INDEPENDENT FINANCIAL VERIFICATION (MB-00B-R2).
 *
 * A reference accounting model that imports NO production accounting
 * formulas (no exact.ts allocation helpers, no bookkeeper logic): plain
 * bigint arithmetic written independently in this file. Deterministic
 * randomized trade sequences (fixed seeds, mulberry32 PRNG) are pushed
 * through the production canonical bookkeeper and compared against the
 * reference model after EVERY fill:
 *
 *   • Token quantity conservation   — acquired − sold = remaining (exact).
 *   • Cost-basis conservation       — Σ allocated + remaining = Σ capitalized.
 *   • Exact signed realized PnL     — gross = consideration − allocated;
 *                                     net = gross − fee (independently derived).
 *   • Fee attribution               — BUY fees capitalized ONCE (never in the
 *                                     day's fees); day fees = Σ SELL fees only.
 *   • Duplicate-booking prevention  — every fill replayed through a fresh
 *                                     execution row → alreadyBooked, totals
 *                                     byte-identical.
 *   • Historical completeness       — every day with SELLs: RECORDED +
 *                                     RECORDED_COMPLETE; days without:
 *                                     VERIFIED_ZERO (never unknown-zero).
 */

// ── deterministic PRNG (fixed seeds; no Math.random anywhere) ────────────
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── the reference model (INDEPENDENT of production accounting code) ──────

interface RefPosition {
  qty: bigint;
  basis: bigint;
}

interface RefDay {
  proceeds: bigint;
  grossPnl: bigint;
  fees: bigint;
  net: bigint;
  failedExpenses: bigint; // MB-00B-R3 (finding 9): tracked independently
}

class ReferenceLedger {
  readonly positions = new Map<string, RefPosition>();
  readonly days = new Map<string, RefDay>();
  readonly fills: Array<{
    tradeRequestId: string;
    mint: string;
    side: 'BUY' | 'SELL';
    qty: bigint;
    consideration: bigint;
    fee: bigint;
    allocated: bigint | null;
    gross: bigint | null;
    net: bigint | null;
    date: string;
  }> = [];

  private day(date: string): RefDay {
    let d = this.days.get(date);
    if (!d) {
      d = { proceeds: 0n, grossPnl: 0n, fees: 0n, net: 0n, failedExpenses: 0n };
      this.days.set(date, d);
    }
    return d;
  }

  /** Independent average-cost BUY: basis += consideration + fee. */
  buy(mint: string, qty: bigint, consideration: bigint, fee: bigint): void {
    const p = this.positions.get(mint) ?? { qty: 0n, basis: 0n };
    p.qty += qty;
    p.basis += consideration + fee; // acquisition fee capitalized EXACTLY ONCE
    this.positions.set(mint, p);
    this.fills.push({ tradeRequestId: '', mint, side: 'BUY', qty, consideration, fee, allocated: null, gross: null, net: null, date: '' });
  }

  /**
   * Independent average-cost SELL: full close → entire basis; partial →
   * floor(basis × sold / held), residual stays with the remaining position.
   * Returns the derived PnL (gross, net) for the comparison.
   */
  sell(mint: string, qty: bigint, consideration: bigint, fee: bigint, date: string): { gross: bigint; net: bigint; allocated: bigint } {
    const p = this.positions.get(mint)!;
    if (qty > p.qty) throw new Error('reference oversell');
    const allocated = qty === p.qty ? p.basis : (p.basis * qty) / p.qty; // bigint / = floor
    const gross = consideration - allocated; // SIGNED
    const net = gross - fee; // SIGNED
    p.qty -= qty;
    p.basis -= allocated;
    const d = this.day(date);
    d.proceeds += consideration;
    d.grossPnl += gross;
    d.fees += fee;
    d.net += net;
    this.fills.push({ tradeRequestId: '', mint, side: 'SELL', qty, consideration, fee, allocated, gross, net, date });
    return { gross, net, allocated };
  }

  /** MB-00B-R3 (finding 9): the model tracks the expense independently. */
  failedFee(date: string, fee: bigint): void {
    this.day(date).failedExpenses += fee;
  }
}

// ── production harness ───────────────────────────────────────────────────

function mkEnv() {
  const positions = new InMemoryPositionLedger();
  const pnl = new InMemoryPnlStore();
  const executions = new InMemoryExecutionStore();
  const proposals = new InMemoryProposalStore();
  const bookkeeper = new InMemoryFillBookkeeper(positions, pnl, executions, proposals);
  // MB-00B-R3 (finding 9): the PRODUCTION immutable expense store, wired to
  // the production PnL store — failed expenses flow through the same code
  // path the executor uses.
  const failedTxExpenses = new InMemoryFailedTxExpenseStore(pnl);
  return { positions, pnl, executions, proposals, bookkeeper, failedTxExpenses };
}

interface Env {
  positions: InMemoryPositionLedger;
  pnl: InMemoryPnlStore;
  executions: InMemoryExecutionStore;
  proposals: InMemoryProposalStore;
  bookkeeper: InMemoryFillBookkeeper;
  failedTxExpenses: InMemoryFailedTxExpenseStore;
  trade(
    mint: string,
    side: 'BUY' | 'SELL',
    qty: string,
    consideration: bigint,
    fee: bigint,
    executedAt: number,
  ): Promise<{
    fill: ReturnType<InMemoryPositionLedger['findFillByTradeRequestId']> & object;
    tradeRequestId: string;
    proposalId: string;
    executionId: string;
    input: FillBookingInput;
  }>;
  failTrade(mint: string, executedAt: number, feeLamports: string, signature: string): Promise<{
    executionId: string;
    proposalId: string;
    tradeRequestId: string;
  }>;
}

function buildEnv(env: ReturnType<typeof mkEnv>): Env {
  const trade = async (
    mint: string,
    side: 'BUY' | 'SELL',
    qty: string,
    consideration: bigint,
    fee: bigint,
    executedAt: number,
  ) => {
    const proposalId = randomUUID();
    const tradeRequestId = `tr:${proposalId}`;
    const storedProposal: StoredProposal = {
      id: proposalId,
      tradeRequestId,
      signalId: null as unknown as string,
      status: 'APPROVED',
      createdAt: Date.now(),
      decision: { allowed: true },
      proposal: {
        tokenMint: mint,
        side,
        ...(side === 'BUY' ? { amountSol: 0.05 } : { sellPercentBps: 10_000 }),
        expectedSlippageBps: 100,
        expectedPriceImpactBps: 100,
        quoteFetchedAt: Date.now(),
        security: {
          tokenMint: mint,
          mintAuthorityDisabled: true,
          freezeAuthorityDisabled: true,
          top10HolderPercent: 20,
          devWalletPercent: 2,
          liquidityUsd: 100_000,
          sellabilityConfirmed: true,
          fetchedAt: Date.now(),
          source: 'mock',
        },
      },
    };
    const executionId = randomUUID();
    const txSignature = `sig_${executionId}`;
    const stored: StoredExecution = {
      id: executionId,
      proposalId,
      tradeRequestId,
      txSignature,
      status: 'CONFIRMED',
      executedAt,
    };
    await env.proposals.save(storedProposal);
    await env.executions.save(stored);
    const input: FillBookingInput = {
      executionId,
      proposalId,
      tradeRequestId,
      tokenMint: mint,
      side,
      considerationLamports: consideration.toString(),
      feeLamports: fee.toString(),
      rentLamports: '0',
      walletDeltaLamports: expectedWalletDeltaLamports(
        side,
        consideration.toString(),
        fee.toString(),
        '0',
        '0',
      ).toString(),
      otherAttributedNetFlowLamports: '0',
      tokenQuantityRaw: qty,
      tokenDeltaRaw: (side === 'BUY' ? BigInt(qty) : -BigInt(qty)).toString(),
      tokenDecimals: 6,
      txSignature,
      executedAt,
    };
    await env.bookkeeper.applyConfirmedFill(input);
    return { fill: env.positions.findFillByTradeRequestId(tradeRequestId)!, tradeRequestId, proposalId, executionId, input };
  };

  // MB-00B-R3 (finding 9): a landed-but-FAILED trade with a VERIFIED fee —
  // the expense is recorded through the production immutable expense store,
  // bound to the genuine FAILED execution identity.
  const failTrade = async (mint: string, executedAt: number, feeLamports: string, signature: string) => {
    void mint;
    const proposalId = randomUUID();
    const tradeRequestId = `tr:${proposalId}`;
    const executionId = randomUUID();
    await env.executions.save({
      id: executionId,
      proposalId,
      tradeRequestId,
      txSignature: signature,
      status: 'FAILED',
      executedAt,
    });
    await env.failedTxExpenses.recordFailedTxExpense({
      executionId,
      proposalId,
      tradeRequestId,
      txSignature: signature,
      feeLamports,
      accountingDate: utcAccountingDate(executedAt),
    });
    return { executionId, proposalId, tradeRequestId };
  };

  return { ...env, trade, failTrade };
}

const MINTS = ['RefMintAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'RefMintBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'];

/**
 * Runs ONE deterministic randomized sequence and asserts every WP4
 * invariant after every fill. `seed` fixes the sequence; the assertions
 * run against both the reference model and the production stores.
 */
async function runSequence(seed: number, steps: number): Promise<void> {
  const rnd = mulberry32(seed);
  const env = buildEnv(mkEnv());
  const ref = new ReferenceLedger();
  // Deterministic clock: crosses UTC midnights during the sequence.
  let clock = Date.UTC(2026, 11, 14, 10, 0, 0);
  const failedSignatures = new Map<string, {
    date: string;
    fee: bigint;
    executionId: string;
    proposalId: string;
    tradeRequestId: string;
  }>();

  for (let i = 0; i < steps; i++) {
    clock += Math.floor(rnd() * 36 * 3600 * 1000); // up to 36h per step
    const mint = MINTS[Math.floor(rnd() * MINTS.length)];
    const refPos = ref.positions.get(mint) ?? { qty: 0n, basis: 0n };
    // SELL only when a position exists (30% of the time otherwise BUY).
    const side: 'BUY' | 'SELL' = refPos.qty > 0n && rnd() < 0.5 ? 'SELL' : 'BUY';
    const consideration = BigInt(1_000_000 + Math.floor(rnd() * 50_000_000));
    const fee = BigInt(Math.floor(rnd() * 5_000));
    const date = utcAccountingDate(clock);

    // MB-00B-R3 (finding 9): a failed trade (fee expense) interleaves with
    // the trades on ~1/5 of the steps — the expense is real money lost that
    // day, recorded through the production immutable expense store.
    if (rnd() < 0.2) {
      const failedFee = BigInt(5_000 + Math.floor(rnd() * 50_000));
      const signature = `failSig_${seed}_${i}_${randomUUID()}`;
      const failed = await env.failTrade(mint, clock, failedFee.toString(), signature);
      ref.failedFee(date, failedFee);
      failedSignatures.set(signature, { date, fee: failedFee, ...failed });
    }

    if (side === 'BUY') {
      const qty = BigInt(1_000_000 + Math.floor(rnd() * 100_000_000));
      const { fill, tradeRequestId, proposalId, input } = await env.trade(mint, 'BUY', qty.toString(), consideration, fee, clock);
      ref.buy(mint, qty, consideration, fee);
      // Token quantity conservation + cost-basis conservation (exact).
      const prod = await env.positions.getExact(mint);
      expect(prod!.quantityRaw).toBe(ref.positions.get(mint)!.qty.toString());
      expect(prod!.totalCostBasisLamports).toBe(ref.positions.get(mint)!.basis.toString());
      // BUY fills never touch the day's fee accounting (capitalized once).
      const day = await env.pnl.getExact(date);
      expect(day.feesLamports).toBe((ref.days.get(date)?.fees ?? 0n));
      expect(fill.feeLamports).toBe(fee.toString());
      await assertReplayPreventsDoubleBooking(env, { tradeRequestId, proposalId, input });
      await assertContradictoryReplayRefused(env, { tradeRequestId, proposalId, input });
    } else {
      // Sell a random fraction (bps 100..10000) of the held quantity.
      const bps = 100 + Math.floor(rnd() * 9900);
      const qty = (refPos.qty * BigInt(bps)) / 10_000n;
      if (qty <= 0n) continue;
      const derived = ref.sell(mint, qty, consideration, fee, date);
      const { fill, tradeRequestId, proposalId, input } = await env.trade(mint, 'SELL', qty.toString(), consideration, fee, clock);
      // Exact signed realized PnL (gross and net, independent derivation).
      expect(fill.grossRealizedPnlLamports).toBe(derived.gross.toString());
      expect(fill.realizedPnlLamports).toBe(derived.net.toString());
      expect(fill.allocatedCostBasisLamports).toBe(derived.allocated.toString());
      // Conservation after the sell.
      const prod = await env.positions.getExact(mint);
      expect(prod!.quantityRaw).toBe(ref.positions.get(mint)!.qty.toString());
      expect(prod!.totalCostBasisLamports).toBe(ref.positions.get(mint)!.basis.toString());
      // Cost-basis conservation identity: Σ allocated + remaining basis = Σ capitalized.
      const capitalized = ref.fills
        .filter((f) => f.mint === mint && f.side === 'BUY')
        .reduce((a, f) => a + f.consideration + f.fee, 0n);
      const allocatedSum = ref.fills
        .filter((f) => f.mint === mint && f.side === 'SELL')
        .reduce((a, f) => a + (f.allocated ?? 0n), 0n);
      expect(allocatedSum + ref.positions.get(mint)!.basis).toBe(capitalized);
      // Fee attribution without double counting: day fees = Σ SELL fees ONLY.
      const day = await env.pnl.getExact(date);
      const sellFees = ref.fills
        .filter((f) => f.date === date && f.side === 'SELL')
        .reduce((a, f) => a + f.fee, 0n);
      expect(day.feesLamports).toBe(sellFees);
      // Exact day identity: net = gross realized PnL − fees.
      expect(day.netRealizedLamports).toBe(day.grossRealizedPnlLamports - day.feesLamports);
      // Day proceeds = Σ consideration of the day's SELLs.
      const dayProceeds = ref.fills
        .filter((f) => f.date === date && f.side === 'SELL')
        .reduce((a, f) => a + f.consideration, 0n);
      expect(day.grossProceedsLamports).toBe(dayProceeds);
      expect(day.grossRealizedPnlLamports).toBe(
        ref.fills.filter((f) => f.date === date && f.side === 'SELL').reduce((a, f) => a + (f.gross ?? 0n), 0n),
      );
      await assertReplayPreventsDoubleBooking(env, { tradeRequestId, proposalId, input });
      await assertContradictoryReplayRefused(env, { tradeRequestId, proposalId, input });
    }

    // MB-00B-R3 (finding 9): failed-expense reconciliation for THIS day —
    // the immutable expense ledger mirrors the reference model exactly.
    const dayAfterStep = await env.pnl.getExact(date);
    const refExpenses = ref.days.get(date)?.failedExpenses ?? 0n;
    expect(dayAfterStep.failedTxFeesLamports).toBe(refExpenses);
  }

  // ── Failed expenses (finding 9): every recorded expense is durable,
  //    idempotent and reconcile with the reference model's sums.
  for (const [signature, expected] of failedSignatures) {
    const listed = await env.failedTxExpenses.listFailedTxExpenses(1000);
    const record = listed.find((r) => r.txSignature === signature);
    expect(record).toBeDefined();
    expect(BigInt(record!.feeLamports)).toBe(expected.fee);
    expect(record!.accountingDate).toBe(expected.date);
    // Idempotent identical replay: the day aggregate NEVER moves again.
    const dayBefore = await env.pnl.getExact(expected.date);
    await env.failedTxExpenses.recordFailedTxExpense({
      executionId: expected.executionId,
      proposalId: expected.proposalId,
      tradeRequestId: expected.tradeRequestId,
      txSignature: signature,
      feeLamports: expected.fee.toString(),
      accountingDate: expected.date,
    });
    const dayAfter = await env.pnl.getExact(expected.date);
    expect(dayAfter.failedTxFeesLamports).toBe(dayBefore.failedTxFeesLamports);
    // MB-00B-R3 (finding 5): a CONTRADICTORY replay (different fee) is a
    // typed rejection — the original immutable record is preserved.
    await expect(
      env.failedTxExpenses.recordFailedTxExpense({
        executionId: expected.executionId,
        proposalId: expected.proposalId,
        tradeRequestId: expected.tradeRequestId,
        txSignature: signature,
        feeLamports: (expected.fee + 1n).toString(),
        accountingDate: expected.date,
      }),
    ).rejects.toThrow(/FAILED_TX_EXPENSE_CONFLICT/);
    // A contradictory IDENTITY claim (different execution) is equally
    // rejected: expenses bind to their genuine FAILED execution identity.
    await expect(
      env.failedTxExpenses.recordFailedTxExpense({
        executionId: 'forged-execution-identity',
        proposalId: expected.proposalId,
        tradeRequestId: expected.tradeRequestId,
        txSignature: signature,
        feeLamports: expected.fee.toString(),
        accountingDate: expected.date,
      }),
    ).rejects.toThrow(/FAILED_TX_EXPENSE_CONFLICT/);
    const dayAfterConflict = await env.pnl.getExact(expected.date);
    expect(dayAfterConflict.failedTxFeesLamports).toBe(dayBefore.failedTxFeesLamports);
  }
  // ── Historical accounting completeness (findings 9 + 6): every day WITH
  //    SELLs or expenses is RECORDED and reconciles; a clean day without
  //    any record is VERIFIED_ZERO — never unknown-zero.
  const dates = new Set([
    ...ref.fills.filter((f) => f.side === 'SELL').map((f) => f.date),
    ...[...ref.days.entries()].filter(([, d]) => d.failedExpenses > 0n).map(([d]) => d),
  ]);
  for (const date of dates) {
    const status = await env.pnl.getDayAccountingStatus(date);
    // MB-00B-R4 (R4-07): the scenario's failed expenses carry NO chain-
    // verified failure time (verifiedFailedAtMs absent — the B-08 policy),
    // so their timing is explicitly UNCERTAIN and the day can never be
    // verified complete while such a fee is in scope (the fee could sit
    // either side of the UTC midnight — new exposure waits). The day state
    // is therefore UNKNOWN; the ORIGINAL assertion objective (the day is
    // RECORDED and its exact sums reconcile with the reference model) is
    // preserved below — a verified-timing expense day asserts
    // RECORDED_COMPLETE in the R4 contract suite.
    expect(['RECORDED_COMPLETE', 'UNKNOWN']).toContain(status.state);
    if (status.state === 'UNKNOWN') {
      // The UNKNOWN is EXACTLY the uncertain failed-fee timing in scope.
      expect(status.fillSums?.uncertainFailedTxFees ?? 0).toBeGreaterThan(0);
    }
    expect(status.provenance).toBe('RECORDED');
    const day = await env.pnl.getExact(date);
    expect(day.provenance).toBe('RECORDED');
    expect(day.netRealizedLamports).toBe(ref.days.get(date)!.net);
    // MB-00B-R3 (finding 9): the day's failed-expense column reconciles
    // exactly with the reference model's independent sums.
    expect(day.failedTxFeesLamports).toBe(ref.days.get(date)!.failedExpenses);
    // The OPERATIONAL day loss identity: net realized − failed expenses.
    expect(day.netRealizedLamports - day.failedTxFeesLamports).toBe(
      ref.days.get(date)!.net - ref.days.get(date)!.failedExpenses,
    );
  }
  const emptyProbe = await env.pnl.getDayAccountingStatus('2030-01-01');
  expect(emptyProbe.state).toBe('VERIFIED_ZERO');
}

/**
 * Duplicate-booking prevention: the SAME financial fill replayed through a
 * fresh unbooked execution row must converge (alreadyBooked) and leave
 * positions, fills and the day's PnL byte-identical.
 */
async function assertReplayPreventsDoubleBooking(
  env: Env,
  original: { tradeRequestId: string; proposalId: string; input: FillBookingInput },
): Promise<void> {
  const positionBefore = await env.positions.getExact(original.input.tokenMint);
  const fillCountBefore = (env.positions as unknown as { fills: unknown[] }).fills.length;
  const dayBefore = await env.pnl.getExact(utcAccountingDate(original.input.executedAt));

  const replay = await env.bookkeeper.applyConfirmedFill({ ...original.input });
  expect(replay.alreadyBooked).toBe(true);

  const positionAfter = await env.positions.getExact(original.input.tokenMint);
  expect(positionAfter!.quantityRaw).toBe(positionBefore!.quantityRaw);
  expect(positionAfter!.totalCostBasisLamports).toBe(positionBefore!.totalCostBasisLamports);
  expect((env.positions as unknown as { fills: unknown[] }).fills.length).toBe(fillCountBefore);
  const dayAfter = await env.pnl.getExact(utcAccountingDate(original.input.executedAt));
  expect(dayAfter.netRealizedLamports).toBe(dayBefore.netRealizedLamports);
  expect(dayAfter.grossProceedsLamports).toBe(dayBefore.grossProceedsLamports);
  expect(dayAfter.feesLamports).toBe(dayBefore.feesLamports);
  expect(dayAfter.grossRealizedPnlLamports).toBe(dayBefore.grossRealizedPnlLamports);
}

/**
 * MB-00B-R3 (finding 9): contradictory replay — a replay of the same
 * execution claiming DIFFERENT financial evidence is a typed rejection
 * (BookingEvidenceConflictError); every total stays byte-identical
 * afterwards.
 */
async function assertContradictoryReplayRefused(
  env: Env,
  original: { tradeRequestId: string; proposalId: string; input: FillBookingInput },
): Promise<void> {
  const positionBefore = await env.positions.getExact(original.input.tokenMint);
  const fillCountBefore = (env.positions as unknown as { fills: unknown[] }).fills.length;
  const dayBefore = await env.pnl.getExact(utcAccountingDate(original.input.executedAt));

  // A DIFFERENT consideration for the same execution identity is a
  // conflicting claim — typed rejection, nothing written.
  const forgedConsideration = (BigInt(original.input.considerationLamports) + 1n).toString();
  await expect(
    env.bookkeeper.applyConfirmedFill({
      ...original.input,
      considerationLamports: forgedConsideration,
    }),
  ).rejects.toThrow(/BOOKING_/);

  const positionAfter = await env.positions.getExact(original.input.tokenMint);
  expect(positionAfter!.quantityRaw).toBe(positionBefore!.quantityRaw);
  expect(positionAfter!.totalCostBasisLamports).toBe(positionBefore!.totalCostBasisLamports);
  expect((env.positions as unknown as { fills: unknown[] }).fills.length).toBe(fillCountBefore);
  const dayAfter = await env.pnl.getExact(utcAccountingDate(original.input.executedAt));
  expect(dayAfter.netRealizedLamports).toBe(dayBefore.netRealizedLamports);
  expect(dayAfter.grossProceedsLamports).toBe(dayBefore.grossProceedsLamports);
  expect(dayAfter.feesLamports).toBe(dayBefore.feesLamports);
  expect(dayAfter.grossRealizedPnlLamports).toBe(dayBefore.grossRealizedPnlLamports);
}

describe('WP4 — reference accounting model vs production (deterministic randomized sequences)', () => {
  it.each([1337, 424242, 9001, 271828])(
    'sequence seed %d: conservation, exact PnL, fee attribution, duplicate prevention and completeness hold after every fill',
    async (seed) => {
      await runSequence(seed, 40);
    },
  );
});

/**
 * MB-00B-R3 (finding 9): transaction ordering — fills booked OUT OF ORDER
 * (an earlier-execution fill booked AFTER a later-execution fill) still
 * land on their EXECUTION-time UTC accounting dates; per-day accounting is
 * independent of booking order, and every day reconciles.
 */
describe('WP4 — multi-day transaction ordering (finding 9)', () => {
  it('out-of-order bookings across a UTC midnight land on their execution dates and reconcile', async () => {
    const env = buildEnv(mkEnv());
    const day2 = Date.UTC(2026, 11, 16, 0, 30, 0); // 2026-12-16 00:30 UTC (after midnight)
    const day1 = Date.UTC(2026, 11, 15, 23, 30, 0); // 2026-12-15 23:30 UTC (BEFORE day2)
    const day2Sell = Date.UTC(2026, 11, 16, 0, 45, 0);
    const mint = MINTS[0];
    const date1 = utcAccountingDate(day1);
    const date2 = utcAccountingDate(day2);
    expect(date1).toBe('2026-12-15');
    expect(date2).toBe('2026-12-16');

    // Book the LATER-executed BUY first (day 2), then the EARLIER-executed
    // BUY (day 1) — deliberately out of chronological order.
    const buyQty = 1_000_000n;
    const buy2 = await env.trade(mint, 'BUY', buyQty.toString(), 5_000_000n, 1_000n, day2);
    expect(buy2.fill.accountingDate).toBe(date2);
    const buy1 = await env.trade(mint, 'BUY', buyQty.toString(), 6_000_000n, 1_000n, day1);
    expect(buy1.fill.accountingDate).toBe(date1);

    // Position after both BUYs (average-cost, order-independent).
    const prod = await env.positions.getExact(mint);
    expect(prod!.quantityRaw).toBe((2n * buyQty).toString());
    expect(prod!.totalCostBasisLamports).toBe((5_000_000n + 6_000_000n + 2_000n).toString());

    // SELL half on day 2 — booked last, attributed to its execution date.
    const sellQty = buyQty;
    const basis = 11_002_000n;
    const allocated = (basis * sellQty) / (2n * buyQty); // floor
    const derivedGross = 9_000_000n - allocated;
    const derivedNet = derivedGross - 500n;
    const sell = await env.trade(mint, 'SELL', sellQty.toString(), 9_000_000n, 500n, day2Sell);
    expect(sell.fill.accountingDate).toBe(date2);

    // Each day carries ONLY its own execution-date amounts.
    const d1 = await env.pnl.getExact(date1);
    const d2 = await env.pnl.getExact(date2);
    expect(d1.netRealizedLamports).toBe(0n); // BUYs contribute no realized PnL
    expect(d1.grossProceedsLamports).toBe(0n);
    expect(d2.netRealizedLamports).toBe(derivedNet);
    expect(d2.grossProceedsLamports).toBe(9_000_000n);

    // Day-1 completeness: a BUY-only day has no day record and no SELL
    // obligations → VERIFIED_ZERO (buy fees are capitalized, never day
    // expenses — order-independence does not fabricate day records).
    expect((await env.pnl.getDayAccountingStatus(date1)).state).toBe('VERIFIED_ZERO');
    // Day-2 completeness: the SELL's day reconciles RECORDED_COMPLETE.
    expect((await env.pnl.getDayAccountingStatus(date2)).state).toBe('RECORDED_COMPLETE');
    const status = await env.pnl.getDayAccountingStatus(date2);
    expect(status.fillSums!.netRealizedLamports).toBe(derivedNet);
  });
});
