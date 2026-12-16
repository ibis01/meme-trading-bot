import { randomUUID } from 'crypto';
import { InMemoryFillBookkeeper, FillBookingInput } from '../../src/execution/fillBookkeeper';
import { BookingEvidenceConflictError } from '../../src/state/executions';
import { InMemoryExecutionStore, StoredExecution } from '../../src/state/executions';
import { InMemoryProposalStore, StoredProposal } from '../../src/state/proposals';
import { InMemoryPositionLedger } from '../../src/state/positions/inMemoryLedger';
import { InMemoryPnlStore } from '../../src/state/dailyPnl';

/**
 * MB-00B booking-contract regression matrix (unit level, in-memory backend).
 * The Postgres backend runs the SAME matrix plus concurrency/rollback in the
 * real-PostgreSQL integration suite (contract parity).
 *
 * MB-00B-R1 additions:
 *   • every fixture carries AUTHORITATIVE SIGNED wallet-delta evidence that
 *     satisfies the signed balance equation
 *       walletDelta = (BUY ? −consideration : +consideration) − fee − rent + other
 *     — fixtures never reconstruct the delta from consideration + fee;
 *   • SIGNED token deltas with direction validation (B-04);
 *   • field-by-field replay-conflict matrix (B-03);
 *   • direct-invocation quarantine + timestamp binding tests (B-07/B-08).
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

/**
 * SIGNED BALANCE EQUATION (B-02) — the fixtures' single point of truth for
 * the authoritative wallet delta (independently re-derived here; the
 * bookkeeper's own implementation is validated against THIS arithmetic).
 */
export const equationWalletDelta = (
  side: 'BUY' | 'SELL',
  consideration: string,
  fee: string,
  rent: string,
  other: string,
): string =>
  ((side === 'BUY' ? -1n : 1n) * BigInt(consideration) - BigInt(fee) - BigInt(rent) + BigInt(other)).toString();

/** SIGNED token delta: BUY receives, SELL pays out (B-04). */
export const equationTokenDelta = (side: 'BUY' | 'SELL', qty: string): string =>
  (side === 'BUY' ? BigInt(qty) : -BigInt(qty)).toString();

interface BookingOverrides {
  side?: 'BUY' | 'SELL';
  considerationLamports?: string;
  feeLamports?: string;
  rentLamports?: string;
  otherAttributedNetFlowLamports?: string;
  /** Overrides the equation-derived wallet delta — for conflict fixtures ONLY. */
  walletDeltaLamports?: string;
  tokenQuantityRaw?: string;
  /** Overrides the side-derived signed token delta — for conflict fixtures ONLY. */
  tokenDeltaRaw?: string;
  tokenDecimals?: number;
  txSignature?: string | null;
  executedAt?: number;
  verifiedExecutedAtMs?: number;
}

function buildBooking(
  identity: { executionId: string; proposalId: string; tradeRequestId: string },
  o: BookingOverrides,
): FillBookingInput {
  const side = o.side ?? 'BUY';
  const consideration = o.considerationLamports ?? '50000000';
  const fee = o.feeLamports ?? '0';
  const rent = o.rentLamports ?? '0';
  const other = o.otherAttributedNetFlowLamports ?? '0';
  const qty = o.tokenQuantityRaw ?? '100000000';
  const input: FillBookingInput = {
    executionId: identity.executionId,
    proposalId: identity.proposalId,
    tradeRequestId: identity.tradeRequestId,
    tokenMint: MINT,
    side,
    considerationLamports: consideration,
    feeLamports: fee,
    rentLamports: rent,
    walletDeltaLamports: o.walletDeltaLamports ?? equationWalletDelta(side, consideration, fee, rent, other),
    otherAttributedNetFlowLamports: other,
    tokenQuantityRaw: qty,
    tokenDeltaRaw: o.tokenDeltaRaw ?? equationTokenDelta(side, qty),
    tokenDecimals: o.tokenDecimals ?? 6,
    txSignature: o.txSignature !== undefined ? o.txSignature : `sig_${identity.executionId}`,
    executedAt: o.executedAt ?? Date.now(),
  };
  if (o.verifiedExecutedAtMs !== undefined) input.verifiedExecutedAtMs = o.verifiedExecutedAtMs;
  return input;
}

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

  const book = async (
    seeded: { proposalId: string; executionId: string; tradeRequestId: string },
    o: {
      side: 'BUY' | 'SELL';
      considerationLamports: string;
      feeLamports?: string;
      rentLamports?: string;
      otherAttributedNetFlowLamports?: string;
      tokenQuantityRaw: string;
      tokenDecimals?: number;
      executedAt?: number;
    },
  ) =>
    bookkeeper.applyConfirmedFill(
      buildBooking(seeded, {
        side: o.side,
        considerationLamports: o.considerationLamports,
        feeLamports: o.feeLamports,
        rentLamports: o.rentLamports,
        otherAttributedNetFlowLamports: o.otherAttributedNetFlowLamports,
        tokenQuantityRaw: o.tokenQuantityRaw,
        tokenDecimals: o.tokenDecimals,
        executedAt: o.executedAt ?? (await executions.getById(seeded.executionId))!.executedAt,
      }),
    );

  return { positions, pnl, executions, proposals, bookkeeper, seed, book };
}

describe('MB-00B booking contract — identity binding rejects before ANY mutation', () => {
  it('rejects a fill whose tokenMint disagrees with the persisted proposal', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    await expect(
      env.bookkeeper.applyConfirmedFill({
        ...buildBooking(seeded, { executedAt: seeded.execution.executedAt }),
        tokenMint: 'A-DIFFERENT-MINT', // wrong mint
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
        ...buildBooking(seeded, { executedAt: seeded.execution.executedAt }),
        side: 'SELL', // proposal says BUY
        walletDeltaLamports: '50000000', // equation-consistent SELL evidence
        tokenDeltaRaw: '-100000000',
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
        ...buildBooking(seeded, { executedAt: seeded.execution.executedAt }),
        proposalId: other.proposalId, // belongs to a DIFFERENT execution
      }),
    ).rejects.toThrow(/BOOKING_IDENTITY_MISMATCH:proposalId/);
    // Wrong trade request id on a real execution row:
    await expect(
      env.bookkeeper.applyConfirmedFill({
        ...buildBooking(seeded, { executedAt: seeded.execution.executedAt }),
        tradeRequestId: other.tradeRequestId,
      }),
    ).rejects.toThrow(/BOOKING_IDENTITY_MISMATCH:tradeRequestId/);
    // Contradictory signature for the same execution:
    await expect(
      env.bookkeeper.applyConfirmedFill({
        ...buildBooking(seeded, { executedAt: seeded.execution.executedAt }),
        txSignature: 'a-DIFFERENT-signature',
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
        ...buildBooking(seeded, { executedAt: seeded.execution.executedAt }),
        executionId: 'no-such-execution',
      }),
    ).rejects.toThrow(/EXECUTION_NOT_FOUND/);

    await env.executions.updateStatus(seeded.executionId, 'FAILED', 'x');
    await expect(
      env.bookkeeper.applyConfirmedFill(buildBooking(seeded, { executedAt: seeded.execution.executedAt })),
    ).rejects.toThrow(/EXECUTION_ALREADY_FAILED/);
  });
});

describe('MB-00B-R1 booking contract — signed evidence validation (B-02/B-03/B-04)', () => {
  it('a booking WITHOUT a transaction signature is rejected — identity validation is never bypassed', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    await expect(
      env.bookkeeper.applyConfirmedFill(
        buildBooking(seeded, { executedAt: seeded.execution.executedAt, txSignature: null }),
      ),
    ).rejects.toThrow(/BOOKING_SIGNATURE_REQUIRED/);
    await expect(
      env.bookkeeper.applyConfirmedFill(
        buildBooking(seeded, { executedAt: seeded.execution.executedAt, txSignature: '' }),
      ),
    ).rejects.toThrow(/BOOKING_SIGNATURE_REQUIRED/);
    expect(env.positions.findFillByTradeRequestId(seeded.tradeRequestId)).toBeNull();
  });

  it('a wallet delta that violates the signed balance equation is a typed rejection BEFORE mutation', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    // Fabricated: consideration + fee reconstruction instead of the real
    // equation (rent is non-zero here, so consideration+fee is WRONG).
    await expect(
      env.bookkeeper.applyConfirmedFill(
        buildBooking(seeded, {
          executedAt: seeded.execution.executedAt,
          rentLamports: '2039280', // wallet-funded ATA creation
          walletDeltaLamports: '-50005000', // the removed executor fallback value
        }),
      ),
    ).rejects.toThrow(/BOOKING_WALLET_DELTA_CONFLICT/);
    expect(env.positions.findFillByTradeRequestId(seeded.tradeRequestId)).toBeNull();
    expect((await env.positions.getExact(MINT)) ?? null).toBeNull();
  });

  it('a ZERO wallet delta books when the equation verifies (B-02 — sign preserved, no nonzero requirement)', async () => {
    const env = mkEnv();
    await env.book(await env.seed('BUY'), { side: 'BUY', considerationLamports: '50000000', tokenQuantityRaw: '100000000' });
    // Partial SELL (1 unit → floor allocation 0) where the consideration is
    // exactly consumed by fee + rent:
    //   consideration 5000 = fee 2000 + rent(created) 3000 → walletDelta = 0.
    const sell = await env.seed('SELL');
    const result = await env.book(sell, {
      side: 'SELL',
      considerationLamports: '5000',
      feeLamports: '2000',
      rentLamports: '3000',
      tokenQuantityRaw: '1',
    });
    expect(result.alreadyBooked).toBe(false);
    const fill = env.positions.findFillByTradeRequestId(sell.tradeRequestId)!;
    expect(fill.walletDeltaLamports).toBe('0');
    expect(fill.grossRealizedPnlLamports).toBe('5000'); // consideration − allocated(0)
    expect(fill.realizedPnlLamports).toBe('3000'); // gross − 2000 fee
  });

  it('a NEGATIVE wallet delta books when the equation verifies (rent outweighs the SELL proceeds)', async () => {
    const env = mkEnv();
    await env.book(await env.seed('BUY'), { side: 'BUY', considerationLamports: '50000000', tokenQuantityRaw: '100000000' });
    // SELL consideration 10_000_000, fee 2_000, rent(created) 12_000_000:
    // walletDelta = 10_000_000 − 2_000 − 12_000_000 = −2_002_000 (< 0).
    const sell = await env.seed('SELL');
    const result = await env.book(sell, {
      side: 'SELL',
      considerationLamports: '10000000',
      feeLamports: '2000',
      rentLamports: '12000000',
      tokenQuantityRaw: '50000000',
    });
    expect(result.alreadyBooked).toBe(false);
    const fill = env.positions.findFillByTradeRequestId(sell.tradeRequestId)!;
    expect(fill.walletDeltaLamports).toBe('-2002000');
    // gross realized = 10_000_000 − allocated floor(50_000_000 × 50/100) = 25_000_000
    expect(fill.grossRealizedPnlLamports).toBe('-15000000');
    expect(fill.realizedPnlLamports).toBe('-15002000'); // gross − 2000 fee
  });

  it('a SELL with a POSITIVE token delta (or BUY with a NEGATIVE one) is a typed direction conflict (B-04)', async () => {
    const env = mkEnv();
    const buy = await env.seed('BUY');
    await expect(
      env.bookkeeper.applyConfirmedFill(
        buildBooking(buy, { executedAt: buy.execution.executedAt, tokenDeltaRaw: '-100000000' }),
      ),
    ).rejects.toThrow(/BOOKING_TOKEN_DIRECTION_CONFLICT/);
    // Establish the position, then contradict the SELL direction — the SOL
    // side stays perfectly consistent; only the token delta lies.
    await env.book(await env.seed('BUY'), { side: 'BUY', considerationLamports: '50000000', tokenQuantityRaw: '100000000' });
    const sell = await env.seed('SELL');
    await expect(
      env.bookkeeper.applyConfirmedFill(
        buildBooking(sell, {
          executedAt: (await env.executions.getById(sell.executionId))!.executedAt,
          side: 'SELL',
          considerationLamports: '80000000',
          tokenQuantityRaw: '50000000',
          tokenDeltaRaw: '50000000', // positive on a SELL — contradiction
        }),
      ),
    ).rejects.toThrow(/BOOKING_TOKEN_DIRECTION_CONFLICT/);
    expect(env.positions.findFillByTradeRequestId(sell.tradeRequestId)).toBeNull();
  });

  it('contradictory token movement combined with otherwise-valid SOL-side evidence is rejected (B-04)', async () => {
    const env = mkEnv();
    await env.book(await env.seed('BUY'), { side: 'BUY', considerationLamports: '50000000', tokenQuantityRaw: '100000000' });
    const sell = await env.seed('SELL');
    // SOL side perfectly consistent; only the token delta direction lies:
    await expect(
      env.bookkeeper.applyConfirmedFill(
        buildBooking(sell, {
          executedAt: (await env.executions.getById(sell.executionId))!.executedAt,
          side: 'SELL',
          considerationLamports: '80000000',
          tokenQuantityRaw: '50000000',
          tokenDeltaRaw: '50000000', // positive on a SELL — contradiction
        }),
      ),
    ).rejects.toThrow(/BOOKING_TOKEN_DIRECTION_CONFLICT/);
    expect(env.positions.findFillByTradeRequestId(sell.tradeRequestId)).toBeNull();
  });
});

describe('MB-00B booking contract — duplicates and conflicting evidence', () => {
  const baseBooking = (seeded: { proposalId: string; executionId: string; tradeRequestId: string }, executedAt?: number) =>
    buildBooking(seeded, { executedAt: executedAt ?? Date.now() });

  it('identical duplicate booking is an idempotent no-op (byte-identical evidence)', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    await env.bookkeeper.applyConfirmedFill(baseBooking(seeded, seeded.execution.executedAt));
    const posBefore = await env.positions.getExact(MINT);

    const again = await env.bookkeeper.applyConfirmedFill(baseBooking(seeded, seeded.execution.executedAt));
    expect(again.alreadyBooked).toBe(true);
    expect(again.evidence).toBe('CANONICAL');

    const posAfter = await env.positions.getExact(MINT);
    expect(posAfter).toEqual(posBefore); // byte-identical position state
    expect((await env.pnl.getExact(new Date().toISOString().slice(0, 10))).netRealizedLamports).toBe(0n);
  });

  it('a contradictory replay (different amounts) is a typed conflict; the original evidence survives verbatim', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    await env.bookkeeper.applyConfirmedFill(baseBooking(seeded, seeded.execution.executedAt));
    const before = await env.positions.getExact(MINT);

    await expect(
      env.bookkeeper.applyConfirmedFill(
        baseBooking(seeded, seeded.execution.executedAt) && (await Promise.resolve(
          buildBooking(seeded, {
            executedAt: seeded.execution.executedAt,
            considerationLamports: '51000000', // contradictory SOL amount
          }),
        )),
      ),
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
    await env.bookkeeper.applyConfirmedFill(baseBooking(seeded, seeded.execution.executedAt));
    // A second execution row claims the SAME trade request (the legacy
    // duplicate shape) with DIFFERENT amounts — ledger-evidence conflict.
    const second = await env.seed('BUY');
    await env.executions.save({
      ...second.execution,
      tradeRequestId: seeded.tradeRequestId,
      txSignature: `sig2_${second.executionId}`,
    });
    await expect(
      env.bookkeeper.applyConfirmedFill(
        buildBooking(
          { executionId: second.executionId, proposalId: second.proposalId, tradeRequestId: seeded.tradeRequestId },
          {
            executedAt: second.execution.executedAt,
            considerationLamports: '99000000',
            txSignature: `sig2_${second.executionId}`,
          },
        ),
      ),
    ).rejects.toThrow(BookingEvidenceConflictError);
  });
});

// ── MB-00B-R1 (B-03): field-by-field conflict matrix ──────────────────────

describe('MB-00B-R1 — canonical replay field-by-field conflict matrix (in-memory)', () => {
  it.each([
    { field: 'considerationLamports', override: { considerationLamports: '55000000' } },
    { field: 'feeLamports', override: { feeLamports: '999' } },
    { field: 'rentLamports', override: { rentLamports: '12345' } },
    { field: 'walletDeltaLamports', override: { rentLamports: '2039280' } }, // equation-consistent DIFFERENT delta
    { field: 'otherFlowLamports', override: { otherAttributedNetFlowLamports: '777' } },
    { field: 'tokenDeltaRaw', override: { tokenQuantityRaw: '200000000' } },
    { field: 'tokenDecimals', override: { tokenDecimals: 8 } },
  ] as const)('a replay contradicting $field is a typed conflict; nothing is overwritten', async ({ override }) => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    const t = seeded.execution.executedAt;
    await env.bookkeeper.applyConfirmedFill(buildBooking(seeded, { executedAt: t }));
    const before = await env.executions.getById(seeded.executionId);

    await expect(
      env.bookkeeper.applyConfirmedFill(buildBooking(seeded, { executedAt: t, ...override })),
    ).rejects.toThrow(BookingEvidenceConflictError);

    const after = await env.executions.getById(seeded.executionId);
    expect(after).toEqual(before); // original evidence survives VERBATIM
    expect(await env.pnl.getExact(new Date(t).toISOString().slice(0, 10))).toMatchObject({
      grossProceedsLamports: 0n,
      netRealizedLamports: 0n,
    });
  });

  it('an identical replay of EVERY field returns alreadyBooked with no conflict (idempotency)', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    const t = seeded.execution.executedAt;
    await env.bookkeeper.applyConfirmedFill(buildBooking(seeded, { executedAt: t }));
    const again = await env.bookkeeper.applyConfirmedFill(
      buildBooking(seeded, {
        executedAt: t,
        considerationLamports: '50000000',
        feeLamports: '0',
        rentLamports: '0',
        otherAttributedNetFlowLamports: '0',
        tokenQuantityRaw: '100000000',
        tokenDecimals: 6,
      }),
    );
    expect(again.alreadyBooked).toBe(true);
    expect(again.evidence).toBe('CANONICAL');
  });

  it('a replay that cannot derive a field is LESS information — not a contradiction', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    const t = seeded.execution.executedAt;
    await env.bookkeeper.applyConfirmedFill(buildBooking(seeded, { executedAt: t }));
    // A replay with NO signed fields at all (legacy evidence shape):
    await env.executions.markBooked(
      seeded.executionId,
      {
        filledAmountSol: '0.05',
        filledTokenAmount: '100',
        fillSide: 'BUY',
      },
      Date.now(),
    );
    const exec = (await env.executions.getById(seeded.executionId))!;
    expect(exec.fillEvidence!.walletDeltaLamports).toBe('-50000000'); // original kept
  });
});

// ── MB-00B-R1 (B-07/B-08): quarantine + timestamp binding ────────────────

describe('MB-00B-R1 — quarantine and timestamp enforcement (direct bookkeeper invocation)', () => {
  it('a quarantined (booking_state UNKNOWN) execution is refused on DIRECT invocation — typed, nothing mutates', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    // Quarantine exactly the way the MB-00A classification does — direct
    // internal-state write (the store has no public un-quarantine path by
    // design).
    const internalStore = env.executions as unknown as { byId: Map<string, StoredExecution> };
    const row = internalStore.byId.get(seeded.executionId)!;
    internalStore.byId.set(seeded.executionId, { ...row, status: 'CONFIRMED', bookingState: 'UNKNOWN' });

    await expect(
      env.bookkeeper.applyConfirmedFill(buildBooking(seeded, { executedAt: seeded.execution.executedAt })),
    ).rejects.toThrow(/BOOKING_EXECUTION_QUARANTINED/);
    expect(env.positions.findFillByTradeRequestId(seeded.tradeRequestId)).toBeNull();
    expect((await env.positions.getExact(MINT)) ?? null).toBeNull();
  });

  it('a caller cannot shift the accounting day — executedAt must equal the persisted execution time (B-08)', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    const persisted = seeded.execution.executedAt;
    await expect(
      env.bookkeeper.applyConfirmedFill(
        buildBooking(seeded, { executedAt: persisted + 86_400_000 }), // +1 day
      ),
    ).rejects.toThrow(/BOOKING_TIMESTAMP_CONFLICT/);
    expect(env.positions.findFillByTradeRequestId(seeded.tradeRequestId)).toBeNull();
    // The PnL day was NOT shifted: nothing was booked anywhere.
    const tomorrow = new Date(persisted + 86_400_000).toISOString().slice(0, 10);
    expect((await env.pnl.getExact(tomorrow)).grossProceedsLamports).toBe(0n);
  });

  it('a provider claiming a DIFFERENT chain-verified time than the recorded one is a typed conflict (B-08)', async () => {
    const env = mkEnv();
    const seeded = await env.seed('BUY');
    const t = seeded.execution.executedAt;
    await env.bookkeeper.applyConfirmedFill(
      buildBooking(seeded, { executedAt: t, verifiedExecutedAtMs: t - 1000 }),
    );
    await expect(
      env.bookkeeper.applyConfirmedFill(
        buildBooking(seeded, { executedAt: t, verifiedExecutedAtMs: t - 999 }),
      ),
    ).rejects.toThrow(/BOOKING_TIMESTAMP_CONFLICT/);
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
    const b = await env.seed('BUY');
    await env.bookkeeper.applyConfirmedFill(
      buildBooking(b, {
        executedAt: b.execution.executedAt,
        considerationLamports: '3000000000', // 3 SOL
        feeLamports: '5000',
        tokenQuantityRaw: raw,
        tokenDecimals: d,
      }),
    );
    let pos = await env.positions.getExact(MINT);
    expect(pos!.quantityRaw).toBe(raw);
    expect(pos!.tokenDecimals).toBe(d);
    expect(pos!.totalCostBasisLamports).toBe('3000005000'); // consideration + fee

    const s = await env.seed('SELL');
    await env.bookkeeper.applyConfirmedFill(
      buildBooking(s, {
        executedAt: s.execution.executedAt,
        side: 'SELL',
        considerationLamports: '4000000000', // 4 SOL gross
        feeLamports: '5000',
        tokenQuantityRaw: raw, // full close
        tokenDecimals: d,
      }),
    );
    pos = await env.positions.getExact(MINT);
    expect(pos!.quantityRaw).toBe('0');
    expect(pos!.totalCostBasisLamports).toBe('0');
    const fill = env.positions.findFillByTradeRequestId(s.tradeRequestId)!;
    // Full close → the ENTIRE basis (3_000_005_000) is allocated.
    expect(fill.allocatedCostBasisLamports).toBe('3000005000');
    expect(fill.netProceedsLamports).toBe('3999995000'); // 4 SOL − 5000 fee
    // MB-00B-R1 (B-01): gross = 4_000_000_000 − 3_000_005_000; net = gross − fee.
    expect(fill.grossRealizedPnlLamports).toBe('999995000');
    expect(fill.realizedPnlLamports).toBe('999990000');
  });

  it('books quantities far beyond MAX_SAFE_INTEGER without precision loss', async () => {
    const env = mkEnv();
    // 10^18 base units (a u64-scale supply) + a few units — a float64 would
    // corrupt 1000000000000000003.
    const raw = '1000000000000000003';
    const b = await env.seed('BUY');
    await env.bookkeeper.applyConfirmedFill(
      buildBooking(b, {
        executedAt: b.execution.executedAt,
        considerationLamports: '2000000000',
        tokenQuantityRaw: raw,
        tokenDecimals: 9,
      }),
    );
    const pos = await env.positions.getExact(MINT);
    expect(pos!.quantityRaw).toBe('1000000000000000003'); // exact, no rounding

    // Sell exactly 3 units → allocation floor(2_000_000_000 × 3 / 1000000000000000003) = 0
    // (dust residual stays in the position — the rounding policy working at
    // extreme magnitudes).
    const s = await env.seed('SELL');
    await env.bookkeeper.applyConfirmedFill(
      buildBooking(s, {
        executedAt: s.execution.executedAt,
        side: 'SELL',
        considerationLamports: '3000000',
        tokenQuantityRaw: '3',
        tokenDecimals: 9,
      }),
    );
    const after = await env.positions.getExact(MINT);
    expect(after!.quantityRaw).toBe('1000000000000000000');
    expect(after!.totalCostBasisLamports).toBe('2000000000'); // allocation floor → 0
    const fill = env.positions.findFillByTradeRequestId(s.tradeRequestId)!;
    expect(fill.allocatedCostBasisLamports).toBe('0');
    expect(fill.grossRealizedPnlLamports).toBe('3000000');
    expect(fill.realizedPnlLamports).toBe('3000000');
  });
});
