import { randomUUID } from 'crypto';
import { InMemoryFillBookkeeper, FillBookingInput } from '../../src/execution/fillBookkeeper';
import { InMemoryExecutionStore, StoredExecution } from '../../src/state/executions';
import { InMemoryProposalStore, StoredProposal } from '../../src/state/proposals';
import { InMemoryPositionLedger } from '../../src/state/positions/inMemoryLedger';
import { InMemoryPnlStore } from '../../src/state/dailyPnl';

/**
 * MB-00B §11 — THE mandatory numerical golden fixture (deterministic,
 * six token decimals), CORRECTED by MB-00B-R1 (B-01):
 *
 *   Gross proceeds           = trade consideration            42_000_000
 *   Allocated cost basis     = floor policy                   32_004_000
 *   GROSS realized PnL       = proceeds − allocated basis      9_996_000
 *   Selling fees             = attributable fee                   5_000
 *   NET realized PnL         = gross realized PnL − fees       9_991_000
 *
 * plus the full-close and non-divisible rounding fixtures, and the
 * B-01 profit / loss / break-even SELL matrix. Every assertion is EXACT
 * integer equality — no floats, no toBeCloseTo, no approximate matching.
 */

const MINT = 'GOLDEN-MINT';
const DECIMALS = 6;

const mkProposal = (id: string, tradeRequestId: string, side: 'BUY' | 'SELL'): StoredProposal => ({
  id,
  tradeRequestId,
  signalId: null as unknown as string,
  status: 'APPROVED',
  createdAt: Date.now(),
  decision: { allowed: true },
  proposal: {
    tokenMint: MINT,
    side,
    ...(side === 'BUY' ? { amountSol: 0.05 } : {}),
    ...(side === 'SELL' ? { sellPercentBps: 10_000 } : {}),
    expectedSlippageBps: 100,
    expectedPriceImpactBps: 100,
    quoteFetchedAt: Date.now(),
    security: {
      tokenMint: MINT,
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
});

const mkExecution = (id: string, proposalId: string, tradeRequestId: string, executedAt: number): StoredExecution => ({
  id,
  proposalId,
  tradeRequestId,
  txSignature: `sig_${id}`,
  status: 'CONFIRMED',
  executedAt,
});

function mkEnv() {
  const positions = new InMemoryPositionLedger();
  const pnl = new InMemoryPnlStore();
  const executions = new InMemoryExecutionStore();
  const proposals = new InMemoryProposalStore();
  const bookkeeper = new InMemoryFillBookkeeper(positions, pnl, executions, proposals);

  const seed = async (
    side: 'BUY' | 'SELL',
    executedAt: number = Date.now(),
  ): Promise<{ proposalId: string; executionId: string; tradeRequestId: string }> => {
    const proposalId = randomUUID();
    const tradeRequestId = `tr:${proposalId}`;
    await proposals.save(mkProposal(proposalId, tradeRequestId, side));
    const executionId = randomUUID();
    await executions.save(mkExecution(executionId, proposalId, tradeRequestId, executedAt));
    return { proposalId, executionId, tradeRequestId };
  };

  const book = async (
    seeded: { proposalId: string; executionId: string; tradeRequestId: string },
    o: {
      side: 'BUY' | 'SELL';
      considerationLamports: string;
      feeLamports?: string;
      rentLamports?: string;
      tokenQuantityRaw: string;
      executedAt?: number;
      tokenDecimals?: number;
    },
  ): Promise<ReturnType<InMemoryFillBookkeeper['applyConfirmedFill']>> => {
    const side = o.side;
    const consideration = o.considerationLamports;
    const fee = o.feeLamports ?? '0';
    const rent = o.rentLamports ?? '0';
    // MB-00B-R1 (B-02): the fixture's authoritative SIGNED wallet delta comes
    // from the signed balance equation — never consideration + fee.
    const walletDelta =
      ((side === 'BUY' ? -1n : 1n) * BigInt(consideration) - BigInt(fee) - BigInt(rent)).toString();
    const input: FillBookingInput = {
      executionId: seeded.executionId,
      proposalId: seeded.proposalId,
      tradeRequestId: seeded.tradeRequestId,
      tokenMint: MINT,
      side,
      considerationLamports: consideration,
      feeLamports: fee,
      rentLamports: rent,
      walletDeltaLamports: walletDelta,
      otherAttributedNetFlowLamports: '0',
      tokenQuantityRaw: o.tokenQuantityRaw,
      tokenDeltaRaw: (side === 'BUY' ? BigInt(o.tokenQuantityRaw) : -BigInt(o.tokenQuantityRaw)).toString(),
      tokenDecimals: o.tokenDecimals ?? DECIMALS,
      txSignature: `sig_${seeded.executionId}`,
      executedAt: o.executedAt ?? (await executions.getById(seeded.executionId))!.executedAt,
    };
    return bookkeeper.applyConfirmedFill(input);
  };

  return { positions, pnl, executions, proposals, bookkeeper, seed, book };
}

describe('MB-00B golden fixture (§11, corrected) — exact, no approximate assertions', () => {
  it('BUY 1 + BUY 2 → position 150000000 units / 80010000 lamports basis', async () => {
    const env = mkEnv();
    const t = Date.now();
    const buy1 = await env.seed('BUY', t);
    await env.book(buy1, {
      side: 'BUY',
      considerationLamports: '50000000', // BUY 1: 100 tokens = 50_000_000 lamports
      feeLamports: '5000', // attributable fee: 5_000 lamports
      tokenQuantityRaw: '100000000', // 100 tokens × 10^6
      executedAt: t,
    });
    const buy2 = await env.seed('BUY', t);
    await env.book(buy2, {
      side: 'BUY',
      considerationLamports: '30000000', // BUY 2: 50 tokens = 30_000_000 lamports
      feeLamports: '5000',
      tokenQuantityRaw: '50000000', // 50 tokens × 10^6
      executedAt: t,
    });

    const pos = await env.positions.getExact(MINT);
    expect(pos).not.toBeNull();
    // Expected position: quantity 150_000_000 base units; total cost basis
    // 80_010_000 lamports (= 50_005_000 + 30_005_000; BUY fees capitalized).
    expect(pos!.quantityRaw).toBe('150000000');
    expect(pos!.totalCostBasisLamports).toBe('80010000');
    expect(pos!.tokenDecimals).toBe(6);
    expect(pos!.costBasisState).toBe('EXACT');
    // Derived average price is NOT the authoritative value (display only).
    const display = await env.positions.get(MINT);
    expect(display!.quantityRaw).toBe('150000000');
    expect(display!.totalCostBasisLamports).toBe('80010000');

    // BUY fills contribute NOTHING to daily realized PnL (fees are
    // capitalized into the basis exactly once — no double-count).
    const day = await env.pnl.getExact(new Date(t).toISOString().slice(0, 10));
    expect(day.grossProceedsLamports).toBe(0n);
    expect(day.grossRealizedPnlLamports).toBe(0n);
    expect(day.feesLamports).toBe(0n);
    expect(day.netRealizedLamports).toBe(0n);
  });

  it('SELL of 60 tokens: proceeds 42000000, allocated 32004000, GROSS PnL 9996000, fees 5000, NET PnL 9991000', async () => {
    const env = mkEnv();
    const t = Date.now();
    for (const [consideration, fee, raw] of [
      ['50000000', '5000', '100000000'],
      ['30000000', '5000', '50000000'],
    ] as const) {
      const s = await env.seed('BUY', t);
      await env.book(s, { side: 'BUY', considerationLamports: consideration, feeLamports: fee, tokenQuantityRaw: raw, executedAt: t });
    }

    const sell = await env.seed('SELL', t);
    const result = await env.book(sell, {
      side: 'SELL',
      considerationLamports: '42000000', // gross sale proceeds: 42_000_000
      feeLamports: '5000', // attributable selling fee: 5_000
      tokenQuantityRaw: '60000000', // 60 tokens × 10^6
      executedAt: t,
    });
    expect(result.alreadyBooked).toBe(false);

    // Expected: allocated cost basis 32_004_000 lamports (floor of
    // 80_010_000 × 60/150 — exact division here), net proceeds 41_995_000,
    // GROSS realized PnL 9_996_000, NET realized PnL 9_991_000, remaining
    // 90_000_000 units / 48_006_000 lamports basis.
    const pos = await env.positions.getExact(MINT);
    expect(pos!.quantityRaw).toBe('90000000');
    expect(pos!.totalCostBasisLamports).toBe('48006000');

    const fill = env.positions.findFillByTradeRequestId(sell.tradeRequestId)!;
    expect(fill.quantityRaw).toBe('60000000');
    expect(fill.tokenDeltaRaw).toBe('-60000000'); // SELL pays out (B-04, signed)
    expect(fill.allocatedCostBasisLamports).toBe('32004000');
    expect(fill.netProceedsLamports).toBe('41995000');
    // MB-00B-R1 (B-01): gross and net realized PnL are SEPARATE signed values.
    expect(fill.grossRealizedPnlLamports).toBe('9996000');
    expect(fill.realizedPnlLamports).toBe('9991000');
    expect(fill.considerationLamports).toBe('42000000');
    expect(fill.feeLamports).toBe('5000');
    expect(fill.bookingProvenance).toBe('CANONICAL');

    // Accounting invariants (§10):
    //   acquired − sold = remaining
    expect(BigInt('100000000') + BigInt('50000000') - BigInt('60000000')).toBe(
      BigInt(pos!.quantityRaw),
    );
    //   original basis = allocated + remaining
    expect(BigInt('80010000')).toBe(
      BigInt(fill.allocatedCostBasisLamports!) + BigInt(pos!.totalCostBasisLamports),
    );

    // Daily PnL (execution-time UTC date) — MB-00B-R1 (B-01) corrected
    // semantics: gross proceeds, gross realized PnL (signed), fees and net
    // realized PnL (signed) are separate columns.
    const day = await env.pnl.getExact(new Date(t).toISOString().slice(0, 10));
    expect(day.grossProceedsLamports).toBe(42000000n);
    expect(day.grossRealizedPnlLamports).toBe(9996000n);
    expect(day.feesLamports).toBe(5000n);
    expect(day.netRealizedLamports).toBe(9991000n);
    //   net = gross realized PnL − fees (B-01 definition, exact)
    expect(day.netRealizedLamports).toBe(day.grossRealizedPnlLamports - day.feesLamports);
    //   gross realized PnL = proceeds − Σ allocated (per-fill traceable)
    expect(day.grossRealizedPnlLamports).toBe(day.grossProceedsLamports - 32004000n);
  });

  it('FULL CLOSE allocates the ENTIRE remaining basis (including the floor residual)', async () => {
    const env = mkEnv();
    const t = Date.now();
    for (const [consideration, fee, raw] of [
      ['50000000', '5000', '100000000'],
      ['30000000', '5000', '50000000'],
    ] as const) {
      const s = await env.seed('BUY', t);
      await env.book(s, { side: 'BUY', considerationLamports: consideration, feeLamports: fee, tokenQuantityRaw: raw, executedAt: t });
    }
    // Partial: 60 of 150 → allocated 32_004_000, residual 48_006_000 remains.
    const s1 = await env.seed('SELL', t);
    await env.book(s1, { side: 'SELL', considerationLamports: '42000000', feeLamports: '5000', tokenQuantityRaw: '60000000', executedAt: t });

    // Full close of the remaining 90M units.
    const s2 = await env.seed('SELL', t);
    await env.book(s2, { side: 'SELL', considerationLamports: '42000000', feeLamports: '5000', tokenQuantityRaw: '90000000', executedAt: t });

    const pos = await env.positions.getExact(MINT);
    expect(pos!.quantityRaw).toBe('0');
    expect(pos!.totalCostBasisLamports).toBe('0');
    const closed = await env.positions.get(MINT);
    expect(closed!.quantity).toBe(0);
    expect(closed!.closedAt).toBeDefined();

    const fill2 = env.positions.findFillByTradeRequestId(s2.tradeRequestId)!;
    // A full close allocates the ENTIRE remaining basis: 48_006_000.
    expect(fill2.allocatedCostBasisLamports).toBe('48006000');
    expect(fill2.netProceedsLamports).toBe('41995000');
    // gross realized = 42_000_000 − 48_006_000 = −6_006_000 (a LOSS — signed).
    expect(fill2.grossRealizedPnlLamports).toBe('-6006000');
    // net realized = gross − 5_000 fee = −6_011_000 (signed).
    expect(fill2.realizedPnlLamports).toBe('-6011000');

    // Invariant across the whole lifecycle: Σ allocated = original basis.
    const fill1 = env.positions.findFillByTradeRequestId(s1.tradeRequestId)!;
    expect(BigInt(fill1.allocatedCostBasisLamports!) + BigInt(fill2.allocatedCostBasisLamports!)).toBe(
      80010000n,
    );
    // Daily totals: 2 SELLs on the same day.
    const day = await env.pnl.getExact(new Date(t).toISOString().slice(0, 10));
    expect(day.grossProceedsLamports).toBe(84000000n);
    expect(day.grossRealizedPnlLamports).toBe(9996000n - 6006000n);
    expect(day.feesLamports).toBe(10000n);
    expect(day.netRealizedLamports).toBe(9991000n - 6011000n);
    expect(day.netRealizedLamports).toBe(day.grossRealizedPnlLamports - day.feesLamports);
  });

  it('NON-DIVISIBLE rounding fixture: floor allocation keeps the residual in the position', async () => {
    // 0-decimal mint: 7 units, basis 11 lamports. SELL 1 unit → floor(11/7)=1;
    // remaining 6 units keep 10; full close allocates the entire 10.
    const env = mkEnv();
    const t = Date.now();
    const b1 = await env.seed('BUY', t);
    await env.book(b1, { side: 'BUY', considerationLamports: '2', feeLamports: '1', tokenQuantityRaw: '3', executedAt: t, tokenDecimals: 0 });
    const b2 = await env.seed('BUY', t);
    await env.book(b2, { side: 'BUY', considerationLamports: '8', feeLamports: '0', tokenQuantityRaw: '4', executedAt: t, tokenDecimals: 0 });

    let pos = await env.positions.getExact(MINT);
    expect(pos!.quantityRaw).toBe('7');
    expect(pos!.totalCostBasisLamports).toBe('11'); // (2 consideration + 1 fee) + 8

    const s1 = await env.seed('SELL', t);
    await env.book(s1, { side: 'SELL', considerationLamports: '10', feeLamports: '0', tokenQuantityRaw: '1', executedAt: t, tokenDecimals: 0 });
    pos = await env.positions.getExact(MINT);
    expect(pos!.quantityRaw).toBe('6');
    expect(pos!.totalCostBasisLamports).toBe('10'); // 11 − floor(11×1/7)=1 → residual stays

    const s2 = await env.seed('SELL', t);
    await env.book(s2, { side: 'SELL', considerationLamports: '10', feeLamports: '0', tokenQuantityRaw: '6', executedAt: t, tokenDecimals: 0 });
    pos = await env.positions.getExact(MINT);
    expect(pos!.quantityRaw).toBe('0');
    expect(pos!.totalCostBasisLamports).toBe('0');

    const f1 = env.positions.findFillByTradeRequestId(s1.tradeRequestId)!;
    const f2 = env.positions.findFillByTradeRequestId(s2.tradeRequestId)!;
    expect(f1.allocatedCostBasisLamports).toBe('1');
    expect(f2.allocatedCostBasisLamports).toBe('10'); // entire remainder
    // MB-00B-R1 (B-01): gross realized per fill, Σ = proceeds − Σ allocated.
    expect(f1.grossRealizedPnlLamports).toBe('9'); // 10 − 1
    expect(f2.grossRealizedPnlLamports).toBe('0'); // 10 − 10 (full close, break-even)
    // Σ allocated = original basis — no lamport created or destroyed.
    expect(BigInt(f1.allocatedCostBasisLamports!) + BigInt(f2.allocatedCostBasisLamports!)).toBe(11n);
  });

  it('reopened position: a fresh BUY after a full close re-initializes the lifecycle timestamp', async () => {
    const env = mkEnv();
    const t1 = Date.now();
    const b1 = await env.seed('BUY', t1);
    await env.book(b1, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t1 });
    const before = await env.positions.getExact(MINT);
    const displayBefore = await env.positions.get(MINT);

    const s1 = await env.seed('SELL', t1);
    await env.book(s1, { side: 'SELL', considerationLamports: '60000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t1 });
    expect((await env.positions.getExact(MINT))!.quantityRaw).toBe('0');

    const t2 = t1 + 60_000;
    // The memory ledger stamps openedAt from the wall clock; give the reopen
    // a distinct millisecond so the lifecycle-reset assertion is decisive.
    await new Promise((r) => setTimeout(r, 5));
    const b2 = await env.seed('BUY', t2);
    await env.book(b2, { side: 'BUY', considerationLamports: '10000000', feeLamports: '0', tokenQuantityRaw: '20000000', executedAt: t2 });
    const after = await env.positions.getExact(MINT);
    expect(after!.quantityRaw).toBe('20000000');
    expect(after!.totalCostBasisLamports).toBe('10000000'); // fresh basis, NOT averaged with the old one
    const displayAfter = await env.positions.get(MINT);
    // Lifecycle timestamp re-initialized (reopen), not inherited.
    expect(displayAfter!.openedAt).toBeGreaterThan(displayBefore!.openedAt);
    expect(before!.quantityRaw).toBe('100000000');
  });

  it('realized PnL is attributed to the EXECUTION-time UTC date, not the booking date', async () => {
    const env = mkEnv();
    // Execution happened 1ms before UTC midnight; the booking is processed
    // after midnight. The PnL must land on the execution date.
    const execTime = Date.UTC(2026, 11, 15, 23, 59, 59, 999);
    const buy = await env.seed('BUY', execTime);
    await env.book(buy, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: execTime });
    const sell = await env.seed('SELL', execTime);
    await env.book(sell, { side: 'SELL', considerationLamports: '60000000', feeLamports: '0', tokenQuantityRaw: '50000000', executedAt: execTime });
    // Delayed repair booking date (later day):
    const sell2 = await env.seed('SELL', Date.UTC(2026, 11, 15, 23, 0, 0, 0));
    await env.book(sell2, { side: 'SELL', considerationLamports: '1000000', feeLamports: '0', tokenQuantityRaw: '10000000', executedAt: Date.UTC(2026, 11, 15, 23, 0, 0, 0) });

    const d15 = await env.pnl.getExact('2026-12-15');
    const d16 = await env.pnl.getExact('2026-12-16');
    // Both SELLs executed on the 15th — their PnL belongs there.
    expect(d15.grossProceedsLamports).toBe(61000000n);
    expect(d16.grossProceedsLamports).toBe(0n);
    expect(d16.netRealizedLamports).toBe(0n);
  });

  // ── MB-00B-R1 (B-01): profit / loss / break-even SELL matrix ────────────

  it('B-01 PROFIT SELL: gross > 0 and net > 0, signed values exact', async () => {
    const env = mkEnv();
    const t = Date.now();
    const b = await env.seed('BUY', t);
    await env.book(b, { side: 'BUY', considerationLamports: '20000000', feeLamports: '1000', tokenQuantityRaw: '40000000', executedAt: t });
    // basis 20_001_000. SELL half → allocated floor(20_001_000/2) = 10_000_500.
    const s = await env.seed('SELL', t);
    await env.book(s, { side: 'SELL', considerationLamports: '15000000', feeLamports: '3000', tokenQuantityRaw: '20000000', executedAt: t });
    const fill = env.positions.findFillByTradeRequestId(s.tradeRequestId)!;
    expect(fill.allocatedCostBasisLamports).toBe('10000500');
    expect(fill.grossRealizedPnlLamports).toBe('4999500'); // 15_000_000 − 10_000_500
    expect(fill.realizedPnlLamports).toBe('4996500'); // gross − 3_000 fee
    const day = await env.pnl.getExact(new Date(t).toISOString().slice(0, 10));
    expect(day.grossProceedsLamports).toBe(15000000n);
    expect(day.grossRealizedPnlLamports).toBe(4999500n);
    expect(day.netRealizedLamports).toBe(4996500n);
    expect(day.grossRealizedPnlLamports).toBeGreaterThan(0n);
    expect(day.netRealizedLamports).toBeGreaterThan(0n);
  });

  it('B-01 LOSS SELL: gross < 0 and net < 0 — signed values exact', async () => {
    const env = mkEnv();
    const t = Date.now();
    const b = await env.seed('BUY', t);
    await env.book(b, { side: 'BUY', considerationLamports: '30000000', feeLamports: '1000', tokenQuantityRaw: '30000000', executedAt: t });
    // basis 30_001_000. Full close SELL at half the entry price.
    const s = await env.seed('SELL', t);
    await env.book(s, { side: 'SELL', considerationLamports: '12000000', feeLamports: '2000', tokenQuantityRaw: '30000000', executedAt: t });
    const fill = env.positions.findFillByTradeRequestId(s.tradeRequestId)!;
    // Full close → the ENTIRE basis is allocated.
    expect(fill.allocatedCostBasisLamports).toBe('30001000');
    expect(fill.grossRealizedPnlLamports).toBe('-18001000'); // 12_000_000 − 30_001_000
    expect(fill.realizedPnlLamports).toBe('-18003000'); // gross − 2_000 fee
    const day = await env.pnl.getExact(new Date(t).toISOString().slice(0, 10));
    expect(day.grossRealizedPnlLamports).toBe(-18001000n);
    expect(day.netRealizedLamports).toBe(-18003000n);
    expect(day.grossRealizedPnlLamports).toBeLessThan(0n);
    expect(day.netRealizedLamports).toBeLessThan(0n);
  });

  it('B-01 BREAK-EVEN SELL: net realized PnL is EXACTLY zero (signed zero)', async () => {
    const env = mkEnv();
    const t = Date.now();
    const b = await env.seed('BUY', t);
    await env.book(b, { side: 'BUY', considerationLamports: '20000000', feeLamports: '1000', tokenQuantityRaw: '40000000', executedAt: t });
    // basis 20_001_000. SELL half → allocated 10_000_500. Choose proceeds and
    // fee so that gross − fee = 0 EXACTLY: proceeds 10_003_000, fee 2_500.
    const s = await env.seed('SELL', t);
    await env.book(s, { side: 'SELL', considerationLamports: '10003000', feeLamports: '2500', tokenQuantityRaw: '20000000', executedAt: t });
    const fill = env.positions.findFillByTradeRequestId(s.tradeRequestId)!;
    expect(fill.allocatedCostBasisLamports).toBe('10000500');
    expect(fill.grossRealizedPnlLamports).toBe('2500'); // 10_003_000 − 10_000_500
    expect(fill.realizedPnlLamports).toBe('0'); // 2_500 − 2_500 fee — EXACT zero
    const day = await env.pnl.getExact(new Date(t).toISOString().slice(0, 10));
    expect(day.grossRealizedPnlLamports).toBe(2500n);
    expect(day.netRealizedLamports).toBe(0n);
  });
});
