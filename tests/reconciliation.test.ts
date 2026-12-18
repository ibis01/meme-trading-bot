import { RpcReconciler } from '../src/execution/rpcReconciler';
import {
  ReconciliationRunner,
  ReconciliationRunnerOptions,
  isReconciliationBookingAuthorized,
} from '../src/execution/reconciliationRunner';
import { NullReconciler, Reconciler, ReconciliationResult } from '../src/execution/reconciliation';
import { InMemoryFillBookkeeper } from '../src/execution/fillBookkeeper';
import { inMemoryLegacyLedgerWitness } from '../src/state/legacyWitness';
import {
  InMemoryExecutionStore,
  StoredExecution,
} from '../src/state/executions';
import { InMemoryProposalStore, StoredProposal } from '../src/state/proposals';
import { InMemoryPositionLedger } from '../src/state/positions/inMemoryLedger';
import { InMemoryPnlStore } from '../src/state/dailyPnl';
import { SolanaRpcClient } from '../src/data/solanaRpc';

const mkFetch = (payload: unknown, ok = true): typeof fetch =>
  (async () => ({ ok, status: ok ? 200 : 500, json: async () => payload }) as Response) as unknown as typeof fetch;

const mkExec = (o: Partial<StoredExecution> = {}): StoredExecution => ({
  id: 'e1',
  proposalId: 'p1',
  tradeRequestId: 'sig:1',
  txSignature: 'sig_xyz',
  status: 'SUBMITTED',
  executedAt: Date.now(),
  ...o,
});

const mkProp = (): StoredProposal => ({
  id: 'p1',
  tradeRequestId: 'sig:1',
  signalId: 's1',
  status: 'SUBMITTED',
  createdAt: Date.now(),
  decision: { allowed: true },
  proposal: {
    tokenMint: 'mint', side: 'BUY', amountSol: 0.05,
    expectedSlippageBps: 100, expectedPriceImpactBps: 100,
    quoteFetchedAt: Date.now(),
    security: {
      tokenMint: 'mint', mintAuthorityDisabled: true, freezeAuthorityDisabled: true,
      top10HolderPercent: 20, devWalletPercent: 2, liquidityUsd: 100_000,
      sellabilityConfirmed: true, fetchedAt: Date.now(), source: 'mock',
    },
  },
});

/** Stub reconciler: canned results, no chain I/O (Rule 32: pure at the seam). */
class StubReconciler implements Reconciler {
  readonly name = 'stub';
  constructor(private readonly result: ReconciliationResult) {}
  async reconcile(): Promise<ReconciliationResult> {
    return this.result;
  }
}

/**
 * MB-00B exact BUY fill: 0.05 SOL trade consideration for 100 tokens
 * (6 decimals → 100000000 base units), zero fee/rent.
 */
const CONFIRMED_BUY = {
  considerationLamports: '50000000',
  feeLamports: '0',
  rentLamports: '0',
  // MB-00B-R1 (B-02): authoritative SIGNED wallet-delta evidence
  // (BUY: the wallet pays the consideration; equation: −C − fee − rent + other).
  walletDeltaLamports: '-50000000',
  otherAttributedNetFlowLamports: '0',
  tokenQuantityRaw: '100000000',
  // MB-00B-R1 (B-04): SIGNED token delta — a BUY receives tokens.
  tokenDeltaRaw: '100000000',
  tokenDecimals: 6,
};

const confirmedBuy = (): ReconciliationResult => ({
  status: 'CONFIRMED',
  filledAmountSol: 0.05,
  filledTokenAmount: 100,
  filledTokenAmountRaw: '100000000',
  ...CONFIRMED_BUY,
});

/** A DIFFERENT fill claiming the same execution (contradiction fixture). */
const confirmedBuyConflicting = (): ReconciliationResult => ({
  status: 'CONFIRMED',
  filledAmountSol: 0.42,
  filledTokenAmount: 777,
  filledTokenAmountRaw: '777000000',
  considerationLamports: '42000000',
  feeLamports: '0',
  rentLamports: '0',
  walletDeltaLamports: '-42000000',
  otherAttributedNetFlowLamports: '0',
  tokenQuantityRaw: '777000000',
  tokenDeltaRaw: '777000000',
  tokenDecimals: 6,
});

/**
 * Fixture runner factory. Default = explicitly AUTHORIZED booking (MB-00A
 * acceptance A-03 allows tests to enable isolated fixture execution; jest
 * runs with NODE_ENV=test). The default-refusal behavior has its own tests
 * below — they construct the runner with NO options, exactly as production
 * would.
 */
const mkRunner = (
  executions: InMemoryExecutionStore,
  proposals: InMemoryProposalStore,
  reconciler: Reconciler,
  options: ReconciliationRunnerOptions = { bookingAuthorized: true },
) =>
  new ReconciliationRunner(
    executions,
    proposals,
    reconciler,
    // MB-00B: the bookkeeper validates identity against the SAME persisted
    // execution/proposal rows the runner scans.
    new InMemoryFillBookkeeper(
      new InMemoryPositionLedger(),
      new InMemoryPnlStore(),
      executions,
      proposals,
    ),
    options,
  );

describe('RpcReconciler (P1-7)', () => {
  it('returns STILL_UNKNOWN for missing signature', async () => {
    const r = new RpcReconciler(new SolanaRpcClient('http://x', mkFetch({})));
    const out = await r.reconcile(mkExec({ txSignature: null }), null);
    expect(out.status).toBe('STILL_UNKNOWN');
  });

  it('returns STILL_UNKNOWN when RPC says null', async () => {
    const r = new RpcReconciler(new SolanaRpcClient('http://x', mkFetch({ jsonrpc: '2.0', id: 1, result: null })));
    const out = await r.reconcile(mkExec(), null);
    expect(out.status).toBe('STILL_UNKNOWN');
  });

  it('returns STILL_UNKNOWN (never bare CONFIRMED) without trade context', async () => {
    const r = new RpcReconciler(new SolanaRpcClient('http://x', mkFetch({
      jsonrpc: '2.0', id: 1, result: { meta: { err: null } },
    })));
    const out = await r.reconcile(mkExec(), null);
    expect(out.status).toBe('STILL_UNKNOWN');
    expect(out.error).toBe('RECONCILE_NO_CONTEXT');
  });

  it('returns FAILED when meta.err is set', async () => {
    const r = new RpcReconciler(new SolanaRpcClient('http://x', mkFetch({
      jsonrpc: '2.0', id: 1, result: { meta: { err: { InstructionError: [0, 'X'] } } },
    })));
    const out = await r.reconcile(mkExec(), null);
    expect(out.status).toBe('FAILED');
  });
});

describe('ReconciliationRunner (Gate 1a / MB-00A)', () => {
  it('resolves a confirmed execution, books via the canonical bookkeeper, records fill evidence', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    await executions.save(mkExec());
    await proposals.save(mkProp());

    const runner = mkRunner(executions, proposals, new StubReconciler(confirmedBuy()));
    const r = await runner.runOnce();

    expect(r.scanned).toBe(1);
    expect(r.resolved).toBe(1);
    expect(r.booked).toBe(1);
    expect(r.bookingFailures).toBe(0);
    const exec = (await executions.getByRequestId('sig:1'))!;
    expect(exec.status).toBe('CONFIRMED');
    // MB-00A: fill evidence persisted with the execution row.
    expect(exec.bookedAt).not.toBeNull();
    expect(exec.bookingState).toBe('BOOKED');
    // MB-00B: the recorded evidence is EXACT — derived from the integer
    // lamports / base units, never from floats. MB-00B-R1 (B-03): the
    // COMPLETE immutable evidence (signed wallet delta, signed token delta,
    // consideration, rent, attributed other flows).
    expect(exec.fillEvidence).toEqual({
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
    });
    expect((await proposals.listRecent(1))[0].status).toBe('EXECUTED');
    // Booked rows leave every queue.
    expect(await executions.listPendingBookings(10)).toHaveLength(0);
    expect(await executions.listUnresolved(10)).toHaveLength(0);
  });

  it('re-runs are idempotent — a booked execution is never booked twice', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    await executions.save(mkExec());
    await proposals.save(mkProp());
    const runner = mkRunner(executions, proposals, new StubReconciler(confirmedBuy()));

    const first = await runner.runOnce();
    expect(first.booked).toBe(1);
    const second = await runner.runOnce();
    expect(second.scanned).toBe(0);
    expect(second.booked).toBe(0);
    const exec = (await executions.getByRequestId('sig:1'))!;
    expect(exec.bookingState).toBe('BOOKED');
  });

  it('leaves still-unknown executions untouched', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    await executions.save(mkExec());
    await proposals.save(mkProp());

    const runner = mkRunner(executions, proposals, new NullReconciler());
    const r = await runner.runOnce();
    expect(r.stillUnknown).toBe(1);
    expect((await executions.getByRequestId('sig:1'))!.status).toBe('SUBMITTED');
  });

  it('marks on-chain FAILED outcomes and never books them', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    await executions.save(mkExec());
    await proposals.save(mkProp());

    const runner = mkRunner(executions, proposals, new StubReconciler({ status: 'FAILED', error: 'ONCHAIN_FAILED' }));
    const r = await runner.runOnce();
    expect(r.resolved).toBe(1);
    expect(r.booked).toBe(0);
    expect((await executions.getByRequestId('sig:1'))!.status).toBe('FAILED');
    expect((await proposals.listRecent(1))[0].status).toBe('FAILED');
  });

  it('refuses to book CONFIRMED outcomes without derivable fills (no fabricated evidence)', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    await executions.save(mkExec());
    await proposals.save(mkProp());

    // Gate 1a contract breach simulation: a reconciler claiming CONFIRMED
    // with no fill amounts. The runner must NOT book, must NOT mark CONFIRMED
    // without evidence, and must keep the row unresolved.
    const runner = mkRunner(executions, proposals, new StubReconciler({ status: 'CONFIRMED' }));
    const r = await runner.runOnce();
    expect(r.booked).toBe(0);
    expect(r.stillUnknown).toBe(1);
    const exec = (await executions.getByRequestId('sig:1'))!;
    expect(exec.status).toBe('UNKNOWN');
    expect(exec.error).toBe('FILL_AMOUNTS_UNAVAILABLE');
    expect(exec.bookedAt ?? null).toBeNull();
    expect(exec.fillEvidence ?? null).toBeNull();
    expect((await proposals.listRecent(1))[0].status).toBe('SUBMITTED');
  });

  it('re-books CONFIRMED-but-unbooked rows from the repair queue', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    // CONFIRMED, never booked, not classified — exactly what
    // listPendingBookings() surfaces as the persistent repair queue.
    await executions.save(mkExec({ status: 'CONFIRMED' }));
    await proposals.save(mkProp());

    const runner = mkRunner(executions, proposals, new StubReconciler(confirmedBuy()));
    const r = await runner.runOnce();
    expect(r.scanned).toBe(1);
    expect(r.booked).toBe(1);
    const exec = (await executions.getByRequestId('sig:1'))!;
    expect(exec.bookingState).toBe('BOOKED');
    expect(exec.fillEvidence!.fillSide).toBe('BUY');
  });

  it('already-booked rows leave the repair queue — never booked twice (MB-00B atomic booking)', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    await executions.save(mkExec({ status: 'CONFIRMED' }));
    await proposals.save(mkProp());

    const bookkeeper = new InMemoryFillBookkeeper(
      new InMemoryPositionLedger(), new InMemoryPnlStore(), executions, proposals,
    );
    // MB-00B-R1 (B-08): the booking timestamp must equal the persisted
    // execution row's submission time.
    const savedExec = (await executions.getByRequestId('sig:1'))!;
    await bookkeeper.applyConfirmedFill({
      executionId: 'e1', proposalId: 'p1', tradeRequestId: 'sig:1',
      tokenMint: 'mint', side: 'BUY' as const,
      ...CONFIRMED_BUY,
      txSignature: 'sig_xyz', executedAt: savedExec.executedAt,
    });
    // MB-00B: booking and evidence stamping happen together — the row left
    // the repair queue the moment the fill was booked.
    expect(await executions.listPendingBookings(10)).toHaveLength(0);
    expect((await executions.getByRequestId('sig:1'))!.bookingState).toBe('BOOKED');

    const runner = new ReconciliationRunner(
      executions, proposals,
      new StubReconciler(confirmedBuy()),
      bookkeeper,
      { bookingAuthorized: true },
    );
    const r = await runner.runOnce();
    expect(r.scanned).toBe(0); // nothing left to scan — nothing double-counted
    expect(r.booked).toBe(0);
    expect(r.bookingUnauthorized).toBe(0);
  });

  it('recovers a pre-existing CANONICAL ledger fill into the canonical booking stamp — never a second fill', async () => {
    // MB-00B-R4 (R4-03): the pre-existing fill here is the CANONICAL
    // bookkeeper's own evidence (openExact stamps CANONICAL provenance) with
    // an incomplete execution stamp — the CANONICAL LEDGER RECOVERY. The
    // fill is NEVER mis-classified BOOKED_LEGACY; the canonical stamp
    // converges and nothing is double-applied (the original objective:
    // converge a pre-existing ledger fill without a second fill).
    const localExecutions = new InMemoryExecutionStore();
    const localProposals = new InMemoryProposalStore();
    // MB-00B-R2 (B-03-R/B-08-R): the ledger fill and the execution row are
    // the SAME event — the fixture derives both timestamps from ONE value
    // (the execution row's authoritative submission time), exactly what a
    // production booking written from the execution row carries. Two
    // independent Date.now() calls would make the CANONICAL-fill executedAt
    // comparison flaky at millisecond boundaries.
    const executedAt = Date.now();
    await localExecutions.save(mkExec({ status: 'CONFIRMED', executedAt }));
    await localProposals.save(mkProp());

    const positions = new InMemoryPositionLedger();
    const pnl = new InMemoryPnlStore();
    await positions.openExact({
      tokenMint: 'mint', tradeRequestId: 'sig:1',
      quantityRaw: CONFIRMED_BUY.tokenQuantityRaw,
      considerationLamports: CONFIRMED_BUY.considerationLamports,
      feeLamports: CONFIRMED_BUY.feeLamports,
      rentLamports: CONFIRMED_BUY.rentLamports,
      walletDeltaLamports: CONFIRMED_BUY.walletDeltaLamports,
      otherAttributedNetFlowLamports: CONFIRMED_BUY.otherAttributedNetFlowLamports,
      tokenDeltaRaw: CONFIRMED_BUY.tokenDeltaRaw,
      tokenDecimals: CONFIRMED_BUY.tokenDecimals,
      signature: 'sig_xyz', executedAt,
    });

    const runner = new ReconciliationRunner(
      localExecutions, localProposals,
      new StubReconciler(confirmedBuy()),
      new InMemoryFillBookkeeper(positions, pnl, localExecutions, localProposals),
      { bookingAuthorized: true },
    );
    const r = await runner.runOnce();
    expect(r.resolved).toBe(1);
    expect(r.booked).toBe(0); // converged, not re-booked
    expect(r.bookingUnauthorized).toBe(0);
    const exec = (await localExecutions.getByRequestId('sig:1'))!;
    // The CANONICAL recovery converges the canonical booking stamp — with
    // its booking timestamp and evidence, never a legacy classification.
    expect(exec.bookingState).toBe('BOOKED');
    expect(exec.bookedAt ?? null).not.toBeNull();
    expect(exec.fillEvidence ?? null).not.toBeNull();
    // Exactly ONE ledger fill — nothing double-applied.
    expect(positions.findFillByTradeRequestId('sig:1')).toBeDefined();
    expect((await pnl.getExact(new Date(executedAt).toISOString().slice(0, 10))).provenance).toBe('NO_RECORD');
  });

  it('converges a pre-existing LEGACY fill as BOOKED_LEGACY — never a second fill', async () => {
    // MB-00B-R4 (R4-03): the LEGACY-provenance variant — the historical
    // legacy confirm path's row shape (LEGACY provenance, unclassified
    // execution). The runner converges through markLegacyBooked; the
    // identity-aware legacy-ledger witness (R4-06 wiring — derived from the
    // SAME position ledger + proposal store) verifies the authorization.
    // The classification records NO fabricated booking timestamp or
    // financial evidence.
    const localProposals = new InMemoryProposalStore();
    const positions = new InMemoryPositionLedger();
    const pnl = new InMemoryPnlStore();
    const localExecutions = new InMemoryExecutionStore(
      inMemoryLegacyLedgerWitness(positions, localProposals),
    );
    const executedAt = Date.now();
    await localExecutions.save(mkExec({ status: 'CONFIRMED', executedAt }));
    await localProposals.save(mkProp());

    // The legacy confirm path's open: quantities/prices only, LEGACY
    // provenance (the in-memory recordFill shape).
    await positions.open({
      tokenMint: 'mint',
      tradeRequestId: 'sig:1',
      quantity: 100,
      priceSol: 0.0005,
      signature: 'sig_xyz',
    });

    const runner = new ReconciliationRunner(
      localExecutions, localProposals,
      new StubReconciler(confirmedBuy()),
      new InMemoryFillBookkeeper(positions, pnl, localExecutions, localProposals),
      { bookingAuthorized: true },
    );
    const r = await runner.runOnce();
    expect(r.resolved).toBe(1);
    expect(r.booked).toBe(0); // converged, not re-booked
    expect(r.bookingUnauthorized).toBe(0);
    const exec = (await localExecutions.getByRequestId('sig:1'))!;
    // LEDGER (legacy) convergence records the classification WITHOUT
    // fabricating a booking timestamp or any financial evidence.
    expect(exec.bookingState).toBe('BOOKED_LEGACY');
    expect(exec.bookedAt ?? null).toBeNull();
    expect(exec.fillEvidence ?? null).toBeNull();
    // Exactly ONE ledger fill — nothing double-applied.
    expect(positions.findFillByTradeRequestId('sig:1')).toBeDefined();
  });

  it('counts booking failures and keeps rows in the repair queue (Rule 23)', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    await executions.save(mkExec({ status: 'CONFIRMED' }));
    await proposals.save(mkProp());

    // SELL booking with no open position → BOOKING_SELL_NO_POSITION.
    const sellProp = {
      ...mkProp(),
      proposal: { ...mkProp().proposal, side: 'SELL' as const, amountSol: undefined, sellPercentBps: 10_000 },
    };
    await proposals.save(sellProp);
    const runner = mkRunner(executions, proposals, new StubReconciler(confirmedBuy()));
    const r = await runner.runOnce();
    expect(r.bookingFailures).toBe(1);
    // The row stays in the repair queue — visible to the next pass.
    expect(await executions.listPendingBookings(10)).toHaveLength(1);
  });

  it('surfaces a contradictory booking replay as a typed conflict, preserving the original evidence (A-02)', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    // The row already carries the ORIGINAL canonical fill evidence (written
    // when the fill was booked) but is still unclassified — the repair-queue
    // shape whose convergence path a conflicting replay would hit.
    await executions.save(mkExec({ status: 'CONFIRMED' }));
    await proposals.save(mkProp());

    // The ORIGINAL fill exists in the ledger (unbooked row — the legacy
    // confirm-path shape whose convergence path a conflicting replay hits).
    // MB-00B-R2 (B-03-R/B-08-R): one shared timestamp for the execution row
    // and the ledger fill (same event, same authoritative basis).
    const positions = new InMemoryPositionLedger();
    const pnl = new InMemoryPnlStore();
    const executedAt = (await executions.getByRequestId('sig:1'))!.executedAt;
    await positions.openExact({
      tokenMint: 'mint', tradeRequestId: 'sig:1',
      quantityRaw: CONFIRMED_BUY.tokenQuantityRaw,
      considerationLamports: CONFIRMED_BUY.considerationLamports,
      feeLamports: CONFIRMED_BUY.feeLamports,
      rentLamports: CONFIRMED_BUY.rentLamports,
      walletDeltaLamports: CONFIRMED_BUY.walletDeltaLamports,
      otherAttributedNetFlowLamports: CONFIRMED_BUY.otherAttributedNetFlowLamports,
      tokenDeltaRaw: CONFIRMED_BUY.tokenDeltaRaw,
      tokenDecimals: CONFIRMED_BUY.tokenDecimals,
      signature: 'sig_xyz', executedAt,
    });

    // A later reconciliation pass re-derives a DIFFERENT fill for the same
    // execution (already-booked convergence path). The runner must classify
    // the typed BOOKING_EVIDENCE_CONFLICT error as a booking failure (it
    // starts with 'BOOKING_') and the recorded evidence must remain the
    // ORIGINAL, verbatim.
    const runner = new ReconciliationRunner(
      executions, proposals,
      new StubReconciler(confirmedBuyConflicting()),
      new InMemoryFillBookkeeper(positions, pnl, executions, proposals),
      { bookingAuthorized: true },
    );
    const r = await runner.runOnce();
    expect(r.bookingFailures).toBe(1);
    expect(r.booked).toBe(0);

    const exec = (await executions.getByRequestId('sig:1'))!;
    expect(exec.bookingState ?? null).toBeNull(); // convergence never completed
    expect(exec.bookedAt ?? null).toBeNull();
    // The ORIGINAL ledger evidence survives verbatim — the contradictory
    // replay wrote nothing anywhere (no position mutation, no PnL, no stamp).
    const fill = positions.findFillByTradeRequestId('sig:1')!;
    expect(fill.quantityRaw).toBe('100000000');
    expect(fill.considerationLamports).toBe('50000000');
    expect((await pnl.getExact(new Date().toISOString().slice(0, 10))).netRealizedLamports).toBe(0n);
  });

  // ── A-03: enforced reconciliation booking authorization ──────────────

  it('default runner NEVER books — fail-closed authorization boundary (A-03)', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    // CONFIRMED-but-unbooked repair-queue row + fully usable fill evidence:
    // exactly the scenario an unauthorized runner must refuse.
    await executions.save(mkExec({ status: 'CONFIRMED' }));
    await proposals.save(mkProp());

    const runner = mkRunner(
      executions, proposals,
      new StubReconciler(confirmedBuy()),
      {}, // NO options — the production default
    );
    const r = await runner.runOnce();

    expect(r.scanned).toBe(1);
    expect(r.booked).toBe(0);
    expect(r.bookingUnauthorized).toBe(1);
    expect(r.bookingFailures).toBe(0);

    // The row is untouched: no booking evidence, no classification, no
    // proposal promotion. It stays visible in the repair queue.
    const exec = (await executions.getByRequestId('sig:1'))!;
    expect(exec.status).toBe('CONFIRMED');
    expect(exec.bookedAt ?? null).toBeNull();
    expect(exec.bookingState ?? null).toBeNull();
    expect(exec.fillEvidence ?? null).toBeNull();
    expect((await proposals.listRecent(1))[0].status).toBe('SUBMITTED');
    expect(await executions.listPendingBookings(10)).toHaveLength(1); // still queued
  });

  it('default runner leaves an unresolved CONFIRMED outcome untouched when unauthorized (A-03)', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    await executions.save(mkExec()); // SUBMITTED — pass 2
    await proposals.save(mkProp());

    const runner = mkRunner(
      executions, proposals,
      new StubReconciler(confirmedBuy()),
      {}, // NO options
    );
    const r = await runner.runOnce();
    expect(r.booked).toBe(0);
    expect(r.bookingUnauthorized).toBe(1);

    const exec = (await executions.getByRequestId('sig:1'))!;
    expect(exec.status).toBe('SUBMITTED'); // no store write at all
    expect(exec.bookedAt ?? null).toBeNull();
    expect((await proposals.listRecent(1))[0].status).toBe('SUBMITTED');
  });

  it('explicitly authorized fixture execution still books outside production (A-03)', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    await executions.save(mkExec());
    await proposals.save(mkProp());

    const runner = mkRunner(
      executions, proposals,
      new StubReconciler(confirmedBuy()),
      { bookingAuthorized: true },
    );
    const r = await runner.runOnce();
    expect(r.bookingUnauthorized).toBe(0);
    expect(r.booked).toBe(1);
    expect((await executions.getByRequestId('sig:1'))!.bookingState).toBe('BOOKED');
  });

  it('production REFUSES booking even with an explicit bookingAuthorized: true (A-03)', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    await executions.save(mkExec({ status: 'CONFIRMED' }));
    await proposals.save(mkProp());

    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(isReconciliationBookingAuthorized({ bookingAuthorized: true })).toBe(false);
      expect(isReconciliationBookingAuthorized({})).toBe(false);

      const runner = mkRunner(
        executions, proposals,
        new StubReconciler(confirmedBuy()),
        { bookingAuthorized: true }, // production must ignore this
      );
      const r = await runner.runOnce();
      expect(r.booked).toBe(0);
      expect(r.bookingUnauthorized).toBe(1);
      expect((await executions.getByRequestId('sig:1'))!.bookedAt ?? null).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });

  it('isReconciliationBookingAuthorized is fail-closed by construction (A-03)', () => {
    expect(isReconciliationBookingAuthorized({})).toBe(false);
    expect(isReconciliationBookingAuthorized({ bookingAuthorized: false })).toBe(false);
    expect(isReconciliationBookingAuthorized({ bookingAuthorized: undefined })).toBe(false);
    // truthy-but-not-true values must never authorize
    expect(isReconciliationBookingAuthorized({ bookingAuthorized: 'yes' as unknown as boolean })).toBe(false);
    expect(isReconciliationBookingAuthorized({ bookingAuthorized: 1 as unknown as boolean })).toBe(false);
  });
});
