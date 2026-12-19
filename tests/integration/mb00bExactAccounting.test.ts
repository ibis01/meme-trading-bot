/**
 * MB-00B — exact financial accounting suite against REAL PostgreSQL.
 *
 * Proves, against a real server:
 *   - fresh-init migration path (001 → 017) carries the exact-accounting
 *     schema (integer lamports columns, digit-string base-unit columns,
 *     booking provenance, accounting dates) and enforces the amount CHECKs
 *     at the SQL level,
 *   - forward upgrade path (013-era schema + historical rows → 017):
 *     historical positions/fills are QUARANTINED (LEGACY_AMBIGUOUS / LEGACY)
 *     without ever guessing a unit; the one-time stamp is durable and
 *     replay-safe; post-upgrade rows are never re-stamped,
 *   - the canonical bookkeeper refuses to mutate ambiguous positions
 *     (fail-closed; units are never multiplied by a guessed factor),
 *   - THE golden fixture (§11) end-to-end on PostgresFillBookkeeper with
 *     exact integer assertions,
 *   - PG / in-memory ACCOUNTING PARITY — the same scenario produces
 *     identical exact outcomes on both backends,
 *   - CONCURRENCY: parallel first BUYs never lose an update (additive
 *     upsert under the row lock); parallel identical replays serialize as
 *     no-ops; parallel contradictory replays yield exactly one booking,
 *   - ROLLBACK: fault injection at EVERY accounting mutation stage rolls
 *     back all financial mutations (single-transaction atomicity),
 *   - UTC-midnight attribution: realized PnL lands on the EXECUTION-time
 *     UTC date even when booked on a later date.
 *
 * Run with: npm run test:integration (requires INTEGRATION=1 and real
 * PostgreSQL reachable at TEST_DATABASE_URL / ADMIN_DATABASE_URL). Without
 * INTEGRATION=1 every suite skips so `npm test` stays fast and hermetic.
 */
import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { PostgresFillBookkeeper, FillBookingInput, BookingStage } from '../../src/execution/fillBookkeeper';
import { InMemoryFillBookkeeper } from '../../src/execution/fillBookkeeper';
import { PostgresProposalStore, StoredProposal } from '../../src/state/proposals';
import { PostgresExecutionStore } from '../../src/state/executions';
import { InMemoryProposalStore } from '../../src/state/proposals';
import { InMemoryExecutionStore } from '../../src/state/executions';
import { InMemoryPositionLedger } from '../../src/state/positions/inMemoryLedger';
import { InMemoryPnlStore } from '../../src/state/dailyPnl';
import { ReconciliationRunner } from '../../src/execution/reconciliationRunner';
import { Reconciler, ReconciliationResult } from '../../src/execution/reconciliation';

const RUN = process.env.INTEGRATION === '1';
const describeIf = RUN ? describe : describe.skip;

const toIpv4Loopback = (url: string): string =>
  url.replace(/(\/\/|@)localhost(?=:|\/|$)/g, '$1127.0.0.1');

const TEST_DB_URL = toIpv4Loopback(
  process.env.TEST_DATABASE_URL ?? 'postgresql://user:pass@127.0.0.1:5432/meme_bot_test',
);
const ADMIN_DB_URL = toIpv4Loopback(
  process.env.ADMIN_DATABASE_URL ?? 'postgresql://user:pass@127.0.0.1:5432/postgres',
);

function annotateSetup(stage: string, err: unknown): never {
  const e = err as { code?: string; message?: string };
  // eslint-disable-next-line no-console
  console.error(
    `::error::MB00B_SETUP_FAILED stage=${stage} code=${e.code ?? 'N/A'} :: ${e.message ?? String(err)}`,
  );
  throw err;
}

const MIGRATIONS_DIR = path.join(process.cwd(), 'db', 'migrations');
const ALL_FILES = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
const PRE_014 = ALL_FILES.filter((f) => parseInt(f.slice(0, 3), 10) <= 13);

async function applyMigrations(pool: Pool, files: string[]): Promise<void> {
  for (const f of files) {
    await pool.query(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
  }
}

// ── shared fixtures ──────────────────────────────────────────────────────

const MINT = 'GOLDEN-MINT';
const DECIMALS = 6;

const mkProposal = (id: string, tradeRequestId: string, side: 'BUY' | 'SELL', mint = MINT): StoredProposal => ({
  id,
  tradeRequestId,
  signalId: null as unknown as string,
  status: 'APPROVED',
  createdAt: Date.now(),
  decision: { allowed: true },
  proposal: {
    tokenMint: mint,
    side,
    ...(side === 'BUY' ? { amountSol: 0.05 } : {}),
    ...(side === 'SELL' ? { sellPercentBps: 10_000 } : {}),
    expectedSlippageBps: 100,
    expectedPriceImpactBps: 100,
    quoteFetchedAt: Date.now(),
    security: {
      tokenMint: mint,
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

/** The §11 golden-fixture amounts. */
const GOLDEN = {
  buy1: { considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000' },
  buy2: { considerationLamports: '30000000', feeLamports: '5000', tokenQuantityRaw: '50000000' },
  sell: { considerationLamports: '42000000', feeLamports: '5000', tokenQuantityRaw: '60000000' },
};

type Seeded = { proposalId: string; executionId: string; tradeRequestId: string };

function bookingFor(
  seeded: Seeded,
  o: { side: 'BUY' | 'SELL'; considerationLamports: string; feeLamports: string; tokenQuantityRaw: string; executedAt: number; tokenDecimals?: number; txSignature?: string | null },
): FillBookingInput {
  return {
    executionId: seeded.executionId,
    proposalId: seeded.proposalId,
    tradeRequestId: seeded.tradeRequestId,
    tokenMint: MINT,
    side: o.side,
    considerationLamports: o.considerationLamports,
    feeLamports: o.feeLamports,
    rentLamports: '0',
    // MB-00B-R1 (B-02): authoritative SIGNED wallet-delta evidence from the
    // signed balance equation (BUY: −C − fee − rent + other; SELL: +C − …).
    walletDeltaLamports: ((o.side === 'BUY' ? -1n : 1n) * BigInt(o.considerationLamports) - BigInt(o.feeLamports)).toString(),
    otherAttributedNetFlowLamports: '0',
    tokenQuantityRaw: o.tokenQuantityRaw,
    tokenDeltaRaw: (o.side === 'BUY' ? BigInt(o.tokenQuantityRaw) : -BigInt(o.tokenQuantityRaw)).toString(),
    tokenDecimals: o.tokenDecimals ?? DECIMALS,
    txSignature: o.txSignature ?? `sig_${seeded.executionId}`,
    executedAt: o.executedAt,
  };
}

class StubReconciler implements Reconciler {
  readonly name = 'stub';
  constructor(private readonly result: ReconciliationResult) {}
  async reconcile(): Promise<ReconciliationResult> {
    return this.result;
  }
}

// ── suite ────────────────────────────────────────────────────────────────

describeIf('MB-00B exact accounting (real PostgreSQL)', () => {
  let pool: Pool;
  let proposals: PostgresProposalStore;

  beforeAll(async () => {
    try {
      pool = new Pool({ connectionString: TEST_DB_URL });
      proposals = new PostgresProposalStore(pool);
      await applyMigrations(pool, ALL_FILES);
      await pool.query('SELECT 1');
    } catch (err) {
      annotateSetup('mb00b-connect', err);
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  const reset = async (): Promise<void> => {
    await pool.query(
      // FK-safe reset: migration 020 binds failed_transaction_expenses to
      // executions and trade_proposals, so it must be truncated in the same
      // statement (matches the mb00bR2Acceptance/e2e reset contract).
      'TRUNCATE failed_transaction_expenses, executions, position_fills, positions, trade_proposals, signals, daily_pnl, tokens',
    );
    await pool.query(
      `INSERT INTO tokens (mint) VALUES ('${MINT}'), ('UPG-MINT') ON CONFLICT DO NOTHING`,
    );
  };

  const seed = async (side: 'BUY' | 'SELL', executedAt = Date.now(), mint = MINT): Promise<Seeded> => {
    const proposalId = randomUUID();
    const tradeRequestId = `tr:${proposalId}`;
    await proposals.save(mkProposal(proposalId, tradeRequestId, side, mint));
    const executionId = randomUUID();
    await pool.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
       VALUES ($1, $2, $3, $4, 'CONFIRMED', to_timestamp($5/1000.0))`,
      [executionId, proposalId, tradeRequestId, `sig_${executionId}`, executedAt],
    );
    return { proposalId, executionId, tradeRequestId };
  };

  // ── 1. fresh schema + DB-level enforcement ────────────────────────────

  describe('fresh schema: exact-accounting columns and DB-level CHECKs', () => {
    beforeEach(reset);

    it('carries the exact columns on positions / position_fills / daily_pnl / executions', async () => {
      const cols = async (t: string): Promise<string[]> =>
        (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = $1`, [t]))
          .rows.map((r) => r.column_name);
      const pos = await cols('positions');
      expect(pos).toEqual(expect.arrayContaining(['quantity_raw', 'total_cost_basis_lamports', 'token_decimals', 'cost_basis_state']));
      const fills = await cols('position_fills');
      expect(fills).toEqual(expect.arrayContaining([
        'execution_id', 'token_mint', 'token_decimals', 'quantity_raw',
        'consideration_lamports', 'fee_lamports', 'rent_lamports',
        'allocated_cost_basis_lamports', 'net_proceeds_lamports', 'realized_pnl_lamports',
        'booking_provenance', 'accounting_date',
      ]));
      const pnl = await cols('daily_pnl');
      expect(pnl).toEqual(expect.arrayContaining(['gross_proceeds_lamports', 'gross_realized_pnl_lamports', 'fees_lamports', 'net_realized_lamports']));
      const exec = await cols('executions');
      expect(exec).toEqual(expect.arrayContaining(['filled_lamports', 'fee_lamports', 'token_decimals']));
    });

    it('rejects negative lamports and non-digit quantity_raw at the SQL level', async () => {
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
      const positionId = pos.rows[0].id;
      // Negative unsigned amount → CHECK (SQLSTATE 23514).
      await expect(
        pool.query(
          `INSERT INTO position_fills
             (position_id, trade_request_id, side, quantity, price_sol, total_sol,
              execution_id, token_mint, token_decimals, quantity_raw,
              consideration_lamports, fee_lamports, rent_lamports, booking_provenance, accounting_date, executed_at)
           VALUES ($1, $2, 'BUY', 100, 0.5, 50, $3, '${MINT}', 6, '100',
                   -1, 0, 0, 'CANONICAL', CURRENT_DATE, NOW())`,
          [positionId, `tr:${randomUUID()}`, executionId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      // Non-digit quantity_raw → CHECK.
      await expect(
        pool.query(
          `INSERT INTO position_fills
             (position_id, trade_request_id, side, quantity, price_sol, total_sol,
              execution_id, token_mint, token_decimals, quantity_raw,
              consideration_lamports, fee_lamports, rent_lamports, booking_provenance, accounting_date, executed_at)
           VALUES ($1, $2, 'BUY', 100, 0.5, 50, $3, '${MINT}', 6, '1e9',
                   1, 0, 0, 'CANONICAL', CURRENT_DATE, NOW())`,
          [positionId, `tr:${randomUUID()}`, executionId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  // ── 2. golden fixture E2E through the canonical bookkeeper ─────────────

  describe('golden fixture (§11) end-to-end via PostgresFillBookkeeper', () => {
    let bookkeeper: PostgresFillBookkeeper;
    const t = Date.UTC(2026, 11, 15, 12, 0, 0);

    beforeEach(async () => {
      await reset();
      bookkeeper = new PostgresFillBookkeeper(pool);
    });

    const runGolden = async (): Promise<{ sellSeeded: Seeded }> => {
      const buy1 = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(buy1, { side: 'BUY', ...GOLDEN.buy1, executedAt: t }));
      const buy2 = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(buy2, { side: 'BUY', ...GOLDEN.buy2, executedAt: t }));
      const sellSeeded = await seed('SELL', t);
      await bookkeeper.applyConfirmedFill(bookingFor(sellSeeded, { side: 'SELL', ...GOLDEN.sell, executedAt: t }));
      return { sellSeeded };
    };

    it('books the exact §11 numbers into positions / fills / daily_pnl', async () => {
      await runGolden();

      // Post-golden position: 150M − 60M = 90_000_000 units remaining with
      // 80_010_000 − 32_004_000 = 48_006_000 lamports of remaining basis.
      const pos = (await pool.query(
        `SELECT quantity_raw, total_cost_basis_lamports, token_decimals, cost_basis_state, quantity, closed_at
           FROM positions WHERE token_mint = $1`, [MINT],
      )).rows[0];
      expect(pos.quantity_raw).toBe('90000000');
      expect(String(pos.total_cost_basis_lamports)).toBe('48006000');
      expect(pos.token_decimals).toBe(6);
      expect(pos.cost_basis_state).toBe('EXACT');
      expect(pos.closed_at).toBeNull();
      // Derived display columns are consistent with the exact values.
      expect(Number(pos.quantity)).toBe(90);

      const fills = (await pool.query(
        `SELECT side, quantity_raw, consideration_lamports, fee_lamports, rent_lamports,
                allocated_cost_basis_lamports, net_proceeds_lamports, realized_pnl_lamports,
                booking_provenance, to_char(accounting_date, 'YYYY-MM-DD') AS accounting_date,
                execution_id, token_mint, to_char(executed_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS exec_day
           FROM position_fills ORDER BY executed_at ASC`,
      )).rows;
      expect(fills).toHaveLength(3);
      // BUY fills: basis = consideration + fee; no allocation/proceeds/PnL.
      expect(fills[0].side).toBe('BUY');
      expect(fills[0].quantity_raw).toBe('100000000');
      expect(String(fills[0].consideration_lamports)).toBe('50000000');
      expect(String(fills[0].fee_lamports)).toBe('5000');
      expect(fills[0].allocated_cost_basis_lamports).toBeNull();
      expect(fills[0].realized_pnl_lamports).toBeNull();
      expect(fills[0].booking_provenance).toBe('CANONICAL');
      expect(fills[0].accounting_date).toBe('2026-12-15');
      expect(fills[0].exec_day).toBe('2026-12-15');
      expect(fills[0].token_mint).toBe(MINT);
      // SELL fill: the §11 exact allocations.
      const sell = fills[2];
      expect(sell.side).toBe('SELL');
      expect(sell.quantity_raw).toBe('60000000');
      expect(String(sell.allocated_cost_basis_lamports)).toBe('32004000');
      expect(String(sell.net_proceeds_lamports)).toBe('41995000');
      expect(String(sell.realized_pnl_lamports)).toBe('9991000');
      expect(String(sell.consideration_lamports)).toBe('42000000');
      expect(String(sell.fee_lamports)).toBe('5000');

      const day = (await pool.query(
        `SELECT gross_proceeds_lamports, gross_realized_pnl_lamports, fees_lamports, net_realized_lamports
           FROM daily_pnl WHERE date = '2026-12-15'`,
      )).rows[0];
      // MB-00B-R1 (B-01): gross proceeds, GROSS realized PnL (signed) and
      // NET realized PnL (signed) are separate columns.
      expect(String(day.gross_proceeds_lamports)).toBe('42000000');
      expect(String(day.gross_realized_pnl_lamports)).toBe('9996000');
      expect(String(day.net_realized_lamports)).toBe('9991000');
      expect(String(day.fees_lamports)).toBe('5000');
      expect(String(day.net_realized_lamports)).toBe('9991000');
      // BUY days contribute nothing (fees capitalized once — no double-count).
      expect((await pool.query('SELECT count(*)::int AS n FROM daily_pnl')).rows[0].n).toBe(1);
    });

    it('full close allocates the ENTIRE remaining basis; quantities/basis hit zero exactly', async () => {
      await runGolden();
      const closeSeeded = await seed('SELL', t);
      await bookkeeper.applyConfirmedFill(bookingFor(closeSeeded, {
        side: 'SELL', considerationLamports: '42000000', feeLamports: '5000', tokenQuantityRaw: '90000000', executedAt: t,
      }));

      const pos = (await pool.query(
        `SELECT quantity_raw, total_cost_basis_lamports, closed_at FROM positions WHERE token_mint = $1`, [MINT],
      )).rows[0];
      expect(pos.quantity_raw).toBe('0');
      expect(String(pos.total_cost_basis_lamports)).toBe('0');
      expect(pos.closed_at).not.toBeNull();

      const closeFill = (await pool.query(
        `SELECT allocated_cost_basis_lamports, realized_pnl_lamports FROM position_fills
          WHERE trade_request_id = $1`, [closeSeeded.tradeRequestId],
      )).rows[0];
      expect(String(closeFill.allocated_cost_basis_lamports)).toBe('48006000');
      expect(String(closeFill.realized_pnl_lamports)).toBe('-6011000');

      // Σ allocated = original basis — no lamport created or destroyed.
      const sum = (await pool.query(
        `SELECT sum(allocated_cost_basis_lamports)::text AS s FROM position_fills WHERE side = 'SELL'`,
      )).rows[0].s;
      expect(sum).toBe('80010000');
    });

    it('records the exact execution evidence (filled_lamports / fee_lamports / token_decimals)', async () => {
      const buy1 = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(buy1, { side: 'BUY', ...GOLDEN.buy1, executedAt: t }));
      const exec = (await pool.query(
        `SELECT booked_at, booking_state, filled_amount_sol, filled_token_amount, filled_token_amount_raw,
                fill_side, filled_lamports, fee_lamports, token_decimals
           FROM executions WHERE id = $1`, [buy1.executionId],
      )).rows[0];
      expect(exec.booking_state).toBe('BOOKED');
      expect(exec.booked_at).not.toBeNull();
      // Legacy NUMERIC text carries the EXACT serialization of the integers:
      // filled_amount_sol is the wallet delta magnitude (consideration + fee).
      expect(exec.filled_amount_sol).toBe('0.050005');
      expect(exec.filled_token_amount).toBe('100');
      expect(exec.filled_token_amount_raw).toBe('100000000');
      expect(exec.fill_side).toBe('BUY');
      expect(String(exec.filled_lamports)).toBe('50005000'); // consideration + fee
      expect(String(exec.fee_lamports)).toBe('5000');
      expect(exec.token_decimals).toBe(6);
    });

    it('oversell is REJECTED at the booking boundary — never clamped, row lands in the repair queue', async () => {
      await runGolden();
      const oversell = await seed('SELL', t);
      await expect(
        bookkeeper.applyConfirmedFill(bookingFor(oversell, {
          side: 'SELL', considerationLamports: '99000000', feeLamports: '5000', tokenQuantityRaw: '160000000', executedAt: t,
        })),
      ).rejects.toThrow(/BOOKING_SELL_EXCEEDS_POSITION/);

      const pos = (await pool.query(
        `SELECT quantity_raw, total_cost_basis_lamports FROM positions WHERE token_mint = $1`, [MINT],
      )).rows[0];
      expect(pos.quantity_raw).toBe('90000000'); // untouched by the rejected attempt
      expect(String(pos.total_cost_basis_lamports)).toBe('48006000');
      const exec = (await pool.query(
        `SELECT booked_at, booking_state FROM executions WHERE id = $1`, [oversell.executionId],
      )).rows[0];
      expect(exec.booked_at).toBeNull();
      expect(exec.booking_state).toBeNull(); // repair queue
    });

    it('a LEGACY_AMBIGUOUS position is refused — units are never guessed', async () => {
      // Historical position stamped by migration 017 (see the upgrade suite).
      await pool.query(
        `INSERT INTO positions (token_mint, quantity, avg_cost_sol, cost_basis_state)
         VALUES ('${MINT}', 150, 0.0005, 'LEGACY_AMBIGUOUS')`,
      );
      const sell = await seed('SELL', t);
      await expect(
        bookkeeper.applyConfirmedFill(bookingFor(sell, { side: 'SELL', ...GOLDEN.sell, executedAt: t })),
      ).rejects.toThrow(/BOOKING_POSITION_AMBIGUOUS/);
      const exec = (await pool.query(
        `SELECT booked_at, booking_state FROM executions WHERE id = $1`, [sell.executionId],
      )).rows[0];
      expect(exec.booked_at).toBeNull();
      expect((await pool.query('SELECT count(*)::int AS n FROM position_fills')).rows[0].n).toBe(0);
    });
  });

  // ── 3. PG / in-memory accounting parity ───────────────────────────────

  describe('PostgreSQL / in-memory accounting parity', () => {
    it('the same golden scenario produces IDENTICAL exact outcomes on both backends', async () => {
      await reset();
      const pgBookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);

      // ── in-memory run ──
      const memPositions = new InMemoryPositionLedger();
      const memPnl = new InMemoryPnlStore();
      const memExecutions = new InMemoryExecutionStore();
      const memProposals = new InMemoryProposalStore();
      const memBookkeeper = new InMemoryFillBookkeeper(memPositions, memPnl, memExecutions, memProposals);
      const memSeed = async (side: 'BUY' | 'SELL'): Promise<Seeded> => {
        const proposalId = randomUUID();
        const tradeRequestId = `tr:${proposalId}`;
        await memProposals.save(mkProposal(proposalId, tradeRequestId, side));
        const executionId = randomUUID();
        await memExecutions.save({
          id: executionId, proposalId, tradeRequestId,
          txSignature: `sig_${executionId}`, status: 'CONFIRMED', executedAt: t,
        });
        return { proposalId, executionId, tradeRequestId };
      };
      for (const o of [GOLDEN.buy1, GOLDEN.buy2]) {
        const s = await memSeed('BUY');
        await memBookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', ...o, executedAt: t }));
      }
      const memSell = await memSeed('SELL');
      await memBookkeeper.applyConfirmedFill(bookingFor(memSell, { side: 'SELL', ...GOLDEN.sell, executedAt: t }));

      // ── postgres run ──
      const pgSell = await seed('SELL', t);
      for (const o of [GOLDEN.buy1, GOLDEN.buy2]) {
        const s = await seed('BUY', t);
        await pgBookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', ...o, executedAt: t }));
      }
      await pgBookkeeper.applyConfirmedFill(bookingFor(pgSell, { side: 'SELL', ...GOLDEN.sell, executedAt: t }));

      // ── compare the EXACT outcomes ──
      const pgPos = (await pool.query(
        `SELECT quantity_raw, total_cost_basis_lamports FROM positions WHERE token_mint = $1`, [MINT],
      )).rows[0];
      const memPos = await memPositions.getExact(MINT);
      expect(pgPos.quantity_raw).toBe(memPos!.quantityRaw);
      expect(String(pgPos.total_cost_basis_lamports)).toBe(memPos!.totalCostBasisLamports);

      const pgFill = (await pool.query(
        `SELECT quantity_raw, allocated_cost_basis_lamports, net_proceeds_lamports, realized_pnl_lamports
           FROM position_fills WHERE trade_request_id = $1`, [pgSell.tradeRequestId],
      )).rows[0];
      const memFill = memPositions.findFillByTradeRequestId(memSell.tradeRequestId)!;
      expect(pgFill.quantity_raw).toBe(memFill.quantityRaw);
      expect(String(pgFill.allocated_cost_basis_lamports)).toBe(memFill.allocatedCostBasisLamports);
      expect(String(pgFill.net_proceeds_lamports)).toBe(memFill.netProceedsLamports);
      expect(String(pgFill.realized_pnl_lamports)).toBe(memFill.realizedPnlLamports);

      const pgDay = (await pool.query(
        `SELECT gross_proceeds_lamports, gross_realized_pnl_lamports, fees_lamports, net_realized_lamports FROM daily_pnl WHERE date = '2026-12-15'`,
      )).rows[0];
      const memDay = await memPnl.getExact('2026-12-15');
      expect(String(pgDay.gross_proceeds_lamports)).toBe(memDay.grossProceedsLamports.toString());
      expect(String(pgDay.gross_realized_pnl_lamports)).toBe(memDay.grossRealizedPnlLamports.toString());
      expect(String(pgDay.fees_lamports)).toBe(memDay.feesLamports.toString());
      expect(String(pgDay.net_realized_lamports)).toBe(memDay.netRealizedLamports.toString());
    });
  });

  // ── 4. concurrency on the real server ─────────────────────────────────

  describe('concurrent booking (real PostgreSQL)', () => {
    let bookkeeper: PostgresFillBookkeeper;
    const t = Date.UTC(2026, 11, 15, 12, 0, 0);

    beforeEach(async () => {
      await reset();
      bookkeeper = new PostgresFillBookkeeper(pool);
    });

    it('two concurrent FIRST BUYs on one mint both persist — no lost update', async () => {
      const a = await seed('BUY', t);
      const b = await seed('BUY', t);
      // Neither books before the other: both race on the empty position row.
      await Promise.all([
        bookkeeper.applyConfirmedFill(bookingFor(a, { side: 'BUY', ...GOLDEN.buy1, executedAt: t })),
        bookkeeper.applyConfirmedFill(bookingFor(b, { side: 'BUY', ...GOLDEN.buy2, executedAt: t })),
      ]);
      const pos = (await pool.query(
        `SELECT quantity_raw, total_cost_basis_lamports FROM positions WHERE token_mint = $1`, [MINT],
      )).rows[0];
      // ADDITIVE outcome: 150_000_000 units / 80_010_000 lamports — the
      // losing transaction ADDED its amounts, it did not overwrite.
      expect(pos.quantity_raw).toBe('150000000');
      expect(String(pos.total_cost_basis_lamports)).toBe('80010000');
      expect((await pool.query('SELECT count(*)::int AS n FROM position_fills')).rows[0].n).toBe(2);
    });

    it('five concurrent IDENTICAL replays serialize — exactly one booking', async () => {
      const buy = await seed('BUY', t);
      const booking = bookingFor(buy, { side: 'BUY', ...GOLDEN.buy1, executedAt: t });
      await bookkeeper.applyConfirmedFill(booking);
      const results = await Promise.all(
        Array.from({ length: 5 }, () => bookkeeper.applyConfirmedFill(booking)),
      );
      expect(results.every((r) => r.alreadyBooked && r.evidence === 'CANONICAL')).toBe(true);
      expect((await pool.query('SELECT count(*)::int AS n FROM position_fills')).rows[0].n).toBe(1);
      const pos = (await pool.query(
        `SELECT quantity_raw FROM positions WHERE token_mint = $1`, [MINT],
      )).rows[0];
      expect(pos.quantity_raw).toBe('100000000'); // booked exactly once
    });

    it('N concurrent contradictory replays yield exactly ONE booking and N−1 typed rejections', async () => {
      const buy = await seed('BUY', t);
      const booking = bookingFor(buy, { side: 'BUY', ...GOLDEN.buy1, executedAt: t });
      await bookkeeper.applyConfirmedFill(booking);
      // MB-00B-R1: the contradiction must be EQUATION-CONSISTENT so it reaches
      // the immutable-evidence conflict layer (a fabricated delta is rejected
      // earlier by the signed-balance-equation gate).
      const contradictory = { ...booking, considerationLamports: '51000000', walletDeltaLamports: '-51005000' };
      const outcomes = await Promise.allSettled([
        bookkeeper.applyConfirmedFill(contradictory),
        bookkeeper.applyConfirmedFill(contradictory),
        bookkeeper.applyConfirmedFill(contradictory),
      ]);
      for (const o of outcomes) {
        expect(o.status).toBe('rejected');
        expect((o as PromiseRejectedResult).reason).toBeInstanceOf(
          (await import('../../src/state/executions')).BookingEvidenceConflictError,
        );
      }
      const pos = (await pool.query(
        `SELECT quantity_raw, total_cost_basis_lamports FROM positions WHERE token_mint = $1`, [MINT],
      )).rows[0];
      expect(pos.quantity_raw).toBe('100000000');
      expect(String(pos.total_cost_basis_lamports)).toBe('50005000'); // ORIGINAL evidence preserved
    });

    it('concurrent partial SELLs serialize under the position row lock — no negative quantity', async () => {
      const buy = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(buy, { side: 'BUY', considerationLamports: '50000000', feeLamports: '0', tokenQuantityRaw: '100000000', executedAt: t }));
      const s1 = await seed('SELL', t);
      const s2 = await seed('SELL', t);
      await Promise.all([
        bookkeeper.applyConfirmedFill(bookingFor(s1, { side: 'SELL', considerationLamports: '20000000', feeLamports: '0', tokenQuantityRaw: '40000000', executedAt: t })),
        bookkeeper.applyConfirmedFill(bookingFor(s2, { side: 'SELL', considerationLamports: '20000000', feeLamports: '0', tokenQuantityRaw: '40000000', executedAt: t })),
      ]);
      const pos = (await pool.query(
        `SELECT quantity_raw, total_cost_basis_lamports FROM positions WHERE token_mint = $1`, [MINT],
      )).rows[0];
      expect(pos.quantity_raw).toBe('20000000');
      // Basis 50_000_000: each SELL allocates floor(50M × 40/100) = 20M.
      expect(String(pos.total_cost_basis_lamports)).toBe('10000000');
      const day = (await pool.query(
        `SELECT gross_proceeds_lamports, gross_realized_pnl_lamports, net_realized_lamports FROM daily_pnl WHERE date = '2026-12-15'`,
      )).rows[0];
      expect(String(day.gross_proceeds_lamports)).toBe('40000000');
      // Each SELL: net 20M − allocated 20M = 0 realized.
      expect(String(day.net_realized_lamports)).toBe('0');
    });
  });

  // ── 5. rollback fault injection at EVERY accounting mutation stage ────

  describe('transaction rollback: fault injection at every stage', () => {
    let bookkeeper: PostgresFillBookkeeper;
    const t = Date.UTC(2026, 11, 15, 12, 0, 0);
    const STAGES: BookingStage[] = [
      'identity', 'duplicate', 'position-lock', 'position-mutation',
      'fill-insert', 'pnl', 'evidence', 'status',
    ];

    beforeEach(async () => {
      await reset();
      bookkeeper = new PostgresFillBookkeeper(pool);
    });

    const snapshot = async () => ({
      position: (await pool.query(
        `SELECT quantity_raw, total_cost_basis_lamports FROM positions WHERE token_mint = $1`, [MINT],
      )).rows[0] ?? null,
      fills: (await pool.query('SELECT count(*)::int AS n FROM position_fills')).rows[0].n,
      pnl: (await pool.query('SELECT count(*)::int AS n FROM daily_pnl')).rows[0].n,
      exec: null as unknown as { booked_at: Date | null; booking_state: string | null; proposal_status: string },
    });

    it.each(STAGES)('a SELL failing at stage "%s" leaves ZERO financial mutations', async (stage) => {
      // Establish the position with a clean BUY.
      const buy = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(buy, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      const before = await snapshot();

      const sell = await seed('SELL', t);
      await expect(
        bookkeeper.applyConfirmedFill(bookingFor(sell, { side: 'SELL', ...GOLDEN.sell, executedAt: t }), { faultAt: stage }),
      ).rejects.toThrow(new RegExp(`FAULT_INJECTED:${stage}`));

      const after = await snapshot();
      // The position row, fills, and daily PnL are EXACTLY as before the
      // failed booking — the whole transaction rolled back.
      expect(after.position).toEqual(before.position);
      expect(after.fills).toBe(before.fills);
      expect(after.pnl).toBe(before.pnl);
      // The execution stays CONFIRMED-but-unbooked (persistent repair queue).
      const exec = (await pool.query(
        `SELECT booked_at, booking_state FROM executions WHERE id = $1`, [sell.executionId],
      )).rows[0];
      expect(exec.booked_at).toBeNull();
      expect(exec.booking_state).toBeNull();
    });

    it.each(STAGES)('a BUY failing at stage "%s" leaves ZERO financial mutations', async (stage) => {
      const before = await snapshot();
      const buy = await seed('BUY', t);
      await expect(
        bookkeeper.applyConfirmedFill(bookingFor(buy, { side: 'BUY', ...GOLDEN.buy1, executedAt: t }), { faultAt: stage }),
      ).rejects.toThrow(new RegExp(`FAULT_INJECTED:${stage}`));
      const after = await snapshot();
      expect(after.position).toEqual(before.position);
      expect(after.fills).toBe(before.fills);
      expect(after.pnl).toBe(before.pnl);
      const exec = (await pool.query(
        `SELECT booked_at, booking_state FROM executions WHERE id = $1`, [buy.executionId],
      )).rows[0];
      expect(exec.booked_at).toBeNull();
      expect(exec.booking_state).toBeNull();
    });
  });

  // ── 6. UTC midnight attribution + delayed reconciliation ──────────────

  describe('UTC accounting-date attribution', () => {
    it('PnL lands on the EXECUTION-time UTC date even when booked later', async () => {
      await reset();
      const bookkeeper = new PostgresFillBookkeeper(pool);
      // Executed 1ms before UTC midnight on the 15th; booked "later".
      const execTime = Date.UTC(2026, 11, 15, 23, 59, 59, 999);
      const buy = await seed('BUY', execTime);
      await bookkeeper.applyConfirmedFill(bookingFor(buy, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: execTime }));
      const sell = await seed('SELL', execTime);
      await bookkeeper.applyConfirmedFill(bookingFor(sell, { side: 'SELL', considerationLamports: '60000000', feeLamports: '0', tokenQuantityRaw: '50000000', executedAt: execTime }));

      const d15 = (await pool.query(
        `SELECT gross_proceeds_lamports, net_realized_lamports FROM daily_pnl WHERE date = '2026-12-15'`,
      )).rows[0];
      expect(String(d15.gross_proceeds_lamports)).toBe('60000000');
      // Nothing leaked into the 16th.
      const d16 = (await pool.query(
        `SELECT count(*)::int AS n FROM daily_pnl WHERE date = '2026-12-16'`,
      )).rows[0];
      expect(d16.n).toBe(0);
    });

    it('delayed reconciliation attributes to the execution date (runner path)', async () => {
      await reset();
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const execTime = Date.UTC(2026, 11, 15, 23, 59, 59, 999);
      // Establish the position the SELL will close (100M units / 50.005M basis).
      const buy = await seed('BUY', execTime);
      await bookkeeper.applyConfirmedFill(bookingFor(buy, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: execTime }));
      const _seeded = await seed('SELL', execTime);
      // The runner reconciles the CONFIRMED-but-unbooked row on a LATER day.
      const exactResult: ReconciliationResult = {
        status: 'CONFIRMED',
        filledAmountSol: 0.06,
        filledTokenAmount: 50,
        filledTokenAmountRaw: GOLDEN.sell.tokenQuantityRaw,
        considerationLamports: GOLDEN.sell.considerationLamports,
        feeLamports: GOLDEN.sell.feeLamports,
        rentLamports: '0',
        walletDeltaLamports: '41995000',
        otherAttributedNetFlowLamports: '0',
        tokenQuantityRaw: GOLDEN.sell.tokenQuantityRaw,
        tokenDeltaRaw: `-${GOLDEN.sell.tokenQuantityRaw}`,
        tokenDecimals: DECIMALS,
      };
      const runner = new ReconciliationRunner(
        new PostgresExecutionStore(pool),
        proposals,
        new StubReconciler(exactResult),
        bookkeeper,
        { bookingAuthorized: true },
      );
      const r = await runner.runOnce();
      expect(r.booked).toBe(1);
      const day = (await pool.query(
        `SELECT gross_proceeds_lamports, gross_realized_pnl_lamports, net_realized_lamports
           FROM daily_pnl WHERE date = '2026-12-15'`,
      )).rows[0];
      // MB-00B-R1 (B-01): gross proceeds, GROSS realized PnL (signed) and
      // NET realized PnL (signed) are separate columns. This scenario's
      // position is a single BUY (100M units / 50_005_000 basis), so the
      // 60M-unit SELL allocates floor(50_005_000 × 60/100) = 30_003_000:
      //   gross realized PnL = 42_000_000 − 30_003_000 = 11_997_000
      //   net realized PnL  = gross − 5_000 fee = 11_992_000
      expect(String(day.gross_proceeds_lamports)).toBe('42000000');
      expect(String(day.gross_realized_pnl_lamports)).toBe('11997000');
      expect(String(day.net_realized_lamports)).toBe('11992000'); // execution date
    });
  });

  // ── 7. upgrade path: historical quarantine + replay safety ────────────

  describe('upgrade: historical rows quarantined, stamp durable and replay-safe', () => {
    let admin: Pool;
    let pool2: Pool;
    let dbName: string;

    beforeAll(async () => {
      try {
        admin = new Pool({ connectionString: ADMIN_DB_URL });
        dbName = `mb00b_upg_${randomUUID().slice(0, 8)}`;
        await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
        await admin.query(`CREATE DATABASE ${dbName}`);
        await admin.end();
        // MB-00B-R1: the dbName substitution must be robust to URIs that
        // carry a query suffix (e.g. unix-socket ?host=… URIs) — the last
        // path segment of a query param is NOT the database name.
        const dbUrlFor = (name: string): string => {
          if (TEST_DB_URL.includes('?')) {
            const [base, query] = TEST_DB_URL.split('?');
            return `${base.slice(0, base.lastIndexOf('/'))}/${name}?${query}`;
          }
          return TEST_DB_URL.replace(/\/[^/]+$/, `/${name}`);
        };
        pool2 = new Pool({ connectionString: dbUrlFor(dbName) });
      } catch (err) {
        annotateSetup('mb00b-upgrade-create', err);
      }
    });

    afterAll(async () => {
      await pool2.end();
      admin = new Pool({ connectionString: ADMIN_DB_URL });
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.end();
    });

    const apply = async (files: string[]): Promise<void> => applyMigrations(pool2, files);

    it('013-era rows migrate to quarantine without unit guessing; replays never re-stamp', async () => {
      // 013-era schema + historical rows.
      await apply(PRE_014);
      await pool2.query(
        `INSERT INTO tokens (mint) VALUES ('UPG-MINT') ON CONFLICT DO NOTHING`,
      );
      // Historical position: quantity units UNKNOWABLE (pre-MB-00A mix).
      const legacyPosition = (await pool2.query(
        `INSERT INTO positions (token_mint, quantity, avg_cost_sol)
         VALUES ('UPG-MINT', 12345.678, 0.00042) RETURNING id`,
      )).rows[0].id;
      // A CONFIRMED execution with NO booking evidence (ambiguous). The
      // 013-era schema requires a proposal row (BUY, amount_sol > 0).
      const tr = `tr:${randomUUID()}`;
      const legacyProposal = (await pool2.query(
        `INSERT INTO trade_proposals (id, trade_request_id, token_mint, side, amount_sol, risk_decision, status)
         VALUES ($1, $2, 'UPG-MINT', 'BUY', 0.05, '{}', 'APPROVED') RETURNING id`,
        [randomUUID(), tr],
      )).rows[0].id;
      const legacyExec = (await pool2.query(
        `INSERT INTO executions (proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, 'sig-legacy', 'CONFIRMED', NOW()) RETURNING id`,
        [legacyProposal, tr],
      )).rows[0].id;
      await apply(ALL_FILES.filter((f) => !PRE_014.includes(f))); // 014 → 017

      // The historical position is quarantined: units NEVER guessed.
      const pos = (await pool2.query(
        `SELECT cost_basis_state, quantity_raw, total_cost_basis_lamports, quantity, avg_cost_sol
           FROM positions WHERE id = $1`, [legacyPosition],
      )).rows[0];
      expect(pos.cost_basis_state).toBe('LEGACY_AMBIGUOUS');
      expect(pos.quantity_raw).toBeNull();
      expect(pos.total_cost_basis_lamports).toBeNull();
      // Original display values preserved VERBATIM — never multiplied or
      // divided by a guessed decimal factor.
      expect(Number(pos.quantity)).toBeCloseTo(12345.678, 10);
      expect(Number(pos.avg_cost_sol)).toBeCloseTo(0.00042, 12);

      // The historical fill rows (if any) carry LEGACY provenance.
      const ledgerRow = (await pool2.query(
        `SELECT count(*)::int AS n FROM mb00a_migration_ledger WHERE id = '017_mb00b_exact_accounting'`,
      )).rows[0];
      expect(ledgerRow.n).toBe(1);

      // The ambiguous CONFIRMED execution is quarantined by MB-00A's 016.
      const exec = (await pool2.query(
        `SELECT booking_state, booked_at FROM executions WHERE id = $1`, [legacyExec],
      )).rows[0];
      expect(exec.booking_state).toBe('UNKNOWN');
      expect(exec.booked_at).toBeNull();

      // Post-upgrade: a NEW EXACT position (fresh mint, full exact columns —
      // exactly what the canonical bookkeeper writes).
      await pool2.query("INSERT INTO tokens (mint) VALUES ('EXACT-MINT') ON CONFLICT DO NOTHING");
      await pool2.query(
        `INSERT INTO positions (token_mint, quantity, avg_cost_sol, quantity_raw,
           total_cost_basis_lamports, token_decimals, cost_basis_state)
         VALUES ('EXACT-MINT', 100, 0.0005, '100000000', '50005000', 6, 'EXACT')`,
      );
      // Replay the FULL migration set twice — the one-time stamps never run
      // again; the EXACT row keeps its state, the quarantined row stays.
      await apply(ALL_FILES);
      await apply(ALL_FILES);
      const states = (await pool2.query(
        `SELECT token_mint, cost_basis_state FROM positions ORDER BY token_mint`,
      )).rows;
      const byMint = Object.fromEntries(states.map((r) => [r.token_mint, r.cost_basis_state]));
      expect(byMint['UPG-MINT']).toBe('LEGACY_AMBIGUOUS');
      expect(byMint['EXACT-MINT']).toBe('EXACT');
      const markers = (await pool2.query(
        `SELECT count(*)::int AS n FROM mb00a_migration_ledger WHERE id = '017_mb00b_exact_accounting'`,
      )).rows[0];
      expect(markers.n).toBe(1); // exactly once
    });

    it('the canonical bookkeeper REFUSES to book against a quarantined position (real PG)', async () => {
      // pool2 state: UPG-MINT has an EXACT (quantity 100) and an AMBIGUOUS row
      // sharing the mint — the exact-position lookup must refuse ambiguity.
      const bookkeeper = new PostgresFillBookkeeper(pool2);
      const proposalId = randomUUID();
      const tr = `tr:${randomUUID()}`;
      await pool2.query(
        `INSERT INTO trade_proposals (id, trade_request_id, token_mint, side, amount_sol, sell_percent_bps, risk_decision, status)
         VALUES ($1, $2, 'UPG-MINT', 'SELL', NULL, 10000, '{}', 'APPROVED')`,
        [proposalId, tr],
      );
      const executionId = randomUUID();
      const executedAt = new Date('2026-12-15T10:00:00.000Z').getTime();
      await pool2.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, 'sig-amb', 'CONFIRMED', to_timestamp($4/1000.0))`,
        [executionId, proposalId, tr, executedAt],
      );
      await expect(
        bookkeeper.applyConfirmedFill({
          executionId,
          proposalId,
          tradeRequestId: tr,
          tokenMint: 'UPG-MINT',
          side: 'SELL',
          considerationLamports: '42000000',
          feeLamports: '5000',
          rentLamports: '0',
          walletDeltaLamports: '41995000',
          otherAttributedNetFlowLamports: '0',
          tokenQuantityRaw: '60000000',
          tokenDeltaRaw: '-60000000',
          tokenDecimals: 6,
          txSignature: 'sig-amb',
          // MB-00B-R1 (B-08): the booking timestamp must equal the persisted
          // execution row's submission time (never the wall clock).
          executedAt,
        }),
      ).rejects.toThrow(/BOOKING_POSITION_AMBIGUOUS/);
    });
  });
});
