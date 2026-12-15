import { RpcReconciler } from '../src/execution/rpcReconciler';
import { ReconciliationRunner } from '../src/execution/reconciliationRunner';
import { NullReconciler, Reconciler, ReconciliationResult } from '../src/execution/reconciliation';
import { InMemoryFillBookkeeper } from '../src/execution/fillBookkeeper';
import { InMemoryExecutionStore, StoredExecution } from '../src/state/executions';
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

const mkRunner = (executions: InMemoryExecutionStore, proposals: InMemoryProposalStore, reconciler: Reconciler) =>
  new ReconciliationRunner(
    executions,
    proposals,
    reconciler,
    new InMemoryFillBookkeeper(new InMemoryPositionLedger(), new InMemoryPnlStore()),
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

    const runner = mkRunner(executions, proposals, new StubReconciler({
      status: 'CONFIRMED',
      filledAmountSol: 0.05,
      filledTokenAmount: 100,
      filledTokenAmountRaw: '100000000',
    }));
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
    expect(exec.fillEvidence).toEqual({
      filledAmountSol: '0.05',
      filledTokenAmount: '100',
      filledTokenAmountRaw: '100000000',
      fillSide: 'BUY',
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
    const runner = mkRunner(executions, proposals, new StubReconciler({
      status: 'CONFIRMED', filledAmountSol: 0.05, filledTokenAmount: 100,
    }));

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

    const runner = mkRunner(executions, proposals, new StubReconciler({
      status: 'CONFIRMED', filledAmountSol: 0.05, filledTokenAmount: 100,
    }));
    const r = await runner.runOnce();
    expect(r.scanned).toBe(1);
    expect(r.booked).toBe(1);
    const exec = (await executions.getByRequestId('sig:1'))!;
    expect(exec.bookingState).toBe('BOOKED');
    expect(exec.fillEvidence!.fillSide).toBe('BUY');
  });

  it('skips already-booked repair-queue rows without double counting', async () => {
    const executions = new InMemoryExecutionStore();
    const proposals = new InMemoryProposalStore();
    await executions.save(mkExec({ status: 'CONFIRMED' }));
    await proposals.save(mkProp());

    const bookkeeper = new InMemoryFillBookkeeper(new InMemoryPositionLedger(), new InMemoryPnlStore());
    const booking = {
      executionId: 'e1', proposalId: 'p1', tradeRequestId: 'sig:1',
      tokenMint: 'mint', side: 'BUY' as const,
      filledAmountSol: 0.05, filledTokenAmount: 100,
      txSignature: 'sig_xyz', executedAt: Date.now(),
    };
    await bookkeeper.applyConfirmedFill(booking);

    const runner = new ReconciliationRunner(
      executions, proposals,
      new StubReconciler({ status: 'CONFIRMED', filledAmountSol: 0.05, filledTokenAmount: 100 }),
      bookkeeper,
    );
    const r = await runner.runOnce();
    expect(r.resolved).toBe(1);
    expect(r.booked).toBe(0); // idempotent skip — nothing double-counted
    expect((await executions.getByRequestId('sig:1'))!.bookingState).toBe('BOOKED');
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
    const runner = mkRunner(executions, proposals, new StubReconciler({
      status: 'CONFIRMED', filledAmountSol: 0.05, filledTokenAmount: 100,
    }));
    const r = await runner.runOnce();
    expect(r.bookingFailures).toBe(1);
    // The row stays in the repair queue — visible to the next pass.
    expect(await executions.listPendingBookings(10)).toHaveLength(1);
  });
});
