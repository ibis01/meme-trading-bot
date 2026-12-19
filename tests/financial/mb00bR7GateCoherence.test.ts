/**
 * MB-00B-R7 — IN-MEMORY GATE COHERENCE (adversarial, deterministic).
 *
 * Independent review of the R6 delivery found that the shared-accounting-gate
 * guarantee depends on ALL FIVE in-memory financial stores (positions, daily
 * PnL, executions, proposals, failed-fee expenses) participating in ONE
 * accounting transaction gate — while every store constructor accepts a
 * CUSTOM gate. This suite proves the coherence invariant end-to-end:
 *
 *   INVARIANT (documented at src/state/inMemoryAccountingGate.ts): every
 *   cross-store in-memory accounting operation (the booking envelope, the
 *   convergence envelope, the failed-fee record+mirror, the day-completeness
 *   probe composition) verifies that EVERY participating store shares ONE
 *   gate — and refuses fail closed, BEFORE any snapshot or mutation, with a
 *   typed BOOKING_GATE_MISCONFIGURED refusal when a participant lacks a gate
 *   or participates in a different gate.
 *
 * Determinism: no sleeps, no probabilistic stress — explicit ordering,
 * deferred promises and jest spies. Every refusal case compares COMPLETE
 * state snapshots (positions+fills, PnL days, executions, proposals,
 * expenses) before and after, asserting zero partial writes.
 *
 * Failing-first discipline: the enforcement that did not exist before R7
 * (the convergence's gate-less promotion target, the expense mirror's gate
 * coherence, the probe wiring check, the composition-root cluster
 * assertion) is pinned RED by this suite before the implementation lands.
 */
import {
  accountingGateOf,
  createAccountingGate,
  sharedInMemoryAccountingGate,
} from '../../src/state/inMemoryAccountingGate';

import { InMemoryFillBookkeeper, PostgresFillBookkeeper, buildExecutionEvidence } from '../../src/execution/fillBookkeeper';
import {
  InMemoryExecutionStore,
  InMemoryFailedTxExpenseStore,
  PostgresExecutionStore,
  PostgresFailedTxExpenseStore,
  StoredExecution,
  buildFailedTxExpenseRecord,
} from '../../src/state/executions';
import {
  InMemoryProposalStore,
  StoredProposal,
  synchronousProposalPromotion,
} from '../../src/state/proposals';
import { InMemoryPositionLedger } from '../../src/state/positions/inMemoryLedger';
import { InMemoryPnlStore } from '../../src/state/dailyPnl';
import { inMemoryLegacyLedgerWitness } from '../../src/state/legacyWitness';
import { ReconciliationRunner } from '../../src/execution/reconciliationRunner';
import type { Reconciler, ReconciliationResult } from '../../src/execution/reconciliation';
import type { FillBookingInput } from '../../src/execution/fillBookkeeper';
import { TradeProposal, RiskDecision } from '../../src/risk/types';

process.env.TRADING_MODE = 'paper';
process.env.SECURITY_PROVIDER = 'mock';
process.env.REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.TELEGRAM_AUTHORIZED_USER_IDS = '';
process.env.SOLANA_RPC_URL = 'https://api.mainnet-beta.solana.com';

jest.mock('../../src/infra/redis', () => {
  // A stand-in Redis client: the bootstrap must not depend on a REAL server
  // for its startup coherence semantics (the kill switch / idempotency
  // wrappers only hold the reference; nothing connects here).
  const stub = { on: () => stub, once: () => stub, connect: async () => undefined, quit: async () => undefined, status: 'ready' };
  return {
    getRedis: () => stub,
    closeRedis: async () => undefined,
    __esModule: true,
  };
});
jest.mock('../../src/infra/db', () => {
  // Same for the Postgres pool: the store-backend decision happens BEFORE
  // any query; the pool object is only constructed and held.
  const stub = { query: async () => ({ rows: [] }), end: async () => undefined, connect: async () => ({ release: () => undefined, query: async () => ({ rows: [] }) }) };
  return {
    getPool: () => stub,
    closePool: async () => undefined,
    __esModule: true,
  };
});

const DAY_MS = Date.UTC(2026, 5, 15, 12, 0, 0);
const DAY = '2026-06-15';
const MINT = 'mint-r7';

const BUY_EVIDENCE = {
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

/** Full-position SELL of the BUY_EVIDENCE position (the equation verifies exactly). */
const SELL_EVIDENCE = {
  filledAmountSol: 0.05,
  filledTokenAmount: 100,
  filledTokenAmountRaw: '100000000',
  considerationLamports: '50000000',
  feeLamports: '0',
  rentLamports: '0',
  walletDeltaLamports: '50000000',
  otherAttributedNetFlowLamports: '0',
  tokenQuantityRaw: '100000000',
  tokenDeltaRaw: '-100000000',
  tokenDecimals: 6,
};

interface Cluster {
  positions: InMemoryPositionLedger;
  pnl: InMemoryPnlStore;
  executions: InMemoryExecutionStore;
  proposals: InMemoryProposalStore;
  expenses: InMemoryFailedTxExpenseStore;
}

type StoreKey = keyof Cluster;

/**
 * Cluster builder with EXPLICIT gate control — the adversarial surface R7
 * audits: individual stores may be constructed with custom gates, and the
 * coherence enforcement must catch every mixed combination.
 */
function buildCluster(spec: { shared?: ReturnType<typeof createAccountingGate>; foreign?: StoreKey } = {}): Cluster {
  const shared = spec.shared ?? sharedInMemoryAccountingGate;
  const foreignGate = createAccountingGate('r7-foreign-gate');
  const gateFor = (k: StoreKey) => (spec.foreign === k ? foreignGate : shared);
  const positions = new InMemoryPositionLedger(gateFor('positions'));
  const pnl = new InMemoryPnlStore(undefined, gateFor('pnl'));
  const proposals = new InMemoryProposalStore(gateFor('proposals'));
  // Production wiring (src/app/bootstrap.ts, src/app/productionBootstrap.ts):
  // the execution store derives its witness from the SAME stores, and the
  // day-completeness probe closure reads the expenses + obligations.
  const executions = new InMemoryExecutionStore(
    inMemoryLegacyLedgerWitness(positions, proposals),
    gateFor('executions'),
  );
  const expenses = new InMemoryFailedTxExpenseStore(pnl, gateFor('expenses'));
  pnl.wireObligations({
    countsForDay: async (d: string) => {
      const recorded = new Set(
        (await expenses.listFailedTxExpenses(10_000)).map((e) => e.txSignature),
      );
      return executions.countDayObligations(d, (sig) => recorded.has(sig));
    },
  });
  return { positions, pnl, executions, proposals, expenses };
}

function mkProposalRow(
  id: string,
  status: StoredProposal['status'],
  side: 'BUY' | 'SELL' = 'BUY',
): Omit<StoredProposal, 'proposal' | 'decision'> & { proposal: TradeProposal; decision: RiskDecision } {
  return {
    id,
    tradeRequestId: `tr:${id}`,
    signalId: null as unknown as string,
    proposal: {
      id,
      tradeRequestId: `tr:${id}`,
      signalId: null as unknown as string,
      tokenMint: MINT,
      side,
      amountSol: side === 'BUY' ? 0.05 : undefined,
      sellPercentBps: side === 'SELL' ? 10_000 : undefined,
      expectedSlippageBps: 0,
      expectedPriceImpactBps: 0,
      quoteFetchedAt: DAY_MS,
      riskDecision: { allowed: true } as unknown as RiskDecision,
      strategy: 'r7-gate-coherence',
      strategyVersion: '1',
      security: {
        mintAuthorityDisabled: true, freezeAuthorityDisabled: true, sellabilityConfirmed: true,
        liquidityUsd: 1_000_000, top10HolderPercent: 1, devWalletPercent: 0,
      },
    } as unknown as TradeProposal,
    decision: { allowed: true },
    status,
    createdAt: DAY_MS,
  };
}

function mkExec(id: string, over: Partial<StoredExecution> = {}): StoredExecution {
  const base: StoredExecution = {
    id,
    proposalId: `p:${id}`,
    tradeRequestId: `tr:${id}`,
    txSignature: `sig:${id}`,
    status: 'CONFIRMED',
    executedAt: DAY_MS,
  };
  return { ...base, ...over, id: over.id ?? id };
}

function bookingInput(
  id: string,
  side: 'BUY' | 'SELL',
  over: Partial<FillBookingInput> = {},
): FillBookingInput {
  return {
    executionId: id,
    proposalId: `p:${id}`,
    tradeRequestId: `tr:${id}`,
    tokenMint: MINT,
    side,
    ...(side === 'BUY' ? BUY_EVIDENCE : SELL_EVIDENCE),
    txSignature: `sig:${id}`,
    executedAt: DAY_MS,
    ...over,
  };
}

/** Seed a bookable BUY fixture (proposal + execution) into the cluster. */
async function seedBookable(
  c: Cluster,
  id: string,
  side: 'BUY' | 'SELL' = 'BUY',
): Promise<void> {
  await c.proposals.save(mkProposalRow(`p:${id}`, 'CONFIRMED', side));
  await c.executions.save(mkExec(id, { proposalId: `p:${id}`, tradeRequestId: `tr:${id}` }));
}

/** Deep Map-aware stable stringify (BigInt-safe) for byte-exact state comparison. */
function stable(v: unknown): string {
  const decycle = (x: unknown): unknown => {
    if (x instanceof Map) return Object.fromEntries([...x].map(([k, y]) => [String(k), decycle(y)]));
    if (Array.isArray(x)) return x.map(decycle);
    if (x && typeof x === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, y] of Object.entries(x as Record<string, unknown>)) out[k] = decycle(y);
      return out;
    }
    return x;
  };
  return JSON.stringify(decycle(v), (_k, y) => (typeof y === 'bigint' ? `bigint:${y}` : y));
}

/**
 * COMPLETE financial-state snapshot of the cluster: positions + fills, PnL
 * days, executions, proposals (the four rollback-capable stores' own deep
 * captures) plus the immutable failed-fee expense ledger.
 */
async function snapshotCluster(c: Cluster): Promise<string> {
  return stable({
    positions: c.positions.captureRollbackState(),
    pnl: c.pnl.captureRollbackState(),
    executions: c.executions.captureRollbackState(),
    proposals: c.proposals.captureRollbackState(),
    expenses: await c.expenses.listFailedTxExpenses(10_000),
  });
}

function msg(e: unknown): string {
  return String(e instanceof Error ? e.message : e);
}

describe('MB-00B-R7 — IN-MEMORY GATE COHERENCE', () => {
  // ─────────────────────────────────────────────────────────────────────
  // R7-1: all five stores share one gate — booking succeeds.
  // ─────────────────────────────────────────────────────────────────────
  describe('R7-1 — a coherent five-store cluster books normally', () => {
    it('every store participates in the SAME gate and BUY/SELL bookings succeed', async () => {
      const gate = createAccountingGate('r7-coherent-cluster');
      const c = buildCluster({ shared: gate });
      for (const [label, store] of Object.entries(c)) {
        expect(accountingGateOf(store)).toBe(gate);
        expect((accountingGateOf(store) as { name: string }).name).toBe('r7-coherent-cluster');
        void label;
      }

      const bk = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      await seedBookable(c, 'e1', 'BUY');
      const buy = await bk.applyConfirmedFill(bookingInput('e1', 'BUY'));
      expect(buy.alreadyBooked).toBe(false);
      expect((await c.proposals.getById('p:e1'))!.status).toBe('EXECUTED');
      expect(c.positions.findFillByTradeRequestId('tr:e1')).not.toBeNull();

      // Full-position SELL over the booked BUY — the PnL stage runs.
      await seedBookable(c, 'e2', 'SELL');
      const sell = await bk.applyConfirmedFill(bookingInput('e2', 'SELL'));
      expect(sell.alreadyBooked).toBe(false);
      const day = await c.pnl.getExact(DAY);
      expect(day.provenance).toBe('RECORDED');
      expect(day.grossRealizedPnlLamports).toBe(0n); // 50_000_000 − 50_000_000 allocated
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // R7-2: one participating store has a DIFFERENT gate — the booking
  // refuses BEFORE any mutation (no snapshot, no write, no latch).
  // ─────────────────────────────────────────────────────────────────────
  describe('R7-2 — a mixed-gate cluster refuses the booking before any mutation', () => {
    for (const target of ['positions', 'pnl', 'executions', 'proposals'] as const) {
      it(`the ${target} store in a foreign gate → typed refusal, complete state unchanged`, async () => {
        const c = buildCluster({ foreign: target });
        await seedBookable(c, 'e1', 'BUY');
        const before = await snapshotCluster(c);
        const captureSpies = [c.positions, c.pnl, c.executions, c.proposals].map((s) =>
          jest.spyOn(s, 'captureRollbackState'),
        );

        const bk = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
        await expect(bk.applyConfirmedFill(bookingInput('e1', 'BUY'))).rejects.toThrow(
          /BOOKING_GATE_MISCONFIGURED/,
        );

        // No rollback snapshot was EVER captured — no transaction window
        // existed under partial protection.
        for (const spy of captureSpies) expect(spy).not.toHaveBeenCalled();
        // COMPLETE state comparison: nothing was mutated anywhere.
        expect(await snapshotCluster(c)).toBe(before);

        // A repeat attempt refuses identically — a configuration refusal is
        // NEVER a compromised-state latch (the latch is reserved for failed
        // rollbacks, R6 B7).
        await expect(bk.applyConfirmedFill(bookingInput('e1', 'BUY'))).rejects.toThrow(
          /BOOKING_GATE_MISCONFIGURED/,
        );
        expect(await snapshotCluster(c)).toBe(before);
      });
    }
  });

  // ─────────────────────────────────────────────────────────────────────
  // R7-3: a REQUIRED store WITHOUT a gate — the booking refuses BEFORE
  // any mutation (do not rely on default constructor behavior).
  // ─────────────────────────────────────────────────────────────────────
  describe('R7-3 — a gate-less participating store refuses the booking', () => {
    for (const target of ['positions', 'pnl', 'executions', 'proposals'] as const) {
      it(`a ${target} participant without an accounting gate → typed refusal, state unchanged`, async () => {
        const c = buildCluster();
        await seedBookable(c, 'e1', 'BUY');
        const before = await snapshotCluster(c);

        const stub = {} as unknown; // a capability-shaped object with NO gate
        const argsFor = (t: string): unknown[] => {
          const args: unknown[] = [c.positions, c.pnl, c.executions, c.proposals];
          const idx = { positions: 0, pnl: 1, executions: 2, proposals: 3 }[t as 'positions'];
          args[idx] = stub;
          return args;
        };

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const bk = new (InMemoryFillBookkeeper as any)(...argsFor(target));
        await expect(Promise.resolve(bk.applyConfirmedFill(bookingInput('e1', 'BUY')))).rejects.toThrow(
          /BOOKING_GATE_MISCONFIGURED/,
        );
        expect(await snapshotCluster(c)).toBe(before);
      });
    }
  });

  // ─────────────────────────────────────────────────────────────────────
  // R7-4: a mismatched gate cannot mutate its store concurrently during a
  // booking snapshot/rollback — the mixed cluster never OPENS a window.
  // ─────────────────────────────────────────────────────────────────────
  describe('R7-4 — no booking window exists for a mismatched-gate store to exploit', () => {
    it('the booking refuses before capturing any snapshot; the foreign-gate mutation is intact and un-erased', async () => {
      const c = buildCluster({ foreign: 'executions' });
      await seedBookable(c, 'e1', 'BUY');
      await c.proposals.save(mkProposalRow('p:e2', 'CONFIRMED'));
      await c.executions.save(mkExec('e2', { proposalId: 'p:e2', tradeRequestId: 'tr:e2' }));

      // The executor-style independent write through the FOREIGN-gate
      // execution store completes cleanly (its own gate, its own domain).
      await c.executions.updateStatus('e2', 'CONFIRMED', 'executor-write');
      const afterForeignWrite = await snapshotCluster(c);

      const captureSpies = [c.positions, c.pnl, c.executions, c.proposals].map((s) =>
        jest.spyOn(s, 'captureRollbackState'),
      );
      const restoreSpies = [c.positions, c.pnl, c.executions, c.proposals].map((s) =>
        jest.spyOn(s, 'restoreRollbackState'),
      );

      const bk = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      await expect(bk.applyConfirmedFill(bookingInput('e1', 'BUY'))).rejects.toThrow(
        /BOOKING_GATE_MISCONFIGURED/,
      );

      // No snapshot/restore ever ran — there was no window for the foreign
      // writer to race against, and nothing it wrote could be erased.
      for (const spy of captureSpies) expect(spy).not.toHaveBeenCalled();
      for (const spy of restoreSpies) expect(spy).not.toHaveBeenCalled();
      expect(await snapshotCluster(c)).toBe(afterForeignWrite);
      const e2 = (await c.executions.getById('e2'))!;
      expect(e2.status).toBe('CONFIRMED');
      expect(e2.error).toBe('executor-write');
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // R7-5: a failed booking with COHERENT gates restores ALL state.
  // ─────────────────────────────────────────────────────────────────────
  describe('R7-5 — fault-injected bookings restore the complete coherent cluster', () => {
    const gate = () => createAccountingGate('r7-coherent-fault');
    // NOTE: 'fill-insert' is a POSTGRES-ONLY fault stage (the durable
    // bookkeeper's immutable fill insertion); the in-memory position store
    // inserts the fill atomically inside openExact, so the in-memory fault
    // matrix is position-lock / position-mutation / evidence / status.
    for (const stage of ['position-lock', 'position-mutation', 'evidence', 'status'] as const) {
      it(`BUY fault at ${stage} → byte-identical five-store state`, async () => {
        const c = buildCluster({ shared: gate() });
        await seedBookable(c, 'e1', 'BUY');
        const before = await snapshotCluster(c);
        const bk = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
        await expect(bk.applyConfirmedFill(bookingInput('e1', 'BUY'), { faultAt: stage })).rejects.toThrow(
          new RegExp(`FAULT_INJECTED:${stage}`),
        );
        expect(await snapshotCluster(c)).toBe(before);
      });
    }
    for (const stage of ['pnl', 'evidence', 'status'] as const) {
      it(`SELL fault at ${stage} → byte-identical five-store state (BUY position intact)`, async () => {
        const c = buildCluster({ shared: gate() });
        const bk = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
        await seedBookable(c, 'e1', 'BUY');
        await bk.applyConfirmedFill(bookingInput('e1', 'BUY'));
        await seedBookable(c, 'e2', 'SELL');
        const before = await snapshotCluster(c);
        await expect(bk.applyConfirmedFill(bookingInput('e2', 'SELL'), { faultAt: stage })).rejects.toThrow(
          new RegExp(`FAULT_INJECTED:${stage}`),
        );
        expect(await snapshotCluster(c)).toBe(before);
      });
    }
    it('after a faulted booking the restore is COMPLETE — the same booking succeeds on a fresh bookkeeper', async () => {
      const c = buildCluster({ shared: gate() });
      await seedBookable(c, 'e1', 'BUY');
      const before = await snapshotCluster(c);
      const faulted = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      await expect(faulted.applyConfirmedFill(bookingInput('e1', 'BUY'), { faultAt: 'evidence' })).rejects.toThrow(
        /FAULT_INJECTED:evidence/,
      );
      expect(await snapshotCluster(c)).toBe(before);
      const retry = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);
      const result = await retry.applyConfirmedFill(bookingInput('e1', 'BUY'));
      expect(result.alreadyBooked).toBe(false);
      expect((await c.proposals.getById('p:e1'))!.status).toBe('EXECUTED');
      expect(c.positions.findFillByTradeRequestId('tr:e1')).not.toBeNull();
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // R7-6: a rollback failure keeps the fail-closed latch ACTIVE — and the
  // latched refusal itself writes nothing.
  // ─────────────────────────────────────────────────────────────────────
  describe('R7-6 — the BOOKING_ROLLBACK_COMPROMISED latch persists on a coherent cluster', () => {
    it('a failing restore latches the bookkeeper; every further booking is refused before any mutation', async () => {
      const c = buildCluster({ shared: createAccountingGate('r7-latch-cluster') });
      await seedBookable(c, 'e1', 'BUY');
      const bk = new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals);

      // The PnL restore throws ONCE (the rollback itself fails).
      const originalRestore = InMemoryPnlStore.prototype.restoreRollbackState.bind(c.pnl);
      let restoreArmed = true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (c.pnl as any).restoreRollbackState = (state: unknown) => {
        if (restoreArmed) {
          restoreArmed = false;
          throw new Error('RESTORE_MECHANISM_FAILURE');
        }
        return originalRestore(state);
      };

      expect(
        await bk.applyConfirmedFill(bookingInput('e1', 'BUY'), { faultAt: 'evidence' }).then(
          () => 'RESOLVED',
          (e) => msg(e),
        ),
      ).toBe('FAULT_INJECTED:evidence'); // the ORIGINAL fault surfaces, never the restore failure

      const afterFailedBooking = await snapshotCluster(c);
      // The restore of the OTHER stores still completed (the latch is the
      // refusal boundary, not an excuse for a partial restore).
      const captureSpy = jest.spyOn(c.positions, 'captureRollbackState');

      // EVERY further booking is refused (fail-closed latch), BEFORE any
      // snapshot or mutation.
      await expect(bk.applyConfirmedFill(bookingInput('e1', 'BUY'))).rejects.toThrow(
        /BOOKING_ROLLBACK_COMPROMISED/,
      );
      expect(captureSpy).not.toHaveBeenCalled();
      expect(await snapshotCluster(c)).toBe(afterFailedBooking);
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // R7-7: reconciliation with mismatched gates never reports success and
  // never increments resolved/booked.
  // ─────────────────────────────────────────────────────────────────────
  describe('R7-7 — convergence and runner refuse a mixed-gate cluster', () => {
    it('the convergence returns the typed GATE_MISCONFIGURED refusal for a DIFFERENT-gate promotion target (both modes)', async () => {
      const c = buildCluster({ foreign: 'proposals' });
      await seedBookable(c, 'e1', 'BUY');
      const before = await snapshotCluster(c);
      const evidence = buildExecutionEvidence(bookingInput('e1', 'BUY'));

      const canonical = await c.executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: 'e1', evidence, bookedAt: DAY_MS },
        synchronousProposalPromotion(c.proposals),
      );
      expect(canonical).toEqual({ kind: 'REJECTED', reason: 'GATE_MISCONFIGURED' });

      const legacy = await c.executions.convergeReconciliation(
        { mode: 'LEGACY', executionId: 'e1' },
        synchronousProposalPromotion(c.proposals),
      );
      expect(legacy).toEqual({ kind: 'REJECTED', reason: 'GATE_MISCONFIGURED' });

      expect(await snapshotCluster(c)).toBe(before);
    });

    it('the convergence refuses a promotion target WITHOUT a gate (fail closed — never a TypeError crash)', async () => {
      const c = buildCluster();
      await seedBookable(c, 'e1', 'BUY');
      const before = await snapshotCluster(c);
      const evidence = buildExecutionEvidence(bookingInput('e1', 'BUY'));

      const gatelessPromo = {
        promoteToExecutedSync: () => 'PROMOTED',
        getProposalStatusSync: () => 'CONFIRMED',
        captureRollbackState: () => undefined,
        restoreRollbackState: () => undefined,
      } as unknown as Parameters<typeof synchronousProposalPromotion>[0] extends never ? never : NonNullable<ReturnType<typeof synchronousProposalPromotion>>;

      const result = await c.executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: 'e1', evidence, bookedAt: DAY_MS },
        gatelessPromo,
      );
      expect(result).toEqual({ kind: 'REJECTED', reason: 'GATE_MISCONFIGURED' });
      expect(await snapshotCluster(c)).toBe(before);
    });

    it('a reconciliation pass over a mixed-gate cluster counts ONLY booking failures — resolved and booked stay zero', async () => {
      const c = buildCluster({ foreign: 'proposals' });
      await seedBookable(c, 'e1', 'BUY');
      const before = await snapshotCluster(c);

      const reconciler: Reconciler = {
        name: 'r7-stub',
        reconcile: async () =>
          ({ ...BUY_EVIDENCE, status: 'CONFIRMED' }) as unknown as ReconciliationResult,
      };
      const runner = new ReconciliationRunner(
        c.executions,
        c.proposals,
        reconciler,
        new InMemoryFillBookkeeper(c.positions, c.pnl, c.executions, c.proposals),
        { bookingAuthorized: true },
      );
      const result = await runner.runOnce();

      expect(result.resolved).toBe(0);
      expect(result.booked).toBe(0);
      expect(result.bookingFailures).toBe(1);
      expect(result.errors).toBe(1);
      expect(await snapshotCluster(c)).toBe(before);
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // R7-8: BOTH bootstraps construct a coherent store cluster — and the
  // composition-root assertion refuses a misconfigured cluster.
  // ─────────────────────────────────────────────────────────────────────
  describe('R7-8 — composition roots are coherent; misconfigured construction is refused', () => {
    it('buildPaperApp constructs a one-gate cluster (asserted at startup)', async () => {
      const { buildPaperApp } = await import('../../src/app/bootstrap');
      const app = buildPaperApp();
      const gates = [app.positions, app.pnl, app.executions, app.proposals].map((s) =>
        accountingGateOf(s),
      );
      for (const g of gates) expect(g).not.toBeNull();
      expect(new Set(gates).size).toBe(1);
    });

    it('buildProductionApp (authorized in-memory mode) constructs a one-gate FIVE-store cluster', async () => {
      const saved: Record<string, string | undefined> = {};
      const swaps: Record<string, string | undefined> = {
        TRADING_MODE: 'paper',
        SECURITY_PROVIDER: 'mock',
        DATABASE_URL: undefined,
        MB00B_IN_MEMORY_ACCOUNTING_AUTHORIZED: 'true',
      };
      for (const [k, v] of Object.entries(swaps)) {
        saved[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      try {
        jest.resetModules();
        const config = await import('../../src/config');
        void config;
        const productionBootstrap = await import('../../src/app/productionBootstrap');
        const app = productionBootstrap.buildProductionApp();
        expect(app.storeBackend).toBe('memory');
        // The R7 fix exposes the fifth store on the composition root; the
        // cast keeps this pinning test compiling RED before the fix lands.
        const failedTxExpenses = (app as unknown as { failedTxExpenses: InMemoryFailedTxExpenseStore }).failedTxExpenses;
        const stores = [app.positions, app.pnl, app.executions, app.proposals, failedTxExpenses];
        const gates = stores.map((s) => accountingGateOf(s));
        for (const g of gates) expect(g).not.toBeNull();
        expect(new Set(gates).size).toBe(1);
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });

    it('the shared cluster assertion refuses a mixed cluster and a gate-less participant', async () => {
      // The R7 fix introduces the shared assertion; the typed cast keeps
      // this pinning test compiling RED before the implementation lands.
      const gateModule = (await import('../../src/state/inMemoryAccountingGate')) as unknown as {
        assertCoherentAccountingCluster: (
          scope: string,
          participants: ReadonlyArray<{ label: string; store: unknown }>,
        ) => { name: string };
      };
      const { assertCoherentAccountingCluster } = gateModule;
      const c = buildCluster({ foreign: 'pnl' });
      expect(() =>
        assertCoherentAccountingCluster('r7-test-cluster', [
          { label: 'positions', store: c.positions },
          { label: 'pnl', store: c.pnl },
          { label: 'executions', store: c.executions },
          { label: 'proposals', store: c.proposals },
          { label: 'failedTxExpenses', store: c.expenses },
        ]),
      ).toThrow(/BOOKING_GATE_MISCONFIGURED/);

      expect(() =>
        assertCoherentAccountingCluster('r7-test-cluster', [
          { label: 'positions', store: c.positions },
          { label: 'pnl', store: c.pnl },
          { label: 'executions', store: c.executions },
          { label: 'proposals', store: c.proposals },
          { label: 'unrelated-object', store: { notAStore: true } },
        ]),
      ).toThrow(/BOOKING_GATE_MISCONFIGURED/);

      // The coherent cluster asserts cleanly and returns the ONE gate.
      const coherent = buildCluster({ shared: createAccountingGate('r7-assert-cluster') });
      const gate = assertCoherentAccountingCluster('r7-test-cluster', [
        { label: 'positions', store: coherent.positions },
        { label: 'pnl', store: coherent.pnl },
        { label: 'executions', store: coherent.executions },
        { label: 'proposals', store: coherent.proposals },
        { label: 'failedTxExpenses', store: coherent.expenses },
      ]);
      expect(gate.name).toBe('r7-assert-cluster');
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // R7-9: the expense mirror (the FIFTH store's cross-store operation)
  // refuses a foreign-gate PnL target BEFORE any mutation — and the
  // PostgreSQL backend exposes NO gate surface (parity documentation).
  // ─────────────────────────────────────────────────────────────────────
  describe('R7-9 — the failed-fee record+mirror is one coherent transaction; the durable backend has no gate surface', () => {
    it('an expense store with a foreign-gate PnL target refuses the record BEFORE the ledger write', async () => {
      const foreignPnl = new InMemoryPnlStore(undefined, createAccountingGate('r7-foreign-pnl'));
      const expenses = new InMemoryFailedTxExpenseStore(foreignPnl); // default shared gate
      const record = buildFailedTxExpenseRecord({
        executionId: 'e:fee',
        proposalId: 'p:fee',
        tradeRequestId: 'tr:fee',
        txSignature: 'failed_sig_r7',
        feeLamports: '5000',
        submissionTimeMs: DAY_MS,
      });
      await expect(expenses.recordFailedTxExpense(record)).rejects.toThrow(
        /BOOKING_GATE_MISCONFIGURED/,
      );
      // NOTHING was written: the immutable ledger is empty AND the foreign
      // day mirror never received the fee.
      expect(await expenses.listFailedTxExpenses(100)).toEqual([]);
      const day = await foreignPnl.getExact(DAY);
      expect(day.provenance).toBe('NO_RECORD');
    });

    it('the mirror refuses when the expense store itself is on a foreign gate over a default-gate PnL store', async () => {
      const pnl = new InMemoryPnlStore(); // shared default gate
      const expenses = new InMemoryFailedTxExpenseStore(pnl, createAccountingGate('r7-foreign-expense'));
      const record = buildFailedTxExpenseRecord({
        executionId: 'e:fee2',
        proposalId: 'p:fee2',
        tradeRequestId: 'tr:fee2',
        txSignature: 'failed_sig_r7b',
        feeLamports: '7000',
        submissionTimeMs: DAY_MS,
      });
      await expect(expenses.recordFailedTxExpense(record)).rejects.toThrow(
        /BOOKING_GATE_MISCONFIGURED/,
      );
      expect(await expenses.listFailedTxExpenses(100)).toEqual([]);
      expect((await pnl.getExact(DAY)).provenance).toBe('NO_RECORD');
    });

    it('a coherent record+mirror writes the ledger AND the day aggregate (control)', async () => {
      const c = buildCluster({ shared: createAccountingGate('r7-mirror-cluster') });
      const record = buildFailedTxExpenseRecord({
        executionId: 'e:fee3',
        proposalId: 'p:fee3',
        tradeRequestId: 'tr:fee3',
        txSignature: 'ok_sig_r7',
        feeLamports: '5000',
        submissionTimeMs: DAY_MS,
      });
      await c.expenses.recordFailedTxExpense(record);
      const fees = await c.expenses.listFailedTxExpenses(100);
      expect(fees.map((f) => f.txSignature)).toEqual(['ok_sig_r7']);
      expect((await c.pnl.getExact(DAY)).failedTxFeesLamports).toBe(5000n);
    });

    it('the PostgreSQL backend exposes NO gate participation surface — the refusal is in-memory-specific by design', async () => {
      // The durable backend's transaction isolation is the SQL transaction
      // itself (BEGIN … COMMIT / SELECT … FOR UPDATE): a "mixed isolation
      // cluster" cannot be constructed there, so the gate-identity refusal
      // does not apply. The parity contract is that the durable backend
      // exposes NO gate capability (a gate probe returns null) — documented
      // in the audit (§13-R7, Phase D) and asserted here so the two
      // backends' semantics cannot silently converge.
      const stubPool = {
        query: async () => ({ rows: [] }),
        connect: async () => ({ release: () => undefined, query: async () => ({ rows: [] }) }),
      } as never;
      expect(accountingGateOf(new PostgresFillBookkeeper(stubPool))).toBeNull();
      expect(accountingGateOf(new PostgresExecutionStore(stubPool))).toBeNull();
      expect(accountingGateOf(new PostgresFailedTxExpenseStore(stubPool))).toBeNull();
    });

    it('the day-completeness probe wiring refuses a gate-participating probe store on a foreign gate', async () => {
      const foreignExecutions = new InMemoryExecutionStore(
        undefined,
        createAccountingGate('r7-foreign-executions'),
      );
      const pnl = new InMemoryPnlStore(); // shared default gate
      expect(() => pnl.wireObligations(foreignExecutions as never)).toThrow(
        /BOOKING_GATE_MISCONFIGURED/,
      );
    });
  });
});
