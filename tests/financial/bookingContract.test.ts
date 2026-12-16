import { randomUUID } from 'crypto';
import { InMemoryFillBookkeeper } from '../../src/execution/fillBookkeeper';
import { BookingEvidenceConflictError } from '../../src/state/executions';
import { InMemoryExecutionStore, StoredExecution } from '../../src/state/executions';
import { InMemoryProposalStore, StoredProposal } from '../../src/state/proposals';
import { InMemoryPositionLedger } from '../../src/state/positions/inMemoryLedger';
import { InMemoryPnlStore } from '../../src/state/dailyPnl';

/**
 * MB-00B booking-contract regression matrix (unit level, in-memory backend).
 * The Postgres backend runs the SAME matrix plus concurrency/rollback in the
 * real-PostgreSQL integration suite (contract parity).
 */

const MINT = 'BOOK-MINT';

const mkProposal = (id: string, tradeRequestId: string, side: 'BUY' | 'SELL', mint = MINT): StoredProposal => ({
  id,
  tradeRequestId,
  signalId: null as unknown as string,
  status: 'APPROVED',
  createdAt: Date.now(),
  decision: { allowed: true },
  proposal: {
    tokenMint: mint,
    side,
    ...(side === 'BUY' ? { amountSol: 0.05 } : {}),
    ...(side === 'SELL' ? { sellPercentBps: 10_000 } : {}),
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
});

function mkEnv(mint = MINT) {
  const positions = new InMemoryPositionLedger();
  const pnl = new InMemoryPnlStore();
  const executions = new InMemoryExecutionStore();
  const proposals = new InMemoryProposalStore();
  const bookkeeper = new InMemoryFillBookkeeper(positions, pnl, executions, proposals);

  const seed = async (
    side: 'BUY' | 'SELL',
    proposalMint = mint,
  ): Promise<{ proposalId: string; executionId: string; tradeRequestId: string; proposal: StoredProposal; execution: StoredExecution }> => {
    const proposalId = randomUUID();
    const tradeRequestId = `tr:${proposalId}`;
    const proposal = mkProposal(proposalId, tradeRequestId, side, proposalMint);
    await proposals.save(proposal);
    const executionId = randomUUID();
    const execution: StoredExecution = {
      id: executionId,
      proposalId,
      tradeRequestId,
      txSignature: `sig_${executionId}`,
      status: 'CONFIRMED',
      executedAt: Date.now(),
    };
    await executions.save(execution);
    return { proposalId, executionId, tradeRequestId, proposal, execution };
  };

  const book = (seeded: { proposalId: string; executionId: string; tradeRequestId: string }, o: {
    side: 'BUY' | 'SELL';
    considerationLamports: string;
    feeLamports?: string;
    tokenQuantityRaw: string;
    tokenDecimals?: number;
    executedAt?: number;
  }) =>
    bookkeeper.applyConfirmedFill({
      executionId: seeded.executionId,
      proposalId: seeded.proposalId,
      tradeRequestId: seeded.tradeRequestId,
      tokenMint: MINT,
      side: o.side,
      considerationLamports: o.considerationLamports,
      feeLamports: o.feeLamports ?? '0',
      rentLamports: '0',
      filledLamports: (BigInt(o.considerationLamports) + BigInt(o.feeLamports ?? '0')).toString(),
      tokenQuantityRaw: o.tokenQuantityRaw,
      tokenDecimals: o.tokenDecimals ?? 6,
      txSignature: `sig_${seeded.executionId}`,
      executedAt: o.executedAt ?? Date.now(),
    });

  return { positions, pnl, executions, proposals, bookkeeper, seed, book };
}

describe('MB-00B booking contract — identity binding rejects before ANY mutation', () => {
  it('rejects a fill whose tokenMint disagrees with the persisted proposal', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    await expect(
      env.bookkeeper.applyConfirmedFill({
        executionId: seeded.executionId,
        proposalId: seeded.proposalId,
        tradeRequestId: seeded.tradeRequestId,
        tokenMint: 'A-DIFFERENT-MINT', // wrong mint
        side: 'BUY',
        considerationLamports: '50000000',
        feeLamports: '0',
        rentLamports: '0',
        filledLamports: '50000000',
        tokenQuantityRaw: '100000000',
        tokenDecimals: 6,
        txSignature: seeded.execution.txSignature!,
        executedAt: Date.now(),
      }),
    ).rejects.toThrow(/BOOKING_IDENTITY_MISMATCH:tokenMint/);
    expect((await env.positions.getExact('A-DIFFERENT-MINT')) ?? null).toBeNull();
    expect(env.positions.findFillByTradeRequestId(seeded.tradeRequestId)).toBeNull();
  });

  it('rejects a fill whose side disagrees with the persisted proposal', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    await expect(
      env.bookkeeper.applyConfirmedFill({
        executionId: seeded.executionId,
        proposalId: seeded.proposalId,
        tradeRequestId: seeded.tradeRequestId,
        tokenMint: MINT,
        side: 'SELL', // proposal says BUY
        considerationLamports: '50000000',
        feeLamports: '0',
        rentLamports: '0',
        filledLamports: '50000000',
        tokenQuantityRaw: '100000000',
        tokenDecimals: 6,
        txSignature: seeded.execution.txSignature!,
        executedAt: Date.now(),
      }),
    ).rejects.toThrow(/BOOKING_IDENTITY_MISMATCH:side/);
    expect(env.positions.findFillByTradeRequestId(seeded.tradeRequestId)).toBeNull();
  });

  it('rejects an execution identity mismatch (wrong proposal/trade-request binding)', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    const other = await env.seed('BUY');
    await expect(
      env.bookkeeper.applyConfirmedFill({
        executionId: seeded.executionId,
        proposalId: other.proposalId, // belongs to a DIFFERENT execution
        tradeRequestId: seeded.tradeRequestId,
        tokenMint: MINT,
        side: 'BUY',
        considerationLamports: '50000000',
        feeLamports: '0',
        rentLamports: '0',
        filledLamports: '50000000',
        tokenQuantityRaw: '100000000',
        tokenDecimals: 6,
        txSignature: seeded.execution.txSignature!,
        executedAt: Date.now(),
      }),
    ).rejects.toThrow(/BOOKING_IDENTITY_MISMATCH:proposalId/);
    // Wrong trade request id on a real execution row:
    await expect(
      env.bookkeeper.applyConfirmedFill({
        executionId: seeded.executionId,
        proposalId: seeded.proposalId,
        tradeRequestId: other.tradeRequestId,
        tokenMint: MINT,
        side: 'BUY',
        considerationLamports: '50000000',
        feeLamports: '0',
        rentLamports: '0',
        filledLamports: '50000000',
        tokenQuantityRaw: '100000000',
        tokenDecimals: 6,
        txSignature: seeded.execution.txSignature!,
        executedAt: Date.now(),
      }),
    ).rejects.toThrow(/BOOKING_IDENTITY_MISMATCH:tradeRequestId/);
    // Contradictory signature for the same execution:
    await expect(
      env.bookkeeper.applyConfirmedFill({
        executionId: seeded.executionId,
        proposalId: seeded.proposalId,
        tradeRequestId: seeded.tradeRequestId,
        tokenMint: MINT,
        side: 'BUY',
        considerationLamports: '50000000',
        feeLamports: '0',
        rentLamports: '0',
        filledLamports: '50000000',
        tokenQuantityRaw: '100000000',
        tokenDecimals: 6,
        txSignature: 'a-DIFFERENT-signature',
        executedAt: Date.now(),
      }),
    ).rejects.toThrow(/BOOKING_IDENTITY_MISMATCH:txSignature/);
    // Nothing was written anywhere.
    expect((await env.positions.getExact(MINT)) ?? null).toBeNull();
    expect(env.positions.findFillByTradeRequestId(seeded.tradeRequestId)).toBeNull();
  });

  it('unknown execution id → EXECUTION_NOT_FOUND; FAILED execution → EXECUTION_ALREADY_FAILED', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    await expect(
      env.bookkeeper.applyConfirmedFill({
        executionId: 'no-such-execution',
        proposalId: seeded.proposalId,
        tradeRequestId: seeded.tradeRequestId,
        tokenMint: MINT,
        side: 'BUY',
        considerationLamports: '50000000',
        feeLamports: '0',
        rentLamports: '0',
        filledLamports: '50000000',
        tokenQuantityRaw: '100000000',
        tokenDecimals: 6,
        txSignature: null,
        executedAt: Date.now(),
      }),
    ).rejects.toThrow(/EXECUTION_NOT_FOUND/);

    await env.executions.updateStatus(seeded.executionId, 'FAILED', 'x');
    await expect(
      env.bookkeeper.applyConfirmedFill({
        executionId: seeded.executionId,
        proposalId: seeded.proposalId,
        tradeRequestId: seeded.tradeRequestId,
        tokenMint: MINT,
        side: 'BUY',
        considerationLamports: '50000000',
        feeLamports: '0',
        rentLamports: '0',
        filledLamports: '50000000',
        tokenQuantityRaw: '100000000',
        tokenDecimals: 6,
        txSignature: seeded.execution.txSignature!,
        executedAt: Date.now(),
      }),
    ).rejects.toThrow(/EXECUTION_ALREADY_FAILED/);
  });
});

describe('MB-00B booking contract — duplicates and conflicting evidence', () => {
  const baseBooking = (seeded: { proposalId: string; executionId: string; tradeRequestId: string }) => ({
    executionId: seeded.executionId,
    proposalId: seeded.proposalId,
    tradeRequestId: seeded.tradeRequestId,
    tokenMint: MINT,
    side: 'BUY' as const,
    considerationLamports: '50000000',
    feeLamports: '0',
    rentLamports: '0',
    filledLamports: '50000000',
    tokenQuantityRaw: '100000000',
    tokenDecimals: 6,
    txSignature: `sig_${seeded.executionId}`,
    executedAt: Date.now(),
  });

  it('identical duplicate booking is an idempotent no-op (byte-identical evidence)', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    await env.bookkeeper.applyConfirmedFill(baseBooking(seeded));
    const posBefore = await env.positions.getExact(MINT);

    const again = await env.bookkeeper.applyConfirmedFill(baseBooking(seeded));
    expect(again.alreadyBooked).toBe(true);
    expect(again.evidence).toBe('CANONICAL');

    const posAfter = await env.positions.getExact(MINT);
    expect(posAfter).toEqual(posBefore); // byte-identical position state
    expect((await env.pnl.getExact(new Date().toISOString().slice(0, 10))).netRealizedLamports).toBe(0n);
  });

  it('a contradictory replay (different amounts) is a typed conflict; the original evidence survives verbatim', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    await env.bookkeeper.applyConfirmedFill(baseBooking(seeded));
    const before = await env.positions.getExact(MINT);

    await expect(
      env.bookkeeper.applyConfirmedFill({
        ...baseBooking(seeded),
        considerationLamports: '51000000', // contradictory SOL amount
        filledLamports: '51000000',
      }),
    ).rejects.toThrow(BookingEvidenceConflictError);

    const after = await env.positions.getExact(MINT);
    expect(after).toEqual(before); // original evidence untouched
    const exec = (await env.executions.getById(seeded.executionId))!;
    expect(exec.fillEvidence!.filledAmountSol).toBe('0.05'); // EXACT original
    expect(exec.fillEvidence!.filledLamports).toBe('50000000');
  });

  it('duplicate identical fills across TWO executions on one trade request are rejected via ledger evidence', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    await env.bookkeeper.applyConfirmedFill(baseBooking(seeded));
    // A second execution row claims the SAME trade request (the legacy
    // duplicate shape) with DIFFERENT amounts — ledger-evidence conflict.
    // (The row is created ONCE with the shared trade request id: the
    // execution store's duplicate-signature guard ignores re-saves.)
    const second = await env.seed('BUY');
    await env.executions.save({
      ...second.execution,
      tradeRequestId: seeded.tradeRequestId,
      txSignature: `sig2_${second.executionId}`,
    });
    await expect(
      env.bookkeeper.applyConfirmedFill({
        ...baseBooking(second),
        tradeRequestId: seeded.tradeRequestId, // same ledger claim
        txSignature: `sig2_${second.executionId}`,
        considerationLamports: '99000000',
        filledLamports: '99000000',
      }),
    ).rejects.toThrow(BookingEvidenceConflictError);
  });
});

describe('MB-00B booking contract — SELL validation and the repair queue', () => {
  const buy = async (env: ReturnType<typeof mkEnv>, raw: string, consideration = '50000000') => {
    const seeded = await env.seed('BUY');
    await env.book(seeded, { side: 'BUY', considerationLamports: consideration, tokenQuantityRaw: raw });
    return seeded;
  };

  it('overselling is REJECTED — never silently clamped; nothing mutates', async () => {
    const env = mkEnv();
    await buy(env, '100000000'); // hold 100 tokens

    const sell = await env.seed('SELL');
    await expect(
      env.book(sell, { side: 'SELL', considerationLamports: '80000000', tokenQuantityRaw: '150000000' }),
    ).rejects.toThrow(/BOOKING_SELL_EXCEEDS_POSITION/);

    // The ledger is unchanged and the row sits in the persistent repair queue.
    const pos = await env.positions.getExact(MINT);
    expect(pos!.quantityRaw).toBe('100000000');
    expect(env.positions.findFillByTradeRequestId(sell.tradeRequestId)).toBeNull();
    expect(await env.executions.listPendingBookings(10)).toHaveLength(1);
    const exec = (await env.executions.getById(sell.executionId))!;
    expect(exec.bookedAt ?? null).toBeNull();
    expect(exec.bookingState ?? null).toBeNull();
  });

  it('SELL without any position → BOOKING_SELL_NO_POSITION (repair queue)', async () => {
    const env = mkEnv();
    const sell = await env.seed('SELL');
    await expect(
      env.book(sell, { side: 'SELL', considerationLamports: '80000000', tokenQuantityRaw: '1' }),
    ).rejects.toThrow(/BOOKING_SELL_NO_POSITION/);
    expect(await env.executions.listPendingBookings(10)).toHaveLength(1);
  });

  it('SELL proceeds below the attributable fee is fail-closed (never negative proceeds)', async () => {
    const env = mkEnv();
    await buy(env, '100000000');
    const sell = await env.seed('SELL');
    await expect(
      env.book(sell, { side: 'SELL', considerationLamports: '1000', feeLamports: '5000', tokenQuantityRaw: '100000000' }),
    ).rejects.toThrow(/BOOKING_SELL_PROCEEDS_BELOW_FEE/);
  });

  it('a booked SELL against a legacy-ambiguous (non-EXACT) position is refused — units never guessed', async () => {
    const env = mkEnv();
    // Establish an EXACT position first (so getExact reports the row), then
    // mark it ambiguous the way migration 017 does for historical rows.
    await buy(env, '100000000');
    const internal = (env.positions as unknown as { byMint: Map<string, { costBasisState: string | null }> }).byMint.get(MINT);
    internal!.costBasisState = 'LEGACY_AMBIGUOUS';

    const sell = await env.seed('SELL');
    await expect(
      env.book(sell, { side: 'SELL', considerationLamports: '80000000', tokenQuantityRaw: '50000000' }),
    ).rejects.toThrow(/BOOKING_POSITION_AMBIGUOUS/);
    expect(env.positions.findFillByTradeRequestId(sell.tradeRequestId)).toBeNull();
  });
});

describe('MB-00B booking contract — decimals and magnitude matrix', () => {
  it.each([0, 6, 8, 9])('books an exact BUY/SELL cycle for %i-decimal tokens', async (d) => {
    const env = mkEnv();
    // Scale so the raw quantity exercises the decimal: 3 display tokens.
    const raw = (3n * 10n ** BigInt(d)).toString();
    const t = Date.now();
    const b = await env.seed('BUY');
    await env.bookkeeper.applyConfirmedFill({
      executionId: b.executionId,
      proposalId: b.proposalId,
      tradeRequestId: b.tradeRequestId,
      tokenMint: MINT,
      side: 'BUY',
      considerationLamports: '3000000000', // 3 SOL
      feeLamports: '5000',
      rentLamports: '0',
      filledLamports: '3000005000',
      tokenQuantityRaw: raw,
      tokenDecimals: d,
      txSignature: `sig_${b.executionId}`,
      executedAt: t,
    });
    let pos = await env.positions.getExact(MINT);
    expect(pos!.quantityRaw).toBe(raw);
    expect(pos!.tokenDecimals).toBe(d);
    expect(pos!.totalCostBasisLamports).toBe('3000005000'); // consideration + fee

    const s = await env.seed('SELL');
    await env.bookkeeper.applyConfirmedFill({
      executionId: s.executionId,
      proposalId: s.proposalId,
      tradeRequestId: s.tradeRequestId,
      tokenMint: MINT,
      side: 'SELL',
      considerationLamports: '4000000000', // 4 SOL gross
      feeLamports: '5000',
      rentLamports: '0',
      filledLamports: '4000005000',
      tokenQuantityRaw: raw, // full close
      tokenDecimals: d,
      txSignature: `sig_${s.executionId}`,
      executedAt: t,
    });
    pos = await env.positions.getExact(MINT);
    expect(pos!.quantityRaw).toBe('0');
    expect(pos!.totalCostBasisLamports).toBe('0');
    const fill = env.positions.findFillByTradeRequestId(s.tradeRequestId)!;
    // Full close → the ENTIRE basis (3_000_005_000) is allocated.
    expect(fill.allocatedCostBasisLamports).toBe('3000005000');
    expect(fill.netProceedsLamports).toBe('3999995000'); // 4 SOL − 5000 fee
    expect(fill.realizedPnlLamports).toBe('999990000'); // net − allocated
  });

  it('books quantities far beyond MAX_SAFE_INTEGER without precision loss', async () => {
    const env = mkEnv();
    // 10^18 base units (a u64-scale supply) + a few units — a float64 would
    // corrupt 1000000000000000003.
    const raw = '1000000000000000003';
    const t = Date.now();
    const b = await env.seed('BUY');
    await env.bookkeeper.applyConfirmedFill({
      executionId: b.executionId,
      proposalId: b.proposalId,
      tradeRequestId: b.tradeRequestId,
      tokenMint: MINT,
      side: 'BUY',
      considerationLamports: '2000000000',
      feeLamports: '0',
      rentLamports: '0',
      filledLamports: '2000000000',
      tokenQuantityRaw: raw,
      tokenDecimals: 9,
      txSignature: `sig_${b.executionId}`,
      executedAt: t,
    });
    const pos = await env.positions.getExact(MINT);
    expect(pos!.quantityRaw).toBe('1000000000000000003'); // exact, no rounding

    // Sell exactly 3 units → allocation floor(2_000_000_000 × 3 / 1000000000000000003) = 0
    // (dust residual stays in the position — the rounding policy working at
    // extreme magnitudes).
    const s = await env.seed('SELL');
    await env.bookkeeper.applyConfirmedFill({
      executionId: s.executionId,
      proposalId: s.proposalId,
      tradeRequestId: s.tradeRequestId,
      tokenMint: MINT,
      side: 'SELL',
      considerationLamports: '3000000',
      feeLamports: '0',
      rentLamports: '0',
      filledLamports: '3000000',
      tokenQuantityRaw: '3',
      tokenDecimals: 9,
      txSignature: `sig_${s.executionId}`,
      executedAt: t,
    });
    const after = await env.positions.getExact(MINT);
    expect(after!.quantityRaw).toBe('1000000000000000000');
    expect(after!.totalCostBasisLamports).toBe('2000000000'); // allocation floor → 0
    const fill = env.positions.findFillByTradeRequestId(s.tradeRequestId)!;
    expect(fill.allocatedCostBasisLamports).toBe('0');
    expect(fill.realizedPnlLamports).toBe('3000000');
  });
});
