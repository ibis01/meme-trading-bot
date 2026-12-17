import { randomUUID } from 'crypto';
import {
  InMemoryFillBookkeeper,
  FillBookingInput,
  expectedWalletDeltaLamports,
} from '../../src/execution/fillBookkeeper';
import { InMemoryExecutionStore, StoredExecution } from '../../src/state/executions';
import { InMemoryProposalStore, StoredProposal } from '../../src/state/proposals';
import { InMemoryPositionLedger } from '../../src/state/positions/inMemoryLedger';
import { InMemoryPnlStore } from '../../src/state/dailyPnl';

/**
 * MB-00B-R2 — booking identity closure:
 *
 *   B-03-R — the ledger convergence branch validates EVERY authoritative
 *            ledger field (including token_mint, accounting_date and
 *            executed_at, which the previous revision retrieved without
 *            comparing) and distinguishes incomplete historical evidence
 *            from complete canonical evidence.
 *   MB-00B-R3 (finding 8) — signature and execution-identity consistency:
 *            the ledger fill's signature and execution reference are part
 *            of the authoritative evidence a convergence replay must agree
 *            with; a second execution row claiming the same trade request
 *            with a DIFFERENT signature is a typed conflict.
 *   B-15   — network confirmation (proposal CONFIRMED) is distinct from
 *            financial completion (EXECUTED): the bookkeeper applies
 *            EXECUTED atomically with the financial mutation, and a
 *            non-bookable proposal refuses before any mutation.
 */

const MINT = 'FIELD-MINT';
const MINT_OTHER = 'OTHER-MINT';
const DECIMALS = 6;

const mkProposal = (id: string, tradeRequestId: string, side: 'BUY' | 'SELL', status: StoredProposal['status'] = 'APPROVED'): StoredProposal => ({
  id,
  tradeRequestId,
  signalId: null as unknown as string,
  status,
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
    proposalStatus: StoredProposal['status'] = 'APPROVED',
  ): Promise<{ proposalId: string; executionId: string; tradeRequestId: string }> => {
    const proposalId = randomUUID();
    const tradeRequestId = `tr:${proposalId}`;
    await proposals.save(mkProposal(proposalId, tradeRequestId, side, proposalStatus));
    const executionId = randomUUID();
    await executions.save(mkExecution(executionId, proposalId, tradeRequestId, executedAt));
    return { proposalId, executionId, tradeRequestId };
  };
  /** A second UNBOOKED execution row bound to the same proposal + request
   *  (exercises the LEDGER convergence branch — the first execution is
   *  canonically booked and its replay is a no-op at the CANONICAL gate). */
  const seedExecutionFor = async (
    original: { proposalId: string; tradeRequestId: string },
    executedAt: number = T0,
  ): Promise<{ proposalId: string; executionId: string; tradeRequestId: string }> => {
    const executionId = randomUUID();
    await executions.save(mkExecution(executionId, original.proposalId, original.tradeRequestId, executedAt));
    return { proposalId: original.proposalId, executionId, tradeRequestId: original.tradeRequestId };
  };
  const book = async (
    seeded: { proposalId: string; executionId: string; tradeRequestId: string },
    o: {
      side: 'BUY' | 'SELL';
      considerationLamports: string;
      feeLamports?: string;
      rentLamports?: string;
      otherFlowLamports?: string;
      tokenQuantityRaw: string;
      executedAt: number;
      tokenMint?: string;
      tokenDecimals?: number;
    },
  ): Promise<ReturnType<InMemoryFillBookkeeper['applyConfirmedFill']>> => {
    const fee = o.feeLamports ?? '0';
    const rent = o.rentLamports ?? '0';
    const other = o.otherFlowLamports ?? '0';
    const walletDelta = expectedWalletDeltaLamports(
      o.side,
      o.considerationLamports,
      fee,
      rent,
      other,
    ).toString();
    const input: FillBookingInput = {
      executionId: seeded.executionId,
      proposalId: seeded.proposalId,
      tradeRequestId: seeded.tradeRequestId,
      tokenMint: o.tokenMint ?? MINT,
      side: o.side,
      considerationLamports: o.considerationLamports,
      feeLamports: fee,
      rentLamports: rent,
      walletDeltaLamports: walletDelta,
      otherAttributedNetFlowLamports: other,
      tokenQuantityRaw: o.tokenQuantityRaw,
      tokenDeltaRaw: (o.side === 'BUY' ? BigInt(o.tokenQuantityRaw) : -BigInt(o.tokenQuantityRaw)).toString(),
      tokenDecimals: o.tokenDecimals ?? DECIMALS,
      txSignature: `sig_${seeded.executionId}`,
      executedAt: o.executedAt,
    };
    return bookkeeper.applyConfirmedFill(input);
  };
  return { positions, pnl, executions, proposals, bookkeeper, seed, seedExecutionFor, book };
}

const T0 = Date.UTC(2026, 11, 15, 12, 0, 0);

// ── B-03-R: every authoritative ledger field is compared ─────────────

describe('B-03-R — the ledger convergence branch validates EVERY authoritative field', () => {
  it('an identical LEDGER replay (B-15 crash-window pre-state: fill written, booking stamp lost) converges idempotently', async () => {
    const env = mkEnv();
    const s = await env.seed('BUY', T0);
    // The production-faithful LEDGER convergence shape (MB-00B-R3 finding 8):
    // the position_fills row EXISTS for this trade request, written by the
    // canonical path with THIS execution row's own signature, while the
    // execution row itself is unbooked (the B-15 crash window: fill
    // inserted, booking stamp lost). A convergence replay of the SAME
    // execution identity (same signature) hits the LEDGER branch with
    // byte-identical evidence.
    env.positions['fills'].push({
      id: 'crash-window-fill',
      positionId: 'p',
      tradeRequestId: s.tradeRequestId,
      side: 'BUY',
      quantity: 100,
      priceSol: 0.5,
      totalSol: 50,
      signature: `sig_${s.executionId}`,
      executedAt: T0,
      bookingProvenance: 'CANONICAL',
      tokenMint: MINT,
      quantityRaw: '100000000',
      considerationLamports: '50000000',
      feeLamports: '5000',
      rentLamports: '0',
      walletDeltaLamports: '-50005000',
      otherFlowLamports: '0',
      tokenDeltaRaw: '100000000',
      tokenDecimals: DECIMALS,
      executionId: s.executionId,
      accountingDate: '2026-12-15',
    } as never);
    const r = await env.book(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: T0 });
    expect(r.alreadyBooked).toBe(true);
    expect(r.evidence).toBe('LEDGER');
  });

  it('a ledger fill recorded under a DIFFERENT tokenMint is a typed conflict on replay', async () => {
    const env = mkEnv();
    const s = await env.seed('BUY', T0);
    await env.book(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: T0 });
    // Tamper: the ledger row now claims a different mint than the input
    // (previously retrieved but never compared — a corrupt row slipped
    // through as alreadyBooked). The tamper hits the underlying store row.
    (env.positions as unknown as { fills: Array<Record<string, unknown>> }).fills[0].tokenMint = MINT_OTHER;
    const s2 = await env.seedExecutionFor(s);
    await expect(
      env.book(s2, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: T0 }),
    ).rejects.toThrow(/tokenMint/);
  });

  it('a replay claiming a DIFFERENT accounting date (shifted execution time) is a typed conflict', async () => {
    const env = mkEnv();
    const b = await env.seed('BUY', T0);
    await env.book(b, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: T0 });
    const s = await env.seed('SELL', T0);
    await env.book(s, { side: 'SELL', considerationLamports: '42000000', feeLamports: '5000', tokenQuantityRaw: '60000000', executedAt: T0 });
    // Same trade_request_id, different executed_at → different accounting
    // date: previously retrieved but never compared, now a typed refusal.
    // (The replay's execution row carries the shifted time so the B-08
    // persisted-time binding passes and the LEDGER branch performs the
    // accounting-date comparison.)
    const s2 = await env.seedExecutionFor(s, T0 + 86_400_000);
    await expect(
      env.book(s2, { side: 'SELL', considerationLamports: '42000000', feeLamports: '5000', tokenQuantityRaw: '60000000', executedAt: T0 + 86_400_000 }),
    ).rejects.toThrow(/accountingDate/);
  });

  it('a replay with a DIFFERENT executedAt inside the same accounting date is a typed conflict', async () => {
    const env = mkEnv();
    const b = await env.seed('BUY', T0);
    await env.book(b, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: T0 });
    const s = await env.seed('SELL', T0);
    await env.book(s, { side: 'SELL', considerationLamports: '42000000', feeLamports: '5000', tokenQuantityRaw: '60000000', executedAt: T0 });
    const s2 = await env.seedExecutionFor(s);
    await expect(
      env.book(s2, { side: 'SELL', considerationLamports: '42000000', feeLamports: '5000', tokenQuantityRaw: '60000000', executedAt: T0 + 60_000 }),
    ).rejects.toThrow(/executedAt/);
  });

  it('a canonical fill row missing authoritative fields is CORRUPT evidence — never a weaker historical record', async () => {
    const env = mkEnv();
    const b = await env.seed('BUY', T0);
    await env.book(b, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: T0 });
    const s = await env.seed('SELL', T0);
    await env.book(s, { side: 'SELL', considerationLamports: '42000000', feeLamports: '5000', tokenQuantityRaw: '60000000', executedAt: T0 });
    // Tamper: strip canonical evidence from the CANONICAL SELL fill (the
    // UNDERLYING store row — findFillByTradeRequestId returns a clone). A
    // partial/corrupt row that the nullable both-present policy would
    // previously have waved through.
    (env.positions as unknown as { fills: Array<Record<string, unknown>> }).fills[1].walletDeltaLamports = undefined;
    (env.positions as unknown as { fills: Array<Record<string, unknown>> }).fills[1].tokenDeltaRaw = undefined;
    const s2 = await env.seedExecutionFor(s);
    await expect(
      env.book(s2, { side: 'SELL', considerationLamports: '42000000', feeLamports: '5000', tokenQuantityRaw: '60000000', executedAt: T0 }),
    ).rejects.toThrow(/canonicalCompleteness/);
  });

  it('a ledger fill whose signature differs from the replay claim is a typed conflict (finding 8)', async () => {
    const env = mkEnv();
    const s = await env.seed('BUY', T0);
    await env.book(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: T0 });
    // A SECOND execution row claiming the same trade request with a
    // DIFFERENT on-chain signature is a conflicting claim — two different
    // transactions cannot be the same fill (MB-00B-R3 finding 8).
    const s2 = await env.seedExecutionFor(s);
    await expect(
      env.book(s2, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: T0 }),
    ).rejects.toThrow(/txSignature/);
  });

  it('a LEGACY fill row (nullable historical evidence, same signature) still converges under the both-present policy', async () => {
    const env = mkEnv();
    const s = await env.seed('BUY', T0);
    // Simulate a LEGACY ledger row: booked outside the canonical contract,
    // exact columns absent, provenance LEGACY — carrying the SAME on-chain
    // signature as the execution row (the same landed transaction; a
    // different signature would be a conflicting claim, finding 8).
    env.positions['fills'].push({
      id: 'legacy',
      positionId: 'p',
      tradeRequestId: s.tradeRequestId,
      side: 'BUY',
      quantity: 100,
      priceSol: 0.5,
      totalSol: 50,
      signature: `sig_${s.executionId}`,
      executedAt: T0,
      bookingProvenance: 'LEGACY',
    } as never);
    const r = await env.book(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: T0 });
    expect(r.alreadyBooked).toBe(true);
    expect(r.evidence).toBe('LEDGER');
  });

  it('UTC midnight: SELLs submitted before midnight book into the submission date absent verified chain time', async () => {
    const env = mkEnv();
    // Executed (submitted) 1 ms before UTC midnight; no verified chain time
    // exists — the accounting-date uncertainty stays explicit (B-08-R) and
    // the PnL lands on the submission date.
    const submitted = Date.UTC(2026, 11, 15, 23, 59, 59, 999);
    const b = await env.seed('BUY', submitted);
    await env.book(b, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: submitted });
    const s = await env.seed('SELL', submitted);
    await env.book(s, { side: 'SELL', considerationLamports: '42000000', feeLamports: '5000', tokenQuantityRaw: '60000000', executedAt: submitted });
    const s2 = await env.seed('SELL', submitted);
    await env.book(s2, { side: 'SELL', considerationLamports: '1000000', feeLamports: '0', tokenQuantityRaw: '10000000', executedAt: submitted });
    const d15 = await env.pnl.getExact('2026-12-15');
    const d16 = await env.pnl.getExact('2026-12-16');
    expect(d15.provenance).toBe('RECORDED');
    expect(d15.grossProceedsLamports).toBe(43_000_000n);
    expect(d16.provenance).toBe('NO_RECORD'); // nothing belongs to the 16th
  });
});

// ── B-15: proposal CONFIRMED vs EXECUTED ─────────────────────────────

describe('B-15 — financial completion is atomic with the booking', () => {
  it('a successful booking promotes the proposal to EXECUTED (atomically with the mutation)', async () => {
    const env = mkEnv();
    const s = await env.seed('BUY', T0);
    await env.book(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: T0 });
    const p = await env.proposals.getById(s.proposalId);
    expect(p!.status).toBe('EXECUTED');
    const pos = await env.positions.getExact(MINT);
    expect(pos!.quantityRaw).toBe('100000000'); // the mutation happened
  });

  it('a proposal already CONFIRMED (network state) is bookable and promotes to EXECUTED', async () => {
    const env = mkEnv();
    const s = await env.seed('BUY', T0, 'CONFIRMED');
    await env.book(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: T0 });
    const p = await env.proposals.getById(s.proposalId);
    expect(p!.status).toBe('EXECUTED');
  });

  it('a non-bookable proposal (FAILED) refuses BEFORE any mutation', async () => {
    const env = mkEnv();
    const s = await env.seed('BUY', T0, 'FAILED');
    await expect(
      env.book(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: T0 }),
    ).rejects.toThrow(/BOOKING_INVALID_PROPOSAL_STATE\(status=FAILED\)/);
    const pos = await env.positions.getExact(MINT);
    expect(pos).toBeNull(); // nothing mutated
  });

  it('a replay of an already-booked fill converges even though the proposal is EXECUTED', async () => {
    const env = mkEnv();
    const s = await env.seed('BUY', T0);
    await env.book(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: T0 });
    const p = await env.proposals.getById(s.proposalId);
    expect(p!.status).toBe('EXECUTED');
    const r = await env.book(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: T0 });
    expect(r.alreadyBooked).toBe(true);
    const pos = await env.positions.getExact(MINT);
    expect(pos!.quantityRaw).toBe('100000000'); // never double-counted
  });
});
