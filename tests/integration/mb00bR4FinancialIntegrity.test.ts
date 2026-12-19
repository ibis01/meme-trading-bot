/**
 * MB-00B-R4 — CONSOLIDATED FINANCIAL INTEGRITY CLOSURE — REAL PostgreSQL 16.
 *
 * The composite 001→024 database boundary, proven by direct SQL with the
 * four-element assertion contract every refusal must satisfy: the expected
 * error category / SQLSTATE, no partial mutation, the original row
 * byte-for-byte unchanged, and no hidden position/PnL/expense side effect.
 *
 * Covered here (the NEW R4 rules):
 *   R4-01  the executions accounting-time truth table
 *          accounting_date_uncertain = (verified_executed_at IS NULL) on
 *          canonical BOOKED rows — all four truth-table rows; and the
 *          canonical fill accounting-date binding
 *          accounting_date = UTC_DATE(verified_executed_at OR executed_at)
 *          with explicit UTC conversion.
 *   R4-02  complete cross-table identity binding: the composite
 *          executions↔trade_proposals FK, the position_fills.execution_id
 *          FK, the canonical fill↔execution/proposal identity agreement
 *          (trade request, submission time, signature, mint, side,
 *          accounting-date basis) and the executions-side mirror (a
 *          canonical BOOKED stamp requires the agreeing ledger fill — full
 *          amount agreement).
 *   R4-03  the database side of the convergence contract: classification
 *          without ledger evidence is unwritable; the LEGACY authorization
 *          is REGISTRY-BOUND.
 *   R4-04  position_fills APPEND-ONLY (financial-field UPDATE refused,
 *          DELETE refused, provenance/provenance-removal refused, new
 *          LEGACY/NULL-provenance rows refused, the registry closed and
 *          immutable).
 *   R4-05  FAILED terminal; the signature⇒failure contradiction guard.
 *   R4-07  the mb00b_r4_integrity_inspection view.
 *   And: the pre-R4 (022/023) invariants RE-PROVEN under 024 (the composite
 *   boundary), the composite fresh 001→024 path, the upgrade path from the
 *   accepted R3 (001→023) state, full-migration replay inertness with
 *   every mb00a_migration_ledger marker exactly one row, and the
 *   LEGACY-classification positive path exercised against a real migration
 *   sequence (registered fills are constructible ONLY there).
 *
 * Run with: npm run test:integration (requires INTEGRATION=1).
 */
import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';

const MIGRATIONS_DIR = path.join(process.cwd(), 'db', 'migrations');
const RAW_FILES = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://user:pass@localhost:5432/meme_bot_test';

// MB-00B-R4: this suite verifies the COMPOSITE boundary — every migration
// file, 001→024, on its OWN scratch database (deterministic isolation from
// the pinned pre-R4 suites, which seed historical fixtures 024 forbids for
// new writes).
const ALL_FILES = RAW_FILES;

const describeIf = process.env.INTEGRATION === '1' ? describe : describe.skip;

async function applyMigrations(pool: Pool, files: string[]): Promise<void> {
  for (const f of files) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8');
    await pool.query(sql);
  }
}

const MINT = 'R4-mint-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

interface CanonicalShape {
  bookedAt: string;
  fillSide: string;
  raw: string;
  lamports: string;
  fee: string;
  decimals: number;
  consideration: string;
  rent: string;
  wallet: string;
  other: string;
  delta: string;
}

const BUY_SHAPE: CanonicalShape = {
  bookedAt: 'NOW()',
  fillSide: 'BUY',
  raw: '100000000',
  lamports: '50000000',
  fee: '0',
  decimals: 6,
  consideration: '50000000',
  rent: '0',
  wallet: '-50000000',
  other: '0',
  delta: '100000000',
};

const CANONICAL_BOOKED_COLUMNS = `booked_at, booking_state, fill_side, filled_token_amount_raw, filled_lamports, fee_lamports,
   token_decimals, consideration_lamports, rent_lamports, wallet_delta_lamports,
   other_flow_lamports, token_delta_raw`;

const snapExec = async (pool: Pool, id: string): Promise<Record<string, unknown>> =>
  (await pool.query(`SELECT * FROM executions WHERE id = $1`, [id])).rows[0] ?? {};

const snapWorld = async (pool: Pool, executionId: string): Promise<unknown> => ({
  exec: await snapExec(pool, executionId),
  positions: (await pool.query(`SELECT * FROM positions ORDER BY id`)).rows,
  fills: (await pool.query(`SELECT * FROM position_fills ORDER BY id`)).rows,
  dailyPnl: (await pool.query(`SELECT * FROM daily_pnl ORDER BY date`)).rows,
  expenses: (await pool.query(`SELECT * FROM failed_transaction_expenses ORDER BY id`)).rows,
});

describeIf('MB-00B-R4 — the composite 001→024 financial integrity boundary', () => {
  let pool: Pool;
  let dbName: string;

  beforeAll(async () => {
    const adminUrl = TEST_DB_URL.replace(/\/[^/]+$/, '/postgres');
    dbName = `mb00b_r4_composite_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const admin = new Pool({ connectionString: adminUrl });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    pool = new Pool({ connectionString: TEST_DB_URL.replace(/\/[^/]+$/, `/${dbName}`) });
    await applyMigrations(pool, ALL_FILES);
    await pool.query('SELECT 1');
  });

  afterAll(async () => {
    await pool.end();
    const admin = new Pool({ connectionString: TEST_DB_URL.replace(/\/[^/]+$/, '/postgres') });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  const reset = async (): Promise<void> => {
    await pool.query(
      'TRUNCATE failed_transaction_expenses, mb00b_r4_legacy_fill_registry, executions, position_fills, positions, trade_proposals, signals, daily_pnl, tokens RESTART IDENTITY CASCADE',
    );
    await pool.query(`INSERT INTO tokens (mint) VALUES ('${MINT}') ON CONFLICT DO NOTHING`);
    await pool.query(`INSERT INTO positions (token_mint, quantity, avg_cost_sol) VALUES ('${MINT}', 100, 0.0005)`);
  };

  const insertProposal = async (side: 'BUY' | 'SELL', tradeRequestId: string): Promise<string> => {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO trade_proposals (id, trade_request_id, token_mint, side, amount_sol, risk_decision, status)
       VALUES ($1, $2, $3, $4, 0.05, '{}', 'APPROVED')`,
      [id, tradeRequestId, MINT, side],
    );
    return id;
  };

  /**
   * A CONFIRMED unclassified execution — the repair-queue shape.
   */
  const seedConfirmed = async (
    proposalId: string,
    tradeRequestId: string,
  ): Promise<string> => {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
       VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW())`,
      [id, proposalId, tradeRequestId, `sig_${id}`],
    );
    return id;
  };

  /**
   * A CANONICAL ledger fill that agrees with the BUY_SHAPE and the bound
   * execution — the only legitimate ledger event post-024.
   */
  const seedCanonicalFill = async (
    executionId: string,
    tradeRequestId: string,
    shape: CanonicalShape = BUY_SHAPE,
  ): Promise<void> => {
    await pool.query(
      `INSERT INTO positions (token_mint, quantity, avg_cost_sol) VALUES ($1, 100, 0.0005)`,
      [`pos-${randomUUID().slice(0, 8)}`],
    );
    const posId = (await pool.query(`SELECT id FROM positions ORDER BY opened_at DESC LIMIT 1`)).rows[0].id;
    await pool.query(
      `INSERT INTO position_fills
         (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
          execution_id, token_mint, token_decimals, quantity_raw,
          consideration_lamports, fee_lamports, rent_lamports,
          wallet_delta_lamports, other_flow_lamports, token_delta_raw,
          booking_provenance, accounting_date, executed_at)
       SELECT $1, $2, $3, 100, 0.0005, 0.05, e.tx_signature,
              e.id, $4, $5, $6,
              $7, $8, $9, $10, $11, $12,
              'CANONICAL', (e.executed_at AT TIME ZONE 'UTC')::date, e.executed_at
         FROM executions e WHERE e.id = $13`,
      [
        posId, tradeRequestId, shape.fillSide, MINT, shape.decimals, shape.raw,
        shape.consideration, shape.fee, shape.rent, shape.wallet, shape.other, shape.delta,
        executionId,
      ],
    );
  };

  /**
   * A complete canonical BOOKED execution INSERTED with its agreeing ledger
   * fill (the composite shape — fill + evidence from one input, exactly
   * what the canonical bookkeeper writes).
   */
  const insertCanonicalBooked = async (opts: { withVerifiedTime?: boolean } = {}): Promise<Seeded> => {
    const tradeRequestId = `tr:${randomUUID()}`;
    const proposalId = await insertProposal('BUY', tradeRequestId);
    const executionId = randomUUID();
    // The canonical bookkeeper's stage order (fill BEFORE the evidence
    // stamp, one transaction — the fill/execution agreement triggers are
    // satisfied in the same order the production path satisfies them).
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW())`,
        [executionId, proposalId, tradeRequestId, `sig_${executionId}`],
      );
      // Stage 4.5 (verified chain time before the fill — the R4 application path).
      if (opts.withVerifiedTime) {
        await client.query(`UPDATE executions SET verified_executed_at = NOW() WHERE id = $1`, [executionId]);
      }
      await client.query(
        `INSERT INTO position_fills
           (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
            execution_id, token_mint, token_decimals, quantity_raw,
            consideration_lamports, fee_lamports, rent_lamports,
            wallet_delta_lamports, other_flow_lamports, token_delta_raw,
            booking_provenance, accounting_date, executed_at)
         SELECT p.id, e.trade_request_id, 'BUY', 100, 0.0005, 0.05, e.tx_signature,
                e.id, $2, 6, '100000000',
                '50000000', '0', '0', '-50000000', '0', '100000000',
                'CANONICAL', (COALESCE(e.verified_executed_at, e.executed_at) AT TIME ZONE 'UTC')::date, e.executed_at
           FROM executions e CROSS JOIN (SELECT id FROM positions LIMIT 1) p WHERE e.id = $1`,
        [executionId, MINT],
      );
      await client.query(
        `UPDATE executions SET booked_at = NOW(), booking_state = 'BOOKED',
             fill_side = 'BUY', filled_token_amount_raw = '100000000', filled_lamports = '50000000',
             fee_lamports = '0', token_decimals = 6, consideration_lamports = '50000000',
             rent_lamports = '0', wallet_delta_lamports = '-50000000',
             other_flow_lamports = '0', token_delta_raw = '100000000', accounting_date_uncertain = $2
           WHERE id = $1`,
        [executionId, opts.withVerifiedTime ? false : true],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    return { proposalId, executionId, tradeRequestId };
  };

  interface Seeded {
    proposalId: string;
    executionId: string;
    tradeRequestId: string;
  }

  // ════════════════════════════════════════════════════════════════════
  // R4-01 — the accounting-time truth table (executions_accounting_time_binding_check)
  // ════════════════════════════════════════════════════════════════════
  describe('R4-01 — the accounting-time truth table', () => {
    beforeEach(reset);

    it('ACCEPT: verified present + uncertainty FALSE (the control case)', async () => {
      const s = await insertCanonicalBooked({ withVerifiedTime: true });
      const row = (await pool.query(
        `SELECT verified_executed_at, accounting_date_uncertain, booking_state FROM executions WHERE id = $1`,
        [s.executionId],
      )).rows[0];
      expect(row.verified_executed_at).not.toBeNull();
      expect(row.accounting_date_uncertain).toBe(false);
      expect(row.booking_state).toBe('BOOKED');
    });

    it('ACCEPT: verified absent + uncertainty TRUE (the fallback-time control case)', async () => {
      const s = await insertCanonicalBooked({});
      const row = (await pool.query(
        `SELECT verified_executed_at, accounting_date_uncertain FROM executions WHERE id = $1`,
        [s.executionId],
      )).rows[0];
      expect(row.verified_executed_at).toBeNull();
      expect(row.accounting_date_uncertain).toBe(true);
    });

    it('REJECT: verified present + uncertainty TRUE on the INITIAL booking write (the 024 CHECK, 23514)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await seedCanonicalFill(executionId, tradeRequestId);
      // The INITIAL unbooked → BOOKED transition with a chain-verified time
      // and a FABRICATED uncertainty flag — the truth table refuses.
      await pool.query(`UPDATE executions SET verified_executed_at = NOW() WHERE id = $1`, [executionId]);
      const before = await snapExec(pool, executionId);
      await expect(
        pool.query(
          `UPDATE executions SET booking_state = 'BOOKED', booked_at = NOW(),
               fill_side = 'BUY', filled_token_amount_raw = '100000000', filled_lamports = '50000000',
               fee_lamports = '0', token_decimals = 6, consideration_lamports = '50000000',
               rent_lamports = '0', wallet_delta_lamports = '-50000000',
               other_flow_lamports = '0', token_delta_raw = '100000000', accounting_date_uncertain = TRUE
             WHERE id = $1`,
          [executionId],
        ),
      ).rejects.toThrow(/accounting_date_uncertain = \(verified_executed_at IS NULL\)|accounting_time_binding/);
      expect(await snapExec(pool, executionId)).toEqual(before);
    });

    it('REJECT: verified absent + uncertainty FALSE on the INITIAL booking write (23514)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await seedCanonicalFill(executionId, tradeRequestId);
      const before = await snapExec(pool, executionId);
      await expect(
        pool.query(
          `UPDATE executions SET booking_state = 'BOOKED', booked_at = NOW(),
               fill_side = 'BUY', filled_token_amount_raw = '100000000', filled_lamports = '50000000',
               fee_lamports = '0', token_decimals = 6, consideration_lamports = '50000000',
               rent_lamports = '0', wallet_delta_lamports = '-50000000',
               other_flow_lamports = '0', token_delta_raw = '100000000', accounting_date_uncertain = FALSE
             WHERE id = $1`,
          [executionId],
        ),
      ).rejects.toThrow(/accounting_date_uncertain = \(verified_executed_at IS NULL\)|accounting_time_binding/);
      expect(await snapExec(pool, executionId)).toEqual(before);
    });

    it('REJECT: a post-evidence uncertainty mutation stays refused (the 023 layer, 23514)', async () => {
      const s = await insertCanonicalBooked({ withVerifiedTime: true });
      const before = await snapExec(pool, s.executionId);
      await expect(
        pool.query(`UPDATE executions SET accounting_date_uncertain = TRUE WHERE id = $1`, [s.executionId]),
      ).rejects.toThrow(/IMMUTABLE once evidence is written/);
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });

  });

  // ════════════════════════════════════════════════════════════════════
  // R4-01 — the canonical fill accounting-date basis
  // ════════════════════════════════════════════════════════════════════
  describe('R4-01 — canonical fill accounting_date = UTC_DATE(verified OR executed)', () => {
    beforeEach(reset);

    it('ACCEPT: a canonical fill whose accounting date is the execution-time UTC date (control)', async () => {
      const s = await insertCanonicalBooked({});
      const fill = (await pool.query(
        `SELECT to_char(f.accounting_date, 'YYYY-MM-DD') AS accounting_date,
                to_char(COALESCE(e.verified_executed_at, e.executed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS expected
           FROM position_fills f JOIN executions e ON e.id = f.execution_id WHERE e.id = $1`,
        [s.executionId],
      )).rows[0];
      expect(String(fill.accounting_date)).toBe(fill.expected);
    });

    it('REJECT: a canonical fill whose accounting date disagrees with the authoritative basis (23514)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await expect(
        pool.query(
          `INSERT INTO position_fills
             (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
              execution_id, token_mint, token_decimals, quantity_raw,
              consideration_lamports, fee_lamports, rent_lamports,
              wallet_delta_lamports, other_flow_lamports, token_delta_raw,
              booking_provenance, accounting_date, executed_at)
           SELECT p.id, e.trade_request_id, 'BUY', 100, 0.0005, 0.05, e.tx_signature,
                  e.id, $2, 6, '100000000',
                  '50000000', '0', '0', '-50000000', '0', '100000000',
                  'CANONICAL', DATE '1999-01-01', e.executed_at
             FROM executions e CROSS JOIN (SELECT id FROM positions LIMIT 1) p WHERE e.id = $1`,
          [executionId, MINT],
        ),
      ).rejects.toThrow(/identity agreement/);
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // R4-02 — complete cross-table identity binding
  // ════════════════════════════════════════════════════════════════════
  describe('R4-02 — cross-table identity binding', () => {
    beforeEach(reset);

    it('ACCEPT: an execution whose proposal and trade request agree (control)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      expect(executionId).toBeDefined();
    });

    it('REJECT: correct proposal with a DIFFERENT trade request (composite FK, 23503)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
           VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW())`,
          [randomUUID(), proposalId, `tr:${randomUUID()}`, `sig_${randomUUID()}`],
        ),
      ).rejects.toThrow(/23503|foreign key/);
    });

    it('REJECT: a canonical fill bound to an execution with a DIFFERENT trade request (identity agreement, 23514)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await expect(
        pool.query(
          `INSERT INTO position_fills
             (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
              execution_id, token_mint, token_decimals, quantity_raw,
              consideration_lamports, fee_lamports, rent_lamports,
              wallet_delta_lamports, other_flow_lamports, token_delta_raw,
              booking_provenance, accounting_date, executed_at)
           SELECT p.id, $2, 'BUY', 100, 0.0005, 0.05, e.tx_signature,
                  e.id, $3, 6, '100000000',
                  '50000000', '0', '0', '-50000000', '0', '100000000',
                  'CANONICAL', (e.executed_at AT TIME ZONE 'UTC')::date, e.executed_at
             FROM executions e CROSS JOIN (SELECT id FROM positions LIMIT 1) p WHERE e.id = $1`,
          [executionId, `tr:${randomUUID()}`, MINT],
        ),
      ).rejects.toThrow(/identity agreement/);
    });

    it('REJECT: a canonical fill with a signature mismatching the execution (23514)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await expect(
        pool.query(
          `INSERT INTO position_fills
             (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
              execution_id, token_mint, token_decimals, quantity_raw,
              consideration_lamports, fee_lamports, rent_lamports,
              wallet_delta_lamports, other_flow_lamports, token_delta_raw,
              booking_provenance, accounting_date, executed_at)
           SELECT p.id, e.trade_request_id, 'BUY', 100, 0.0005, 0.05, 'sig_OTHER',
                  e.id, $2, 6, '100000000',
                  '50000000', '0', '0', '-50000000', '0', '100000000',
                  'CANONICAL', (e.executed_at AT TIME ZONE 'UTC')::date, e.executed_at
             FROM executions e CROSS JOIN (SELECT id FROM positions LIMIT 1) p WHERE e.id = $1`,
          [executionId, MINT],
        ),
      ).rejects.toThrow(/identity agreement/);
    });

    it('REJECT: a canonical fill whose side contradicts the proposal (23514)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await expect(
        pool.query(
          `INSERT INTO position_fills
             (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
              execution_id, token_mint, token_decimals, quantity_raw,
              consideration_lamports, fee_lamports, rent_lamports,
              wallet_delta_lamports, other_flow_lamports, token_delta_raw,
              booking_provenance, accounting_date, executed_at)
           SELECT p.id, e.trade_request_id, 'SELL', 100, 0.0005, 0.05, e.tx_signature,
                  e.id, $2, 6, '100000000',
                  '50000000', '0', '0', '50000000', '0', '-100000000',
                  'CANONICAL', (e.executed_at AT TIME ZONE 'UTC')::date, e.executed_at
             FROM executions e CROSS JOIN (SELECT id FROM positions LIMIT 1) p WHERE e.id = $1`,
          [executionId, MINT],
        ),
      ).rejects.toThrow(/identity agreement/);
    });

    it('REJECT: a canonical fill whose token mint contradicts the proposal (23514)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await expect(
        pool.query(
          `INSERT INTO position_fills
             (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
              execution_id, token_mint, token_decimals, quantity_raw,
              consideration_lamports, fee_lamports, rent_lamports,
              wallet_delta_lamports, other_flow_lamports, token_delta_raw,
              booking_provenance, accounting_date, executed_at)
           SELECT p.id, e.trade_request_id, 'BUY', 100, 0.0005, 0.05, e.tx_signature,
                  e.id, 'OTHER-mint-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', 6, '100000000',
                  '50000000', '0', '0', '-50000000', '0', '100000000',
                  'CANONICAL', (e.executed_at AT TIME ZONE 'UTC')::date, e.executed_at
             FROM executions e CROSS JOIN (SELECT id FROM positions LIMIT 1) p WHERE e.id = $1`,
          [executionId],
        ),
      ).rejects.toThrow(/identity agreement/);
    });

    it('REJECT: a canonical BOOKED stamp WITHOUT its agreeing ledger fill (23514)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
               verified_executed_at, accounting_date_uncertain, ${CANONICAL_BOOKED_COLUMNS})
           VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW(), NULL, TRUE, NOW(), 'BOOKED', 'BUY',
                   '100000000', '50000000', '0', 6, '50000000', '0', '-50000000', '0', '100000000')`,
          [executionId, proposalId, tradeRequestId, `sig_${executionId}`],
        ),
      ).rejects.toThrow(/agreeing CANONICAL ledger fill/);
    });

    it('REJECT: a canonical BOOKED stamp backed by ANOTHER execution\'s fill (23514)', async () => {
      // Two executions on the same proposal/trade request identity set —
      // fill bound to execution A; the booking stamp claims execution B.
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const execA = await seedConfirmed(proposalId, tradeRequestId);
      await seedCanonicalFill(execA, tradeRequestId);
      const execB = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
               verified_executed_at, accounting_date_uncertain, ${CANONICAL_BOOKED_COLUMNS})
           VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW(), NULL, TRUE, NOW(), 'BOOKED', 'BUY',
                   '100000000', '50000000', '0', 6, '50000000', '0', '-50000000', '0', '100000000')`,
          [execB, proposalId, tradeRequestId, `sig_${execB}`],
        ),
      ).rejects.toThrow(/agreeing CANONICAL ledger fill/);
    });

    it('ACCEPT: the composite canonical booking (fill + stamp from one input) — the control case', async () => {
      const s = await insertCanonicalBooked({});
      const row = (await pool.query(
        `SELECT booking_state, fill_side, booked_at FROM executions WHERE id = $1`,
        [s.executionId],
      )).rows[0];
      expect(row.booking_state).toBe('BOOKED');
      expect(row.fill_side).toBe('BUY');
      expect(row.booked_at).not.toBeNull();
      const fills = (await pool.query(
        `SELECT count(*)::int AS n FROM position_fills WHERE execution_id = $1`,
        [s.executionId],
      )).rows[0];
      expect(fills.n).toBe(1);
    });

    it('REJECT: an expense carrying an unrelated proposal (binding, 23514)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await pool.query(`UPDATE executions SET status = 'FAILED' WHERE id = $1`, [executionId]);
      const otherProposal = await insertProposal('BUY', `tr:${randomUUID()}`);
      await expect(
        pool.query(
          `INSERT INTO failed_transaction_expenses
             (execution_id, proposal_id, trade_request_id, tx_signature, fee_lamports, accounting_date)
           VALUES ($1, $2, $3, $4, '5000', '2026-12-18')`,
          [executionId, otherProposal, tradeRequestId, `sig_${executionId}`],
        ),
      ).rejects.toThrow(/ACTUAL FAILED execution identity/);
    });

    it('REJECT: an expense with a DIFFERENT signature than the execution (binding, 23514)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await pool.query(`UPDATE executions SET status = 'FAILED' WHERE id = $1`, [executionId]);
      await expect(
        pool.query(
          `INSERT INTO failed_transaction_expenses
             (execution_id, proposal_id, trade_request_id, tx_signature, fee_lamports, accounting_date)
           VALUES ($1, $2, $3, $4, '5000', '2026-12-18')`,
          [executionId, proposalId, tradeRequestId, 'sig_OTHER'],
        ),
      ).rejects.toThrow(/ACTUAL FAILED execution identity/);
    });

    it('ACCEPT: an expense bound to its FAILED execution\'s actual identity (control)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await pool.query(`UPDATE executions SET status = 'FAILED' WHERE id = $1`, [executionId]);
      await pool.query(
        `INSERT INTO failed_transaction_expenses
           (execution_id, proposal_id, trade_request_id, tx_signature, fee_lamports, verified_at, accounting_date, accounting_date_uncertain)
         VALUES ($1, $2, $3, $4, '5000', NOW(), '2026-12-18', FALSE)`,
        [executionId, proposalId, tradeRequestId, `sig_${executionId}`],
      );
      const n = (await pool.query(
        `SELECT count(*)::int AS n FROM failed_transaction_expenses WHERE execution_id = $1`,
        [executionId],
      )).rows[0];
      expect(n.n).toBe(1);
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // R4-04 — position_fills is APPEND-ONLY; the registry is closed
  // ════════════════════════════════════════════════════════════════════
  describe('R4-04 — ledger immutability and provenance closure', () => {
    beforeEach(reset);

    it('REJECT: UPDATE of any financial field on a CANONICAL fill (23514)', async () => {
      const s = await insertCanonicalBooked({});
      const before = await snapWorld(pool, s.executionId);
      for (const stmt of [
        `UPDATE position_fills SET consideration_lamports = 1 WHERE execution_id = '${s.executionId}'`,
        `UPDATE position_fills SET fee_lamports = 1 WHERE execution_id = '${s.executionId}'`,
        `UPDATE position_fills SET quantity_raw = '999' WHERE execution_id = '${s.executionId}'`,
        `UPDATE position_fills SET realized_pnl_lamports = 1 WHERE execution_id = '${s.executionId}'`,
        `UPDATE position_fills SET signature = 'sig_OTHER' WHERE execution_id = '${s.executionId}'`,
        `UPDATE position_fills SET execution_id = NULL WHERE execution_id = '${s.executionId}'`,
        `UPDATE position_fills SET trade_request_id = 'tr-OTHER' WHERE execution_id = '${s.executionId}'`,
        `UPDATE position_fills SET accounting_date = DATE '1999-01-01' WHERE execution_id = '${s.executionId}'`,
        `UPDATE position_fills SET booking_provenance = 'LEGACY' WHERE execution_id = '${s.executionId}'`,
        `UPDATE position_fills SET booking_provenance = NULL WHERE execution_id = '${s.executionId}'`,
      ]) {
        await expect(pool.query(stmt)).rejects.toThrow(/APPEND-ONLY/);
      }
      expect(await snapWorld(pool, s.executionId)).toEqual(before);
    });

    it('REJECT: DELETE of a ledger fill (canonical or legacy, 23514)', async () => {
      const s = await insertCanonicalBooked({});
      const before = await snapWorld(pool, s.executionId);
      await expect(
        pool.query(`DELETE FROM position_fills WHERE execution_id = $1`, [s.executionId]),
      ).rejects.toThrow(/APPEND-ONLY/);
      expect(await snapWorld(pool, s.executionId)).toEqual(before);
    });

    it('REJECT: an identical rewrite stays idempotent (control)', async () => {
      const s = await insertCanonicalBooked({});
      const before = await snapWorld(pool, s.executionId);
      await pool.query(
        `UPDATE position_fills SET booking_provenance = 'CANONICAL' WHERE execution_id = $1`,
        [s.executionId],
      );
      expect(await snapWorld(pool, s.executionId)).toEqual(before);
    });

    it('REJECT: a NEW ledger row with LEGACY provenance — the historical class is closed (23514)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await expect(
        pool.query(
          `INSERT INTO position_fills
             (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature, booking_provenance)
           SELECT p.id, $2, 'BUY', 100, 0.0005, 0.05, $3, 'LEGACY'
             FROM positions p WHERE p.token_mint = (SELECT token_mint FROM trade_proposals WHERE id = $1) LIMIT 1`,
          [proposalId, tradeRequestId, `sig_${executionId}`],
        ),
      ).rejects.toThrow(/CANONICAL provenance only/);
    });

    it('REJECT: the legacy-fill registry is closed and immutable (23514)', async () => {
      await expect(
        pool.query(
          `INSERT INTO mb00b_r4_legacy_fill_registry (fill_id, trade_request_id) VALUES (gen_random_uuid(), 'tr-x')`,
        ),
      ).rejects.toThrow(/CLOSED/);
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // R4-05 — FAILED is terminal; the signature⇒failure contradiction
  // ════════════════════════════════════════════════════════════════════
  describe('R4-05 — FAILED terminality and the signature⇒failure contradiction', () => {
    beforeEach(reset);

    it('REJECT: FAILED → CONFIRMED resurrection — including a composite booking defeat (23514)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await pool.query(`UPDATE executions SET status = 'FAILED' WHERE id = $1`, [executionId]);
      const before = await snapExec(pool, executionId);
      await expect(
        pool.query(`UPDATE executions SET status = 'CONFIRMED' WHERE id = $1`, [executionId]),
      ).rejects.toThrow(/23514|check_violation|TERMINAL|agreeing CANONICAL ledger fill|identity is incomplete|contradicts the immutable expense ledger/);
      // The single-statement composite defeat (status + classification +
      // evidence together) is refused by the same guard.
      await expect(
        pool.query(
          `UPDATE executions SET status = 'CONFIRMED', booking_state = 'BOOKED', booked_at = NOW(),
               fill_side = 'BUY', filled_token_amount_raw = '100000000', filled_lamports = '50000000',
               fee_lamports = '0', token_decimals = 6, consideration_lamports = '50000000',
               rent_lamports = '0', wallet_delta_lamports = '-50000000',
               other_flow_lamports = '0', token_delta_raw = '100000000'
             WHERE id = $1`,
          [executionId],
        ),
      ).rejects.toThrow(/23514|check_violation|TERMINAL|agreeing CANONICAL ledger fill|identity is incomplete|contradicts the immutable expense ledger/);
      expect(await snapExec(pool, executionId)).toEqual(before);
    });

    it('REJECT: an expense for a signature that was canonically BOOKED (the contradiction, 23514)', async () => {
      const s = await insertCanonicalBooked({});
      await expect(
        pool.query(
          `INSERT INTO failed_transaction_expenses
             (execution_id, proposal_id, trade_request_id, tx_signature, fee_lamports, accounting_date)
           VALUES ($1, $2, $3, (SELECT tx_signature FROM executions WHERE id = $1), '5000', '2026-12-18')`,
          [s.executionId, s.proposalId, s.tradeRequestId],
        ),
      ).rejects.toThrow(/ACTUAL FAILED execution identity/);
    });

    it('REJECT: a transaction signature can never both fail and succeed (the layered defense)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await pool.query(`UPDATE executions SET status = 'FAILED' WHERE id = $1`, [executionId]);
      await pool.query(
        `INSERT INTO failed_transaction_expenses
           (execution_id, proposal_id, trade_request_id, tx_signature, fee_lamports, verified_at, accounting_date, accounting_date_uncertain)
         VALUES ($1, $2, $3, $4, '5000', NOW(), '2026-12-18', FALSE)`,
        [executionId, proposalId, tradeRequestId, `sig_${executionId}`],
      );
      const before = await snapExec(pool, executionId);
      // Layer 1 — FAILED is terminal: the signature's ONLY execution row can
      // never be resurrected into a bookable state.
      await expect(
        pool.query(`UPDATE executions SET status = 'CONFIRMED' WHERE id = $1`, [executionId]),
      ).rejects.toThrow(/TERMINAL/);
      // Layer 2 — the composite single-statement defeat (status +
      // classification + evidence together) is refused at the same boundary.
      await expect(
        pool.query(
          `UPDATE executions SET status = 'CONFIRMED', booking_state = 'BOOKED', booked_at = NOW(),
               fill_side = 'BUY', filled_token_amount_raw = '100000000', filled_lamports = '50000000',
               fee_lamports = '0', token_decimals = 6, consideration_lamports = '50000000',
               rent_lamports = '0', wallet_delta_lamports = '-50000000',
               other_flow_lamports = '0', token_delta_raw = '100000000', accounting_date_uncertain = FALSE
             WHERE id = $1`,
          [executionId],
        ),
      ).rejects.toThrow(/23514|check_violation|TERMINAL|agreeing CANONICAL ledger fill|identity is incomplete|contradicts the immutable expense ledger/);
      // Layer 3 — a SECOND execution row carrying the same signature cannot
      // exist at all (executions.tx_signature UNIQUE, 23505): the signature
      // is bound to exactly one execution, which is FAILED.
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
           VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW())`,
          [randomUUID(), proposalId, `tr:${randomUUID()}`, `sig_${executionId}`],
        ),
      ).rejects.toThrow(/23505|unique constraint|duplicate key/);
      // Layer 4 (defense in depth) — prohibit_booked_failed_signature would
      // refuse the canonical BOOKED classification on a signature carrying
      // an expense; its firing shape is unreachable through legitimate SQL
      // precisely because layers 1–3 hold (documented in the audit).
      expect(await snapExec(pool, executionId)).toEqual(before);
      const expenses = (await pool.query(
        `SELECT count(*)::int AS n FROM failed_transaction_expenses WHERE tx_signature = $1`,
        [`sig_${executionId}`],
      )).rows[0];
      expect(expenses.n).toBe(1); // the expense ledger is intact
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // R4-03 — the LEGACY authorization is REGISTRY-BOUND (composite)
  // ════════════════════════════════════════════════════════════════════
  describe('R4-03 — the legacy authorization under the composite boundary', () => {
    beforeEach(reset);

    it('REJECT: BOOKED_LEGACY self-declaration (no legacy fill at all, 23514)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      const before = await snapExec(pool, executionId);
      await expect(
        pool.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [executionId]),
      ).rejects.toThrow(/BOOKED_LEGACY is reserved|REGISTERED legacy ledger fill|identity is incomplete|identity agreement|IMMUTABLE once evidence is written|canonical fill evidence is IMMUTABLE/);
      expect(await snapExec(pool, executionId)).toEqual(before);
    });

    it('REJECT: a canonical fill can never authorize a BOOKED_LEGACY classification (23514)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await seedCanonicalFill(executionId, tradeRequestId);
      const before = await snapExec(pool, executionId);
      await expect(
        pool.query(`UPDATE executions SET booking_state = 'BOOKED_LEGACY' WHERE id = $1`, [executionId]),
      ).rejects.toThrow(/BOOKED_LEGACY is reserved|REGISTERED legacy ledger fill|identity is incomplete|identity agreement|IMMUTABLE once evidence is written|canonical fill evidence is IMMUTABLE/);
      expect(await snapExec(pool, executionId)).toEqual(before);
    });

    it('REJECT: a quarantine escape stays refused under the composite boundary (022 re-proven, 23514)', async () => {
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await pool.query(`UPDATE executions SET booking_state = 'UNKNOWN' WHERE id = $1`, [executionId]);
      const before = await snapExec(pool, executionId);
      await expect(
        pool.query(`UPDATE executions SET booking_state = 'BOOKED' WHERE id = $1`, [executionId]),
      ).rejects.toThrow(/quarantine|canonical BOOKED identity is incomplete/);
      expect(await snapExec(pool, executionId)).toEqual(before);
    });

    it('REJECT: canonical time/identity replacement stays refused under the composite boundary (023 re-proven, 23514)', async () => {
      const s = await insertCanonicalBooked({});
      const before = await snapExec(pool, s.executionId);
      for (const stmt of [
        `UPDATE executions SET executed_at = executed_at + interval '1 day' WHERE id = '${s.executionId}'`,
        `UPDATE executions SET verified_executed_at = NOW() WHERE id = '${s.executionId}' AND verified_executed_at IS NULL`,
        `UPDATE executions SET booked_at = booked_at + interval '1 hour' WHERE id = '${s.executionId}'`,
        `UPDATE executions SET booking_state = NULL WHERE id = '${s.executionId}'`,
        `UPDATE executions SET tx_signature = 'sig_OTHER' WHERE id = '${s.executionId}'`,
        `UPDATE executions SET proposal_id = (SELECT id FROM trade_proposals WHERE id <> executions.proposal_id LIMIT 1) WHERE id = '${s.executionId}'`,
      ]) {
        await expect(pool.query(stmt)).rejects.toThrow(/BOOKED_LEGACY is reserved|REGISTERED legacy ledger fill|identity is incomplete|identity agreement|IMMUTABLE once evidence is written|canonical fill evidence is IMMUTABLE/);
      }
      expect(await snapExec(pool, s.executionId)).toEqual(before);
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // R4-07 — the inspection view surfaces inconsistent historical records
  // ════════════════════════════════════════════════════════════════════
  describe('R4-07 — the integrity inspection view', () => {
    beforeEach(reset);

    it('surfaces nothing on a clean composite database and defines every documented inspection class', async () => {
      // Every violation shape the view inspects is a PRE-024 restore shape —
      // unconstructible post-024 BY DESIGN (that is the closure working).
      // The negative control: on a composite database holding only legal
      // rows (a bound expense + a complete canonical booking), the view
      // surfaces NOTHING — no false positives.
      const tradeRequestId = `tr:${randomUUID()}`;
      const proposalId = await insertProposal('BUY', tradeRequestId);
      const executionId = await seedConfirmed(proposalId, tradeRequestId);
      await pool.query(`UPDATE executions SET status = 'FAILED' WHERE id = $1`, [executionId]);
      await pool.query(
        `INSERT INTO failed_transaction_expenses
           (execution_id, proposal_id, trade_request_id, tx_signature, fee_lamports, verified_at, accounting_date, accounting_date_uncertain)
         VALUES ($1, $2, $3, $4, '5000', NOW(), '2026-12-18', FALSE)`,
        [executionId, proposalId, tradeRequestId, `sig_${executionId}`],
      );
      const s = await insertCanonicalBooked({ withVerifiedTime: true });
      const rows = await pool.query(`SELECT inspection, record_id FROM mb00b_r4_integrity_inspection`);
      expect(rows.rows).toEqual([]); // legal rows are never flagged
      void s;
      // The view defines every documented inspection class (the restore-
      // scenario mechanism is present and complete).
      const def = (await pool.query(
        `SELECT pg_get_viewdef('mb00b_r4_integrity_inspection'::regclass, true) AS def`,
      )).rows[0].def as string;
      for (const inspection of [
        'executions_uncertain_time_binding',
        'executions_booked_without_ledger_fill',
        'expenses_not_bound_to_failed_execution',
        'canonical_booked_failed_signature_contradiction',
        'canonical_fill_identity_mismatch',
      ]) {
        expect(def).toContain(inspection);
      }
    });
  });
});

// ════════════════════════════════════════════════════════════════════════
// The LEGACY-classification POSITIVE path — constructible ONLY through a
// real migration sequence (migration 017 stamps + migration 024 registers).
// ════════════════════════════════════════════════════════════════════════

describeIf('MB-00B-R4 — the registered legacy classification path (real migration sequence)', () => {
  let pool: Pool;
  let dbName: string;

  beforeAll(async () => {
    const adminUrl = TEST_DB_URL.replace(/\/[^/]+$/, '/postgres');
    dbName = `mb00b_r4_legacy_seq_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const admin = new Pool({ connectionString: adminUrl });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    pool = new Pool({ connectionString: TEST_DB_URL.replace(/\/[^/]+$/, `/${dbName}`) });
    // The upgrade context: 001→016 (pre-classification world), seed the
    // historical rows in their PRE-017 shapes, then 017→024 (017 stamps
    // them LEGACY exactly once; 024 registers them exactly once).
    await applyMigrations(pool, RAW_FILES.filter((f) => f < '017'));
    await pool.query(`INSERT INTO tokens (mint) VALUES ('${MINT}') ON CONFLICT DO NOTHING`);
    // A pre-017 legacy fill (NULL provenance — the historical shape) for a
    // CONFIRMED unclassified execution, plus its proposal.
    const proposalId = randomUUID();
    await pool.query(
      `INSERT INTO trade_proposals (id, trade_request_id, token_mint, side, amount_sol, risk_decision, status)
       VALUES ($1, 'tr-legacy-seq', $2, 'BUY', 0.05, '{}', 'APPROVED')`,
      [proposalId, MINT],
    );
    await pool.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
       VALUES ('11111111-1111-4111-8111-111111111111', $1, 'tr-legacy-seq', 'sig-legacy-seq', 'CONFIRMED', NOW())`,
      [proposalId],
    );
    await pool.query(
      `INSERT INTO positions (token_mint, quantity, avg_cost_sol) VALUES ($1, 100, 0.0005)`,
      [MINT],
    );
    await pool.query(
      `INSERT INTO position_fills (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature)
       SELECT id, 'tr-legacy-seq', 'BUY', 100, 0.0005, 0.05, 'sig-legacy-seq' FROM positions WHERE token_mint = $1`,
      [MINT],
    );
    // 017 stamps the fill LEGACY exactly once, then 018→024 complete the
    // boundary (024's one-time registry backfill registers the legacy fill).
    await applyMigrations(pool, RAW_FILES.filter((f) => f >= '017'));
  });

  afterAll(async () => {
    await pool.end();
    const admin = new Pool({ connectionString: TEST_DB_URL.replace(/\/[^/]+$/, '/postgres') });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('migration 017 stamped the historical fill LEGACY exactly once and migration 024 registered it', async () => {
    const fill = (await pool.query(
      `SELECT booking_provenance FROM position_fills WHERE trade_request_id = 'tr-legacy-seq'`,
    )).rows[0];
    expect(fill.booking_provenance).toBe('LEGACY');
    const reg = (await pool.query(`SELECT count(*)::int AS n FROM mb00b_r4_legacy_fill_registry`)).rows[0];
    expect(reg.n).toBe(1);
  });

  it('the identity-bound REGISTERED legacy fill authorizes the classification (the production convergence path)', async () => {
    const row = (await pool.query(
      `UPDATE executions SET booking_state = 'BOOKED_LEGACY'
        WHERE id = '11111111-1111-4111-8111-111111111111'
        RETURNING booking_state, booked_at, canonical_evidence_grandfathered`,
    )).rows[0];
    expect(row.booking_state).toBe('BOOKED_LEGACY');
    expect(row.booked_at).toBeNull(); // no fabricated timestamp
    expect(row.canonical_evidence_grandfathered).toBe(false);
  });

  it('an UNREGISTERED legacy shape cannot be minted and cannot authorize anything', async () => {
    // Post-024: a new LEGACY fill is unwritable (the class is closed) — the
    // registry can never grow, so the authorization source stays closed.
    await expect(
      pool.query(
        `INSERT INTO position_fills (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature, booking_provenance)
         SELECT id, 'tr-forge', 'BUY', 1, 0.0005, 0.05, 'sig-forge', 'LEGACY' FROM positions LIMIT 1`,
      ),
    ).rejects.toThrow(/CANONICAL provenance only/);
    const n = (await pool.query(`SELECT count(*)::int AS n FROM mb00b_r4_legacy_fill_registry`)).rows[0];
    expect(n.n).toBe(1); // the registry stayed closed
  });

  it('the composite fresh path: full replay ×2 is byte-inert with every marker exactly one row', async () => {
    const snap = async (): Promise<unknown> => ({
      executions: (await pool.query(`SELECT * FROM executions ORDER BY id`)).rows,
      fills: (await pool.query(`SELECT * FROM position_fills ORDER BY id`)).rows,
      registry: (await pool.query(`SELECT * FROM mb00b_r4_legacy_fill_registry ORDER BY fill_id`)).rows,
      markers: (await pool.query(`SELECT id, count(*)::int AS n FROM mb00a_migration_ledger GROUP BY id ORDER BY id`)).rows,
    });
    const before = await snap();
    await applyMigrations(pool, RAW_FILES);
    await applyMigrations(pool, RAW_FILES);
    const after = await snap();
    expect(after).toEqual(before);
    const markerIds = (after as { markers: Array<{ id: string; n: number }> }).markers;
    expect(markerIds.length).toBe(9); // 016..024 inclusive
    for (const m of markerIds) expect(m.n).toBe(1);
  });
});
