/**
 * MB-00B-R2 — independent financial acceptance closure, REAL PostgreSQL.
 *
 * Proves, against a real server:
 *   - migration 019 (fresh + upgrade): accounting-date uncertainty flag,
 *     failed-transaction expense ledger (append-only at the DB boundary),
 *     failed-fee day aggregate, CONFIRMED proposal status;
 *   - B-13: invalid DIRECT SQL writes are refused at the DATABASE boundary
 *     (canonical completeness, SELL/BUY derived fields, the signed balance
 *     equation, token direction, the daily net definition, expense ledger
 *     immutability, canonical booking evidence);
 *   - B-03-R: the Postgres ledger convergence branch validates EVERY
 *     authoritative field (token mint, accounting date, executed time) and
 *     refuses incomplete canonical evidence;
 *   - B-08-R: bookings without chain-verified execution time carry explicit
 *     accounting-date uncertainty and surface in countUncertainTiming;
 *   - B-11: the completeness probe verifies days against their fills and
 *     expenses (VERIFIED_ZERO / RECORDED_COMPLETE / INCOMPLETE);
 *   - B-14: the failed-fee expense is written atomically with its day
 *     aggregate and is idempotent by signature;
 *   - B-15: the proposal is EXECUTED only when the booking commits, and a
 *     non-bookable proposal refuses before any mutation.
 *   - MB-00B-R3: migration 020 — expense identity foreign keys (23503 on
 *     orphan identities), the verified_at ⇔ accounting_date_uncertain
 *     complement invariant, one canonical ledger row per trade request,
 *     the grandfathered/canonical execution distinction with the
 *     forward-binding BOOKED-evidence trigger, fresh + upgrade + double
 *     replay migration paths, and day obligations in the completeness
 *     probe (open/quarantined/missing-expense obligations).
 *
 * Run with: npm run test:integration (requires INTEGRATION=1).
 */
import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { PostgresFillBookkeeper, FillBookingInput, expectedWalletDeltaLamports } from '../../src/execution/fillBookkeeper';
import { PostgresProposalStore, StoredProposal } from '../../src/state/proposals';
import {
  PostgresExecutionStore,
  PostgresFailedTxExpenseStore,
  FailedTxExpenseRecord,
} from '../../src/state/executions';
import { PostgresPnlStore } from '../../src/state/dailyPnl';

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

const MINT = 'R2-MINT';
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

function bookingFor(
  seeded: Seeded,
  o: {
    side: 'BUY' | 'SELL';
    considerationLamports: string;
    feeLamports: string;
    tokenQuantityRaw: string;
    executedAt: number;
    tokenMint?: string;
    verifiedExecutedAtMs?: number;
    rentLamports?: string;
    otherFlowLamports?: string;
  },
): FillBookingInput {
  const rent = o.rentLamports ?? '0';
  const other = o.otherFlowLamports ?? '0';
  return {
    executionId: seeded.executionId,
    proposalId: seeded.proposalId,
    tradeRequestId: seeded.tradeRequestId,
    tokenMint: o.tokenMint ?? MINT,
    side: o.side,
    considerationLamports: o.considerationLamports,
    feeLamports: o.feeLamports,
    rentLamports: rent,
    walletDeltaLamports: expectedWalletDeltaLamports(o.side, o.considerationLamports, o.feeLamports, rent, other).toString(),
    otherAttributedNetFlowLamports: other,
    tokenQuantityRaw: o.tokenQuantityRaw,
    tokenDeltaRaw: (o.side === 'BUY' ? BigInt(o.tokenQuantityRaw) : -BigInt(o.tokenQuantityRaw)).toString(),
    tokenDecimals: DECIMALS,
    txSignature: `sig_${seeded.executionId}`,
    executedAt: o.executedAt,
    ...(o.verifiedExecutedAtMs !== undefined ? { verifiedExecutedAtMs: o.verifiedExecutedAtMs } : {}),
  };
}

describeIf('MB-00B-R2 acceptance closure (real PostgreSQL)', () => {
  let pool: Pool;
  let proposals: PostgresProposalStore;
  let executions: PostgresExecutionStore;
  let pnl: PostgresPnlStore;
  let expenses: PostgresFailedTxExpenseStore;

  beforeAll(async () => {
    // MB-00B-R4: the suite runs on its OWN scratch database (created at
    // the pinned pre-R4 migration set) — deterministic isolation from the
    // other suites and from any 024 boundary objects on the shared DB.
    const scratch = await createPreR4ScratchDatabase('r2ab', TEST_DB_URL);
    scratchDbName = scratch.dbName;
    pool = scratch.pool;
    proposals = new PostgresProposalStore(pool);
    executions = new PostgresExecutionStore(pool);
    pnl = new PostgresPnlStore(pool);
    expenses = new PostgresFailedTxExpenseStore(pool);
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

  const seed = async (side: 'BUY' | 'SELL', executedAt = Date.now()): Promise<Seeded> => {
    const proposalId = randomUUID();
    const tradeRequestId = `tr:${proposalId}`;
    await proposals.save(mkProposal(proposalId, tradeRequestId, side));
    const executionId = randomUUID();
    await pool.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
       VALUES ($1, $2, $3, $4, 'CONFIRMED', to_timestamp($5/1000.0))`,
      [executionId, proposalId, tradeRequestId, `sig_${executionId}`, executedAt],
    );
    return { proposalId, executionId, tradeRequestId };
  };

  /** A second UNBOOKED execution row for the same proposal/request (ledger-branch replays). */
  const seedSecondExecution = async (original: Seeded, executedAt = Date.now()): Promise<Seeded> => {
    const executionId = randomUUID();
    await pool.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
       VALUES ($1, $2, $3, $4, 'CONFIRMED', to_timestamp($5/1000.0))`,
      [executionId, original.proposalId, original.tradeRequestId, `sig_${executionId}`, executedAt],
    );
    return { proposalId: original.proposalId, executionId, tradeRequestId: original.tradeRequestId };
  };

  /**
   * MB-00B-R2 (B-15 crash window): the fill is committed in the ledger but
   * the execution row's booking stamp was lost — the exact pre-state the
   * LEDGER convergence branch exists for.
   *
   * MB-00B-R3 (migration 022): canonical evidence is IMMUTABLE once written
   * on a non-grandfathered row — the crash-window pre-state can no longer be
   * FORGED by nulling a stamped row's evidence through direct SQL (that is
   * precisely the bypass the migration closes). The fixture therefore seeds
   * the pre-state directly: the stamped row is replaced by the SAME
   * execution identity WITHOUT its booking stamp (the row as it would exist
   * had the stamp never been committed), while the ledger fill is untouched.
   * The LEDGER-convergence assertions are unchanged.
   */
  const clearBookingStamp = async (executionId: string): Promise<void> => {
    const row = (await pool.query(`SELECT * FROM executions WHERE id = $1`, [executionId])).rows[0];
    if (!row) throw new Error('clearBookingStamp: execution row not found');
    await pool.query(`DELETE FROM executions WHERE id = $1`, [executionId]);
    await pool.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
       VALUES ($1, $2, $3, $4, 'CONFIRMED', $5)`,
      [row.id, row.proposal_id, row.trade_request_id, row.tx_signature, row.executed_at],
    );
  };

  // ── B-13: the DATABASE boundary refuses invalid direct SQL writes ──────

  describe('B-13 — database constraints enforce canonical records (direct SQL writes)', () => {
    beforeEach(reset);

    const seedPositionAndExecution = async (): Promise<{ positionId: string; executionId: string; tr: string }> => {
      const executionId = randomUUID();
      const proposalId = randomUUID();
      const tr = `tr:${randomUUID()}`;
      await proposals.save(mkProposal(proposalId, tr, 'BUY'));
      // MB-00B-R3 (migration 022): a CONFIRMED execution carries its
      // transaction signature — the fixture models the real production shape
      // (the migration-022 signature-identity binding refuses signature-less
      // CONFIRMED rows).
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW())`,
        [executionId, proposalId, tr, `sig_${executionId}`],
      );
      const pos = await pool.query(
        `INSERT INTO positions (token_mint, quantity_raw, total_cost_basis_lamports, token_decimals, cost_basis_state, quantity, avg_cost_sol)
         VALUES ('${MINT}', '100', 50, 6, 'EXACT', 100, 0.5) RETURNING id`,
      );
      return { positionId: pos.rows[0].id, executionId, tr };
    };

    it('a CANONICAL fill missing authoritative fields is refused (canonical completeness)', async () => {
      const { positionId, executionId, tr } = await seedPositionAndExecution();
      await expect(
        pool.query(
          `INSERT INTO position_fills
             (position_id, trade_request_id, side, quantity, price_sol, total_sol,
              execution_id, token_mint, token_decimals, quantity_raw,
              consideration_lamports, fee_lamports, rent_lamports, booking_provenance, accounting_date, executed_at)
           VALUES ($1, $2, 'BUY', 100, 0.5, 50, $3, '${MINT}', 6, '100',
                   50, 5, 0, 'CANONICAL', CURRENT_DATE, NOW())`,
          [positionId, tr, executionId],
        ),
      ).rejects.toMatchObject({ code: '23514' }); // wallet_delta/other/token_delta/signature missing
    });

    it('a canonical SELL without its derived quantities is refused', async () => {
      const { positionId, executionId, tr } = await seedPositionAndExecution();
      await expect(
        pool.query(
          `INSERT INTO position_fills
             (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
              execution_id, token_mint, token_decimals, quantity_raw,
              consideration_lamports, fee_lamports, rent_lamports,
              wallet_delta_lamports, other_flow_lamports, token_delta_raw,
              booking_provenance, accounting_date, executed_at)
           VALUES ($1, $2, 'SELL', 100, 0.5, 50, 'sig', $3, '${MINT}', 6, '100',
                   50, 5, 0, -45, 0, '-100', 'CANONICAL', CURRENT_DATE, NOW())`,
          [positionId, tr, executionId],
        ),
      ).rejects.toMatchObject({ code: '23514' }); // allocated/net/realized/gross missing
    });

    it('a canonical BUY carrying SELL-only derived quantities is refused (fee attribution)', async () => {
      const { positionId, executionId, tr } = await seedPositionAndExecution();
      await expect(
        pool.query(
          `INSERT INTO position_fills
             (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
              execution_id, token_mint, token_decimals, quantity_raw,
              consideration_lamports, fee_lamports, rent_lamports,
              wallet_delta_lamports, other_flow_lamports, token_delta_raw,
              allocated_cost_basis_lamports, net_proceeds_lamports, realized_pnl_lamports, gross_realized_pnl_lamports,
              booking_provenance, accounting_date, executed_at)
           VALUES ($1, $2, 'BUY', 100, 0.5, 50, 'sig', $3, '${MINT}', 6, '100',
                   50, 5, 0, -55, 0, '100', 10, 10, 10, 10, 'CANONICAL', CURRENT_DATE, NOW())`,
          [positionId, tr, executionId],
        ),
      ).rejects.toMatchObject({ code: '23514' }); // BUY must not carry allocated/net/realized/gross
    });

    it('a direct UPDATE breaking the SIGNED BALANCE EQUATION is refused', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const s = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      await expect(
        pool.query(`UPDATE position_fills SET wallet_delta_lamports = wallet_delta_lamports + 1 WHERE execution_id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('a direct UPDATE breaking TOKEN DIRECTION (BUY with negative delta) is refused', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const s = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      await expect(
        pool.query(`UPDATE position_fills SET token_delta_raw = '-100000000' WHERE execution_id = $1`, [s.executionId]),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('a daily_pnl row breaking the NET DEFINITION (net ≠ gross realized − fees) is refused', async () => {
      await expect(
        pool.query(
          `INSERT INTO daily_pnl (date, gross_proceeds_lamports, gross_realized_pnl_lamports, fees_lamports, net_realized_lamports)
           VALUES (CURRENT_DATE, 100, 10, 5, 999)`,
        ),
      ).rejects.toMatchObject({ code: '23514' });
      // The correct identity is accepted.
      await pool.query(
        `INSERT INTO daily_pnl (date, gross_proceeds_lamports, gross_realized_pnl_lamports, fees_lamports, net_realized_lamports)
         VALUES (CURRENT_DATE, 100, 10, 5, 5)`,
      );
    });

    it('the failed-transaction expense ledger is APPEND-ONLY at the database boundary', async () => {
      // MB-00B-R3 (migration 020 FK contract): the fixture binds the expense
      // to a GENUINE FAILED execution (production-faithful identity).
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      const boundExecutionId = randomUUID();
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, 'ExpSig111111111111111111111111111111111111111111', 'FAILED', NOW())`,
        [boundExecutionId, proposalId, tradeRequestId],
      );
      const rec: FailedTxExpenseRecord = {
        executionId: boundExecutionId,
        proposalId,
        tradeRequestId,
        txSignature: 'ExpSig111111111111111111111111111111111111111111',
        feeLamports: '5000',
        verifiedAtMs: Date.now(),
        accountingDate: '2026-12-15',
      };
      await expenses.recordFailedTxExpense(rec);
      const id = (await pool.query(`SELECT id FROM failed_transaction_expenses WHERE tx_signature = $1`, [rec.txSignature])).rows[0].id;
      await expect(
        pool.query(`UPDATE failed_transaction_expenses SET fee_lamports = 1 WHERE id = $1`, [id]),
      ).rejects.toThrow(/append-only/);
      await expect(
        pool.query(`DELETE FROM failed_transaction_expenses WHERE id = $1`, [id]),
      ).rejects.toThrow(/append-only/);
      await expect(
        pool.query(
          `INSERT INTO failed_transaction_expenses (execution_id, tx_signature, fee_lamports, accounting_date)
           VALUES ($1, 'NegFee1111111111111111111111111111111111111111111', -5, CURRENT_DATE)`,
          [boundExecutionId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('a canonically BOOKED execution without complete evidence is refused (direct write)', async () => {
      const executionId = randomUUID();
      const proposalId = randomUUID();
      const tr = `tr:${randomUUID()}`;
      await proposals.save(mkProposal(proposalId, tr, 'BUY'));
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booked_at, booking_state, fill_side)
           VALUES ($1, $2, $3, 'sig-x', 'CONFIRMED', NOW(), NOW(), 'BOOKED', 'BUY')`,
          [executionId, proposalId, tr],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('the CONFIRMED proposal status is accepted; unknown statuses are refused (B-15)', async () => {
      const proposalId = randomUUID();
      const tr = `tr:${randomUUID()}`;
      await proposals.save(mkProposal(proposalId, tr, 'BUY'));
      await pool.query(`UPDATE trade_proposals SET status = 'CONFIRMED' WHERE id = $1`, [proposalId]);
      const st = (await pool.query(`SELECT status FROM trade_proposals WHERE id = $1`, [proposalId])).rows[0].status;
      expect(st).toBe('CONFIRMED');
      await expect(
        pool.query(`UPDATE trade_proposals SET status = 'NOT_A_STATE' WHERE id = $1`, [proposalId]),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  // ── B-03-R: the PG ledger convergence branch compares EVERY field ──────

  describe('B-03-R — PG ledger convergence validates every authoritative field', () => {
    beforeEach(reset);

    it('a ledger replay through a second execution row with a SHIFTED accounting date is a typed conflict', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const s = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      // The replay claims an execution time one day later (a different
      // accounting date): the previously-uncompared fields now conflict.
      const s2 = await seedSecondExecution(s, t + 86_400_000);
      await expect(
        bookkeeper.applyConfirmedFill(bookingFor(s2, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t + 86_400_000 })),
      ).rejects.toThrow(/accountingDate/);
    });

    it('a ledger row tampered to a different TOKEN MINT is a typed conflict on replay', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const s = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      await pool.query(`UPDATE position_fills SET token_mint = 'OTHER-MINT' WHERE execution_id = $1`, [s.executionId]);
      const s2 = await seedSecondExecution(s, t);
      await expect(
        bookkeeper.applyConfirmedFill(bookingFor(s2, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t })),
      ).rejects.toThrow(/tokenMint/);
    });

    it('the DATABASE boundary refuses stripping a CANONICAL row to incomplete evidence (B-13 makes the corruption unwriteable)', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const s = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      // An incomplete CANONICAL row cannot even be WRITTEN at the database
      // boundary — the corruption the code-level canonicalCompleteness
      // conflict guards against is unrepresentable in Postgres.
      await expect(
        pool.query(
          `UPDATE position_fills SET wallet_delta_lamports = NULL, token_delta_raw = NULL WHERE execution_id = $1`,
          [s.executionId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      // Reclassifying the row as LEGACY (explicit historical classification)
      // is the only way to drop canonical fields — and such a row converges
      // under the both-present policy without weakening canonical rules.
      await pool.query(
        `UPDATE position_fills SET booking_provenance = 'LEGACY', wallet_delta_lamports = NULL, token_delta_raw = NULL WHERE execution_id = $1`,
        [s.executionId],
      );
      // The replay arrives through the SAME execution row whose booking
      // stamp was lost (the B-15 crash-window pre-state) — a second
      // execution row with a different id would be a genuine executionId
      // conflict (the R1-accepted fail-closed rule).
      await clearBookingStamp(s.executionId);
      const r = await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      expect(r.alreadyBooked).toBe(true);
      expect(r.evidence).toBe('LEDGER');
    });

    it('an identical ledger replay converges; nothing is double-counted', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const s = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      // The replay arrives through the SAME execution row whose booking
      // stamp was lost (the B-15 crash-window pre-state): the fill is in the
      // ledger, the execution row is unbooked again. A second execution row
      // with a different id would contradict the fill's execution_id — the
      // R1-accepted typed conflict — not an identical replay.
      await clearBookingStamp(s.executionId);
      const r = await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      expect(r.alreadyBooked).toBe(true);
      expect(r.evidence).toBe('LEDGER');
      const pos = await pool.query(`SELECT quantity_raw FROM positions WHERE token_mint = $1`, [MINT]);
      expect(String(pos.rows[0].quantity_raw)).toBe('100000000');
    });
  });

  // ── B-08-R: accounting-date uncertainty is explicit and gated ──────────

  describe('B-08-R — explicit accounting-date uncertainty (UTC midnight risk)', () => {
    beforeEach(reset);

    it('a SELL booked without chain-verified time carries accounting_date_uncertain and counts in the risk window', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const b = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(b, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      const s = await seed('SELL', t);
      await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'SELL', considerationLamports: '42000000', feeLamports: '5000', tokenQuantityRaw: '60000000', executedAt: t }));
      const row = (await pool.query(`SELECT accounting_date_uncertain, verified_executed_at FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(row.accounting_date_uncertain).toBe(true);
      expect(row.verified_executed_at).toBeNull();
      const n = await executions.countUncertainTiming('2026-12-15');
      expect(n).toBe(1);
      const outside = await executions.countUncertainTiming('2030-01-01');
      expect(outside).toBe(0);
    });

    it('a SELL booked WITH a chain-verified execution time is NOT uncertain', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const b = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(b, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      const s = await seed('SELL', t);
      await bookkeeper.applyConfirmedFill(
        bookingFor(s, { side: 'SELL', considerationLamports: '42000000', feeLamports: '5000', tokenQuantityRaw: '60000000', executedAt: t, verifiedExecutedAtMs: t }),
      );
      const row = (await pool.query(`SELECT accounting_date_uncertain, verified_executed_at FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(row.accounting_date_uncertain).toBe(false);
      expect(row.verified_executed_at).not.toBeNull();
      expect(await executions.countUncertainTiming('2026-12-15')).toBe(0);
    });

    it('the migrations one-time backfill stamps already-booked rows without verified time (upgrade path)', async () => {
      // An R1-era row (booked by the old bookkeeper, no verified time, no
      // classification yet) is materialized through its REAL upgrade
      // sequence on a scratch database — the shape no write can produce
      // after migrations 020/021/022/023 exist (021 made the grandfathered
      // stamp unwritable; migration 023 made the canonical time/accounting
      // identity immutable once evidence is written). On the genuine
      // upgrade path 019's one-time backfill runs BEFORE those migrations,
      // against the then-legal historical shape.
      const scratchName = `mb00b_r2_uncertainty_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const admin = new Pool({ connectionString: TEST_DB_URL.replace(/\/[^/]+$/, '/postgres') });
      try {
        await admin.query(`CREATE DATABASE ${scratchName}`);
        const p = new Pool({ connectionString: TEST_DB_URL.replace(/\/[^/]+$/, `/${scratchName}`) });
        try {
          await applyMigrations(p, ALL_FILES.filter((f) => f < '016'));
          await p.query(`INSERT INTO tokens (mint) VALUES ($1) ON CONFLICT DO NOTHING`, [MINT]);
          const scratchProposals = new PostgresProposalStore(p);
          const proposalId = randomUUID();
          await scratchProposals.save(mkProposal(proposalId, 'tr-r1-era', 'SELL'));
          const r1Era = randomUUID();
          await p.query(
            `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booked_at)
             VALUES ($1, $2, 'tr-r1-era', 'sig-r1-era', 'CONFIRMED', NOW(), NOW())`,
            [r1Era, proposalId],
          );
          // The upgrade: 016 classifies the row BOOKED from its verified
          // booking stamp; 019's one-time backfill stamps the uncertainty.
          await applyMigrations(p, ALL_FILES.filter((f) => f >= '016' && f < '020'));
          const stamped = (await p.query(
            `SELECT accounting_date_uncertain, verified_executed_at FROM executions WHERE id = $1`,
            [r1Era],
          )).rows[0];
          expect(stamped.accounting_date_uncertain).toBe(true);
          expect(stamped.verified_executed_at).toBeNull(); // never fabricated
          // Replay semantics: resetting 019's marker and re-applying it —
          // even on the fully migrated database (through 023) — never
          // falsifies the record (the row's uncertainty stays exactly TRUE,
          // byte-identical).
          await applyMigrations(p, ALL_FILES.filter((f) => f >= '020'));
          const before = await p.query(`SELECT * FROM executions WHERE id = $1`, [r1Era]).then((r) => r.rows[0]);
          await p.query(`DELETE FROM mb00a_migration_ledger WHERE id = '019_mb00b_r2_acceptance_closure'`);
          await applyMigrations(p, ['019_mb00b_r2_acceptance_closure.sql']);
          const after = await p.query(`SELECT * FROM executions WHERE id = $1`, [r1Era]).then((r) => r.rows[0]);
          expect(after).toEqual(before); // byte-for-byte — the stamp is idempotent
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

  // ── B-11: the completeness probe against real data ─────────────────────

  describe('B-11 — day completeness verified against fills and expenses', () => {
    beforeEach(reset);

    it('VERIFIED_ZERO for a clean day; RECORDED_COMPLETE after booked SELLs; INCOMPLETE on tampering', async () => {
      const date = '2026-12-15';
      expect((await pnl.getDayAccountingStatus(date)).state).toBe('VERIFIED_ZERO');

      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const b = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(b, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      const s = await seed('SELL', t);
      await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'SELL', considerationLamports: '42000000', feeLamports: '5000', tokenQuantityRaw: '60000000', executedAt: t }));
      const status = await pnl.getDayAccountingStatus(date);
      expect(status.state).toBe('RECORDED_COMPLETE');
      expect(status.fillSums?.grossProceedsLamports).toBe(42_000_000n);
      // Basis: BUY 100000000 tokens, consideration 50000000 + fee 5000
      // capitalized → 50005000; SELL 60% allocates 30003000; proceeds
      // 42000000 → GROSS realized 11997000; net = gross − 5000 fee
      // = 11992000 (identical to the accepted MB-00B scenario in
      // mb00bExactAccounting.test.ts — no rent in THIS fixture, unlike the
      // golden fixture whose inputs carry rent).
      expect(status.fillSums?.netRealizedLamports).toBe(11_992_000n);

      // MB-00B-R2 (B-13): the day row's financial definition is bound at the
      // database boundary — the definitional tamper cannot even be written.
      await expect(
        pool.query(`UPDATE daily_pnl SET net_realized_lamports = net_realized_lamports + 1 WHERE date = $1`, [date]),
      ).rejects.toMatchObject({ code: '23514' });
      // Tamper an UNBOUND aggregate column (gross proceeds) → the probe
      // still detects the corrupted day (INCOMPLETE — the repair/gate
      // signal). The database constraint and the probe are independent
      // layers: the constraint makes the definition unwritable, the probe
      // reconciles the day row against its booked inputs.
      await pool.query(`UPDATE daily_pnl SET gross_proceeds_lamports = gross_proceeds_lamports + 1_000_000 WHERE date = $1`, [date]);
      expect((await pnl.getDayAccountingStatus(date)).state).toBe('INCOMPLETE');
    });

    it('a failed-tx expense reconciles into the day (B-14) and the probe stays complete', async () => {
      const date = '2026-12-15';
      // MB-00B-R3 (migration 020 FK contract): the expense binds to a GENUINE
      // FAILED execution identity — the fixture seeds the real execution row
      // (production-faithful; an expense for a non-existent execution is
      // refused at the database boundary with 23503, asserted separately).
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      const executionId = randomUUID();
      const signature = 'ExpSig111111111111111111111111111111111111111111';
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, $4, 'FAILED', to_timestamp($5/1000.0))`,
        [executionId, proposalId, tradeRequestId, signature, Date.UTC(2026, 11, 15, 11, 59, 0)],
      );
      const verifiedAt = Date.UTC(2026, 11, 15, 12, 0, 0);
      await expenses.recordFailedTxExpense({
        executionId,
        proposalId,
        tradeRequestId,
        txSignature: signature,
        feeLamports: '5000',
        verifiedAtMs: verifiedAt,
        accountingDate: date,
      });
      const status = await pnl.getDayAccountingStatus(date);
      expect(status.state).toBe('RECORDED_COMPLETE');
      expect(status.fillSums?.failedTxFeesLamports).toBe(5_000n);
      const day = await pnl.getExact(date);
      expect(day.failedTxFeesLamports).toBe(5_000n);
      // Idempotent by signature — the day aggregate never double-counts.
      // MB-00B-R3: an IDENTICAL replay (same immutable evidence) is a no-op.
      await expenses.recordFailedTxExpense({
        executionId,
        proposalId,
        tradeRequestId,
        txSignature: signature,
        feeLamports: '5000',
        verifiedAtMs: verifiedAt,
        accountingDate: date,
      });
      const day2 = await pnl.getExact(date);
      expect(day2.failedTxFeesLamports).toBe(5_000n);
    });
  });

  // ── MB-00B-R3: migration 020 — financial integrity at the DB boundary ──

  describe('MB-00B-R3 — migration 020 (expense identity FKs, uncertainty flag, grandfathered/canonical distinction)', () => {
    beforeEach(reset);

    const seedFailedExecution = async (signature: string, executedAt = Date.UTC(2026, 11, 14, 12, 0, 0)) => {
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      const executionId = randomUUID();
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, $4, 'FAILED', to_timestamp($5/1000.0))`,
        [executionId, proposalId, tradeRequestId, signature, executedAt],
      );
      return { proposalId, tradeRequestId, executionId };
    };

    it('an expense for a NON-EXISTENT execution is refused (foreign key, 23503)', async () => {
      const { proposalId, tradeRequestId } = await seedFailedExecution('FkOrphanSig1111111111111111111111111111111111');
      await expect(
        expenses.recordFailedTxExpense({
          executionId: randomUUID(), // orphan — no such execution row
          proposalId,
          tradeRequestId,
          txSignature: 'OrphanExecSig111111111111111111111111111111111',
          feeLamports: '5000',
          verifiedAtMs: Date.now(),
          accountingDate: '2026-12-15',
        }),
      ).rejects.toMatchObject({ code: '23503' });
    });

    it('an expense with a NON-EXISTENT proposal identity is refused (foreign key, 23503)', async () => {
      const { executionId, tradeRequestId } = await seedFailedExecution('FkOrphanPropSig11111111111111111111111111111111');
      await expect(
        expenses.recordFailedTxExpense({
          executionId,
          proposalId: randomUUID(), // orphan — no such proposal row
          tradeRequestId,
          txSignature: 'OrphanPropSig111111111111111111111111111111111',
          feeLamports: '5000',
          verifiedAtMs: Date.now(),
          accountingDate: '2026-12-15',
        }),
      ).rejects.toMatchObject({ code: '23503' });
    });

    it('verified_at and accounting_date_uncertain are EXACT complements at the database boundary', async () => {
      const { proposalId, tradeRequestId, executionId } = await seedFailedExecution(
        'UncertSig11111111111111111111111111111111111111',
      );
      // (a) a chain-verified failure time → the flag is FALSE.
      await expenses.recordFailedTxExpense({
        executionId,
        proposalId,
        tradeRequestId,
        txSignature: 'UncertSig11111111111111111111111111111111111111',
        feeLamports: '5000',
        verifiedAtMs: Date.UTC(2026, 11, 14, 12, 0, 0),
        accountingDate: '2026-12-14',
      });
      const verified = (
        await pool.query(
          `SELECT verified_at, accounting_date_uncertain FROM failed_transaction_expenses WHERE tx_signature = 'UncertSig11111111111111111111111111111111111111'`,
        )
      ).rows[0];
      expect(verified.accounting_date_uncertain).toBe(false);
      expect(verified.verified_at).not.toBeNull();
      // (b) NO chain-verified failure time → the uncertainty flag is TRUE and
      // verified_at stays NULL (uncertainty persisted, never fabricated).
      const { proposalId: p2, tradeRequestId: tr2, executionId: e2 } = await seedFailedExecution(
        'UncertSig22222222222222222222222222222222222222',
      );
      await expenses.recordFailedTxExpense({
        executionId: e2,
        proposalId: p2,
        tradeRequestId: tr2,
        txSignature: 'UncertSig22222222222222222222222222222222222222',
        feeLamports: '7000',
        accountingDate: '2026-12-14',
      });
      const uncertain = (
        await pool.query(
          `SELECT verified_at, accounting_date_uncertain FROM failed_transaction_expenses WHERE tx_signature = 'UncertSig22222222222222222222222222222222222222'`,
        )
      ).rows[0];
      expect(uncertain.accounting_date_uncertain).toBe(true);
      expect(uncertain.verified_at).toBeNull();
      // (c) a DIRECT SQL write claiming verified_at WITH the uncertainty flag
      // is refused (the invariant binds at the database boundary).
      await expect(
        pool.query(
          `INSERT INTO failed_transaction_expenses
             (execution_id, proposal_id, trade_request_id, tx_signature, fee_lamports, verified_at, accounting_date, accounting_date_uncertain)
           VALUES ($1, $2, $3, 'UncertSig33333333333333333333333333333333333333', 1, NOW(), CURRENT_DATE, TRUE)`,
          [executionId, proposalId, tradeRequestId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('a second CANONICAL ledger row for one trade request is refused (unique canonical fill, 23505)', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const s = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      // A DIFFERENT execution row claiming the SAME trade request tries to
      // book a second CANONICAL ledger row — ambiguous double-booked
      // evidence is refused at the database boundary (migration 020 partial
      // unique index; the app-level duplicateLedgerRows refusal is its twin).
      const second = await seedSecondExecution(s, t);
      const pos = (
        await pool.query(`SELECT id FROM positions WHERE token_mint = $1`, [MINT])
      ).rows[0];
      await expect(
        pool.query(
          `INSERT INTO position_fills
             (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
              execution_id, token_mint, token_decimals, quantity_raw,
              consideration_lamports, fee_lamports, rent_lamports,
              wallet_delta_lamports, other_flow_lamports, token_delta_raw,
              booking_provenance, accounting_date, executed_at)
           VALUES ($1, $2, 'BUY', 100, 0.5, 50, $3, $4, '${MINT}', 6, '100',
                   50, 5, 0, -55, 0, '100', 'CANONICAL', to_date($5, 'YYYY-MM-DD'), to_timestamp($6/1000.0))`,
          [pos.id, s.tradeRequestId, `sig_${second.executionId}`, second.executionId, '2026-12-15', t],
        ),
      ).rejects.toMatchObject({ code: '23505' });
    });

    it('migration 020 objects exist after the fresh full-migration path', async () => {
      const objects = await pool.query(
        `SELECT 1 FROM pg_constraint WHERE conname = 'failed_expenses_execution_fk'
         UNION ALL
         SELECT 1 FROM pg_constraint WHERE conname = 'failed_expenses_uncertainty_binding_check'
         UNION ALL
         SELECT 1 FROM pg_proc WHERE proname = 'enforce_canonical_booking_evidence'
         UNION ALL
         SELECT 1 FROM pg_indexes WHERE indexname = 'idx_position_fills_canonical_trade_request'
         UNION ALL
         SELECT 1 FROM information_schema.columns WHERE table_name = 'executions' AND column_name = 'canonical_evidence_grandfathered'
         UNION ALL
         SELECT 1 FROM information_schema.columns WHERE table_name = 'failed_transaction_expenses' AND column_name = 'accounting_date_uncertain'`,
      );
      expect(objects.rowCount).toBe(6);
    });
  });

  // ── MB-00B-R3: migration 020 upgrade path + replay safety (scratch DB) ──

  describe('MB-00B-R3 — migration 020 upgrade from the accepted R2 state + double replay', () => {
    let scratchPool: Pool | null = null;
    let scratchDbName: string | null = null;

    const makeScratch = async (): Promise<Pool> => {
      const name = `mb00b_r3_upgrade_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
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

    afterEach(async () => {
      if (scratchPool) {
        try { await scratchPool.end(); } catch { /* already closed */ }
        scratchPool = null;
      }
      if (scratchDbName) {
        await dropScratch(scratchDbName);
        scratchDbName = null;
      }
    });

    it('upgrade 001→019 → grandfathered rows stamped once → 020 binds new writes; full-migration replays stay inert', async () => {
      const p = await makeScratch();
      // 1. Upgrade shape: the accepted R2 state (001 → 019) on an empty DB.
      await applyMigrations(p, ALL_FILES.filter((f) => f < '020'));
      const scratchProposals = new PostgresProposalStore(p);
      // The token row must exist before proposals reference it (FK).
      await p.query(`INSERT INTO tokens (mint) VALUES ($1) ON CONFLICT DO NOTHING`, [MINT]);
      // 2. Seed the pre-020 world: a historical BOOKED row WITHOUT canonical
      //    evidence (the shape migration 016 legitimately classified), a
      //    canonically-booked row WITH complete evidence, and an expense row
      //    written by the R2 store (verified_at always present then).
      const histProposal = mkProposal(randomUUID(), 'tr-hist', 'BUY');
      await scratchProposals.save(histProposal);
      const histExecution = randomUUID();
      await p.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booked_at, booking_state)
         VALUES ($1, $2, 'tr-hist', 'sig-hist', 'CONFIRMED', NOW(), NOW(), 'BOOKED')`,
        [histExecution, histProposal.id],
      );
      const canonicalProposal = mkProposal(randomUUID(), 'tr-canonical', 'BUY');
      await scratchProposals.save(canonicalProposal);
      const canonicalExecution = randomUUID();
      await p.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booked_at, booking_state,
            fill_side, filled_token_amount_raw, filled_lamports, fee_lamports, token_decimals,
            consideration_lamports, rent_lamports, wallet_delta_lamports, other_flow_lamports, token_delta_raw)
         VALUES ($1, $2, 'tr-canonical', 'sig-canonical', 'CONFIRMED', NOW(), NOW(), 'BOOKED',
            'BUY', '100', '50000000', '5000', 6, '50000000', '0', '-50005000', '0', '100')`,
        [canonicalExecution, canonicalProposal.id],
      );
      const expenseId = randomUUID();
      await p.query(
        `INSERT INTO failed_transaction_expenses (id, execution_id, proposal_id, trade_request_id, tx_signature, fee_lamports, verified_at, accounting_date)
         VALUES ($1, $2, $3, 'tr-exp-hist', 'sig-expense', 5000, NOW(), CURRENT_DATE)`,
        [expenseId, canonicalExecution, canonicalProposal.id],
      );
      // 3. Apply migration 020 (the upgrade step).
      await applyMigrations(p, ALL_FILES.filter((f) => f >= '020'));
      // 4. The grandfathered backfill: the evidence-less BOOKED row is
      //    explicitly GRANDFATHERED; the complete canonical row stays FALSE;
      //    the marker exists exactly once.
      const hist = (await p.query(`SELECT canonical_evidence_grandfathered FROM executions WHERE id = $1`, [histExecution])).rows[0];
      const canonical = (await p.query(`SELECT canonical_evidence_grandfathered FROM executions WHERE id = $1`, [canonicalExecution])).rows[0];
      expect(hist.canonical_evidence_grandfathered).toBe(true);
      expect(canonical.canonical_evidence_grandfathered).toBe(false);
      const marker = await p.query(`SELECT count(*)::int AS n FROM mb00a_migration_ledger WHERE id = '020_mb00b_r3_financial_integrity'`);
      expect(marker.rows[0].n).toBe(1);
      // 5. New CANONICAL bookings need complete evidence; GRANDFATHERED rows
      //    keep receiving converging evidence (COALESCE) — both at the DB
      //    boundary.
      const newProposal = mkProposal(randomUUID(), 'tr-new', 'BUY');
      await scratchProposals.save(newProposal);
      const newExecution = randomUUID();
      await expect(
        p.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booked_at, booking_state, fill_side)
           VALUES ($1, $2, 'tr-new', 'sig-new', 'CONFIRMED', NOW(), NOW(), 'BOOKED', 'BUY')`,
          [newExecution, newProposal.id],
        ),
      ).rejects.toMatchObject({ code: '23514' }); // incomplete canonical booking — forward-binding trigger
      // A grandfathered row may receive converging evidence (COALESCE — the
      // historical record is completed from verified ledger evidence, never
      // fabricated).
      await p.query(
        `UPDATE executions SET fill_side = 'BUY', filled_token_amount_raw = '100',
           filled_lamports = '50000000', fee_lamports = '5000', token_decimals = 6,
           consideration_lamports = '50000000', rent_lamports = '0',
           wallet_delta_lamports = '-50005000', other_flow_lamports = '0',
           token_delta_raw = '100'
         WHERE id = $1`,
        [histExecution],
      );
      // 6. FULL migration replay TWICE — every one-time stamp stays inert and
      //    the replayed runner never rewrites history (A-01 contract).
      const stateBefore = (await p.query(
        `SELECT id, booking_state, canonical_evidence_grandfathered, booked_at FROM executions ORDER BY id`,
      )).rows;
      await applyMigrations(p, ALL_FILES);
      await applyMigrations(p, ALL_FILES);
      const stateAfter = (await p.query(
        `SELECT id, booking_state, canonical_evidence_grandfathered, booked_at FROM executions ORDER BY id`,
      )).rows;
      expect(stateAfter).toEqual(stateBefore);
      const markerAfter = await p.query(`SELECT count(*)::int AS n FROM mb00a_migration_ledger WHERE id = '020_mb00b_r3_financial_integrity'`);
      expect(markerAfter.rows[0].n).toBe(1);
      await p.end();
      scratchPool = null;
      await dropScratch(scratchDbName!);
      scratchDbName = null;
    });
  });

  // ── MB-00B-R3: the completeness probe counts day obligations (PG) ──────

  describe('MB-00B-R3 — day obligations in the completeness probe (finding 6, Postgres)', () => {
    beforeEach(reset);

    it('a day with an OPEN obligation (SUBMITTED outcome) is never VERIFIED_ZERO', async () => {
      const date = '2026-12-15';
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, 'sig-open', 'SUBMITTED', to_timestamp($4/1000.0))`,
        [randomUUID(), proposalId, tradeRequestId, Date.UTC(2026, 11, 15, 12, 0, 0)],
      );
      const status = await pnl.getDayAccountingStatus(date);
      expect(status.state).toBe('INCOMPLETE'); // NOT VERIFIED_ZERO — an open obligation could belong to the day
      expect(status.provenance).toBe('NO_RECORD');
    });

    it('a day with a QUARANTINED financial event is UNKNOWN', async () => {
      const date = '2026-12-15';
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booking_state)
         VALUES ($1, $2, $3, 'sig-quarantine', 'CONFIRMED', to_timestamp($4/1000.0), 'UNKNOWN')`,
        [randomUUID(), proposalId, tradeRequestId, Date.UTC(2026, 11, 15, 12, 0, 0)],
      );
      const status = await pnl.getDayAccountingStatus(date);
      expect(status.state).toBe('UNKNOWN');
    });

    it('a landed-FAILED execution with NO expense record makes the day INCOMPLETE; recording the expense completes it', async () => {
      const date = '2026-12-15';
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      const executionId = randomUUID();
      const signature = 'MissingExpSig111111111111111111111111111111111';
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, $4, 'FAILED', to_timestamp($5/1000.0))`,
        [executionId, proposalId, tradeRequestId, signature, Date.UTC(2026, 11, 15, 12, 0, 0)],
      );
      let status = await pnl.getDayAccountingStatus(date);
      expect(status.state).toBe('INCOMPLETE'); // missing known fee obligation
      // The expense is recorded (bound to the genuine FAILED identity) —
      // the day's obligation is discharged.
      await expenses.recordFailedTxExpense({
        executionId,
        proposalId,
        tradeRequestId,
        txSignature: signature,
        feeLamports: '5000',
        verifiedAtMs: Date.UTC(2026, 11, 15, 12, 30, 0),
        accountingDate: date,
      });
      status = await pnl.getDayAccountingStatus(date);
      expect(status.state).toBe('RECORDED_COMPLETE'); // recorded + reconciled, no open obligation
      expect(status.fillSums?.failedTxFeesLamports).toBe(5_000n);
    });

    it('a paper-simulation FAILED execution carries NO expense obligation', async () => {
      const date = '2026-12-15';
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, $4, 'FAILED', to_timestamp($5/1000.0))`,
        [randomUUID(), proposalId, tradeRequestId, 'paper_fail_sim', Date.UTC(2026, 11, 15, 12, 0, 0)],
      );
      const status = await pnl.getDayAccountingStatus(date);
      expect(status.state).toBe('VERIFIED_ZERO'); // simulation failures never landed on chain — no fee, no obligation
    });

    it('a RECORDED day with an open obligation is INCOMPLETE until the obligation resolves', async () => {
      const date = '2026-12-15';
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const s = await seed('BUY', t);
      const s2 = await seed('SELL', t + 60_000);
      await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      await bookkeeper.applyConfirmedFill(bookingFor(s2, { side: 'SELL', considerationLamports: '42000000', feeLamports: '5000', tokenQuantityRaw: '60000000', executedAt: t + 60_000 }));
      expect((await pnl.getDayAccountingStatus(date)).state).toBe('RECORDED_COMPLETE');
      // An open obligation appears (a new SUBMITTED outcome later in the day).
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      const execId = randomUUID();
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, 'sig-later-open', 'SUBMITTED', to_timestamp($4/1000.0))`,
        [execId, proposalId, tradeRequestId, t + 120_000],
      );
      expect((await pnl.getDayAccountingStatus(date)).state).toBe('INCOMPLETE');
      // The obligation resolves: the execution is CONFIRMED and canonically
      // booked (complete evidence) — no longer an open obligation.
      await pool.query(
        `UPDATE executions SET status = 'CONFIRMED', booked_at = to_timestamp($2/1000.0), booking_state = 'BOOKED',
           fill_side = 'BUY', filled_token_amount_raw = '100', filled_lamports = '50000000',
           fee_lamports = '5000', token_decimals = 6, consideration_lamports = '50000000',
           rent_lamports = '0', wallet_delta_lamports = '-50005000', other_flow_lamports = '0',
           token_delta_raw = '100'
         WHERE id = $1`,
        [execId, t + 180_000],
      );
      expect((await pnl.getDayAccountingStatus(date)).state).toBe('RECORDED_COMPLETE'); // obligation discharged; the day row reconciles with its fills
    });

    it('obligations submitted AFTER the probed day do not contaminate it', async () => {
      const date = '2026-12-15';
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, 'sig-next-day', 'SUBMITTED', to_timestamp($4/1000.0))`,
        [randomUUID(), proposalId, tradeRequestId, Date.UTC(2026, 11, 16, 0, 0, 0)], // 2026-12-16 — AFTER the probed day
      );
      const status = await pnl.getDayAccountingStatus(date);
      expect(status.state).toBe('VERIFIED_ZERO'); // submission-date scoping: cannot belong to 2026-12-15
    });
  });

  // ── B-15: EXECUTED is atomic with the booking (real transaction) ───────

  describe('B-15 — proposal status atomic with the financial mutation', () => {
    beforeEach(reset);

    it('a successful booking promotes the proposal to EXECUTED inside the booking transaction', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const s = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      const st = (await pool.query(`SELECT status FROM trade_proposals WHERE id = $1`, [s.proposalId])).rows[0].status;
      expect(st).toBe('EXECUTED');
      const pos = await pool.query(`SELECT quantity_raw FROM positions WHERE token_mint = $1`, [MINT]);
      expect(String(pos.rows[0].quantity_raw)).toBe('100000000');
    });

    it('a FAILED proposal refuses booking BEFORE any mutation (typed BOOKING_INVALID_PROPOSAL_STATE)', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const s = await seed('BUY', t);
      await pool.query(`UPDATE trade_proposals SET status = 'FAILED' WHERE id = $1`, [s.proposalId]);
      await expect(
        bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t })),
      ).rejects.toThrow(/BOOKING_INVALID_PROPOSAL_STATE/);
      const pos = await pool.query(`SELECT quantity_raw FROM positions WHERE token_mint = $1`, [MINT]);
      expect(pos.rows).toHaveLength(0); // nothing mutated
    });

    it('a fault between confirmation and booking rolls EVERYTHING back — the proposal is never EXECUTED with unbooked money', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      const s = await seed('BUY', t);
      // Stage 8 (the proposal promotion) faults — the whole transaction
      // rolls back: position, fill, day PnL, execution evidence, status.
      await expect(
        bookkeeper.applyConfirmedFill(
          bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }),
          { faultAt: 'status' },
        ),
      ).rejects.toThrow(/FAULT_INJECTED:status/);
      const pos = await pool.query(`SELECT quantity_raw FROM positions WHERE token_mint = $1`, [MINT]);
      expect(pos.rows).toHaveLength(0);
      const fills = await pool.query(`SELECT id FROM position_fills WHERE execution_id = $1`, [s.executionId]);
      expect(fills.rows).toHaveLength(0);
      const prop = (await pool.query(`SELECT status FROM trade_proposals WHERE id = $1`, [s.proposalId])).rows[0].status;
      expect(prop).toBe('APPROVED'); // never EXECUTED, never CONFIRMED-with-money
    });
  });
});
