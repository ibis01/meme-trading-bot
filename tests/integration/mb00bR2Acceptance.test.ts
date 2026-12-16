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

const TEST_DB_URL = toIpv4Loopback(
  process.env.TEST_DATABASE_URL ?? 'postgresql://user:pass@127.0.0.1:5432/meme_bot_test',
);

const MIGRATIONS_DIR = path.join(process.cwd(), 'db', 'migrations');
const ALL_FILES = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();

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
    pool = new Pool({ connectionString: TEST_DB_URL });
    proposals = new PostgresProposalStore(pool);
    executions = new PostgresExecutionStore(pool);
    pnl = new PostgresPnlStore(pool);
    expenses = new PostgresFailedTxExpenseStore(pool);
    await applyMigrations(pool, ALL_FILES);
    await pool.query('SELECT 1');
  });

  afterAll(async () => {
    await pool.end();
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
   * LEDGER convergence branch exists for. Clears ONLY the execution row's
   * booking stamp (the fill itself is untouched).
   */
  const clearBookingStamp = async (executionId: string): Promise<void> => {
    await pool.query(
      `UPDATE executions SET booked_at = NULL, booking_state = NULL,
         filled_amount_sol = NULL, filled_token_amount = NULL, filled_token_amount_raw = NULL,
         fill_side = NULL, filled_lamports = NULL, fee_lamports = NULL, token_decimals = NULL,
         consideration_lamports = NULL, rent_lamports = NULL, wallet_delta_lamports = NULL,
         other_flow_lamports = NULL, token_delta_raw = NULL, verified_executed_at = NULL
       WHERE id = $1`,
      [executionId],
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
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, status, executed_at)
         VALUES ($1, $2, $3, 'CONFIRMED', NOW())`,
        [executionId, proposalId, tr],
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
      const rec: FailedTxExpenseRecord = {
        executionId: randomUUID(),
        proposalId: randomUUID(),
        tradeRequestId: 'tr-exp',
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
          [randomUUID()],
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
      // Simulate an R1-era row: booked, no verified time, flag FALSE.
      const s = await seed('SELL', Date.UTC(2026, 11, 15, 12, 0, 0));
      await pool.query(
        `UPDATE executions SET booked_at = NOW(), booking_state = 'BOOKED', accounting_date_uncertain = FALSE WHERE id = $1`,
        [s.executionId],
      );
      // Replay migration 019 upgrade semantics: reset its marker, re-apply.
      await pool.query(`DELETE FROM mb00a_migration_ledger WHERE id = '019_mb00b_r2_acceptance_closure'`);
      await applyMigrations(pool, ['019_mb00b_r2_acceptance_closure.sql']);
      const row = (await pool.query(`SELECT accounting_date_uncertain FROM executions WHERE id = $1`, [s.executionId])).rows[0];
      expect(row.accounting_date_uncertain).toBe(true);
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
      await expenses.recordFailedTxExpense({
        executionId: randomUUID(),
        proposalId: randomUUID(),
        tradeRequestId: 'tr-exp',
        txSignature: 'ExpSig111111111111111111111111111111111111111111',
        feeLamports: '5000',
        verifiedAtMs: Date.UTC(2026, 11, 15, 12, 0, 0),
        accountingDate: date,
      });
      const status = await pnl.getDayAccountingStatus(date);
      expect(status.state).toBe('RECORDED_COMPLETE');
      expect(status.fillSums?.failedTxFeesLamports).toBe(5_000n);
      const day = await pnl.getExact(date);
      expect(day.failedTxFeesLamports).toBe(5_000n);
      // Idempotent by signature — the day aggregate never double-counts.
      await expenses.recordFailedTxExpense({
        executionId: randomUUID(),
        proposalId: randomUUID(),
        tradeRequestId: 'tr-exp',
        txSignature: 'ExpSig111111111111111111111111111111111111111111',
        feeLamports: '5000',
        verifiedAtMs: Date.now(),
        accountingDate: date,
      });
      const day2 = await pnl.getExact(date);
      expect(day2.failedTxFeesLamports).toBe(5_000n);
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
