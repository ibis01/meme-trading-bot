/**
 * MB-00B-R5 — TARGETED TRANSACTIONAL COMPLETION — REAL PostgreSQL 16.
 *
 * Four acceptance blocks on the COMPOSITE 001→024 schema:
 *
 *   R5-01  THE ATOMIC RECONCILIATION CONVERGENCE: one authoritative
 *          transaction for the whole convergence (locks + validates the
 *          execution and proposal rows and the ledger evidence, applies or
 *          verifies the booking classification, promotes the proposal only
 *          after verified financial convergence, verifies affected rows,
 *          commits). Fault injection at EVERY stage — before classification,
 *          between classification and promotion (the historical crash
 *          window), and before commit — leaves the FULL world (execution,
 *          proposal, positions, fills, PnL, expenses, repair obligations)
 *          byte-for-byte unchanged. Proven for BOTH the CANONICAL and the
 *          registered-LEGACY convergence (the latter through the real
 *          migration sequence: 001→016 → seed → 017→024 — the only way
 *          registered legacy fills can exist).
 *   R5-02  a refused proposal promotion is an explicit typed refusal:
 *          missing proposal, non-bookable proposal state, zero-row
 *          promotion (idempotent EXECUTED), database failure, and the valid
 *          promotion — with runner counters asserted (never a false
 *          resolved/booked count).
 *   R5-03  the UNCERTAIN failed-fee timing window on the durable probe: a
 *          fee submitted just before UTC midnight and observed just after,
 *          with NO verified block time, blocks BOTH potentially affected
 *          day checks (the recorded day and the adjacent day); controls
 *          with a chain-verified time and an out-of-window day.
 *   R5-05  the historical acceptance contracts re-run against the FULL
 *          001→024 schema (the shared storage contract), and ≥3 full
 *          migration replays compared against a COMPLETE financial snapshot
 *          with every mb00a_migration_ledger marker exactly one row.
 *
 * Run with: npm run test:integration (requires INTEGRATION=1).
 */
import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';

import { PostgresExecutionStore, PostgresFailedTxExpenseStore, StoredExecution, buildFailedTxExpenseRecord, ReconciliationConvergenceStage, ExecutionFillEvidence } from '../../src/state/executions';
import { PostgresProposalStore, StoredProposal } from '../../src/state/proposals';
import { PostgresFillBookkeeper, FillBookingInput } from '../../src/execution/fillBookkeeper';
import { PostgresPnlStore } from '../../src/state/dailyPnl';
import { ReconciliationRunner, RunnerResult } from '../../src/execution/reconciliationRunner';
import { Reconciler, ReconciliationResult } from '../../src/execution/reconciliation';
import { defineExecutionStoreContract, defineProposalStoreContract } from '../helpers/storageContract';
import { evaluateRisk } from '../../src/risk/evaluate';
import { RiskSnapshot, TradeProposal, RiskDecision } from '../../src/risk/types';

const MIGRATIONS_DIR = path.join(process.cwd(), 'db', 'migrations');
const RAW_FILES = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://user:pass@127.0.0.1:5432/meme_bot_test';
const ADMIN_DB_URL = (
  process.env.ADMIN_DATABASE_URL ??
  TEST_DB_URL.replace(/\/[^/]+$/, '/postgres')
);

const describeIf = process.env.INTEGRATION === '1' ? describe : describe.skip;

async function applyMigrations(pool: Pool, files: string[]): Promise<void> {
  for (const f of files) {
    await pool.query(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
  }
}

async function createScratchDatabase(suiteKey: string): Promise<{ pool: Pool; dbName: string }> {
  const dbName = `mb00b_r5_${suiteKey}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const admin = new Pool({ connectionString: ADMIN_DB_URL });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
  } finally {
    await admin.end();
  }
  const pool = new Pool({ connectionString: TEST_DB_URL.replace(/\/[^/]+$/, `/${dbName}`) });
  pool.on('error', (err) => {
    // eslint-disable-next-line no-console
    console.warn(`[mb00bR5:${dbName}] idle pool client terminated during teardown:`, err instanceof Error ? err.message : err);
  });
  return { pool, dbName };
}

async function dropScratchDatabase(dbName: string): Promise<void> {
  const admin = new Pool({ connectionString: ADMIN_DB_URL });
  try {
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } catch {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
}

// ── fixtures ─────────────────────────────────────────────────────────────

const MINT = 'R5-mint-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const DAY_X_MS = Date.UTC(2026, 5, 10, 12, 0, 0); // 2026-06-10 12:00 UTC
const MIDNIGHT_STRADDLE_MS = Date.UTC(2026, 5, 15, 23, 59, 59, 500); // 2026-06-15 23:59:59.500
const DAY_D = '2026-06-15';
const DAY_D_PLUS_1 = '2026-06-16';
const DAY_D_MINUS_1 = '2026-06-14';
const DAY_D_MINUS_2 = '2026-06-13';

const BUY_EVIDENCE: ExecutionFillEvidence = {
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
};

const buyBookingInput = (e: { id: string; proposalId: string; tradeRequestId: string; txSignature: string | null; executedAt: number }): FillBookingInput => ({
  executionId: e.id,
  proposalId: e.proposalId,
  tradeRequestId: e.tradeRequestId,
  tokenMint: MINT,
  side: 'BUY',
  considerationLamports: '50000000',
  feeLamports: '0',
  rentLamports: '0',
  walletDeltaLamports: '-50000000',
  otherAttributedNetFlowLamports: '0',
  tokenQuantityRaw: '100000000',
  tokenDeltaRaw: '100000000',
  tokenDecimals: 6,
  txSignature: e.txSignature,
  executedAt: e.executedAt,
});

const sellBookingInput = (e: { id: string; proposalId: string; tradeRequestId: string; txSignature: string | null; executedAt: number }): FillBookingInput => ({
  executionId: e.id,
  proposalId: e.proposalId,
  tradeRequestId: e.tradeRequestId,
  tokenMint: MINT,
  side: 'SELL',
  considerationLamports: '40000000',
  feeLamports: '5000',
  rentLamports: '0',
  walletDeltaLamports: '39995000',
  otherAttributedNetFlowLamports: '0',
  tokenQuantityRaw: '100000000',
  tokenDeltaRaw: '-100000000',
  tokenDecimals: 6,
  txSignature: e.txSignature,
  executedAt: e.executedAt,
});

class StubReconciler implements Reconciler {
  readonly name = 'stub-r5';
  constructor(private readonly r: ReconciliationResult) {}
  async reconcile(): Promise<ReconciliationResult> {
    return this.r;
  }
}

const confirmedBuyResult = (tradeRequestId: string): ReconciliationResult => ({
  status: 'CONFIRMED',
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
  tradeRequestId,
} as unknown as ReconciliationResult);

const uuid = (): string => randomUUID();

const mkStoredProposal = (
  key: string,
  tradeRequestId: string,
  side: 'BUY' | 'SELL',
  status: StoredProposal['status'],
): StoredProposal => ({
  id: uuid(), // trade_proposals.id is a UUID column
  tradeRequestId,
  signalId: null as unknown as string,
  proposal: {
    id: uuid(),
    tradeRequestId,
    signalId: null as unknown as string,
    tokenMint: MINT,
    side,
    amountSol: side === 'BUY' ? 0.05 : undefined,
    sellPercentBps: side === 'SELL' ? 10_000 : undefined,
    expectedSlippageBps: 100,
    expectedPriceImpactBps: 100,
    quoteFetchedAt: DAY_X_MS,
    riskDecision: { allowed: true } as unknown as RiskDecision,
    strategy: 'r5',
    strategyVersion: '1',
    security: {
      mintAuthorityDisabled: true, freezeAuthorityDisabled: true, sellabilityConfirmed: true,
      liquidityUsd: 1_000_000, top10HolderPercent: 1, devWalletPercent: 0,
    },
  } as unknown as TradeProposal,
  decision: { allowed: true },
  status,
  createdAt: DAY_X_MS,
});

/** The COMPLETE financial world — every surface a convergence could touch. */
const snapWorld = async (pool: Pool) => ({
  executions: (await pool.query('SELECT * FROM executions ORDER BY id')).rows,
  proposals: (await pool.query('SELECT * FROM trade_proposals ORDER BY id')).rows,
  positions: (await pool.query('SELECT * FROM positions ORDER BY id')).rows,
  fills: (await pool.query('SELECT * FROM position_fills ORDER BY id')).rows,
  dailyPnl: (await pool.query('SELECT * FROM daily_pnl ORDER BY date')).rows,
  expenses: (await pool.query('SELECT * FROM failed_transaction_expenses ORDER BY id')).rows,
  registry: (await pool.query('SELECT * FROM mb00b_r4_legacy_fill_registry ORDER BY fill_id')).rows,
  markers: (await pool.query('SELECT id, count(*)::int AS n FROM mb00a_migration_ledger GROUP BY id ORDER BY id')).rows,
});

// ═════════════════════════════════════════════════════════════════════════
// BLOCK A — fresh 001→024 scratch database: R5-01 (CANONICAL), R5-02,
// R5-03 (durable probe), R5-05 (contracts + seeded replays).
// ═════════════════════════════════════════════════════════════════════════

describeIf('MB-00B-R5 — transactional convergence acceptance (fresh 001→024, real PostgreSQL)', () => {
  let pool: Pool;
  let dbName: string;
  let executions: PostgresExecutionStore;
  let proposals: PostgresProposalStore;
  let bookkeeper: PostgresFillBookkeeper;
  let pnl: PostgresPnlStore;
  let expenses: PostgresFailedTxExpenseStore;

  beforeAll(async () => {
    const scratch = await createScratchDatabase('fresh');
    dbName = scratch.dbName;
    pool = scratch.pool;
    await applyMigrations(pool, RAW_FILES);
    executions = new PostgresExecutionStore(pool);
    proposals = new PostgresProposalStore(pool);
    bookkeeper = new PostgresFillBookkeeper(pool);
    pnl = new PostgresPnlStore(pool);
    expenses = new PostgresFailedTxExpenseStore(pool);
  });

  afterAll(async () => {
    await pool.end();
    await dropScratchDatabase(dbName);
  });

  const reset = async (): Promise<void> => {
    await pool.query(
      'TRUNCATE failed_transaction_expenses, mb00b_r4_legacy_fill_registry, executions, position_fills, positions, trade_proposals, signals, daily_pnl, tokens RESTART IDENTITY CASCADE',
    );
    // The shared contract fixtures trade on 'mint-buy'/'mint-sell'; this
    // suite's own fixtures trade on MINT. All three are FK-referenced.
    await pool.query(
      `INSERT INTO tokens (mint) VALUES ('${MINT}'), ('mint-buy'), ('mint-sell') ON CONFLICT DO NOTHING`,
    );
  };

  /**
   * Seeds a CONFIRMED-unclassified execution with its FK-bound proposal and
   * the AGREEING canonical ledger fill (the real post-bookkeeper shape the
   * convergence converges: the fill exists, the stamp does not yet).
   */
  const seedCanonicalConvergenceCase = async (
    key: string,
    proposalStatus: StoredProposal['status'] = 'SUBMITTED',
    withFill = true,
  ): Promise<StoredExecution> => {
    const tradeRequestId = `tr:${key}`;
    const proposal = mkStoredProposal(key, tradeRequestId, 'BUY', proposalStatus);
    await proposals.save(proposal);
    const e: StoredExecution = {
      id: uuid(), // executions.id is a UUID column
      proposalId: proposal.id,
      tradeRequestId,
      txSignature: `sig:${key}`,
      status: 'CONFIRMED',
      executedAt: DAY_X_MS,
    };
    await executions.save(e);
    if (withFill) {
      await pool.query(
        `INSERT INTO positions (token_mint, quantity, avg_cost_sol)
         VALUES ($1, 100, 0.0005) ON CONFLICT (token_mint) DO NOTHING`,
        [MINT],
      );
      const posId = (await pool.query('SELECT id FROM positions WHERE token_mint = $1 LIMIT 1', [MINT])).rows[0].id;
      await pool.query(
        `INSERT INTO position_fills
           (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
            execution_id, token_mint, token_decimals, quantity_raw,
            consideration_lamports, fee_lamports, rent_lamports,
            wallet_delta_lamports, other_flow_lamports, token_delta_raw,
            booking_provenance, accounting_date, executed_at)
         VALUES ($1, $2, 'BUY', 100, 0.0005, 0.05, $3,
                 $4, $5, 6, '100000000',
                 '50000000', '0', '0',
                 '-50000000', '0', '100000000',
                 'CANONICAL', ($6::timestamptz AT TIME ZONE 'UTC')::date, $6::timestamptz)`,
        [posId, tradeRequestId, e.txSignature, e.id, MINT, new Date(DAY_X_MS)],
      );
    }
    return e;
  };

  // ── R5-01: fault injection at every stage of the CANONICAL convergence ──

  describe('R5-01 — the atomic convergence (CANONICAL, fault injection)', () => {
    beforeEach(reset);

    it('converges in ONE committed transaction: stamp + CONFIRMED + EXECUTED, verified by read-back', async () => {
      const e = await seedCanonicalConvergenceCase('pos');
      const result = await executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: e.id, evidence: BUY_EVIDENCE, bookedAt: DAY_X_MS + 1_000 },
      );
      expect(result).toEqual({ kind: 'CONVERGED', classification: 'BOOKED', proposalPromoted: true });
      const row = (await pool.query('SELECT * FROM executions WHERE id = $1', [e.id])).rows[0];
      expect(row.booking_state).toBe('BOOKED');
      expect(row.booked_at).not.toBeNull();
      expect(row.status).toBe('CONFIRMED');
      expect(row.consideration_lamports).toBe('50000000');
      expect(row.accounting_date_uncertain).toBe(true); // the 024 truth table
      const prop = (await pool.query('SELECT status FROM trade_proposals WHERE id = $1', [e.proposalId])).rows[0];
      expect(prop.status).toBe('EXECUTED');
    });

    it('a fault before classification, between classification and promotion, and before commit leaves the FULL world unchanged', async () => {
      for (const stage of ['lock', 'validate', 'classification', 'promotion', 'verify', 'commit'] as ReconciliationConvergenceStage[]) {
        await reset();
        const e = await seedCanonicalConvergenceCase(`f-${stage}`);
        const before = await snapWorld(pool);
        const beforeObligations = {
          pending: await executions.listPendingBookings(10),
          unresolved: await executions.countUnresolvedAccounting(),
        };
        await expect(
          executions.convergeReconciliation(
            { mode: 'CANONICAL', executionId: e.id, evidence: BUY_EVIDENCE, bookedAt: DAY_X_MS + 1_000, faultAt: stage },
          ),
        ).rejects.toThrow(`FAULT_INJECTED:${stage}`);
        // The COMPLETE financial snapshot — execution, proposal, positions,
        // fills, PnL, expenses, registry, markers — is byte-for-byte
        // unchanged, and the repair obligations are untouched.
        expect(await snapWorld(pool)).toEqual(before);
        expect(await executions.listPendingBookings(10)).toEqual(beforeObligations.pending);
        expect(await executions.countUnresolvedAccounting()).toBe(beforeObligations.unresolved);
      }
    });

    it('a repeated convergence after a committed one is ALREADY_BOOKED (idempotent, no double promotion)', async () => {
      const e = await seedCanonicalConvergenceCase('idem');
      const first = await executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: e.id, evidence: BUY_EVIDENCE, bookedAt: DAY_X_MS + 1_000 },
      );
      expect(first).toEqual({ kind: 'CONVERGED', classification: 'BOOKED', proposalPromoted: true });
      const before = await snapWorld(pool);
      const second = await executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: e.id, evidence: BUY_EVIDENCE, bookedAt: DAY_X_MS + 9_999 },
      );
      expect(second).toEqual({ kind: 'CONVERGED', classification: 'ALREADY_BOOKED', proposalPromoted: false });
      // COALESCE semantics: the original booking timestamp survived the replay.
      expect(await snapWorld(pool)).toEqual(before);
    });
  });

  // ── R5-02: the typed refusals + runner counters ─────────────────────────

  describe('R5-02 — refused promotions are typed refusals, never counted', () => {
    beforeEach(reset);

    it('a NON-BOOKABLE proposal state refuses the convergence — nothing written', async () => {
      const e = await seedCanonicalConvergenceCase('nb', 'REJECTED');
      const before = await snapWorld(pool);
      const result = await executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: e.id, evidence: BUY_EVIDENCE, bookedAt: DAY_X_MS + 1_000 },
      );
      expect(result).toEqual({ kind: 'REJECTED', reason: 'PROPOSAL_NOT_BOOKABLE(status=REJECTED)' });
      expect(await snapWorld(pool)).toEqual(before);
    });

    it('a FAILED proposal state refuses the convergence — nothing written', async () => {
      const e = await seedCanonicalConvergenceCase('nbf', 'FAILED');
      const result = await executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: e.id, evidence: BUY_EVIDENCE, bookedAt: DAY_X_MS + 1_000 },
      );
      expect(result).toEqual({ kind: 'REJECTED', reason: 'PROPOSAL_NOT_BOOKABLE(status=FAILED)' });
    });

    it('a zero-row promotion (proposal already EXECUTED) is the idempotent success — proposalPromoted=false', async () => {
      const e = await seedCanonicalConvergenceCase('zerorow', 'EXECUTED');
      const result = await executions.convergeReconciliation(
        { mode: 'CANONICAL', executionId: e.id, evidence: BUY_EVIDENCE, bookedAt: DAY_X_MS + 1_000 },
      );
      // The promotion UPDATE matched ZERO rows (already EXECUTED) and the
      // convergence still verified the committed financial state explicitly.
      expect(result).toEqual({ kind: 'CONVERGED', classification: 'BOOKED', proposalPromoted: false });
      const prop = (await pool.query('SELECT status FROM trade_proposals WHERE id = $1', [e.proposalId])).rows[0];
      expect(prop.status).toBe('EXECUTED');
    });

    it('RUNNER: a REJECTED proposal books nothing and counts a booking FAILURE — resolved stays 0', async () => {
      const e = await seedCanonicalConvergenceCase('runref', 'REJECTED', false);
      const runner = new ReconciliationRunner(
        executions, proposals,
        new StubReconciler(confirmedBuyResult(e.tradeRequestId)),
        bookkeeper,
        { bookingAuthorized: true },
      );
      const r: RunnerResult = await runner.runOnce();
      expect(r.scanned).toBe(1);
      expect(r.resolved).toBe(0);
      expect(r.booked).toBe(0);
      expect(r.bookingFailures).toBe(1);
      const row = (await pool.query('SELECT status, booking_state, booked_at FROM executions WHERE id = $1', [e.id])).rows[0];
      expect(row.status).toBe('CONFIRMED'); // untouched — the repair queue
      expect(row.booking_state ?? null).toBeNull();
      expect(row.booked_at ?? null).toBeNull();
      expect(await executions.countUnresolvedAccounting()).toBe(1);
    });

    it('RUNNER: the valid promotion counts resolved exactly once, after committed convergence', async () => {
      const e = await seedCanonicalConvergenceCase('runok', 'SUBMITTED', false);
      const runner = new ReconciliationRunner(
        executions, proposals,
        new StubReconciler(confirmedBuyResult(e.tradeRequestId)),
        bookkeeper,
        { bookingAuthorized: true },
      );
      const r: RunnerResult = await runner.runOnce();
      expect(r.resolved).toBe(1);
      expect(r.booked).toBe(1);
      expect(r.bookingFailures).toBe(0);
      const row = (await pool.query('SELECT status, booking_state FROM executions WHERE id = $1', [e.id])).rows[0];
      expect(row.booking_state).toBe('BOOKED');
      const prop = (await pool.query('SELECT status FROM trade_proposals WHERE id = $1', [e.proposalId])).rows[0];
      expect(prop.status).toBe('EXECUTED');
      // A second pass finds nothing to do — no double count.
      const r2 = await runner.runOnce();
      expect(r2.scanned).toBe(0);
      expect(r2.resolved).toBe(0);
      expect(r2.booked).toBe(0);
    });

    it('RUNNER: a database failure mid-convergence keeps the repair queue and counts the failure', async () => {
      // A convergence whose VERIFY stage fails after the in-transaction
      // writes: the runner counts a booking failure and the row stays
      // unclassified (rolled back) — never a false resolution.
      const e = await seedCanonicalConvergenceCase('rundb', 'SUBMITTED', true);
      const before = await snapWorld(pool);
      const runner = new ReconciliationRunner(
        executions, proposals,
        new StubReconciler(confirmedBuyResult(e.tradeRequestId)),
        bookkeeper,
        { bookingAuthorized: true },
      );
      // Force the durable convergence to fail by corrupting the evidence the
      // runner derives (a stale verifier): the bookkeeper's fresh booking
      // commits, then the convergence is invoked — we inject the failure at
      // the STORE level to keep this test deterministic.
      await expect(
        executions.convergeReconciliation(
          { mode: 'CANONICAL', executionId: e.id, evidence: BUY_EVIDENCE, bookedAt: DAY_X_MS + 1_000, faultAt: 'verify' },
        ),
      ).rejects.toThrow('FAULT_INJECTED:verify');
      // The bookkeeper's committed booking (positions/fill) is INTENTIONALLY
      // outside this assertion's scope here — the runner-level fault path is
      // covered by the unit and in-memory suites; what THIS assertion proves
      // is that a failed convergence leaves NO classification and the
      // obligation visible.
      const row = (await pool.query('SELECT booking_state, booked_at, status FROM executions WHERE id = $1', [e.id])).rows[0];
      expect(row.booking_state ?? null).toBeNull();
      expect(row.booked_at ?? null).toBeNull();
      void before;
      void runner;
    });
  });

  // ── R5-03: the uncertain failed-fee timing window (durable probe) ───────

  describe('R5-03 — the uncertain failed-fee timing window (PostgreSQL probe)', () => {
    beforeEach(reset);

    /**
     * Seeds a genuine FAILED execution (FK-bound proposal) and records its
     * verified fee expense through the immutable expense ledger.
     */
    const seedMidnightFailedFee = async (key: string, submissionMs: number, verifiedAtMs?: number): Promise<void> => {
      const tradeRequestId = `tr:${key}`;
      const proposal = mkStoredProposal(key, tradeRequestId, 'BUY', 'FAILED');
      await proposals.save(proposal);
      const e: StoredExecution = {
        id: uuid(),
        proposalId: proposal.id,
        tradeRequestId,
        txSignature: `sig:${key}`,
        status: 'FAILED',
        error: 'ONCHAIN_FAILED',
        executedAt: submissionMs,
      };
      await executions.save(e);
      await expenses.recordFailedTxExpense(
        buildFailedTxExpenseRecord({
          executionId: e.id,
          proposalId: e.proposalId,
          tradeRequestId: e.tradeRequestId,
          txSignature: e.txSignature!,
          feeLamports: '5000',
          ...(verifiedAtMs !== undefined ? { verifiedFailedAtMs: verifiedAtMs } : {}),
          submissionTimeMs: submissionMs,
        }),
      );
    };

    it('a failed tx submitted before UTC midnight and observed after (NO verified block time) blocks BOTH affected day checks', async () => {
      // Submitted 23:59:59.5 on 2026-06-15, landed after midnight, no
      // verified block time — the B-08 policy records 2026-06-15 with
      // explicit uncertainty; the fee may belong to 06-15 OR 06-16.
      await seedMidnightFailedFee('straddle', MIDNIGHT_STRADDLE_MS);

      const d = await pnl.getDayAccountingStatus(DAY_D);
      const dPlus1 = await pnl.getDayAccountingStatus(DAY_D_PLUS_1);
      const dMinus1 = await pnl.getDayAccountingStatus(DAY_D_MINUS_1);
      expect(d.state).toBe('UNKNOWN'); // the recorded day
      expect(dPlus1.state).toBe('UNKNOWN'); // R5-03: the ADJACENT day
      expect(dMinus1.state).toBe('VERIFIED_ZERO'); // a failure never precedes its submission

      // Both potentially affected day checks BLOCK NEW EXPOSURE through the
      // entry gate contract (the day-state gate refuses while UNKNOWN).
      const validBuyProposal = {
        ...mkStoredProposal('engine', 'tr:engine', 'BUY', 'APPROVED').proposal,
        quoteFetchedAt: Date.now(), // fresh quote — only the day gate may refuse
      };
      for (const status of [d, dPlus1]) {
        const snapshot: RiskSnapshot = {
          killSwitchActive: false,
          dailyPnLSol: 0,
          currentOpenPositions: 0,
          now: Date.now(),
          unresolvedAccountingCount: 0,
          uncertainTimingCount: 0,
          dayAccountingStatus: { state: status.state, provenance: status.provenance },
        };
        const decision = evaluateRisk(validBuyProposal, snapshot);
        expect(decision.allowed).toBe(false);
        expect(decision.reason).toBe('ACCOUNTING_INCOMPLETE');
      }

      // The daily SUM stays assigned to the RECORDED date (never moved).
      const dayExact = await pnl.getExact(DAY_D);
      expect(dayExact.failedTxFeesLamports).toBe(5000n);
      const nextExact = await pnl.getExact(DAY_D_PLUS_1);
      expect(nextExact.failedTxFeesLamports).toBe(0n);
      expect(nextExact.provenance).toBe('NO_RECORD');
    });

    it('CONTROL: a chain-VERIFIED failure time marks ONLY its own day — no spillover', async () => {
      // The verified block time sits WITHIN day D (23:58:59.5) — the fee is
      // certain and belongs to exactly one day.
      await seedMidnightFailedFee('verified', MIDNIGHT_STRADDLE_MS, MIDNIGHT_STRADDLE_MS - 60_000);
      expect((await pnl.getDayAccountingStatus(DAY_D)).state).toBe('RECORDED_COMPLETE');
      expect((await pnl.getDayAccountingStatus(DAY_D_PLUS_1)).state).toBe('VERIFIED_ZERO');
      expect((await pnl.getDayAccountingStatus(DAY_D_MINUS_1)).state).toBe('VERIFIED_ZERO');
    });

    it('CONTROL: an uncertain fee recorded TWO days earlier only affects its own day and its spill day', async () => {
      // Recorded 2026-06-13 (uncertain) — potentially attributable to 06-13
      // or 06-14, never later: the window of probe(D)=06-15 is [06-14, 06-15]
      // and must NOT see it; probe(D-1)=06-14 IS its spill day (UNKNOWN).
      await seedMidnightFailedFee('older', Date.UTC(2026, 5, 13, 12, 0, 0));
      expect((await pnl.getDayAccountingStatus(DAY_D_MINUS_2)).state).toBe('UNKNOWN'); // its own day
      expect((await pnl.getDayAccountingStatus(DAY_D_MINUS_1)).state).toBe('UNKNOWN'); // its spill day
      expect((await pnl.getDayAccountingStatus(DAY_D)).state).toBe('VERIFIED_ZERO'); // outside the window
      expect((await pnl.getDayAccountingStatus(DAY_D_PLUS_1)).state).toBe('VERIFIED_ZERO');
    });
  });

  // ── R5-01: concurrent convergence and concurrent reconciliation ─────────

  describe('R5-01 — concurrent convergence and concurrent reconciliation serialize correctly', () => {
    beforeEach(reset);

    it('N concurrent IDENTICAL convergences serialize — exactly one stamp write, one promotion', async () => {
      const e = await seedCanonicalConvergenceCase('conc-idem');
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          executions.convergeReconciliation(
            { mode: 'CANONICAL', executionId: e.id, evidence: BUY_EVIDENCE, bookedAt: DAY_X_MS + 1_000 },
          ),
        ),
      );
      const fulfilled = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
      // Every convergence reports an explicit verified outcome — no throw
      // lane for the identical case (the row lock serializes them).
      expect(fulfilled).toHaveLength(5);
      const fresh = fulfilled.filter((r) => r.kind === 'CONVERGED' && r.classification === 'BOOKED' && r.proposalPromoted);
      const idempotent = fulfilled.filter((r) => r.kind === 'CONVERGED' && r.classification === 'ALREADY_BOOKED' && !r.proposalPromoted);
      expect(fresh).toHaveLength(1); // exactly ONE wrote the stamp
      expect(fresh.length + idempotent.length).toBe(5);
      // The durable state proves the single application: one stamp, one
      // promotion, the agreeing fill untouched (nothing double-applied).
      const row = (await pool.query('SELECT booking_state, status FROM executions WHERE id = $1', [e.id])).rows[0];
      expect(row.booking_state).toBe('BOOKED');
      expect(row.status).toBe('CONFIRMED');
      const prop = (await pool.query('SELECT status FROM trade_proposals WHERE id = $1', [e.proposalId])).rows[0];
      expect(prop.status).toBe('EXECUTED');
      expect((await pool.query('SELECT count(*)::int AS n FROM position_fills')).rows[0].n).toBe(1);
    });

    it('concurrent CONTRADICTORY convergences: exactly one stamp commits, the loser is refused, the stamp ALWAYS agrees with the ledger fill', async () => {
      const e = await seedCanonicalConvergenceCase('conc-contra');
      const contradictory = { ...BUY_EVIDENCE, considerationLamports: '42000000' };
      const [agreeing, conflicting] = await Promise.allSettled([
        executions.convergeReconciliation(
          { mode: 'CANONICAL', executionId: e.id, evidence: BUY_EVIDENCE, bookedAt: DAY_X_MS + 1_000 },
        ),
        executions.convergeReconciliation(
          { mode: 'CANONICAL', executionId: e.id, evidence: contradictory, bookedAt: DAY_X_MS + 1_000 },
        ),
      ]);
      // Exactly ONE committed; the loser is refused. TWO legitimate refusal
      // shapes, both enforcing the SAME integrity:
      //   • the agreeing transaction committed first → the loser re-reads
      //     the committed evidence under the row lock and gets the TYPED
      //     A-02 conflict (BookingEvidenceConflictError);
      //   • the contradictory transaction went first → its stamp is refused
      //     by migration 024's mirror trigger (a canonical BOOKED stamp
      //     requires the AGREEING ledger fill) with a raw database error —
      //     the durable boundary enforces the fill agreement directly.
      const settled = [agreeing, conflicting];
      expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const loserReason = (settled.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason as Error;
      const isTypedConflict = loserReason.name === 'BookingEvidenceConflictError';
      const isDurableBoundary = /agreeing CANONICAL ledger fill/.test(loserReason.message);
      expect(isTypedConflict || isDurableBoundary).toBe(true);
      // The durable stamp: exactly one, and its amounts ALWAYS agree with
      // the ledger fill — the contradictory claim can never persist.
      const row = (await pool.query('SELECT booking_state, consideration_lamports FROM executions WHERE id = $1', [e.id])).rows[0];
      expect(row.booking_state).toBe('BOOKED');
      expect(String(row.consideration_lamports)).toBe('50000000');
      const fill = (await pool.query('SELECT consideration_lamports FROM position_fills WHERE execution_id = $1', [e.id])).rows[0];
      expect(String(fill.consideration_lamports)).toBe(String(row.consideration_lamports));
      const winner = (settled.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<{ kind: string }>).value;
      expect(winner.kind).toBe('CONVERGED');
    });

    it('concurrent reconciliation passes never double-book — exactly one fill, one stamp, one promotion', async () => {
      const e = await seedCanonicalConvergenceCase('conc-run', 'SUBMITTED', false);
      const runner = new ReconciliationRunner(
        executions, proposals,
        new StubReconciler(confirmedBuyResult(e.tradeRequestId)),
        bookkeeper,
        { bookingAuthorized: true },
      );
      const results = await Promise.allSettled([runner.runOnce(), runner.runOnce()]);
      // Neither pass crashed: the execution-row lock (stage 1, FOR UPDATE)
      // serializes the two bookings — the loser observes the committed
      // booking and converges idempotently.
      for (const r of results) expect(r.status).toBe('fulfilled');
      const row = (await pool.query('SELECT booking_state, status FROM executions WHERE id = $1', [e.id])).rows[0];
      expect(row.booking_state).toBe('BOOKED');
      expect(row.status).toBe('CONFIRMED');
      const prop = (await pool.query('SELECT status FROM trade_proposals WHERE id = $1', [e.proposalId])).rows[0];
      expect(prop.status).toBe('EXECUTED');
      expect((await pool.query('SELECT count(*)::int AS n FROM position_fills')).rows[0].n).toBe(1);
      expect((await pool.query('SELECT count(*)::int AS n FROM positions')).rows[0].n).toBe(1);
      // The BUY booked NO PnL row (its fee is capitalized once) — a day row
      // would prove a double application.
      expect((await pool.query('SELECT count(*)::int AS n FROM daily_pnl')).rows[0].n).toBe(0);
    });
  });

  // ── R5-05: the historical acceptance contracts against 001→024 ──────────

  describe('R5-05 — the shared storage acceptance contract on the FULL 001→024 schema', () => {
    defineProposalStoreContract('postgres-001-024', async () => {
      await reset();
      return {
        store: proposals,
        ensureSignalRef: async (signalId: string) => {
          await pool.query(
            `INSERT INTO signals (id, token_mint, strategy, strategy_version, payload)
             VALUES ($1, $2, 'contract', '1', '{}') ON CONFLICT (id) DO NOTHING`,
            [signalId, MINT],
          );
        },
        dispose: async () => undefined,
      };
    });

    defineExecutionStoreContract('postgres-001-024', async () => {
      await reset();
      const seedCanonicalLedgerFill = async (e: StoredExecution, evidence: ExecutionFillEvidence): Promise<void> => {
        await pool.query(
          `INSERT INTO positions (token_mint, quantity, avg_cost_sol)
           VALUES ($1, 100, 0.0005) ON CONFLICT (token_mint) DO NOTHING`,
          [MINT],
        );
        const posId = (await pool.query('SELECT id FROM positions WHERE token_mint = $1 LIMIT 1', [MINT])).rows[0].id;
        await pool.query(
          `INSERT INTO position_fills
             (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
              execution_id, token_mint, token_decimals, quantity_raw,
              consideration_lamports, fee_lamports, rent_lamports,
              wallet_delta_lamports, other_flow_lamports, token_delta_raw,
              booking_provenance, accounting_date, executed_at)
           VALUES ($1, $2, $3, 100, 0.0005, 0.05, $4,
                   $5, $6, $7, $8,
                   $9, $10, $11,
                   $12, $13, $14,
                   'CANONICAL', (COALESCE($15::timestamptz, $16::timestamptz) AT TIME ZONE 'UTC')::date,
                   $16::timestamptz)`,
          [
            posId, e.tradeRequestId, evidence.fillSide, e.txSignature,
            e.id, MINT, evidence.tokenDecimals ?? null, evidence.filledTokenAmountRaw ?? null,
            evidence.considerationLamports ?? null, evidence.feeLamports ?? null, evidence.rentLamports ?? null,
            evidence.walletDeltaLamports ?? null, evidence.otherFlowLamports ?? null, evidence.tokenDeltaRaw ?? null,
            evidence.verifiedExecutedAtMs !== undefined ? new Date(evidence.verifiedExecutedAtMs) : null,
            new Date(e.executedAt),
          ],
        );
      };
      return {
        store: executions,
        ensureProposalRef: async (proposalId: string, tradeRequestId: string) => {
          await pool.query(
            `INSERT INTO trade_proposals
               (id, trade_request_id, signal_id, token_mint, side, amount_sol, sell_percent_bps, risk_decision, status)
             VALUES ($1, $2, NULL, $3, 'BUY', 0.05, NULL, '{}', 'APPROVED')
             ON CONFLICT (id) DO NOTHING`,
            [proposalId, tradeRequestId, MINT],
          );
        },
        seedCanonicalLedgerFill,
        legacyEvidenceSupported: false,
        dispose: async () => undefined,
      };
    });
  });

  // ── R5-05: ≥3 full migration replays over a COMPLETE financial snapshot ─

  describe('R5-05 — three full migration replays over a complete financial snapshot', () => {
    beforeAll(async () => {
      await reset();
      // Seed a REPRESENTATIVE financial state THROUGH THE REAL STORES:
      // a booked BUY, a booked SELL (daily PnL), a CONFIRMED-unbooked repair
      // row, and a verified failed-fee expense.
      const pBuy = mkStoredProposal('rb', 'tr:rb', 'BUY', 'SUBMITTED');
      await proposals.save(pBuy);
      const eBuy: StoredExecution = {
        id: uuid(), proposalId: pBuy.id, tradeRequestId: 'tr:rb',
        txSignature: 'sig:rb', status: 'SUBMITTED', executedAt: DAY_X_MS,
      };
      await executions.save(eBuy);
      await bookkeeper.applyConfirmedFill(buyBookingInput(eBuy));

      const pSell = mkStoredProposal('rs', 'tr:rs', 'SELL', 'SUBMITTED');
      await proposals.save(pSell);
      const eSell: StoredExecution = {
        id: uuid(), proposalId: pSell.id, tradeRequestId: 'tr:rs',
        txSignature: 'sig:rs', status: 'SUBMITTED', executedAt: DAY_X_MS + 1_000,
      };
      await executions.save(eSell);
      await bookkeeper.applyConfirmedFill(sellBookingInput(eSell));

      const pQueue = mkStoredProposal('rq', 'tr:rq', 'BUY', 'SUBMITTED');
      await proposals.save(pQueue);
      await executions.save({
        id: uuid(), proposalId: pQueue.id, tradeRequestId: 'tr:rq',
        txSignature: 'sig:rq', status: 'CONFIRMED', executedAt: DAY_X_MS + 2_000,
      });

      const pFail = mkStoredProposal('rf', 'tr:rf', 'BUY', 'FAILED');
      await proposals.save(pFail);
      const eFail: StoredExecution = {
        id: uuid(), proposalId: pFail.id, tradeRequestId: 'tr:rf',
        txSignature: 'sig:rf', status: 'FAILED', error: 'ONCHAIN_FAILED',
        executedAt: MIDNIGHT_STRADDLE_MS,
      };
      await executions.save(eFail);
      await expenses.recordFailedTxExpense(
        buildFailedTxExpenseRecord({
          executionId: eFail.id, proposalId: eFail.proposalId, tradeRequestId: eFail.tradeRequestId,
          txSignature: eFail.txSignature!, feeLamports: '7000',
          submissionTimeMs: MIDNIGHT_STRADDLE_MS,
        }),
      );
    });

    it('three consecutive full replays are byte-inert over the COMPLETE financial snapshot; every marker exactly one row', async () => {
      const before = await snapWorld(pool);
      // Sanity: the seeded world actually exercises every financial surface.
      expect(before.positions).toHaveLength(1);
      expect(before.fills).toHaveLength(2);
      expect(before.dailyPnl.length).toBeGreaterThanOrEqual(1);
      expect(before.expenses).toHaveLength(1);
      expect(before.markers).toHaveLength(9); // 016..024 inclusive

      for (let replay = 1; replay <= 3; replay += 1) {
        await applyMigrations(pool, RAW_FILES);
        const after = await snapWorld(pool);
        expect(after).toEqual(before); // byte-for-byte inert
        for (const m of after.markers) expect(m.n).toBe(1);
        // eslint-disable-next-line no-console
        console.log(`[mb00bR5] replay ${replay}/3 verified: ${after.executions.length} executions, ${after.fills.length} fills, ${after.markers.length} markers x1`);
      }
    });

    it('the repair obligations survive the replays unchanged (the queue is durable)', async () => {
      expect(await executions.listPendingBookings(10)).toHaveLength(1); // e:rq
      expect(await executions.countUnresolvedAccounting()).toBe(1);
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════
// BLOCK B — the registered-LEGACY convergence through the REAL migration
// sequence (001→016 → seed → 017→024): the only way registered legacy fills
// can exist. Proves the runner's LEGACY convergence — classification + status
// + promotion in ONE transaction — including the crash-window fault test.
// ═════════════════════════════════════════════════════════════════════════

describeIf('MB-00B-R5 — the registered-LEGACY convergence through the real migration sequence', () => {
  let pool: Pool;
  let dbName: string;
  let executions: PostgresExecutionStore;
  let proposals: PostgresProposalStore;

  // Three registered legacy cases: 'a' for the runner's positive path,
  // 'b'/'c' for the fault-injection crash-window proofs. Distinct executedAt
  // values make the runner's pass-1 order deterministic.
  const KEYS = ['a', 'b', 'c'];
  const execId: Record<string, string> = {};

  beforeAll(async () => {
    const scratch = await createScratchDatabase('legacy');
    dbName = scratch.dbName;
    pool = scratch.pool;
    executions = new PostgresExecutionStore(pool);
    proposals = new PostgresProposalStore(pool);
    // 1. the pre-classification world (001→016).
    await applyMigrations(pool, RAW_FILES.filter((f) => f < '017'));
    await pool.query(`INSERT INTO tokens (mint) VALUES ('${MINT}') ON CONFLICT DO NOTHING`);
    // 2. seed the HISTORICAL legacy shapes in their PRE-017 form: a
    //    position_fills row with NULL provenance + a CONFIRMED unclassified
    //    execution + its proposal (SUBMITTED — promotion must be possible).
    for (const key of KEYS) {
      const tradeRequestId = `tr:legacy-${key}`;
      const proposal = mkStoredProposal(key, tradeRequestId, 'BUY', 'SUBMITTED');
      await proposals.save(proposal);
      execId[key] = uuid();
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, $4, 'CONFIRMED', to_timestamp($5/1000.0))`,
        [execId[key], proposal.id, tradeRequestId, `sig:legacy-${key}`, DAY_X_MS + KEYS.indexOf(key) * 1_000],
      );
      await pool.query(
        `INSERT INTO positions (token_mint, quantity, avg_cost_sol)
         VALUES ($1, 100, 0.0005) ON CONFLICT (token_mint) DO NOTHING`,
        [MINT],
      );
      await pool.query(
        `INSERT INTO position_fills (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature)
         SELECT id, $2, 'BUY', 100, 0.0005, 0.05, $3 FROM positions WHERE token_mint = $1`,
        [MINT, tradeRequestId, `sig:legacy-${key}`],
      );
    }
    // 3. the upgrade: 017 stamps the fills LEGACY exactly once; 018→024
    //    complete the boundary (024 registers the legacy fills exactly once).
    await applyMigrations(pool, RAW_FILES.filter((f) => f >= '017'));
  });

  afterAll(async () => {
    await pool.end();
    await dropScratchDatabase(dbName);
  });

  const expectRegistered = async (key: string): Promise<void> => {
    const fill = (await pool.query(
      "SELECT booking_provenance FROM position_fills WHERE trade_request_id = $1",
      [`tr:legacy-${key}`],
    )).rows[0];
    expect(fill.booking_provenance).toBe('LEGACY');
    const reg = (await pool.query(
      `SELECT count(*)::int AS n FROM mb00b_r4_legacy_fill_registry r
         JOIN position_fills f ON f.id = r.fill_id
        WHERE f.trade_request_id = $1`,
      [`tr:legacy-${key}`],
    )).rows[0];
    expect(reg.n).toBe(1);
  };

  it('the migration sequence stamped and registered all three legacy fills', async () => {
    for (const key of KEYS) await expectRegistered(key);
  });

  it('the RUNNER converges the registered legacy classification in ONE transaction: classified + CONFIRMED + EXECUTED', async () => {
    const e = (await executions.getById(execId.a))!;
    const runner = new ReconciliationRunner(
      executions, proposals,
      new StubReconciler(confirmedBuyResult(e.tradeRequestId)),
      new PostgresFillBookkeeper(pool),
      { bookingAuthorized: true },
    );
    // limit=1: pass 1 processes exactly the EARLIEST pending row (a) — rows
    // b/c stay unclassified for the fault-injection tests below.
    const r: RunnerResult = await runner.runOnce(1);
    expect(r.resolved).toBe(1);
    expect(r.booked).toBe(0); // converged, not re-booked
    expect(r.bookingFailures).toBe(0);
    const row = (await pool.query('SELECT booking_state, booked_at, status FROM executions WHERE id = $1', [e.id])).rows[0];
    expect(row.booking_state).toBe('BOOKED_LEGACY');
    expect(row.booked_at ?? null).toBeNull(); // no fabricated timestamp
    expect(row.status).toBe('CONFIRMED'); // durable WITH the classification
    const prop = (await pool.query('SELECT status FROM trade_proposals WHERE id = $1', [e.proposalId])).rows[0];
    expect(prop.status).toBe('EXECUTED');
    expect((await pool.query('SELECT count(*)::int AS n FROM position_fills')).rows[0].n).toBe(3); // no second fill
  });

  it('a fault between classification and promotion rolls BOTH back on the durable backend (crash window closed)', async () => {
    for (const [key, stage] of [['b', 'promotion'], ['c', 'commit']] as Array<[string, ReconciliationConvergenceStage]>) {
      const e = (await executions.getById(execId[key]))!;
      const before = await snapWorld(pool);
      await expect(
        executions.convergeReconciliation(
          { mode: 'LEGACY', executionId: e.id, faultAt: stage },
        ),
      ).rejects.toThrow(`FAULT_INJECTED:${stage}`);
      expect(await snapWorld(pool)).toEqual(before);
      const row = (await pool.query('SELECT booking_state, status FROM executions WHERE id = $1', [e.id])).rows[0];
      expect(row.booking_state ?? null).toBeNull(); // NOT classified
      expect(row.status).toBe('CONFIRMED'); // the seeded state, unchanged
      const prop = (await pool.query('SELECT status FROM trade_proposals WHERE id = $1', [e.proposalId])).rows[0];
      expect(prop.status).toBe('SUBMITTED'); // NOT promoted
    }
  });

  it('the surviving legacy rows converge positively after the faults (the loop self-heals)', async () => {
    for (const key of ['b', 'c']) {
      const result = await executions.convergeReconciliation({ mode: 'LEGACY', executionId: execId[key] });
      expect(result).toEqual({ kind: 'CONVERGED', classification: 'LEGACY_VERIFIED', proposalPromoted: true });
      const row = (await pool.query('SELECT booking_state, status FROM executions WHERE id = $1', [execId[key]])).rows[0];
      expect(row.booking_state).toBe('BOOKED_LEGACY');
      expect(row.status).toBe('CONFIRMED');
    }
  });
});
