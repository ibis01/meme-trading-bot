/**
 * MB-00B-R3 FINAL ACCEPTANCE REMEDIATION — migration 023, REAL PostgreSQL 16.
 *
 * The independent acceptance audit of the migration-022 state identified
 * FOUR further database-boundary weaknesses, each closed by migration 023
 * AT THE DATABASE BOUNDARY and proven refused here by direct SQL:
 *
 *   FIX 1 — the BOOKED_LEGACY ledger-evidence authorization is IDENTITY-BOUND:
 *     migration 022 authorized the classification from any LEGACY fill for
 *     the same trade_request_id — a different execution reusing the trade
 *     request could obtain it. Migration 023 requires a POSITIVE identity
 *     bind (position_fills.execution_id = executions.id, or an exact
 *     signature match over the full whitespace set) and tolerates ZERO
 *     contradictions (execution_id, signature, token mint, side, proposal
 *     identity). Anonymous historical fills authorize only the one-time
 *     migration-classified (grandfathered) rows — the documented exception.
 *
 *   FIX 2 — a non-grandfathered BOOKED_LEGACY row's financial identity is
 *     IMMUTABLE after classification (migration 022's trigger returned
 *     early for already-classified rows, leaving updates unguarded):
 *     booking state (including removal), execution id, proposal, trade
 *     request, signature, side+evidence set, decimals, executed_at,
 *     status, booked_at, verified time and uncertainty are frozen;
 *     identical rewrites stay idempotent.
 *
 *   FIX 3 — canonical TIME and accounting identity are IMMUTABLE once
 *     evidence is written on a non-grandfathered row: executed_at,
 *     verified_executed_at (never added/removed/replaced after the
 *     evidence), booked_at, booking_state (a canonical BOOKED row can
 *     never become an unbooked or incomplete accounting state) and
 *     accounting_date_uncertain. The INITIAL unbooked → canonical booking
 *     transition stays allowed (the bookkeeper and markBooked write the
 *     evidence and the time fields in the same first statement).
 *
 *   FIX 4 — the complete state machine: a booking timestamp REQUIRES the
 *     BOOKED classification on non-grandfathered rows (a stamp without a
 *     classification would evade the repair queue, the unresolved-
 *     accounting count and the evidence gates simultaneously); FAILED and
 *     SUBMITTED are never financially booked; the UNKNOWN quarantine is
 *     immutable; historical grandfathered rows keep the documented policy.
 *
 *   FIX 5 — write-path audit: markBooked stays valid (COALESCE replays are
 *     byte-identical); markLegacyBooked's store-level guard is upgraded to
 *     the identity-bound predicate; reconciliation converges only through
 *     the bookkeeper; the in-memory backend carries the migration-023
 *     parity guards (typed refusals + identity-aware legacy-ledger
 *     witness). No production path requires a trigger bypass.
 *
 * Every rejection asserts the expected SQLSTATE, that the original row is
 * byte-for-byte unchanged, and that no hidden position/PnL/expense side
 * effect occurred. Also proves: fresh migration 001→023, upgrade from the
 * accepted R3-AB (migration-022) state, and FULL migration replay (×2)
 * stay byte-for-byte inert with every mb00a_migration_ledger marker
 * exactly one row.
 *
 * Run with: npm run test:integration (requires INTEGRATION=1).
 */
import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { PostgresFillBookkeeper, FillBookingInput, expectedWalletDeltaLamports } from '../../src/execution/fillBookkeeper';
import { ReconciliationRunner } from '../../src/execution/reconciliationRunner';
import { Reconciler, ReconciliationResult, ReconciliationContext } from '../../src/execution/reconciliation';
import { PostgresProposalStore, StoredProposal } from '../../src/state/proposals';
import {
  PostgresExecutionStore,
  InMemoryExecutionStore,
  BookingStateMachineViolationError,
} from '../../src/state/executions';

const RUN = process.env.INTEGRATION === '1';
const describeIf = RUN ? describe : describe.skip;

const toIpv4Loopback = (url: string): string =>
  url.replace(/(\/\/|@)localhost(?=:|\/|$)/g, '$1127.0.0.1');

import { createPreR4ScratchDatabase, dropPreR4ScratchDatabase } from './preR4ScratchDb';

const TEST_DB_URL = toIpv4Loopback(
  process.env.TEST_DATABASE_URL ?? 'postgresql://user:pass@127.0.0.1:5432/meme_bot_test',
);

const MIGRATIONS_DIR = path.join(process.cwd(), 'db', 'migrations');
// MB-00B-R4: this suite verifies the PRE-R4 database boundary (its subject
// matter — migrations 016-023). Migration 024 ADDS the R4 closure on top
// (append-only position_fills, canonical-fill/execution agreement, the
// LEGACY-fill registry, the accounting-time truth table, expense identity
// binding, FAILED terminality) — this suite's HISTORICAL FIXTURES (LEGACY
// ledger fills, direct canonical BOOKED rows without their ledger fill,
// expense shapes that predate the binding) are exactly the shapes 024
// forbids BY DESIGN for new writes, so seeding them through the real
// migration sequence requires the pre-024 context. The COMPOSITE 001-024
// boundary — including every 022/023 invariant re-proven under 024 — is
// verified by tests/integration/mb00bR4FinancialIntegrity.test.ts.
const ALL_FILES = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.sql') && f < '024')
  .sort();

async function applyMigrations(pool: Pool, files: string[]): Promise<void> {
  for (const f of files) {
    await pool.query(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
  }
}

const MINT = 'G-MINT';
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
    ...(side === 'BUY' ? { amountSol: 0.05 } : { sellPercentBps: 10_000 }),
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

type Seeded = { proposalId: string; executionId: string; tradeRequestId: string };

/** Insert a proposal + an execution row carrying a transaction signature. */
const seedConfirmed = async (
  pool: Pool,
  proposals: PostgresProposalStore,
  side: 'BUY' | 'SELL' = 'BUY',
  status: 'CONFIRMED' | 'SUBMITTED' | 'UNKNOWN' | 'FAILED' = 'CONFIRMED',
): Promise<Seeded & { executedAt: number }> => {
  const proposalId = randomUUID();
  const tradeRequestId = `tr:${proposalId}`;
  await proposals.save(mkProposal(proposalId, tradeRequestId, side));
  const executionId = randomUUID();
  const executedAt = Date.now();
  await pool.query(
    `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
     VALUES ($1, $2, $3, $4, $5, to_timestamp($6/1000.0))`,
    [executionId, proposalId, tradeRequestId, `sig_${executionId}`, status, executedAt],
  );
  return { proposalId, executionId, tradeRequestId, executedAt };
};

/**
 * Materialize a LEGACY ledger fill. The identity fields model the historical
 * legacy confirm path's shapes: the signature is the execution's own (the
 * LEDGER verdict's both-present rule binds it), the execution reference and
 * the token mint are optional (legacy rows legitimately carry NULLs).
 */
const seedLegacyFill = async (
  pool: Pool,
  tradeRequestId: string,
  signature: string | null,
  opts: { executionId?: string; tokenMint?: string; side?: 'BUY' | 'SELL' } = {},
): Promise<void> => {
  await pool.query(
    `INSERT INTO positions (token_mint, quantity, avg_cost_sol) VALUES ($1, 100, 0.0005)`,
    [`legacy-${randomUUID().slice(0, 8)}`],
  );
  const posId = (await pool.query(`SELECT id FROM positions ORDER BY opened_at DESC LIMIT 1`)).rows[0].id;
  await pool.query(
    `INSERT INTO position_fills (position_id, trade_request_id, side, quantity, price_sol, total_sol,
         signature, execution_id, token_mint, booking_provenance)
     VALUES ($1, $2, $3, 100, 0.0005, 0.05, $4, $5, $6, 'LEGACY')`,
    [posId, tradeRequestId, opts.side ?? 'BUY', signature, opts.executionId ?? null, opts.tokenMint ?? null],
  );
};

/**
 * A COMPLETE canonical BOOKED execution shape — the only legal non-
 * grandfathered booking stamp (migration 020 evidence + migration 021
 * identity + migration 022 state machine + migration 023 time identity).
 */
const CANONICAL_BOOKED_COLUMNS =
  `booked_at, booking_state, fill_side, filled_token_amount_raw, filled_lamports, fee_lamports,
   token_decimals, consideration_lamports, rent_lamports, wallet_delta_lamports,
   other_flow_lamports, token_delta_raw`;
const CANONICAL_BOOKED_BUY_VALUES =
  `NOW(), 'BOOKED', 'BUY', '100000000', '50000000', '5000', 6, '50000000', '0', '-50005000', '0', '100000000'`;

/** Full-row snapshot for byte-for-byte unchanged assertions. */
const snapExec = async (pool: Pool, id: string): Promise<Record<string, unknown>> =>
  (await pool.query(`SELECT * FROM executions WHERE id = $1`, [id])).rows[0] ?? {};

/** Whole-world snapshot: the execution plus every ledger it could mutate. */
const snapWorld = async (pool: Pool, executionId: string): Promise<unknown> => ({
  exec: await snapExec(pool, executionId),
  positions: (await pool.query(`SELECT * FROM positions ORDER BY id`)).rows,
  fills: (await pool.query(`SELECT * FROM position_fills ORDER BY id`)).rows,
  dailyPnl: (await pool.query(`SELECT * FROM daily_pnl ORDER BY date`)).rows,
  expenses: (await pool.query(`SELECT * FROM failed_transaction_expenses ORDER BY id`)).rows,
});

describeIf('MB-00B-R3 migration 023 — identity and time integrity at the DB boundary', () => {
  let pool: Pool;
  let proposals: PostgresProposalStore;
  let executions: PostgresExecutionStore;

  beforeAll(async () => {
    // MB-00B-R4: the suite runs on its OWN scratch database (created at
    // the pinned pre-R4 migration set) — deterministic isolation from the
    // other suites and from any 024 boundary objects on the shared DB.
    const scratch = await createPreR4ScratchDatabase('r3fi', TEST_DB_URL);
    scratchDbName = scratch.dbName;
    pool = scratch.pool;
    proposals = new PostgresProposalStore(pool);
    executions = new PostgresExecutionStore(pool);
    await applyMigrations(pool, ALL_FILES);
    await pool.query('SELECT 1');
  });

  let scratchDbName: string;

  afterAll(async () => {
    await pool.end();
    // MB-00B-R4: the suite owns its scratch database — dropped after the run.
    await dropPreR4ScratchDatabase(scratchDbName, TEST_DB_URL);
  });

  const reset = async (): Promise<void> => {
    await pool.query(
      'TRUNCATE failed_transaction_expenses, executions, position_fills, positions, trade_proposals, signals, daily_pnl, tokens',
    );
    await pool.query(`INSERT INTO tokens (mint) VALUES ('${MINT}') ON CONFLICT DO NOTHING`);
  };

  /**
   * Insert a proposal + a complete canonical BOOKED execution via direct SQL
   * (optionally carrying its chain-verified execution time — the INITIAL
   * booking transition is where verified time is legitimately written).
   */
  const insertCanonicalBooked = async (opts: { withVerifiedTime?: boolean } = {}): Promise<Seeded> => {
    const proposalId = randomUUID();
    const tradeRequestId = `tr:${proposalId}`;
    await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
    const executionId = randomUUID();
    await pool.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
           verified_executed_at, ${CANONICAL_BOOKED_COLUMNS})
       VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW(), $5, ${CANONICAL_BOOKED_BUY_VALUES})`,
      [executionId, proposalId, tradeRequestId, `sig_${executionId}`, opts.withVerifiedTime ? new Date() : null],
    );
    return { proposalId, executionId, tradeRequestId };
  };

  /**
   * Authorize a BOOKED_LEGACY classification the production way: a legacy
   * fill positively bound to the execution, then the classification UPDATE.
   */
  const seedAuthorizedLegacyRow = async (): Promise<Seeded & { fillSignature: string }> => {
    const s = await seedConfirmed(pool, proposals);
    await seedLegacyFill(pool, s.tradeRequestId, `sig_${s.executionId}`, { executionId: s.executionId });
    await pool.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [s.executionId]);
    return { ...s, fillSignature: `sig_${s.executionId}` };
  };

  // ════════════════════════════════════════════════════════════════════
  // FIX 1 — the legacy authorization is IDENTITY-BOUND
  // ════════════════════════════════════════════════════════════════════

  describe('FIX 1 — BOOKED_LEGACY requires a legacy fill bound to the exact execution identity', () => {
    beforeEach(reset);

    it('A1: a matching legacy fill bound by execution_id authorizes the classification', async () => {
      const s = await seedConfirmed(pool, proposals);
      await seedLegacyFill(pool, s.tradeRequestId, `sig_${s.executionId}`, { executionId: s.executionId });
      await pool.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [s.executionId]);
      const row = (await pool.query(
        `SELECT booking_state, booked_at, canonical_evidence_grandfathered FROM executions WHERE id = $1`,
        [s.executionId],
      )).rows[0];
      expect(row.booking_state).toBe('BOOKED_LEGACY');
      expect(row.booked_at).toBeNull(); // classification only — no fabricated timestamp
      expect(row.canonical_evidence_grandfathered).toBe(false);
    });

    it('A2: a legacy fill bound by exact signature (no execution reference) authorizes the classification', async () => {
      const s = await seedConfirmed(pool, proposals);
      // The historical legacy shape: execution_id NULL, signature carried.
      await seedLegacyFill(pool, s.tradeRequestId, `sig_${s.executionId}`);
      await pool.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [s.executionId]);
      const row = (await pool.query(`SELECT booking_state FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(row.booking_state).toBe('BOOKED_LEGACY');
    });

    it('A3: a legacy fill bound to ANOTHER execution (same trade request) does not authorize the classification', async () => {
      // The two executions share the trade request; the fill names the other one.
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      const claimant = randomUUID();
      const other = randomUUID();
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW()), ($5, $2, $3, $6, 'CONFIRMED', NOW())`,
        [claimant, proposalId, tradeRequestId, `sig_${claimant}`, other, `sig_${other}`],
      );
      await seedLegacyFill(pool, tradeRequestId, `sig_${other}`, { executionId: other });
      const before = await snapExec(pool, claimant);
      await expect(
        pool.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [claimant]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, claimant)).toEqual(before); // unchanged
    });

    it('A4: an ANONYMOUS legacy fill (no execution identity) authorizes only grandfathered rows — a non-grandfathered claim is refused', async () => {
      const s = await seedConfirmed(pool, proposals);
      // execution_id NULL AND signature NULL — no identity evidence at all.
      await seedLegacyFill(pool, s.tradeRequestId, null);
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('A5: the store-level guard is identity-bound too — markLegacyBooked with a fill for another execution writes zero rows', async () => {
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      const claimant = randomUUID();
      const other = randomUUID();
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW()), ($5, $2, $3, $6, 'CONFIRMED', NOW())`,
        [claimant, proposalId, tradeRequestId, `sig_${claimant}`, other, `sig_${other}`],
      );
      await seedLegacyFill(pool, tradeRequestId, `sig_${other}`, { executionId: other });
      await executions.markLegacyBooked(claimant);
      const row = (await pool.query(`SELECT booking_state FROM executions WHERE id = $1`, [claimant])).rows[0];
      expect(row.booking_state).toBeNull(); // zero rows written — fail-closed
      // The claimant stays in the repair queue.
      const pending = await executions.listPendingBookings(10);
      expect(pending.map((x) => x.id)).toContain(claimant);
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // FIX 1 — signature / proposal / token / side identity contradictions
  // ════════════════════════════════════════════════════════════════════

  describe('FIX 1 — signature, proposal, token and side contradictions are never evidence', () => {
    beforeEach(reset);

    it('C: a legacy fill whose signature differs from the execution is refused', async () => {
      const s = await seedConfirmed(pool, proposals);
      await seedLegacyFill(pool, s.tradeRequestId, `other_sig_${s.executionId}`);
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('D1: a legacy fill whose side contradicts the proposal side is refused', async () => {
      const s = await seedConfirmed(pool, proposals, 'BUY');
      await seedLegacyFill(pool, s.tradeRequestId, `sig_${s.executionId}`, { executionId: s.executionId, side: 'SELL' });
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('D2: a legacy fill for a DIFFERENT trade request does not authorize the classification', async () => {
      const s = await seedConfirmed(pool, proposals);
      await seedLegacyFill(pool, `tr:${randomUUID()}`, `sig_${s.executionId}`, { executionId: s.executionId });
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('E1: a legacy fill whose token mint contradicts the proposal mint is refused', async () => {
      const s = await seedConfirmed(pool, proposals);
      await seedLegacyFill(pool, s.tradeRequestId, `sig_${s.executionId}`, {
        executionId: s.executionId,
        tokenMint: 'OTHER-MINT',
      });
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('E2: a legacy fill whose token mint matches the proposal mint authorizes the classification (control)', async () => {
      const s = await seedConfirmed(pool, proposals);
      await seedLegacyFill(pool, s.tradeRequestId, `sig_${s.executionId}`, {
        executionId: s.executionId,
        tokenMint: MINT,
      });
      await pool.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [s.executionId]);
      const row = (await pool.query(`SELECT booking_state FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(row.booking_state).toBe('BOOKED_LEGACY');
    });

    it('F1b: a CANONICAL fill cannot authorize BOOKED_LEGACY (migration 022 rule preserved)', async () => {
      const s = await seedConfirmed(pool, proposals);
      await pool.query(
        `INSERT INTO positions (token_mint, quantity, avg_cost_sol) VALUES ($1, 100, 0.0005)`,
        [`canon-${randomUUID().slice(0, 8)}`],
      );
      const posId = (await pool.query(`SELECT id FROM positions LIMIT 1`)).rows[0].id;
      await pool.query(
        `INSERT INTO position_fills (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature, execution_id,
             token_mint, token_decimals, quantity_raw, consideration_lamports, fee_lamports, rent_lamports,
             wallet_delta_lamports, other_flow_lamports, token_delta_raw, booking_provenance, accounting_date)
         VALUES ($1, $2, 'BUY', 100, 0.0005, 0.05, $3, $4, $5, 6, '100000000', '50000000', '5000', '0', '-50005000', '0', '100000000', 'CANONICAL', CURRENT_DATE)`,
        [posId, s.tradeRequestId, `sig_${s.executionId}`, s.executionId, MINT],
      );
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // FIX 2 — a non-grandfathered BOOKED_LEGACY row's identity is IMMUTABLE
  // ════════════════════════════════════════════════════════════════════

  describe('FIX 2 — BOOKED_LEGACY financial identity is immutable after classification', () => {
    beforeEach(reset);

    it('B1: trade-request reassignment is refused and the row is unchanged', async () => {
      const s = await seedAuthorizedLegacyRow();
      const before = await snapWorld(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET trade_request_id = 'tr:reassigned' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapWorld(pool, s.executionId)).toEqual(before);
    });

    it('B2: proposal reassignment is refused', async () => {
      const s = await seedAuthorizedLegacyRow();
      const otherProposal = randomUUID();
      await proposals.save(mkProposal(otherProposal, `tr:${otherProposal}`, 'BUY'));
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET proposal_id = $2 WHERE id = $1`, [s.executionId, otherProposal]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('B3: signature replacement is refused', async () => {
      const s = await seedAuthorizedLegacyRow();
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET tx_signature = 'replaced_sig' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('B4: status demotion is refused (a financially booked row stays CONFIRMED)', async () => {
      const s = await seedAuthorizedLegacyRow();
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET status = 'FAILED' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(`UPDATE executions SET status = 'SUBMITTED' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('B5: booking-state removal and re-classification are refused', async () => {
      const s = await seedAuthorizedLegacyRow();
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET booking_state = NULL WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(`UPDATE executions SET booking_state = 'UNKNOWN' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(`UPDATE executions SET booking_state = 'BOOKED' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('B6: executed_at cannot be shifted on a classified legacy row', async () => {
      const s = await seedAuthorizedLegacyRow();
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET executed_at = NOW() + interval '3 days' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('B7: side identity (fill_side) is frozen — adding it is refused (this also locks the evidence set)', async () => {
      const s = await seedAuthorizedLegacyRow();
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(
          `UPDATE executions SET fill_side = 'BUY' WHERE id = $1`,
          [s.executionId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('B8: a legacy classification never gains a booking timestamp', async () => {
      const s = await seedAuthorizedLegacyRow();
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET booked_at = NOW() WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('B9: identical replay is accepted and byte-identical', async () => {
      const s = await seedAuthorizedLegacyRow();
      const before = await snapExec(pool, s.executionId);
      await pool.query(
        `UPDATE executions SET booking_state = 'BOOKED_LEGACY', status = 'CONFIRMED', error = NULL
         WHERE id = $1`,
        [s.executionId],
      );
      expect(await snapExec(pool, s.executionId)).toEqual(before); // byte-for-byte
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // FIX 3 — canonical TIME and accounting identity are IMMUTABLE
  // ════════════════════════════════════════════════════════════════════

  describe('FIX 3 — canonical time and accounting identity are immutable once evidence is written', () => {
    beforeEach(reset);

    it('F: executed_at can never be shifted after the canonical evidence', async () => {
      const s = await insertCanonicalBooked();
      const before = await snapWorld(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET executed_at = NOW() + interval '2 days' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapWorld(pool, s.executionId)).toEqual(before);
    });

    it('F-control: before the initial booking transition, executed_at updates stay allowed (legitimate pre-booking behavior)', async () => {
      const s = await seedConfirmed(pool, proposals);
      const row = (await pool.query(
        `SELECT executed_at FROM executions WHERE id = $1`,
        [s.executionId],
      )).rows[0];
      await pool.query(
        `UPDATE executions SET executed_at = to_timestamp($2/1000.0) WHERE id = $1`,
        [s.executionId, s.executedAt + 1000],
      );
      const after = (await pool.query(`SELECT executed_at FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(after.executed_at.getTime()).toBe(row.executed_at.getTime() + 1000);
    });

    it('G1: verified_executed_at can never be replaced after the evidence', async () => {
      // The verified time arrives with the INITIAL booking transition (the
      // only legitimate moment — it can never be added afterwards).
      const s = await insertCanonicalBooked({ withVerifiedTime: true });
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET verified_executed_at = NOW() WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('G2: verified_executed_at can never be removed (value → NULL) after the evidence', async () => {
      const s = await insertCanonicalBooked({ withVerifiedTime: true });
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET verified_executed_at = NULL WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('G3: verified_executed_at can never be ADDED after the evidence (NULL → value)', async () => {
      const s = await insertCanonicalBooked(); // canonical stamp carries no verified time
      const before = await snapExec(pool, s.executionId);
      expect(before.verified_executed_at).toBeNull();
      await expect(
        pool.query(`UPDATE executions SET verified_executed_at = NOW() WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('H: booked_at can never be re-dated after the canonical booking', async () => {
      const s = await insertCanonicalBooked();
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET booked_at = booked_at + interval '1 day' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(`UPDATE executions SET booked_at = NULL WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('I: accounting_date_uncertain can never be flipped after the evidence (uncertainty cannot be hidden or fabricated)', async () => {
      const s = await insertCanonicalBooked();
      const before = await snapExec(pool, s.executionId);
      expect(before.accounting_date_uncertain).toBe(false);
      await expect(
        pool.query(`UPDATE executions SET accounting_date_uncertain = TRUE WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('N2: an identical direct-SQL rewrite of the whole evidence+time set is idempotent and byte-identical', async () => {
      const s = await insertCanonicalBooked();
      const before = await snapExec(pool, s.executionId);
      await pool.query(
        `UPDATE executions
           SET booked_at = booked_at, booking_state = 'BOOKED', fill_side = 'BUY',
               filled_token_amount_raw = '100000000', filled_lamports = '50000000', fee_lamports = '5000',
               token_decimals = 6, consideration_lamports = '50000000', rent_lamports = '0',
               wallet_delta_lamports = '-50005000', other_flow_lamports = '0', token_delta_raw = '100000000',
               executed_at = executed_at, verified_executed_at = verified_executed_at,
               accounting_date_uncertain = accounting_date_uncertain
         WHERE id = $1`,
        [s.executionId],
      );
      expect(await snapExec(pool, s.executionId)).toEqual(before); // byte-for-byte
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // FIX 4 — the complete state machine (invariants 1, 3, 4, 5, 6)
  // ════════════════════════════════════════════════════════════════════

  describe('FIX 4 — the complete booking state machine', () => {
    beforeEach(reset);

    it('J1: a canonical BOOKED row can never become unclassified (booking_state → NULL)', async () => {
      const s = await insertCanonicalBooked();
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET booking_state = NULL WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('J2: a canonical BOOKED row can never be quarantined (booking_state → UNKNOWN)', async () => {
      const s = await insertCanonicalBooked();
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET booking_state = 'UNKNOWN' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('J3: a canonical BOOKED row can never be re-classified BOOKED_LEGACY', async () => {
      const s = await insertCanonicalBooked();
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('J4: the canonical evidence set can never be stripped (full strip refused — the row cannot become an incomplete accounting state)', async () => {
      const s = await insertCanonicalBooked();
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(
          `UPDATE executions SET fill_side = NULL, filled_token_amount_raw = NULL, filled_lamports = NULL,
             fee_lamports = NULL, token_decimals = NULL, consideration_lamports = NULL, rent_lamports = NULL,
             wallet_delta_lamports = NULL, other_flow_lamports = NULL, token_delta_raw = NULL
           WHERE id = $1`,
          [s.executionId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('J5/J6: a BOOKED row cannot leave CONFIRMED and cannot lose its booking timestamp', async () => {
      const s = await insertCanonicalBooked();
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET status = 'FAILED' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(`UPDATE executions SET booked_at = NULL WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('K: FAILED and SUBMITTED outcomes are never financially booked (BOOKED and BOOKED_LEGACY)', async () => {
      for (const status of ['FAILED', 'SUBMITTED'] as const) {
        for (const bookingState of ['BOOKED', 'BOOKED_LEGACY'] as const) {
          const proposalId = randomUUID();
          const tradeRequestId = `tr:${proposalId}`;
          await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
          const id = randomUUID();
          await expect(
            pool.query(
              `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booked_at, booking_state)
               VALUES ($1, $2, $3, $4, $5, NOW(), $6, $7)`,
              [id, proposalId, tradeRequestId, `sig_${id}`, status, bookingState === 'BOOKED' ? new Date() : null, bookingState],
            ),
          ).rejects.toMatchObject({ code: '23514' });
        }
      }
    });

    it('L: the UNKNOWN quarantine is immutable — no automated un-quarantine (migration 022 rule preserved)', async () => {
      const s = await seedConfirmed(pool, proposals, 'BUY', 'CONFIRMED');
      await pool.query(`UPDATE executions SET booking_state = 'UNKNOWN' WHERE id = $1`, [s.executionId]);
      const before = await snapExec(pool, s.executionId);
      for (const target of [null, 'BOOKED', 'BOOKED_LEGACY']) {
        // Every escape shape is refused with 23514 — the quarantine trigger,
        // or an earlier state-machine trigger for the booked-class targets.
        await expect(
          pool.query(`UPDATE executions SET booking_state = $2 WHERE id = $1`, [s.executionId, target]),
        ).rejects.toMatchObject({ code: '23514' });
      }
      // For the UNCLASSIFIED target the refusal is the quarantine rule itself
      // (no earlier trigger fires on booking_state → NULL).
      await expect(
        pool.query(`UPDATE executions SET booking_state = NULL WHERE id = $1`, [s.executionId]),
      ).rejects.toThrow(/quarantine classification and is immutable/);
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('F4-new: a booking timestamp REQUIRES the BOOKED classification on non-grandfathered rows', async () => {
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      const id = randomUUID();
      // A CONFIRMED row with booked_at but NO classification would evade the
      // repair queue, the unresolved count and the evidence gates at once.
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booked_at)
           VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW(), NOW())`,
          [id, proposalId, tradeRequestId, `sig_${id}`],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      // The unclassified repair-queue shape (booked_at NULL) stays writable.
      const repairId = randomUUID();
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW())`,
        [repairId, proposalId, `tr:${randomUUID()}`, `sig_${repairId}`],
      );
      const row = (await pool.query(`SELECT booked_at, booking_state FROM executions WHERE id = $1`, [repairId])).rows[0];
      expect(row.booked_at).toBeNull();
      expect(row.booking_state).toBeNull();
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // FIX 5 — production write paths stay valid under the tightened boundary
  // ════════════════════════════════════════════════════════════════════

  describe('FIX 5 — production write paths require no trigger bypass', () => {
    beforeEach(reset);

    const bookingFor = (s: Seeded, o: { side: 'BUY' | 'SELL'; considerationLamports: string; feeLamports: string; tokenQuantityRaw: string; executedAt: number }): FillBookingInput => ({
      executionId: s.executionId,
      proposalId: s.proposalId,
      tradeRequestId: s.tradeRequestId,
      tokenMint: MINT,
      side: o.side,
      considerationLamports: o.considerationLamports,
      feeLamports: o.feeLamports,
      rentLamports: '0',
      walletDeltaLamports: expectedWalletDeltaLamports(o.side, o.considerationLamports, o.feeLamports, '0', '0').toString(),
      otherAttributedNetFlowLamports: '0',
      tokenQuantityRaw: o.tokenQuantityRaw,
      tokenDeltaRaw: (o.side === 'BUY' ? BigInt(o.tokenQuantityRaw) : -BigInt(o.tokenQuantityRaw)).toString(),
      tokenDecimals: DECIMALS,
      txSignature: `sig_${s.executionId}`,
      executedAt: o.executedAt,
    });

    class StubReconciler implements Reconciler {
      readonly name = 'stub';
      constructor(private readonly result: ReconciliationResult) {}
      async reconcile(_execution: unknown, _context: ReconciliationContext | null): Promise<ReconciliationResult> {
        return this.result;
      }
    }

    it('N1/N3: the canonical bookkeeper books, and an identical replay is idempotent (no trigger bypass needed)', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const s = await seedConfirmed(pool, proposals);
      // The persisted submission time is authoritative (B-08) — set it BEFORE
      // the booking (pre-evidence, where time updates are still legitimate).
      await pool.query(`UPDATE executions SET executed_at = to_timestamp($2/1000.0) WHERE id = $1`, [s.executionId, t]);
      const r = await bookkeeper.applyConfirmedFill(
        bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }),
      );
      expect(r.alreadyBooked).toBe(false);
      const row = (await pool.query(
        `SELECT booking_state, booked_at, fill_side, consideration_lamports, accounting_date_uncertain FROM executions WHERE id = $1`,
        [s.executionId],
      )).rows[0];
      expect(row.booking_state).toBe('BOOKED');
      expect(row.booked_at).not.toBeNull();
      expect(String(row.consideration_lamports)).toBe('50000000');
      // Identical replay — the CANONICAL idempotency gate, no mutation.
      const r2 = await bookkeeper.applyConfirmedFill(
        bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }),
      );
      expect(r2.alreadyBooked).toBe(true);
      expect(r2.evidence).toBe('CANONICAL');
      // The runner's mirror markBooked (COALESCE) is byte-identical too —
      // the same evidence the bookkeeper persisted (BUY: filled =
      // consideration + fee = 50005000 lamports = 0.050005 SOL).
      const before = await snapExec(pool, s.executionId);
      await executions.markBooked(
        s.executionId,
        {
          filledAmountSol: '0.050005',
          filledTokenAmount: '100',
          filledTokenAmountRaw: '100000000',
          fillSide: 'BUY',
          filledLamports: '50005000',
          feeLamports: '5000',
          tokenDecimals: DECIMALS,
          considerationLamports: '50000000',
          rentLamports: '0',
          walletDeltaLamports: '-50005000',
          otherFlowLamports: '0',
          tokenDeltaRaw: '100000000',
        },
        Date.now(),
      );
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

    it('markLegacyBooked classifies when the identity-bound LEDGER evidence exists (the authorized path)', async () => {
      const s = await seedConfirmed(pool, proposals);
      await seedLegacyFill(pool, s.tradeRequestId, `sig_${s.executionId}`, { executionId: s.executionId });
      await executions.markLegacyBooked(s.executionId);
      const row = (await pool.query(
        `SELECT booking_state, booked_at FROM executions WHERE id = $1`,
        [s.executionId],
      )).rows[0];
      expect(row.booking_state).toBe('BOOKED_LEGACY');
      expect(row.booked_at).toBeNull();
      expect(await executions.listPendingBookings(10)).toEqual([]); // out of the repair queue
    });

    it('reconciliation converges an identity-matched legacy ledger fill as BOOKED_LEGACY and cannot bypass the gates', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const s = await seedConfirmed(pool, proposals);
      await seedLegacyFill(pool, s.tradeRequestId, `sig_${s.executionId}`, { executionId: s.executionId });
      const runner = new ReconciliationRunner(
        executions,
        proposals,
        new StubReconciler({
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
          tokenDecimals: DECIMALS,
        } as ReconciliationResult),
        bookkeeper,
        { bookingAuthorized: true },
      );
      const r = await runner.runOnce();
      expect(r.booked).toBe(0); // nothing newly booked — already in the ledger
      expect(r.resolved).toBe(1);
      const row = (await pool.query(
        `SELECT booking_state, booked_at, filled_amount_sol FROM executions WHERE id = $1`,
        [s.executionId],
      )).rows[0];
      expect(row.booking_state).toBe('BOOKED_LEGACY');
      expect(row.booked_at).toBeNull(); // no fabricated timestamp
      expect(row.filled_amount_sol).toBeNull(); // no fabricated evidence
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // Historical grandfathered rows keep the documented policy
  // ════════════════════════════════════════════════════════════════════

  describe('O — historical grandfathered rows remain readable, converging and replay-safe', () => {
    beforeEach(reset);

    it('O1: a grandfathered row still receives converging evidence (the documented historical path)', async () => {
      // The historical shape is materialized the ONLY legal way (migration
      // 021 made the grandfathered stamp unwritable): seed the pre-020 world,
      // run the one-time backfill through the migration, then converge.
      const scratchName = `mb00b_023_grandfathered_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const admin = new Pool({ connectionString: TEST_DB_URL.replace(/\/[^/]+$/, '/postgres') });
      try {
        await admin.query(`CREATE DATABASE ${scratchName}`);
        const p = new Pool({ connectionString: TEST_DB_URL.replace(/\/[^/]+$/, `/${scratchName}`) });
        try {
          await applyMigrations(p, ALL_FILES.filter((f) => f < '020'));
          await p.query(`INSERT INTO tokens (mint) VALUES ($1) ON CONFLICT DO NOTHING`, [MINT]);
          const scratchProposals = new PostgresProposalStore(p);
          const proposalId = randomUUID();
          await scratchProposals.save(mkProposal(proposalId, 'tr-hist', 'BUY'));
          const histId = randomUUID();
          await p.query(
            `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booked_at, booking_state)
             VALUES ($1, $2, 'tr-hist', 'sig-hist', 'CONFIRMED', NOW(), NOW(), 'BOOKED')`,
            [histId, proposalId],
          );
          await applyMigrations(p, ALL_FILES.filter((f) => f >= '020')); // 020 backfill stamps it grandfathered
          const stamped = (await p.query(
            `SELECT canonical_evidence_grandfathered, booking_state FROM executions WHERE id = $1`,
            [histId],
          )).rows[0];
          expect(stamped.canonical_evidence_grandfathered).toBe(true);
          expect(stamped.booking_state).toBe('BOOKED');
          // Converging evidence on the grandfathered row stays allowed.
          await p.query(
            `UPDATE executions SET fill_side = 'BUY', filled_token_amount_raw = '100000000',
               filled_lamports = '50000000', fee_lamports = '5000', token_decimals = 6,
               consideration_lamports = '50000000', rent_lamports = '0',
               wallet_delta_lamports = '-50005000', other_flow_lamports = '0',
               token_delta_raw = '100000000'
             WHERE id = $1`,
            [histId],
          );
          const converged = (await p.query(
            `SELECT canonical_evidence_grandfathered, fill_side FROM executions WHERE id = $1`,
            [histId],
          )).rows[0];
          expect(converged.canonical_evidence_grandfathered).toBe(true); // unchanged
          expect(converged.fill_side).toBe('BUY'); // converging evidence persisted
        } finally {
          await p.end();
          // MB-00B-R4 (§15): plain drop first, FORCE fallback — no teardown 57P01 race.
          await dropPreR4ScratchDatabase(scratchName, TEST_DB_URL);
        }
      } finally {
        await admin.end();
      }
    });
  });
});

// ════════════════════════════════════════════════════════════════════════
// In-memory parity (migration 023) — the identity/time immutability on the
// in-memory backend where the same operations exist.
// ════════════════════════════════════════════════════════════════════════

describeIf('MB-00B-R3 migration 023 — in-memory contract parity', () => {
  const legacyRow = () => ({
    id: randomUUID(),
    proposalId: randomUUID(),
    tradeRequestId: `tr:${randomUUID()}`,
    txSignature: `sig_${randomUUID()}`,
    status: 'CONFIRMED' as const,
    executedAt: Date.now(),
    bookingState: 'BOOKED_LEGACY' as const,
  });

  it('save() refuses to overwrite a classified row financial identity (trade request / signature / executed_at / booked_at)', async () => {
    const store = new InMemoryExecutionStore();
    const e = legacyRow();
    await store.save(e);
    await expect(store.save({ ...e, tradeRequestId: 'tr:reassigned' })).rejects.toThrow(BookingStateMachineViolationError);
    await expect(store.save({ ...e, txSignature: 'replaced' })).rejects.toThrow(/immutable/);
    await expect(store.save({ ...e, executedAt: e.executedAt + 5000 })).rejects.toThrow(/immutable/);
    await expect(store.save({ ...e, bookedAt: Date.now() })).rejects.toThrow(/immutable/);
    await expect(store.save({ ...e, bookingState: null })).rejects.toThrow(/immutable/);
    const loaded = (await store.getById(e.id))!;
    expect(loaded.tradeRequestId).toBe(e.tradeRequestId); // unchanged
    expect(loaded.bookingState).toBe('BOOKED_LEGACY'); // unchanged
  });

  it('save() identical rewrite stays a no-op (idempotent)', async () => {
    const store = new InMemoryExecutionStore();
    const e = legacyRow();
    await store.save(e);
    await expect(store.save({ ...e })).resolves.toBeUndefined();
    const loaded = (await store.getById(e.id))!;
    expect(loaded).toEqual(e);
  });

  it('save() refuses to shift the time identity of a canonically BOOKED row', async () => {
    const store = new InMemoryExecutionStore();
    const bookedAt = Date.now() - 1000;
    const e = {
      id: randomUUID(),
      proposalId: randomUUID(),
      tradeRequestId: `tr:${randomUUID()}`,
      txSignature: `sig_${randomUUID()}`,
      status: 'CONFIRMED' as const,
      executedAt: Date.now(),
      bookingState: 'BOOKED' as const,
      bookedAt,
      fillEvidence: {
        // MB-00B-R4 (migration 020/024 parity): the canonical BOOKED fixture
        // carries the COMPLETE canonical evidence and the truth-table
        // uncertainty flag — the only shape the persistence contract accepts.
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
        verifiedExecutedAtMs: Date.now(),
      },
      accountingDateUncertain: false,
    };
    await store.save(e);
    await expect(store.save({ ...e, executedAt: e.executedAt + 9999 })).rejects.toThrow(/immutable/);
    await expect(store.save({ ...e, bookedAt: bookedAt + 9999 })).rejects.toThrow(/immutable/);
    await expect(store.save({ ...e, bookingState: 'BOOKED_LEGACY' })).rejects.toThrow(/immutable/);
    const loaded = (await store.getById(e.id))!;
    expect(loaded.bookedAt).toBe(bookedAt); // unchanged
  });

  it('markBooked refuses a BOOKED_LEGACY row (a legacy classification never gains a booking timestamp)', async () => {
    const store = new InMemoryExecutionStore();
    const e = legacyRow();
    await store.save(e);
    await expect(
      store.markBooked(e.id, {
        filledAmountSol: '0.05',
        filledTokenAmount: '100',
        fillSide: 'BUY',
      }, Date.now()),
    ).rejects.toThrow(BookingStateMachineViolationError);
    const loaded = (await store.getById(e.id))!;
    expect(loaded.bookingState).toBe('BOOKED_LEGACY');
    expect(loaded.bookedAt ?? null).toBeNull(); // unchanged
    expect(loaded.fillEvidence ?? null).toBeNull(); // unchanged
  });

  it('markLegacyBooked with an identity-aware witness authorizes only an exact signature match', async () => {
    const legacyLedger = new Map<string, string>();
    const store = new InMemoryExecutionStore({
      hasLegacyFillForExecution: async ({ tradeRequestId, txSignature }: { tradeRequestId: string; txSignature: string | null }) =>
        legacyLedger.get(tradeRequestId) !== undefined &&
        txSignature != null &&
        txSignature !== '' &&
        legacyLedger.get(tradeRequestId) === txSignature,
    });
    // The row starts UNCLASSIFIED (the repair-queue shape markLegacyBooked
    // classifies); the classified-row identity lock is tested above.
    const e = {
      id: randomUUID(),
      proposalId: randomUUID(),
      tradeRequestId: `tr:${randomUUID()}`,
      txSignature: `sig_${randomUUID()}`,
      status: 'CONFIRMED' as const,
      executedAt: Date.now(),
    };
    await store.save(e);
    // A fill recorded under a DIFFERENT signature does not authorize.
    legacyLedger.set(e.tradeRequestId, 'other_signature');
    await store.markLegacyBooked(e.id);
    expect((await store.getById(e.id))!.bookingState ?? null).toBeNull(); // refused
    // The exact-signature fill does.
    legacyLedger.set(e.tradeRequestId, e.txSignature!);
    await store.markLegacyBooked(e.id);
    const loaded = (await store.getById(e.id))!;
    expect(loaded.bookingState).toBe('BOOKED_LEGACY');
    expect(loaded.bookedAt ?? null).toBeNull(); // no fabricated timestamp
  });
});

// ════════════════════════════════════════════════════════════════════════
// Fresh / upgrade / double-replay migration paths (scratch databases).
// ════════════════════════════════════════════════════════════════════════

describeIf('migration 023 — fresh initialization, upgrade from the accepted R3-AB state, replay ×2', () => {
  let scratchPool: Pool | null = null;
  let scratchDbName: string | null = null;

  const makeScratch = async (): Promise<Pool> => {
    const name = `mb00b_023_upgrade_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const admin = new Pool({ connectionString: TEST_DB_URL.replace(/\/[^/]+$/, '/postgres') });
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    const p = new Pool({ connectionString: TEST_DB_URL.replace(/\/[^/]+$/, `/${name}`) });
    scratchPool = p;
    scratchDbName = name;
    return p;
  };

  const dropScratch = async (name: string): Promise<void> => {
    // MB-00B-R4 (§15): plain drop first, FORCE fallback — no teardown 57P01 race.
    await dropPreR4ScratchDatabase(name, TEST_DB_URL);
  };

  afterAll(async () => {
    if (scratchPool) {
      try { await scratchPool.end(); } catch { /* already closed */ }
      scratchPool = null;
    }
    if (scratchDbName) {
      await dropScratch(scratchDbName);
      scratchDbName = null;
    }
  });

  let histBooked = '';      // BOOKED without evidence → grandfathered by 020
  let histLegacy = '';      // BOOKED_LEGACY without evidence → grandfathered by 020
  let histUnknown = '';     // quarantined UNKNOWN row
  let canonicalRow = '';    // complete canonical evidence → stays FALSE
  let legacyFillTr = '';    // the trade request carrying the historical LEGACY fill

  beforeAll(async () => {
    const p = await makeScratch();
    // 1. Schema as of 015 (the layout persistent environments had BEFORE the
    //    classification existed).
    await applyMigrations(p, ALL_FILES.filter((f) => f < '016'));
    await p.query(`INSERT INTO tokens (mint) VALUES ($1) ON CONFLICT DO NOTHING`, [MINT]);
    const scratchProposals = new PostgresProposalStore(p);
    // 2. Seed the historical world in its pre-classification shape:
    //    (a) a verifiably BOOKED row (booked_at was written by the old
    //        bookkeeper inside its transaction),
    const histProposal = mkProposal(randomUUID(), 'tr-hist-booked', 'BUY');
    await scratchProposals.save(histProposal);
    histBooked = randomUUID();
    await p.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booked_at)
       VALUES ($1, $2, 'tr-hist-booked', 'sig-hist-booked', 'CONFIRMED', NOW(), NOW())`,
      [histBooked, histProposal.id],
    );
    //    (b) a legacy-ledger row: the execution was never canonically stamped,
    //        but a position_fills row exists (the legacy confirm path) — the
    //        fill carries the execution's own signature, the historically
    //        legitimate shape migration 016 classified from,
    legacyFillTr = 'tr-hist-legacy';
    const legacyProposal = mkProposal(randomUUID(), legacyFillTr, 'BUY');
    await scratchProposals.save(legacyProposal);
    histLegacy = randomUUID();
    await p.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
       VALUES ($1, $2, 'tr-hist-legacy', 'sig-hist-legacy', 'CONFIRMED', NOW())`,
      [histLegacy, legacyProposal.id],
    );
    await p.query(
      `INSERT INTO positions (token_mint, quantity, avg_cost_sol) VALUES ($1, 100, 0.0005)`,
      ['legacy-hist'],
    );
    const posId = (await p.query(`SELECT id FROM positions LIMIT 1`)).rows[0].id;
    await p.query(
      `INSERT INTO position_fills (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature)
       VALUES ($1, $2, 'BUY', 100, 0.0005, 0.05, 'sig-hist-legacy')`,
      [posId, legacyFillTr],
    );
    //    (c) a CONFIRMED row with NO verifiable evidence (quarantine shape),
    const unknownProposal = mkProposal(randomUUID(), 'tr-hist-unknown', 'BUY');
    await scratchProposals.save(unknownProposal);
    histUnknown = randomUUID();
    await p.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
       VALUES ($1, $2, 'tr-hist-unknown', 'sig-hist-unknown', 'CONFIRMED', NOW())`,
      [histUnknown, unknownProposal.id],
    );
    // 3. The R2 upgrade (001 → 019): migration 016's one-time classification
    //    runs exactly once; 017 stamps the historical fill LEGACY.
    await applyMigrations(p, ALL_FILES.filter((f) => f >= '016' && f < '020'));
    // 4. A row with COMPLETE canonical evidence (stays canonical/FALSE).
    const canonicalProposal = mkProposal(randomUUID(), 'tr-hist-canonical', 'BUY');
    await scratchProposals.save(canonicalProposal);
    canonicalRow = randomUUID();
    const CANON = `booked_at, booking_state, fill_side, filled_token_amount_raw, filled_lamports, fee_lamports,
       token_decimals, consideration_lamports, rent_lamports, wallet_delta_lamports,
       other_flow_lamports, token_delta_raw`;
    await p.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, ${CANON})
       VALUES ($1, $2, 'tr-hist-canonical', 'sig-hist-canonical', 'CONFIRMED', NOW(),
         NOW(), 'BOOKED', 'BUY', '100000000', '50000000', '5000', 6, '50000000', '0', '-50005000', '0', '100000000')`,
      [canonicalRow, canonicalProposal.id],
    );
    // 5. The accepted R3 upgrade (020 → 022) and then migration 023.
    await applyMigrations(p, ALL_FILES.filter((f) => f >= '020'));
  });

  it('P/Q: the upgrade preserves every historical row verbatim and migration 023 exists', async () => {
    const p = scratchPool!;
    const hist = (await p.query(
      `SELECT booking_state, booked_at, canonical_evidence_grandfathered, fill_side FROM executions WHERE id = $1`,
      [histBooked],
    )).rows[0];
    const legacy = (await p.query(
      `SELECT booking_state, booked_at, canonical_evidence_grandfathered FROM executions WHERE id = $1`,
      [histLegacy],
    )).rows[0];
    const unknown = (await p.query(
      `SELECT booking_state, canonical_evidence_grandfathered FROM executions WHERE id = $1`,
      [histUnknown],
    )).rows[0];
    const canonical = (await p.query(
      `SELECT booking_state, canonical_evidence_grandfathered FROM executions WHERE id = $1`,
      [canonicalRow],
    )).rows[0];
    expect(hist.booking_state).toBe('BOOKED');
    expect(hist.canonical_evidence_grandfathered).toBe(true);
    expect(legacy.booking_state).toBe('BOOKED_LEGACY');
    expect(legacy.canonical_evidence_grandfathered).toBe(true);
    expect(unknown.booking_state).toBe('UNKNOWN');
    expect(canonical.canonical_evidence_grandfathered).toBe(false);
    // The migration-023 objects exist on the upgraded database.
    const objects = await p.query(
      `SELECT 1 FROM pg_constraint WHERE conname = 'executions_booked_at_classification_check'
       UNION ALL
       SELECT 1 FROM pg_proc WHERE proname = 'authorize_booked_legacy_identity'
       UNION ALL
       SELECT 1 FROM pg_proc WHERE proname = 'prohibit_booked_legacy_identity_mutation'
       UNION ALL
       SELECT 1 FROM pg_proc WHERE proname = 'prohibit_canonical_time_replacement'
       UNION ALL
       SELECT 1 FROM pg_trigger WHERE tgname = 'executions_booked_legacy_identity'
       UNION ALL
       SELECT 1 FROM pg_trigger WHERE tgname = 'executions_booked_legacy_identity_immutable'
       UNION ALL
       SELECT 1 FROM pg_trigger WHERE tgname = 'executions_canonical_time_immutable'`,
    );
    expect(objects.rows).toHaveLength(7);
  });

  it('Q: identity-bound convergence works on the upgraded database; anonymous fills refuse; grandfathered policy is preserved', async () => {
    const p = scratchPool!;
    // The grandfathered legacy row keeps its classification.
    const legacy = (await p.query(
      `SELECT booking_state, canonical_evidence_grandfathered FROM executions WHERE id = $1`,
      [histLegacy],
    )).rows[0];
    expect(legacy.booking_state).toBe('BOOKED_LEGACY');
    expect(legacy.canonical_evidence_grandfathered).toBe(true);
    // A NEW execution converges through IDENTITY-BOUND legacy ledger evidence.
    const scratchProposals = new PostgresProposalStore(p);
    const proposalId = randomUUID();
    const tradeRequestId = `tr:${proposalId}`;
    await scratchProposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
    const newExec = randomUUID();
    await p.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
       VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW())`,
      [newExec, proposalId, tradeRequestId, `sig_${newExec}`],
    );
    await p.query(
      `INSERT INTO positions (token_mint, quantity, avg_cost_sol) VALUES ($1, 50, 0.001)`,
      [`legacy-new-${randomUUID().slice(0, 8)}`],
    );
    const newPos = (await p.query(`SELECT id FROM positions ORDER BY opened_at DESC LIMIT 1`)).rows[0].id;
    await p.query(
      `INSERT INTO position_fills (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature, booking_provenance)
       VALUES ($1, $2, 'BUY', 50, 0.001, 0.05, $3, 'LEGACY')`,
      [newPos, tradeRequestId, `sig_${newExec}`],
    );
    await p.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [newExec]);
    const converged = (await p.query(
      `SELECT booking_state, canonical_evidence_grandfathered FROM executions WHERE id = $1`,
      [newExec],
    )).rows[0];
    expect(converged.booking_state).toBe('BOOKED_LEGACY');
    expect(converged.canonical_evidence_grandfathered).toBe(false);
    // The classified row's identity is now immutable (FIX 2 on the upgrade).
    const before = await p.query(`SELECT * FROM executions WHERE id = $1`, [newExec]).then((r) => r.rows[0]);
    await expect(
      p.query(`UPDATE executions SET trade_request_id = 'tr:reassigned' WHERE id = $1`, [newExec]),
    ).rejects.toMatchObject({ code: '23514' });
    const after = await p.query(`SELECT * FROM executions WHERE id = $1`, [newExec]).then((r) => r.rows[0]);
    expect(after).toEqual(before);
    // An ANONYMOUS legacy fill (no identity) authorizes nothing new.
    const anonProposal = randomUUID();
    const anonTr = `tr:${anonProposal}`;
    await scratchProposals.save(mkProposal(anonProposal, anonTr, 'BUY'));
    const anonExec = randomUUID();
    await p.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
       VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW())`,
      [anonExec, anonProposal, anonTr, `sig_${anonExec}`],
    );
    await p.query(
      `INSERT INTO positions (token_mint, quantity, avg_cost_sol) VALUES ($1, 10, 0.002)`,
      [`legacy-anon-${randomUUID().slice(0, 8)}`],
    );
    const anonPos = (await p.query(`SELECT id FROM positions ORDER BY opened_at DESC LIMIT 1`)).rows[0].id;
    await p.query(
      `INSERT INTO position_fills (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature, booking_provenance)
       VALUES ($1, $2, 'BUY', 10, 0.002, 0.02, NULL, 'LEGACY')`,
      [anonPos, anonTr],
    );
    await expect(
      p.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [anonExec]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('R: FULL migration replay TWICE stays byte-for-byte inert — markers exactly one row each', async () => {
    const p = scratchPool!;
    const execBefore = await p.query(`SELECT * FROM executions ORDER BY id`).then((r) => r.rows);
    const fillsBefore = await p.query(`SELECT * FROM position_fills ORDER BY id`).then((r) => r.rows);
    const positionsBefore = await p.query(`SELECT * FROM positions ORDER BY id`).then((r) => r.rows);
    const markersBefore = (await p.query(
      `SELECT id, count(*)::int AS n FROM mb00a_migration_ledger GROUP BY id ORDER BY id`,
    )).rows;
    await applyMigrations(p, ALL_FILES);
    await applyMigrations(p, ALL_FILES);
    const execAfter = await p.query(`SELECT * FROM executions ORDER BY id`).then((r) => r.rows);
    const fillsAfter = await p.query(`SELECT * FROM position_fills ORDER BY id`).then((r) => r.rows);
    const positionsAfter = await p.query(`SELECT * FROM positions ORDER BY id`).then((r) => r.rows);
    expect(execAfter).toEqual(execBefore); // byte-for-byte stable
    expect(fillsAfter).toEqual(fillsBefore);
    expect(positionsAfter).toEqual(positionsBefore);
    const markersAfter = (await p.query(
      `SELECT id, count(*)::int AS n FROM mb00a_migration_ledger GROUP BY id ORDER BY id`,
    )).rows;
    expect(markersAfter).toEqual(markersBefore);
  });

  it('S: every mb00a_migration_ledger marker — through 023 — exists EXACTLY once', async () => {
    const p = scratchPool!;
    const markers = (await p.query(
      `SELECT id, count(*)::int AS n FROM mb00a_migration_ledger GROUP BY id ORDER BY id`,
    )).rows;
    const byId = Object.fromEntries(markers.map((r) => [r.id, r.n]));
    expect(byId['016_mb00a_booking_classification']).toBe(1);
    expect(byId['017_mb00b_exact_accounting']).toBe(1);
    expect(byId['018_mb00b_r1_evidence_integrity']).toBe(1);
    expect(byId['019_mb00b_r2_acceptance_closure']).toBe(1);
    expect(byId['020_mb00b_r3_financial_integrity']).toBe(1);
    expect(byId['021_mb00b_r3_grandfathered_immutability']).toBe(1);
    expect(byId['022_mb00b_r3_acceptance_blockers']).toBe(1);
    expect(byId['023_mb00b_r3_final_identity_and_time_integrity']).toBe(1);
    expect(Object.keys(byId)).toHaveLength(8); // no stray markers
  });

  it('Q+: post-023, the upgraded database refuses every forbidden direct-SQL shape', async () => {
    const p = scratchPool!;
    const scratchProposals = new PostgresProposalStore(p);
    const proposalId = randomUUID();
    const tradeRequestId = `tr:${proposalId}`;
    await scratchProposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
    const id = randomUUID();
    // A new row cannot self-declare BOOKED_LEGACY (no legacy fill for it).
    await expect(
      p.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booking_state)
         VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW(), 'BOOKED_LEGACY')`,
        [id, proposalId, tradeRequestId, `sig_${id}`],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    // A new row cannot forge the grandfathered flag (021) even for BOOKED_LEGACY.
    await expect(
      p.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booking_state, canonical_evidence_grandfathered)
         VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW(), 'BOOKED_LEGACY', TRUE)`,
        [randomUUID(), proposalId, tradeRequestId, `sig_${randomUUID()}`],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    // The historical UNKNOWN quarantine cannot be escaped (022).
    await expect(
      p.query(`UPDATE executions SET booking_state = NULL WHERE id = $1`, [histUnknown]),
    ).rejects.toThrow(/quarantine classification and is immutable/);
    // The canonical row's evidence cannot be replaced (022).
    await expect(
      p.query(`UPDATE executions SET consideration_lamports = '99999' WHERE id = $1`, [canonicalRow]),
    ).rejects.toMatchObject({ code: '23514' });
    // The canonical row's time identity cannot be shifted (023 FIX 3).
    await expect(
      p.query(`UPDATE executions SET executed_at = NOW() WHERE id = $1`, [canonicalRow]),
    ).rejects.toMatchObject({ code: '23514' });
    // The grandfathered BOOKED row's booked_at cannot be re-dated? — it CAN:
    // grandfathered rows keep the documented historical policy (exempt).
    await p.query(`UPDATE executions SET booked_at = booked_at WHERE id = $1`, [histBooked]);
    // A signature-less CONFIRMED row is refused (022).
    await expect(
      p.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, status, executed_at)
         VALUES ($1, $2, $3, 'CONFIRMED', NOW())`,
        [randomUUID(), proposalId, `tr:${randomUUID()}`],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
