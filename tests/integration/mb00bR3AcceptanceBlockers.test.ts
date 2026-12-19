/**
 * MB-00B-R3 ACCEPTANCE BLOCKER — closing the remaining database bypasses
 * (migration 022), REAL PostgreSQL 16.
 *
 * Migration 021 closed the grandfathered-flag forgery; the independent
 * acceptance audit identified FOUR further direct-SQL bypasses, each closed
 * by migration 022 AT THE DATABASE BOUNDARY:
 *
 *   FIX 1 — BOOKED_LEGACY bypass: a new row could self-declare
 *     booking_state = 'BOOKED_LEGACY' without canonical evidence, without
 *     booked_at and without a corresponding ledger fill, evading
 *     listPendingBookings(), the unresolved-accounting counts and the
 *     canonical-evidence gates. Migration 022 reserves BOOKED_LEGACY for the
 *     accepted classification paths: the one-time historical migration
 *     classification (grandfathered) and the ledger-evidence convergence (a
 *     LEGACY-provenance position_fills row for the same trade request).
 *
 *   FIX 2 — booking state / execution status state machine: financially
 *     booked classes require the verified CONFIRMED outcome, BOOKED requires
 *     its booking timestamp, and the UNKNOWN quarantine is immutable.
 *
 *   FIX 3 — canonical evidence immutability: a complete canonical evidence
 *     set can no longer be REPLACED by another (contradictory) complete set
 *     — the signature, side, quantities, deltas, fees, consideration, rent,
 *     wallet delta, other flows, decimals and execution identity of a
 *     non-grandfathered evidence-bearing row are immutable; identical
 *     rewrites stay idempotent; grandfathered convergence stays allowed.
 *
 *   FIX 4 — signature validation: NULL / empty / whitespace-only signatures
 *     are refused for verified network outcomes, canonical ledger fills and
 *     the expense ledger (grandfathered historical rows, UNKNOWN-status
 *     post-submit network errors and pre-broadcast FAILED rows are the
 *     documented exemptions).
 *
 *   FIX 5 — write-path audit: markBooked stays valid; markLegacyBooked
 *     refuses unauthorized classifications; reconciliation converges only
 *     through the bookkeeper; in-memory contracts match the durable
 *     PostgreSQL boundary.
 *
 * Also proves: fresh migration 001→022, upgrade from the accepted R2/R3
 * state, and FULL migration replay (×2) stay byte-for-byte inert; every
 * mb00a_migration_ledger marker remains exactly one row.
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
 * A COMPLETE canonical BOOKED execution shape — the only legal non-
 * grandfathered booking stamp (migration 020 evidence + migration 021
 * identity + migration 022 state machine).
 */
const CANONICAL_BOOKED_COLUMNS =
  `booked_at, booking_state, fill_side, filled_token_amount_raw, filled_lamports, fee_lamports,
   token_decimals, consideration_lamports, rent_lamports, wallet_delta_lamports,
   other_flow_lamports, token_delta_raw`;
const CANONICAL_BOOKED_BUY_VALUES =
  `NOW(), 'BOOKED', 'BUY', '100000000', '50000000', '5000', 6, '50000000', '0', '-50005000', '0', '100000000'`;

/** Materialize the LEGACY ledger fill that authorizes a BOOKED_LEGACY classification. */
const seedLegacyFill = async (
  pool: Pool,
  tradeRequestId: string,
  signature: string | null,
): Promise<void> => {
  await pool.query(
    `INSERT INTO positions (token_mint, quantity, avg_cost_sol)
     VALUES ($1, 100, 0.0005)`,
    [`legacy-${randomUUID().slice(0, 8)}`],
  );
  const posId = (await pool.query(`SELECT id FROM positions ORDER BY opened_at DESC LIMIT 1`)).rows[0].id;
  await pool.query(
    `INSERT INTO position_fills (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature, booking_provenance)
     VALUES ($1, $2, 'BUY', 100, 0.0005, 0.05, $3, 'LEGACY')`,
    [posId, tradeRequestId, signature],
  );
};

describeIf('MB-00B-R3 migration 022 — the remaining direct-SQL bypasses closed at the DB boundary', () => {
  let pool: Pool;
  let proposals: PostgresProposalStore;
  let executions: PostgresExecutionStore;

  beforeAll(async () => {
    // MB-00B-R4: the suite runs on its OWN scratch database (created at
    // the pinned pre-R4 migration set) — deterministic isolation from the
    // other suites and from any 024 boundary objects on the shared DB.
    const scratch = await createPreR4ScratchDatabase('r3ab', TEST_DB_URL);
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

  /** Insert a proposal + a complete canonical BOOKED execution via direct SQL. */
  const insertCanonicalBooked = async (): Promise<Seeded> => {
    const proposalId = randomUUID();
    const tradeRequestId = `tr:${proposalId}`;
    await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
    const executionId = randomUUID();
    await pool.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
           ${CANONICAL_BOOKED_COLUMNS})
       VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW(), ${CANONICAL_BOOKED_BUY_VALUES})`,
      [executionId, proposalId, tradeRequestId, `sig_${executionId}`],
    );
    return { proposalId, executionId, tradeRequestId };
  };

  // ════════════════════════════════════════════════════════════════════
  // FIX 1 — BOOKED_LEGACY is reserved for the accepted classification paths
  // ════════════════════════════════════════════════════════════════════

  describe('FIX 1 — a new execution cannot self-declare BOOKED_LEGACY', () => {
    beforeEach(reset);

    it('a NEW BOOKED_LEGACY row with NO evidence (no ledger fill) is refused', async () => {
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booking_state)
           VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW(), 'BOOKED_LEGACY')`,
          [randomUUID(), proposalId, tradeRequestId, `sig_${randomUUID()}`],
        ),
      ).rejects.toThrow(/BOOKED_LEGACY is reserved for the accepted historical\/legacy classification paths/);
      expect((await pool.query(`SELECT count(*)::int AS n FROM executions`)).rows[0].n).toBe(0);
    });

    it('a NEW BOOKED_LEGACY row with COMPLETE canonical evidence but no historical classification is refused', async () => {
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booked_at,
               fill_side, filled_token_amount_raw, filled_lamports, fee_lamports, token_decimals,
               consideration_lamports, rent_lamports, wallet_delta_lamports, other_flow_lamports, token_delta_raw,
               booking_state)
           VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW(), NOW(),
               'BUY', '100000000', '50000000', '5000', 6, '50000000', '0', '-50005000', '0', '100000000',
               'BOOKED_LEGACY')`,
          [randomUUID(), proposalId, tradeRequestId, `sig_${randomUUID()}`],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      expect((await pool.query(`SELECT count(*)::int AS n FROM executions`)).rows[0].n).toBe(0);
    });

    it('a NEW BOOKED_LEGACY row with canonical_evidence_grandfathered = TRUE is refused (021 flag forgery ban)', async () => {
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booking_state, canonical_evidence_grandfathered)
           VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW(), 'BOOKED_LEGACY', TRUE)`,
          [randomUUID(), proposalId, tradeRequestId, `sig_${randomUUID()}`],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      expect((await pool.query(`SELECT count(*)::int AS n FROM executions`)).rows[0].n).toBe(0);
    });

    it('a NEW BOOKED_LEGACY row IS accepted through the ledger-evidence convergence path (LEGACY fill present)', async () => {
      const s = await seedConfirmed(pool, proposals);
      // MB-00B-R3 (migration 023): the authorization is IDENTITY-BOUND — the
      // fixture carries the execution's own signature, exactly the shape the
      // canonical bookkeeper's LEDGER verdict verifies before the executor /
      // reconciliation runner call markLegacyBooked.
      await seedLegacyFill(pool, s.tradeRequestId, `sig_${s.executionId}`);
      await pool.query(
        `UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`,
        [s.executionId],
      );
      const row = (await pool.query(
        `SELECT booking_state, booked_at, canonical_evidence_grandfathered FROM executions WHERE id = $1`,
        [s.executionId],
      )).rows[0];
      expect(row.booking_state).toBe('BOOKED_LEGACY');
      expect(row.booked_at).toBeNull(); // classification only — no fabricated timestamp
      expect(row.canonical_evidence_grandfathered).toBe(false); // the live convergence path, NOT the migration class
    });

    it('the convergence path requires LEGACY provenance — a CANONICAL fill does not authorize BOOKED_LEGACY', async () => {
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
      await expect(
        pool.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // FIX 2 — booking state / execution status state machine
  // ════════════════════════════════════════════════════════════════════

  describe('FIX 2 — the booking state machine is bound at the database boundary', () => {
    beforeEach(reset);

    const seedWith = async (status: string, bookingState: string | null, withBookedAt: boolean): Promise<string> => {
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      const id = randomUUID();
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booked_at, booking_state)
         VALUES ($1, $2, $3, $4, $5, NOW(), $6, $7)`,
        [id, proposalId, tradeRequestId, `sig_${id}`, status, withBookedAt ? new Date() : null, bookingState],
      );
      return id;
    };

    it('BOOKED with status FAILED is refused', async () => {
      await expect(seedWith('FAILED', 'BOOKED', true)).rejects.toMatchObject({ code: '23514' });
    });

    it('BOOKED with status SUBMITTED is refused (SUBMITTED is never financially booked)', async () => {
      await expect(seedWith('SUBMITTED', 'BOOKED', true)).rejects.toMatchObject({ code: '23514' });
    });

    it('BOOKED with status UNKNOWN is refused (an unclear outcome is never financially booked)', async () => {
      await expect(seedWith('UNKNOWN', 'BOOKED', true)).rejects.toMatchObject({ code: '23514' });
    });

    it('BOOKED without booked_at is refused (a booking stamp without its booking timestamp)', async () => {
      await expect(seedWith('CONFIRMED', 'BOOKED', false)).rejects.toMatchObject({ code: '23514' });
    });

    it('BOOKED_LEGACY with status FAILED is refused', async () => {
      await expect(seedWith('FAILED', 'BOOKED_LEGACY', false)).rejects.toMatchObject({ code: '23514' });
    });

    it('BOOKED_LEGACY with status SUBMITTED is refused', async () => {
      await expect(seedWith('SUBMITTED', 'BOOKED_LEGACY', false)).rejects.toMatchObject({ code: '23514' });
    });

    it('the valid canonical combination is accepted (CONFIRMED + booked_at + BOOKED + complete evidence)', async () => {
      const s = await insertCanonicalBooked();
      const row = (await pool.query(`SELECT status, booking_state, booked_at, fill_side FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(row.status).toBe('CONFIRMED');
      expect(row.booking_state).toBe('BOOKED');
      expect(row.booked_at).not.toBeNull();
      expect(row.fill_side).toBe('BUY');
    });

    it('a FAILED execution may exist WITHOUT a booking classification (pre-broadcast shape stays writable)', async () => {
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, status, executed_at)
         VALUES ($1, $2, $3, 'FAILED', NOW())`,
        [randomUUID(), proposalId, tradeRequestId],
      );
      const row = (await pool.query(`SELECT status, booking_state FROM executions`)).rows[0];
      expect(row.status).toBe('FAILED');
      expect(row.booking_state).toBeNull();
    });

    it('a financially booked row can never leave the CONFIRMED state (FAILED demotion refused)', async () => {
      const booked = await insertCanonicalBooked();
      await expect(
        pool.query(`UPDATE executions SET status = 'FAILED' WHERE id = $1`, [booked.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      const row = (await pool.query(`SELECT status FROM executions WHERE id = $1`, [booked.executionId])).rows[0];
      expect(row.status).toBe('CONFIRMED'); // original state preserved
    });

    describe('the UNKNOWN quarantine is immutable — no automated un-quarantine', () => {
      let quarantinedId = '';
      let quarantinedTr = '';

      beforeEach(async () => {
        const proposalId = randomUUID();
        quarantinedTr = `tr:${proposalId}`;
        await proposals.save(mkProposal(proposalId, quarantinedTr, 'BUY'));
        quarantinedId = randomUUID();
        await pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booking_state)
           VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW(), 'UNKNOWN')`,
          [quarantinedId, proposalId, quarantinedTr, `sig_${quarantinedId}`],
        );
      });

      it.each([
        ['NULL', 'NULL'],
        ["'BOOKED'", "'BOOKED'"],
        ["'BOOKED_LEGACY'", "'BOOKED_LEGACY'"],
      ])('UNKNOWN → %s is refused and the row stays quarantined', async (_label, targetLiteral) => {
        // Whichever gate fires first (the quarantine trigger, the 020
        // evidence gate, or the BOOKED_LEGACY classification trigger), the
        // write is refused with 23514 and the row is untouched.
        await expect(
          pool.query(`UPDATE executions SET booking_state = ${targetLiteral} WHERE id = $1`, [quarantinedId]),
        ).rejects.toMatchObject({ code: '23514' });
        const row = (await pool.query(`SELECT booking_state FROM executions WHERE id = $1`, [quarantinedId])).rows[0];
        expect(row.booking_state).toBe('UNKNOWN'); // row untouched
      });

      it('the quarantine refusal carries the immutability contract when the classification gate is not the first refuser', async () => {
        await expect(
          pool.query(`UPDATE executions SET booking_state = NULL WHERE id = $1`, [quarantinedId]),
        ).rejects.toThrow(/quarantine classification and is immutable/);
      });

      it('writes that do not change the quarantine state stay allowed (compatibility)', async () => {
        await pool.query(`UPDATE executions SET error = 'review-note' WHERE id = $1`, [quarantinedId]);
        const row = (await pool.query(`SELECT booking_state, error FROM executions WHERE id = $1`, [quarantinedId])).rows[0];
        expect(row.booking_state).toBe('UNKNOWN');
        expect(row.error).toBe('review-note');
      });
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // FIX 3 — canonical evidence is IMMUTABLE once written (non-grandfathered)
  // ════════════════════════════════════════════════════════════════════

  describe('FIX 3 — canonical evidence cannot be replaced after it is written', () => {
    beforeEach(reset);

    it('complete canonical evidence is accepted once (the initial unbooked → BOOKED write)', async () => {
      const s = await insertCanonicalBooked();
      const row = (await pool.query(`SELECT booking_state, fill_side, consideration_lamports FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(row.booking_state).toBe('BOOKED');
      expect(row.fill_side).toBe('BUY');
      expect(String(row.consideration_lamports)).toBe('50000000');
    });

    it('an identical replay of the evidence is idempotent (accepted, row unchanged)', async () => {
      const s = await insertCanonicalBooked();
      const before = (await pool.query(`SELECT * FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      await pool.query(
        `UPDATE executions SET booked_at = booked_at, booking_state = booking_state,
           fill_side = 'BUY', filled_token_amount_raw = '100000000', filled_lamports = '50000000',
           fee_lamports = '5000', token_decimals = 6, consideration_lamports = '50000000',
           rent_lamports = '0', wallet_delta_lamports = '-50005000', other_flow_lamports = '0',
           token_delta_raw = '100000000'
         WHERE id = $1`,
        [s.executionId],
      );
      const after = (await pool.query(`SELECT * FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(after).toEqual(before);
    });

    it('a contradictory complete evidence update is rejected and the original row is preserved', async () => {
      const s = await insertCanonicalBooked();
      const before = (await pool.query(`SELECT * FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      await expect(
        pool.query(
          `UPDATE executions SET fill_side = 'SELL', filled_token_amount_raw = '200000000', filled_lamports = '60000000',
             fee_lamports = '6000', token_decimals = 6, consideration_lamports = '60000000', rent_lamports = '0',
             wallet_delta_lamports = '59940000', other_flow_lamports = '0', token_delta_raw = '-200000000'
           WHERE id = $1`,
          [s.executionId],
        ),
      ).rejects.toThrow(/canonical fill evidence is IMMUTABLE once written/);
      const after = (await pool.query(`SELECT * FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(after).toEqual(before);
    });

    it('signature replacement is rejected', async () => {
      const s = await insertCanonicalBooked();
      await expect(
        pool.query(`UPDATE executions SET tx_signature = 'sig_replaced' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('side replacement is rejected', async () => {
      const s = await insertCanonicalBooked();
      await expect(
        pool.query(`UPDATE executions SET fill_side = 'SELL' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('token quantity / token delta replacement is rejected', async () => {
      const s = await insertCanonicalBooked();
      await expect(
        pool.query(`UPDATE executions SET filled_token_amount_raw = '999' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(`UPDATE executions SET token_delta_raw = '-999' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('fee / wallet delta / rent / consideration / other-flow / decimals replacement is rejected', async () => {
      const s = await insertCanonicalBooked();
      for (const [field, value] of [
        ['fee_lamports', "'9999'"],
        ['wallet_delta_lamports', "'-9999'"],
        ['rent_lamports', "'99'"],
        ['consideration_lamports', "'9999'"],
        ['other_flow_lamports', "'99'"],
        ['token_decimals', '9'],
      ] as const) {
        await expect(
          pool.query(`UPDATE executions SET ${field} = ${value} WHERE id = $1`, [s.executionId]),
        ).rejects.toMatchObject({ code: '23514' });
      }
      const row = (await pool.query(`SELECT fee_lamports, wallet_delta_lamports, token_decimals FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(String(row.fee_lamports)).toBe('5000'); // original evidence preserved
      expect(String(row.wallet_delta_lamports)).toBe('-50005000');
      expect(row.token_decimals).toBe(DECIMALS);
    });

    it('execution identity (proposal / trade request) replacement is rejected', async () => {
      const s = await insertCanonicalBooked();
      const otherProposal = randomUUID();
      await proposals.save(mkProposal(otherProposal, `tr:${otherProposal}`, 'SELL'));
      await expect(
        pool.query(`UPDATE executions SET proposal_id = $1 WHERE id = $2`, [otherProposal, s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(`UPDATE executions SET trade_request_id = $1 WHERE id = $2`, [`tr:${otherProposal}`, s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('stripping evidence field-by-field is rejected (the all-or-nothing row cannot be dismantled)', async () => {
      const s = await insertCanonicalBooked();
      await expect(
        pool.query(`UPDATE executions SET filled_lamports = NULL WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // FIX 4 — signature validation
  // ════════════════════════════════════════════════════════════════════

  describe('FIX 4 — NULL / empty / whitespace-only signatures are refused', () => {
    beforeEach(reset);

    const insertWithSignature = async (status: string, signature: string | null): Promise<void> => {
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, $4, $5, NOW())`,
        [randomUUID(), proposalId, tradeRequestId, signature, status],
      );
    };

    it('a CONFIRMED row with a NULL signature is refused', async () => {
      await expect(insertWithSignature('CONFIRMED', null)).rejects.toMatchObject({ code: '23514' });
    });

    it('a CONFIRMED row with an EMPTY signature is refused', async () => {
      await expect(insertWithSignature('CONFIRMED', '')).rejects.toMatchObject({ code: '23514' });
    });

    it('a CONFIRMED row with a WHITESPACE-ONLY signature is refused (btrim)', async () => {
      await expect(insertWithSignature('CONFIRMED', '   ')).rejects.toMatchObject({ code: '23514' });
    });

    it('a SUBMITTED row with a NULL signature is refused', async () => {
      await expect(insertWithSignature('SUBMITTED', null)).rejects.toMatchObject({ code: '23514' });
    });

    it('a SUBMITTED row with a whitespace-only signature is refused', async () => {
      await expect(insertWithSignature('SUBMITTED', ' \t ')).rejects.toMatchObject({ code: '23514' });
    });

    it('an UNKNOWN-status row with a NULL signature is accepted (post-submit network-error contract)', async () => {
      await expect(insertWithSignature('UNKNOWN', null)).resolves.toBeUndefined();
      const row = (await pool.query(`SELECT status FROM executions`)).rows[0];
      expect(row.status).toBe('UNKNOWN');
    });

    it('a FAILED row with a NULL signature is accepted (pre-broadcast failure contract)', async () => {
      await expect(insertWithSignature('FAILED', null)).resolves.toBeUndefined();
      const row = (await pool.query(`SELECT status FROM executions`)).rows[0];
      expect(row.status).toBe('FAILED');
    });

    it('a CONFIRMED row cannot be demoted to a whitespace signature via UPDATE', async () => {
      const s = await seedConfirmed(pool, proposals);
      await expect(
        pool.query(`UPDATE executions SET tx_signature = '   ' WHERE id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
      const row = (await pool.query(`SELECT tx_signature FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(row.tx_signature).toBe(`sig_${s.executionId}`);
    });

    it('a CANONICAL ledger fill with an empty/whitespace signature is refused', async () => {
      const s = await seedConfirmed(pool, proposals);
      await pool.query(
        `INSERT INTO positions (token_mint, quantity, avg_cost_sol) VALUES ($1, 100, 0.0005)`,
        [`sig-test-${randomUUID().slice(0, 8)}`],
      );
      const posId = (await pool.query(`SELECT id FROM positions LIMIT 1`)).rows[0].id;
      await expect(
        pool.query(
          `INSERT INTO position_fills (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature, execution_id,
               token_mint, token_decimals, quantity_raw, consideration_lamports, fee_lamports, rent_lamports,
               wallet_delta_lamports, other_flow_lamports, token_delta_raw, booking_provenance, accounting_date)
           VALUES ($1, $2, 'BUY', 100, 0.0005, 0.05, '   ', $3, $4, 6, '100', '50000000', '5000', '0', '-50005000', '0', '100000000', 'CANONICAL', CURRENT_DATE)`,
          [posId, s.tradeRequestId, s.executionId, MINT],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('a LEGACY ledger fill keeps its historical nullable/empty signature shape', async () => {
      await expect(seedLegacyFill(pool, `tr:${randomUUID()}`, '')).resolves.toBeUndefined();
      const row = (await pool.query(`SELECT booking_provenance, signature FROM position_fills`)).rows[0];
      expect(row.booking_provenance).toBe('LEGACY');
      expect(row.signature).toBe('');
    });

    it('the expense ledger refuses an empty/whitespace signature', async () => {
      const s = await seedConfirmed(pool, proposals, 'BUY', 'FAILED');
      await expect(
        pool.query(
          `INSERT INTO failed_transaction_expenses (execution_id, proposal_id, trade_request_id, tx_signature, fee_lamports, accounting_date)
           VALUES ($1, $2, $3, '   ', 5000, CURRENT_DATE)`,
          [s.executionId, s.proposalId, s.tradeRequestId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // FIX 5 — production write paths stay valid / reconciliation cannot bypass
  // ════════════════════════════════════════════════════════════════════

  describe('FIX 5 — production write paths under the tightened boundary', () => {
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

    it('markBooked remains valid: the canonical bookkeeper books and an identical replay is idempotent', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const s = await seedConfirmed(pool, proposals);
      // The persisted submission time is authoritative (B-08) — the booking
      // input carries the row's own executed_at.
      await pool.query(`UPDATE executions SET executed_at = to_timestamp($2/1000.0) WHERE id = $1`, [s.executionId, t]);
      const r = await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      expect(r.alreadyBooked).toBe(false);
      const row = (await pool.query(`SELECT booking_state, booked_at, fill_side, consideration_lamports FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(row.booking_state).toBe('BOOKED');
      expect(row.booked_at).not.toBeNull();
      expect(String(row.consideration_lamports)).toBe('50000000');
      // Identical replay — LEDGER convergence free, idempotent.
      const r2 = await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      expect(r2.alreadyBooked).toBe(true);
      expect(r2.evidence).toBe('CANONICAL');
    });

    it('markLegacyBooked cannot create an unauthorized legacy classification (store-level EXISTS guard)', async () => {
      const s = await seedConfirmed(pool, proposals);
      await executions.markLegacyBooked(s.executionId); // no legacy fill → refused
      const row = (await pool.query(`SELECT booking_state FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(row.booking_state).toBeNull(); // zero rows written
      // The row stays in the repair queue — the bypass is closed.
      const pending = await executions.listPendingBookings(10);
      expect(pending.map((x) => x.id)).toContain(s.executionId);
    });

    it('markLegacyBooked classifies when the LEDGER evidence exists (the authorized path)', async () => {
      const s = await seedConfirmed(pool, proposals);
      await seedLegacyFill(pool, s.tradeRequestId, `sig_${s.executionId}`);
      await executions.markLegacyBooked(s.executionId);
      const row = (await pool.query(`SELECT booking_state, booked_at FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(row.booking_state).toBe('BOOKED_LEGACY');
      expect(row.booked_at).toBeNull();
      expect(await executions.listPendingBookings(10)).toEqual([]); // out of the repair queue
    });

    it('reconciliation converges a legacy ledger fill as BOOKED_LEGACY and cannot bypass the gates', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const s = await seedConfirmed(pool, proposals);
      await seedLegacyFill(pool, s.tradeRequestId, `sig_${s.executionId}`);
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
      const row = (await pool.query(`SELECT booking_state, booked_at, filled_amount_sol FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(row.booking_state).toBe('BOOKED_LEGACY');
      expect(row.booked_at).toBeNull(); // no fabricated timestamp
      expect(row.filled_amount_sol).toBeNull(); // no fabricated evidence
    });

    it('the migration-022 objects exist after the fresh full-migration path', async () => {
      const objects = await pool.query(
        `SELECT 1 FROM pg_constraint WHERE conname = 'executions_booking_state_machine_check'
         UNION ALL
         SELECT 1 FROM pg_constraint WHERE conname = 'executions_booked_timestamp_check'
         UNION ALL
         SELECT 1 FROM pg_constraint WHERE conname = 'executions_signature_identity_check'
         UNION ALL
         SELECT 1 FROM pg_constraint WHERE conname = 'position_fills_canonical_signature_check'
         UNION ALL
         SELECT 1 FROM pg_constraint WHERE conname = 'failed_expenses_signature_check'
         UNION ALL
         SELECT 1 FROM pg_proc WHERE proname = 'enforce_booked_legacy_classification'
         UNION ALL
         SELECT 1 FROM pg_proc WHERE proname = 'prohibit_quarantine_escape'
         UNION ALL
         SELECT 1 FROM pg_proc WHERE proname = 'prohibit_canonical_evidence_replacement'
         UNION ALL
         SELECT 1 FROM pg_trigger WHERE tgname = 'executions_booked_legacy_classification'
         UNION ALL
         SELECT 1 FROM pg_trigger WHERE tgname = 'executions_quarantine_immutable'
         UNION ALL
         SELECT 1 FROM pg_trigger WHERE tgname = 'executions_canonical_evidence_immutable'
         UNION ALL
         SELECT 1 FROM mb00a_migration_ledger WHERE id = '022_mb00b_r3_acceptance_blockers'`,
      );
      expect(objects.rows).toHaveLength(12);
    });
  });
});

// ════════════════════════════════════════════════════════════════════════
// In-memory parity (migration 022) — the same contracts on the in-memory
// backend where the facts are observable.
// ════════════════════════════════════════════════════════════════════════

describeIf('MB-00B-R3 migration 022 — in-memory contract parity', () => {
  it('save() refuses a financially-booked classification on a non-CONFIRMED row', async () => {
    const store = new InMemoryExecutionStore();
    await expect(
      store.save({
        id: randomUUID(),
        proposalId: randomUUID(),
        tradeRequestId: `tr:${randomUUID()}`,
        txSignature: `sig_${randomUUID()}`,
        status: 'FAILED',
        executedAt: Date.now(),
        bookingState: 'BOOKED',
        bookedAt: Date.now(),
      }),
    ).rejects.toThrow(BookingStateMachineViolationError);
    await expect(
      store.save({
        id: randomUUID(),
        proposalId: randomUUID(),
        tradeRequestId: `tr:${randomUUID()}`,
        txSignature: `sig_${randomUUID()}`,
        status: 'SUBMITTED',
        executedAt: Date.now(),
        bookingState: 'BOOKED_LEGACY',
      }),
    ).rejects.toThrow(/never financially booked/);
  });

  it('save() refuses a BOOKED stamp without its booking timestamp', async () => {
    const store = new InMemoryExecutionStore();
    await expect(
      store.save({
        id: randomUUID(),
        proposalId: randomUUID(),
        tradeRequestId: `tr:${randomUUID()}`,
        txSignature: `sig_${randomUUID()}`,
        status: 'CONFIRMED',
        executedAt: Date.now(),
        bookingState: 'BOOKED',
        bookedAt: undefined,
      }),
    ).rejects.toThrow(/requires booked_at/);
  });

  it('updateStatus refuses to demote a financially-booked row out of CONFIRMED', async () => {
    const store = new InMemoryExecutionStore();
    const id = randomUUID();
    await store.save({
      id,
      proposalId: randomUUID(),
      tradeRequestId: `tr:${randomUUID()}`,
      txSignature: `sig_${id}`,
      status: 'CONFIRMED',
      executedAt: Date.now(),
      bookingState: 'BOOKED',
      bookedAt: Date.now(),
      fillEvidence: {
        // MB-00B-R4 (migration 020/024 parity): the canonical BOOKED fixture
        // carries the COMPLETE canonical evidence and the truth-table
        // uncertainty flag — the only shape the persistence contract accepts.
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
        verifiedExecutedAtMs: Date.now(),
      },
      accountingDateUncertain: false,
    });
    await expect(store.updateStatus(id, 'FAILED', 'x')).rejects.toThrow(BookingStateMachineViolationError);
    const e = await store.getById(id);
    expect(e!.status).toBe('CONFIRMED'); // unchanged
  });

  it('markLegacyBooked with an injected witness refuses unauthorized classifications and authorizes ledger-backed ones', async () => {
    // MB-00B-R3 (migration 023): the witness is IDENTITY-AWARE — it records
    // (trade request, signature) pairs and authorizes only an exact
    // signature match, the in-memory twin of migration 023's
    // executions_booked_legacy_identity trigger.
    const legacyLedger = new Map<string, string>();
    const store = new InMemoryExecutionStore({
      hasLegacyFillForExecution: async ({ tradeRequestId, txSignature }: { tradeRequestId: string; txSignature: string | null }) =>
        legacyLedger.get(tradeRequestId) !== undefined &&
        txSignature != null &&
        txSignature !== '' &&
        legacyLedger.get(tradeRequestId) === txSignature,
    });
    const unauthorized = {
      id: randomUUID(),
      proposalId: randomUUID(),
      tradeRequestId: `tr:${randomUUID()}`,
      txSignature: `sig_${randomUUID()}`,
      status: 'CONFIRMED' as const,
      executedAt: Date.now(),
    };
    await store.save(unauthorized);
    await store.markLegacyBooked(unauthorized.id);
    expect((await store.getById(unauthorized.id))!.bookingState ?? null).toBeNull(); // refused

    const authorized = {
      id: randomUUID(),
      proposalId: randomUUID(),
      tradeRequestId: `tr:${randomUUID()}`,
      txSignature: `sig_${randomUUID()}`,
      status: 'CONFIRMED' as const,
      executedAt: Date.now(),
    };
    await store.save(authorized);
    legacyLedger.set(authorized.tradeRequestId, authorized.txSignature!); // the LEDGER evidence arrives (identity-bound)
    await store.markLegacyBooked(authorized.id);
    const e = await store.getById(authorized.id);
    expect(e!.bookingState).toBe('BOOKED_LEGACY');
    expect(e!.bookedAt ?? null).toBeNull(); // no fabricated timestamp
  });
});

// ════════════════════════════════════════════════════════════════════════
// Fresh / upgrade / double-replay migration paths (scratch databases).
// ════════════════════════════════════════════════════════════════════════

describeIf('migration 022 — fresh initialization, upgrade from the accepted R2/R3 state, replay ×2', () => {
  let scratchPool: Pool | null = null;
  let scratchDbName: string | null = null;

  const makeScratch = async (): Promise<Pool> => {
    const name = `mb00b_022_upgrade_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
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
    // 2. Seed the historical world in its pre-classification shape — the rows
    //    migration 016 then classifies exactly once:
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
    //        but a position_fills row exists (the legacy confirm path),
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
    await p.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, ${CANONICAL_BOOKED_COLUMNS})
       VALUES ($1, $2, 'tr-hist-canonical', 'sig-hist-canonical', 'CONFIRMED', NOW(), ${CANONICAL_BOOKED_BUY_VALUES})`,
      [canonicalRow, canonicalProposal.id],
    );
    // 5. The accepted R3 upgrade (020 + 021) and then migration 022.
    await applyMigrations(p, ALL_FILES.filter((f) => f >= '020'));
  });

  it('the upgrade classifies history exactly once and migration 022 preserves every historical row verbatim', async () => {
    const p = scratchPool!;
    const hist = (await p.query(`SELECT booking_state, booked_at, canonical_evidence_grandfathered, fill_side FROM executions WHERE id = $1`, [histBooked])).rows[0];
    const legacy = (await p.query(`SELECT booking_state, booked_at, canonical_evidence_grandfathered FROM executions WHERE id = $1`, [histLegacy])).rows[0];
    const unknown = (await p.query(`SELECT booking_state, canonical_evidence_grandfathered FROM executions WHERE id = $1`, [histUnknown])).rows[0];
    const canonical = (await p.query(`SELECT booking_state, canonical_evidence_grandfathered FROM executions WHERE id = $1`, [canonicalRow])).rows[0];
    expect(hist.booking_state).toBe('BOOKED');
    expect(hist.canonical_evidence_grandfathered).toBe(true);
    expect(legacy.booking_state).toBe('BOOKED_LEGACY');
    expect(legacy.canonical_evidence_grandfathered).toBe(true);
    expect(unknown.booking_state).toBe('UNKNOWN');
    expect(canonical.canonical_evidence_grandfathered).toBe(false);
    // Every marker — through 022 — exists EXACTLY once (MB-00A marker contract).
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
  });

  it('historical grandfathered BOOKED_LEGACY rows remain readable and convergence stays permitted on the upgraded database', async () => {
    const p = scratchPool!;
    // The historical grandfathered row is untouched by the classification.
    const legacy = (await p.query(`SELECT booking_state, canonical_evidence_grandfathered FROM executions WHERE id = $1`, [histLegacy])).rows[0];
    expect(legacy.booking_state).toBe('BOOKED_LEGACY');
    expect(legacy.canonical_evidence_grandfathered).toBe(true);
    // The grandfathered row still receives converging evidence (the documented
    // grandfathered path — migration 022's immutability exempts it).
    await p.query(
      `UPDATE executions SET fill_side = 'BUY', filled_token_amount_raw = '100000000',
         filled_lamports = '50000000', fee_lamports = '5000', token_decimals = 6,
         consideration_lamports = '50000000', rent_lamports = '0',
         wallet_delta_lamports = '-50005000', other_flow_lamports = '0',
         token_delta_raw = '100000000'
       WHERE id = $1`,
      [histBooked],
    );
    const hist = (await p.query(`SELECT canonical_evidence_grandfathered, fill_side FROM executions WHERE id = $1`, [histBooked])).rows[0];
    expect(hist.canonical_evidence_grandfathered).toBe(true); // unchanged
    expect(hist.fill_side).toBe('BUY'); // converging evidence persisted
    // A NEW execution on the upgraded database converges through the legacy
    // ledger evidence (the legitimate reconciliation behavior is preserved).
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
    const converged = (await p.query(`SELECT booking_state, canonical_evidence_grandfathered FROM executions WHERE id = $1`, [newExec])).rows[0];
    expect(converged.booking_state).toBe('BOOKED_LEGACY');
    expect(converged.canonical_evidence_grandfathered).toBe(false);
  });

  it('FULL migration replay TWICE stays byte-for-byte inert — markers exactly one row each', async () => {
    const p = scratchPool!;
    const execBefore = await p.query(`SELECT * FROM executions ORDER BY id`).then((r) => r.rows);
    const fillsBefore = await p.query(`SELECT * FROM position_fills ORDER BY id`).then((r) => r.rows);
    const markersBefore = (await p.query(
      `SELECT id, count(*)::int AS n FROM mb00a_migration_ledger GROUP BY id ORDER BY id`,
    )).rows;
    await applyMigrations(p, ALL_FILES);
    await applyMigrations(p, ALL_FILES);
    const execAfter = await p.query(`SELECT * FROM executions ORDER BY id`).then((r) => r.rows);
    const fillsAfter = await p.query(`SELECT * FROM position_fills ORDER BY id`).then((r) => r.rows);
    expect(execAfter).toEqual(execBefore); // byte-for-byte stable
    expect(fillsAfter).toEqual(fillsBefore);
    const markersAfter = (await p.query(
      `SELECT id, count(*)::int AS n FROM mb00a_migration_ledger GROUP BY id ORDER BY id`,
    )).rows;
    expect(markersAfter).toEqual(markersBefore);
    const byId = Object.fromEntries(markersAfter.map((r) => [r.id, r.n]));
    expect(byId['022_mb00b_r3_acceptance_blockers']).toBe(1);
  });

  it('post-022, the upgraded database refuses every forbidden direct-SQL shape', async () => {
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
    // The historical UNKNOWN quarantine cannot be escaped.
    await expect(
      p.query(`UPDATE executions SET booking_state = NULL WHERE id = $1`, [histUnknown]),
    ).rejects.toThrow(/quarantine classification and is immutable/);
    // The canonical row's evidence cannot be replaced.
    await expect(
      p.query(`UPDATE executions SET consideration_lamports = '99999' WHERE id = $1`, [canonicalRow]),
    ).rejects.toMatchObject({ code: '23514' });
    // A signature-less CONFIRMED row is refused.
    await expect(
      p.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, status, executed_at)
         VALUES ($1, $2, $3, 'CONFIRMED', NOW())`,
        [randomUUID(), proposalId, `tr:${randomUUID()}`],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
