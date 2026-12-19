/**
 * MB-00A §7: storage-integrity suite against REAL PostgreSQL.
 *
 * The identical storage-contract suite that runs against the in-memory
 * backends in tests/storageContracts.test.ts runs here against the
 * Postgres stores — the two implementations must stay semantically
 * indistinguishable (PG / in-memory contract consistency).
 *
 * Additionally this file proves, against a real server:
 *   - fresh-init migration path (001 → 016 on an empty database),
 *   - forward upgrade path (013-era schema + historical rows → 014/015/016),
 *   - booking classification & quarantine of ambiguous historical rows,
 *   - A-01: migration REPLAY safety — the durable one-time classification
 *     marker keeps post-upgrade pending bookings out of the quarantiner,
 *   - the canonical booking round trip through PostgresFillBookkeeper and
 *     the ReconciliationRunner (positions, position_fills, daily_pnl,
 *     booked_at, booking_state, fill evidence),
 *   - A-02: markBooked replay semantics — identical replay idempotent,
 *     contradictory replay rejected with a typed conflict (also under real
 *     concurrency), quarantined rows immutable,
 *   - A-03: the fail-closed booking authorization boundary — the default
 *     runner never books; only explicitly authorized fixtures do,
 *   - database-level CHECK enforcement of the side-discriminated sizing
 *     contract (defense in depth behind the store boundary).
 *
 * Run with: npm run test:integration  (requires INTEGRATION=1 and a real
 * PostgreSQL reachable at TEST_DATABASE_URL). Without INTEGRATION=1 every
 * suite skips so `npm test` stays fast and hermetic.
 */
import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import {
  PostgresProposalStore,
  StoredProposal,
} from '../../src/state/proposals';
import { PostgresExecutionStore, StoredExecution, BookingEvidenceConflictError, ExecutionFillEvidence } from '../../src/state/executions';
import { PostgresFillBookkeeper, FillBookingInput } from '../../src/execution/fillBookkeeper';
import { ReconciliationRunner, RunnerResult } from '../../src/execution/reconciliationRunner';
import { Reconciler, ReconciliationResult } from '../../src/execution/reconciliation';
import {
  defineProposalStoreContract,
  defineExecutionStoreContract,
  mkBuyProposal,
  mkSellProposal,
} from '../helpers/storageContract';
import { exactLamportsFromDisplay } from '../../src/financial/exact';

const RUN = process.env.INTEGRATION === '1';
const describeIf = RUN ? describe : describe.skip;

/**
 * CI hardening: some runners resolve `localhost` to ::1 (IPv6) while Docker
 * service port mappings are published on IPv4 only, which refuses every
 * connection with ECONNREFUSED. Normalize the loopback host of ANY URL the
 * environment provides to an explicit IPv4 address — no-op wherever
 * localhost already resolved to 127.0.0.1.
 */
const toIpv4Loopback = (url: string): string =>
  url.replace(/(\/\/|@)localhost(?=:|\/|$)/g, '$1127.0.0.1');

import { createPreR4ScratchDatabase, dropPreR4ScratchDatabase } from './preR4ScratchDb';

const TEST_DB_URL = toIpv4Loopback(
  process.env.TEST_DATABASE_URL ?? 'postgresql://user:pass@127.0.0.1:5432/meme_bot_test',
);
const ADMIN_DB_URL = toIpv4Loopback(
  process.env.ADMIN_DATABASE_URL ?? 'postgresql://user:pass@127.0.0.1:5432/postgres',
);

/**
 * MB-00B-R1: database-name substitution that is robust to URIs carrying a
 * query suffix (e.g. unix-socket ?host=… URIs) — the last path segment of a
 * query parameter is NOT the database name. CI TCP URIs are unaffected.
 */
const dbUrlFor = (name: string): string => {
  if (TEST_DB_URL.includes('?')) {
    const [base, query] = TEST_DB_URL.split('?');
    return `${base.slice(0, base.lastIndexOf('/'))}/${name}?${query}`;
  }
  return TEST_DB_URL.replace(/\/[^/]+$/, `/${name}`);
};

/**
 * Emit the REAL setup failure as a CI annotation (visible on the checks
 * page) before rethrowing — the raw jest log is often truncated in the UI,
 * and a red integration job must be diagnosable from annotations alone.
 */
function annotateSetup(stage: string, err: unknown): never {
  const e = err as { code?: string; message?: string };
  // eslint-disable-next-line no-console
  console.error(
    `::error::MB00A_SETUP_FAILED stage=${stage} code=${e.code ?? 'N/A'} :: ${e.message ?? String(err)}`,
  );
  throw err;
}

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
// MB-00B-R4: this suite runs against the FULL composite schema (001→024) —
// the store contract under test is the CURRENT code against the CURRENT
// schema (the only combination that exists in production). Its own scratch
// database (created below) gives deterministic isolation from the pinned
// pre-R4 suites.
const ALL_FILES = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort();
const PRE_014 = ALL_FILES.filter((f) => parseInt(f.slice(0, 3), 10) <= 13);

async function applyMigrations(pool: Pool, files: string[]): Promise<void> {
  for (const f of files) {
    await pool.query(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
  }
}

const execRow = (o: Partial<StoredExecution> = {}): StoredExecution => ({
  id: o.id ?? randomUUID(),
  proposalId: o.proposalId ?? randomUUID(),
  tradeRequestId: o.tradeRequestId ?? `tr:${randomUUID()}`,
  txSignature: o.txSignature ?? `sig:${randomUUID()}`,
  status: o.status ?? 'SUBMITTED',
  error: o.error,
  executedAt: o.executedAt ?? Date.now(),
  bookingState: o.bookingState,
});

describeIf('MB-00A storage integrity (real PostgreSQL)', () => {
  let pool: Pool;
  let proposals: PostgresProposalStore;
  let executions: PostgresExecutionStore;

  beforeAll(async () => {
    try {
      // MB-00B-R4: the suite runs on its OWN scratch database (created at
    // the pinned pre-R4 migration set) — deterministic isolation from the
    // other suites and from any 024 boundary objects on the shared DB.
    const scratch = await createPreR4ScratchDatabase('sto', TEST_DB_URL);
    scratchDbName = scratch.dbName;
    pool = scratch.pool;
      proposals = new PostgresProposalStore(pool);
      executions = new PostgresExecutionStore(pool);
      // The TEST_DATABASE_URL database may be EMPTY on a fresh CI runner:
      // the create-test-db step only runs CREATE DATABASE. Apply the full
      // migration set here (idempotent — every file is IF NOT EXISTS-based)
      // so the contract suites never assume a pre-migrated database.
      await applyMigrations(pool, ALL_FILES);
      await pool.query('SELECT 1'); // fail fast with an annotated error
    } catch (err) {
      annotateSetup('contract-suite-connect', err);
    }
  });

  let scratchDbName: string;

  afterAll(async () => {
    await pool.end();
    // MB-00B-R4: the suite owns its scratch database — dropped after the run.
    await dropPreR4ScratchDatabase(scratchDbName, TEST_DB_URL);
  });

  const reset = async (): Promise<void> => {
    await pool.query(
      // FK-safe reset: migration 020 binds failed_transaction_expenses to
      // executions and trade_proposals, so it must be truncated in the same
      // statement (matches the mb00bR2Acceptance/e2e reset contract).
      'TRUNCATE failed_transaction_expenses, executions, position_fills, positions, trade_proposals, signals, daily_pnl, tokens',
    );
    await pool.query(
      "INSERT INTO tokens (mint) VALUES ('mint-buy'), ('mint-sell'), ('mint-ref') ON CONFLICT DO NOTHING",
    );
  };

  const ensureSignalRef = async (signalId: string): Promise<void> => {
    await pool.query(
      `INSERT INTO signals (id, token_mint, strategy, strategy_version, payload)
       VALUES ($1, 'mint-ref', 'contract', '1', '{}') ON CONFLICT (id) DO NOTHING`,
      [signalId],
    );
  };

  const ensureProposalRef = async (proposalId: string, tradeRequestId: string): Promise<void> => {
    await pool.query(
      `INSERT INTO trade_proposals
         (id, trade_request_id, signal_id, token_mint, side, amount_sol, sell_percent_bps, risk_decision, status)
       VALUES ($1, $2, NULL, 'mint-ref', 'BUY', 0.05, NULL, '{}', 'APPROVED')
       ON CONFLICT (id) DO NOTHING`,
      [proposalId, tradeRequestId],
    );
  };

  /**
   * MB-00B-R4 (migration 024): materialize the CANONICAL ledger fill that
   * AGREES with the booking evidence — the fill/execution identity agreement
   * (trade request, submission time, signature, mint vs the proposal, side,
   * decimals, quantities, amounts, accounting date) the durable boundary
   * requires for the initial canonical booking stamp. This is the REAL
   * booking shape: the canonical bookkeeper always writes fill + evidence
   * from one input, and the store-level markBooked contract is exercised
   * against exactly that shape.
   */
  const seedCanonicalLedgerFill = async (e: StoredExecution, evidence: ExecutionFillEvidence): Promise<void> => {
    await pool.query(
      `INSERT INTO positions (token_mint, quantity, avg_cost_sol)
       VALUES ('mint-ref', 100, 0.0005) ON CONFLICT DO NOTHING`,
    );
    const posId = (await pool.query(`SELECT id FROM positions WHERE token_mint = 'mint-ref' LIMIT 1`)).rows[0].id;
    await pool.query(
      `INSERT INTO position_fills
         (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
          execution_id, token_mint, token_decimals, quantity_raw,
          consideration_lamports, fee_lamports, rent_lamports,
          wallet_delta_lamports, other_flow_lamports, token_delta_raw,
          booking_provenance, accounting_date, executed_at)
       VALUES ($1, $2, $3, 100, 0.0005, 0.05, $4,
               $5, 'mint-ref', $6, $7,
               $8, $9, $10,
               $11, $12, $13,
               'CANONICAL', (COALESCE($14::timestamptz, $15::timestamptz) AT TIME ZONE 'UTC')::date,
               $15::timestamptz)`,
      [
        posId, e.tradeRequestId, evidence.fillSide, e.txSignature,
        e.id, evidence.tokenDecimals ?? null, evidence.filledTokenAmountRaw ?? null,
        evidence.considerationLamports ?? null, evidence.feeLamports ?? null, evidence.rentLamports ?? null,
        evidence.walletDeltaLamports ?? null, evidence.otherFlowLamports ?? null, evidence.tokenDeltaRaw ?? null,
        evidence.verifiedExecutedAtMs !== undefined ? new Date(evidence.verifiedExecutedAtMs) : null,
        new Date(e.executedAt),
      ],
    );
  };

  // ── the SAME contract suite as the in-memory backend ──────────────────
  defineProposalStoreContract('postgres', async () => {
    await reset();
    return { store: proposals, ensureSignalRef };
  });

  defineExecutionStoreContract('postgres', async () => {
    await reset();
    // MB-00B-R4 (migration 024): the durable LEGACY class is CLOSED (new
    // position_fills rows are CANONICAL-only; the one-time registry
    // attestation cannot grow) — legacy POSITIVE classification is
    // exercised against a real migration sequence in the R4 upgrade suite;
    // the markBooked contract exercises the REAL booking shape (fill +
    // evidence agreement).
    return {
      store: executions,
      ensureProposalRef,
      seedCanonicalLedgerFill,
      legacyEvidenceSupported: false,
    };
  });

  // ── database-level CHECK enforcement (defense in depth, MB-00A §5) ────
  describe('trade_proposals side-discriminated CHECK (DB level)', () => {
    beforeEach(reset);

    const nextTr = () => `tr:${randomUUID()}`;
    const insertProposal = (side: string, amountSol: string | null, bps: number | null) =>
      pool.query(
        `INSERT INTO trade_proposals
           (trade_request_id, signal_id, token_mint, side, amount_sol, sell_percent_bps, risk_decision, status)
         VALUES ($1, NULL, 'mint-buy', $2, $3, $4, '{}', 'APPROVED')`,
        [nextTr(), side, amountSol, bps],
      );

    it('rejects a SELL row carrying an SOL amount', async () => {
      await expect(insertProposal('SELL', '0.02', null)).rejects.toMatchObject({ code: '23514' });
    });

    it('rejects a BUY row carrying a sell fraction', async () => {
      await expect(insertProposal('BUY', '0.05', 5_000)).rejects.toMatchObject({ code: '23514' });
    });

    it('rejects a zero-SOL BUY row (zero is never a sizing instruction)', async () => {
      await expect(insertProposal('BUY', '0', null)).rejects.toMatchObject({ code: '23514' });
    });

    it('rejects SELL rows with bps outside [1,10000]', async () => {
      await expect(insertProposal('SELL', null, 0)).rejects.toMatchObject({ code: '23514' });
      await expect(insertProposal('SELL', null, 10_001)).rejects.toMatchObject({ code: '23514' });
    });

    it('rejects an invalid booking_state value on executions', async () => {
      const p = await pool.query(
        `INSERT INTO trade_proposals
           (trade_request_id, signal_id, token_mint, side, amount_sol, sell_percent_bps, risk_decision, status)
         VALUES ($1, NULL, 'mint-buy', 'BUY', 0.05, NULL, '{}', 'APPROVED') RETURNING id`,
        [nextTr()],
      );
      await expect(
        pool.query(
          `INSERT INTO executions (proposal_id, trade_request_id, tx_signature, status, booking_state)
           VALUES ($1, $2, $3, 'CONFIRMED', 'NOT_A_STATE')`,
          [p.rows[0].id, `ex:${randomUUID()}`, `sig:${randomUUID()}`],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });
});

// ── migration paths on scratch databases ─────────────────────────────

describeIf('migration: fresh initialization 001 → 016 (empty database)', () => {
  let admin: Pool;
  let pool: Pool;
  let dbName: string;

  beforeAll(async () => {
    try {
      admin = new Pool({ connectionString: ADMIN_DB_URL });
      dbName = `mb00a_fresh_${randomUUID().slice(0, 8)}`;
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.query(`CREATE DATABASE ${dbName}`);
      await admin.end();
      pool = new Pool({ connectionString: dbUrlFor(dbName) });
      await applyMigrations(pool, ALL_FILES);
    } catch (err) {
      annotateSetup('fresh-init-migrations', err);
    }
  });

  afterAll(async () => {
    await pool.end();
    admin = new Pool({ connectionString: ADMIN_DB_URL });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('applies every migration in order on an empty database', async () => {
    const tables = await pool.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name IN
        ('tokens','signals','trade_proposals','executions','positions','position_fills','daily_pnl')`,
    );
    expect(tables.rows.map((r) => r.table_name).sort()).toEqual([
      'daily_pnl', 'executions', 'position_fills', 'positions', 'signals', 'tokens', 'trade_proposals',
    ]);
  });

  it('produces the full side-discriminated schema columns', async () => {
    const p = await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'trade_proposals'`,
    );
    const pCols = p.rows.map((r) => r.column_name);
    expect(pCols).toContain('sell_percent_bps');
    expect(pCols).toContain('amount_sol');

    const e = await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'executions'`,
    );
    const eCols = e.rows.map((r) => r.column_name);
    expect(eCols).toEqual(
      expect.arrayContaining(['booked_at', 'booking_state', 'filled_amount_sol', 'filled_token_amount', 'filled_token_amount_raw', 'fill_side']),
    );
  });

  it('accepts and round-trips a canonical BUY through the stores', async () => {
    await pool.query("INSERT INTO tokens (mint) VALUES ('mint-buy') ON CONFLICT DO NOTHING");
    const store = new PostgresProposalStore(pool);
    const id = randomUUID();
    // signal_id is nullable in the schema (REFERENCES signals(id)); the store
    // passes it through, so NULL round-trips fine for contract purposes.
    const sp: StoredProposal = {
      id,
      tradeRequestId: `tr:${id}`,
      signalId: null as unknown as string,
      proposal: mkBuyProposal('mint-buy'),
      decision: { allowed: true },
      status: 'APPROVED',
      createdAt: Date.now(),
    };
    await store.save(sp);
    const loaded = await store.getById(id);
    expect(loaded).not.toBeNull();
    expect(loaded!.proposal.side).toBe('BUY');
    expect(loaded!.proposal.amountSol).toBeCloseTo(0.05, 12);
    expect(loaded!.proposal.sellPercentBps).toBeUndefined();
  });

  it('accepts and round-trips a canonical SELL (NULL SOL, integer bps)', async () => {
    await pool.query("INSERT INTO tokens (mint) VALUES ('mint-sell') ON CONFLICT DO NOTHING");
    const store = new PostgresProposalStore(pool);
    const id = randomUUID();
    await store.save({
      id,
      tradeRequestId: `tr:${id}`,
      signalId: null as unknown as string,
      proposal: mkSellProposal('mint-sell', 4_200),
      decision: { allowed: true },
      status: 'APPROVED',
      createdAt: Date.now(),
    });
    const raw = await pool.query(
      'SELECT amount_sol, sell_percent_bps FROM trade_proposals WHERE id = $1', [id],
    );
    expect(raw.rows[0].amount_sol).toBeNull();
    expect(raw.rows[0].sell_percent_bps).toBe(4_200);

    const loaded = await store.getById(id);
    expect(loaded!.proposal.amountSol).toBeUndefined();
    expect(loaded!.proposal.sellPercentBps).toBe(4_200);
  });

  it('enforces the sizing contract at the database level', async () => {
    await pool.query("INSERT INTO tokens (mint) VALUES ('mint-buy') ON CONFLICT DO NOTHING");
    const tr = () => `tr:${randomUUID()}`;
    await expect(
      pool.query(
        `INSERT INTO trade_proposals (trade_request_id, token_mint, side, amount_sol, sell_percent_bps, risk_decision, status)
         VALUES ($1, 'mint-buy', 'SELL', 0.02, NULL, '{}', 'APPROVED')`,
        [tr()],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      pool.query(
        `INSERT INTO trade_proposals (trade_request_id, token_mint, side, amount_sol, sell_percent_bps, risk_decision, status)
         VALUES ($1, 'mint-buy', 'SELL', NULL, 10001, '{}', 'APPROVED')`,
        [tr()],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describeIf('migration: forward upgrade with historical rows (013 → 016)', () => {
  let admin: Pool;
  let pool: Pool;
  let dbName: string;

  // Row ids captured during setup for classification assertions.
  let eCanonical: string;
  let eLegacy: string;
  let eUnknown: string;
  let eContra: string;
  let eSubmitted: string;

  beforeAll(async () => {
    try {
      admin = new Pool({ connectionString: ADMIN_DB_URL });
      dbName = `mb00a_upg_${randomUUID().slice(0, 8)}`;
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.query(`CREATE DATABASE ${dbName}`);
      await admin.end();
      pool = new Pool({ connectionString: dbUrlFor(dbName) });

      // 1. Schema as of 013 (pre-014): the layout persistent environments had.
      await applyMigrations(pool, PRE_014);

      // 2. Representative historical rows in the OLD model.
      await pool.query(`INSERT INTO tokens (mint) VALUES ('MINT_HIST')`);
      const sig = (
        await pool.query(
          `INSERT INTO signals (token_mint, strategy, strategy_version, payload)
           VALUES ('MINT_HIST', 'S', '1', '{}') RETURNING id`,
        )
      ).rows[0].id;
      // Historical BUY: amount_sol > 0 (the only shape 001 allowed).
      const buyId = (
        await pool.query(
          `INSERT INTO trade_proposals (trade_request_id, signal_id, token_mint, side, amount_sol, risk_decision, status)
           VALUES ('tr_hist_buy', $1, 'MINT_HIST', 'BUY', 0.05, '{}', 'EXECUTED') RETURNING id`,
          [sig],
        )
      ).rows[0].id;
      // Historical SELL: amount_sol > 0, NO bps (the C4 defect shape).
      await pool.query(
        `INSERT INTO trade_proposals (trade_request_id, signal_id, token_mint, side, amount_sol, risk_decision, status)
         VALUES ('tr_hist_sell', $1, 'MINT_HIST', 'SELL', 0.03, '{}', 'EXECUTED')`,
        [sig],
      );

      // Historical executions spanning every evidence class.
      const insExec = async (trId: string, sigText: string, status: string): Promise<string> =>
        (
          await pool.query(
            `INSERT INTO executions (proposal_id, trade_request_id, tx_signature, status)
             VALUES ($1, $2, $3, $4) RETURNING id`,
            [buyId, trId, sigText, status],
          )
        ).rows[0].id;

      eCanonical = await insExec('tr_hist_canonical', 'sig_hist_canonical', 'CONFIRMED');
      eLegacy = await insExec('tr_hist_buy', 'sig_hist_legacy', 'CONFIRMED');
      eUnknown = await insExec('tr_hist_unknown', 'sig_hist_unknown', 'CONFIRMED');
      eContra = await insExec('tr_hist_contra', 'sig_hist_contra', 'CONFIRMED');
      eSubmitted = await insExec('tr_hist_pending', 'sig_hist_pending', 'SUBMITTED');

      // 3. Apply 014 + 015, then simulate ONE canonical booking (booked_at was
      //    written by the old bookkeeper inside its transaction) BEFORE 016
      //    classifies the rest.
      await applyMigrations(pool, ['014_sell_amount_model.sql', '015_fill_reconciliation.sql']);
      await pool.query(
        `UPDATE executions SET booked_at = NOW()
          WHERE tx_signature = 'sig_hist_canonical'`,
      );

      // Legacy ledger evidence: a position + fill from the old confirm path.
      await pool.query(
        `INSERT INTO positions (token_mint, quantity, avg_cost_sol)
         VALUES ('MINT_HIST', 100, 0.0005)`,
      );
      const posId = (await pool.query(`SELECT id FROM positions WHERE token_mint = 'MINT_HIST'`)).rows[0].id;
      await pool.query(
        `INSERT INTO position_fills (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature)
         VALUES ($1, 'tr_hist_buy', 'BUY', 100, 0.0005, 0.05, 'sig_hist_legacy')`,
        [posId],
      );
      // Contradictory-signature "evidence" for tr_hist_contra: must NOT count.
      await pool.query(
        `INSERT INTO position_fills (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature)
         VALUES ($1, 'tr_hist_contra', 'BUY', 100, 0.0005, 0.05, 'sig_completely_different')`,
        [posId],
      );

      // 4. The corrective forward migration.
      await applyMigrations(pool, ['016_mb00a_booking_classification.sql']);
    } catch (err) {
      annotateSetup('upgrade-migrations-classification', err);
    }
  });

  afterAll(async () => {
    await pool.end();
    admin = new Pool({ connectionString: ADMIN_DB_URL });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  const stateOf = async (id: string) =>
    (
      await pool.query(
        'SELECT booking_state, booked_at FROM executions WHERE id = $1', [id],
      )
    ).rows[0];

  it('normalizes the historical SELL row to NULL amount_sol + 10000 bps default', async () => {
    const r = (
      await pool.query(
        `SELECT amount_sol, sell_percent_bps FROM trade_proposals WHERE trade_request_id = 'tr_hist_sell'`,
      )
    ).rows[0];
    expect(r.amount_sol).toBeNull(); // historical amount NOT preserved as sizing — normalized
    expect(r.sell_percent_bps).toBe(10_000); // 014's documented default, reused verbatim
  });

  it('leaves the historical BUY row untouched', async () => {
    const r = (
      await pool.query(
        `SELECT amount_sol, sell_percent_bps FROM trade_proposals WHERE trade_request_id = 'tr_hist_buy'`,
      )
    ).rows[0];
    expect(Number(r.amount_sol)).toBeCloseTo(0.05, 12);
    expect(r.sell_percent_bps).toBeNull();
  });

  it('classifies the verifiably-booked row as BOOKED', async () => {
    const r = await stateOf(eCanonical);
    expect(r.booking_state).toBe('BOOKED');
    expect(r.booked_at).not.toBeNull(); // the REAL timestamp — never rewritten
  });

  it('classifies ledger-evidenced rows as BOOKED_LEGACY', async () => {
    const r = await stateOf(eLegacy);
    expect(r.booking_state).toBe('BOOKED_LEGACY');
    expect(r.booked_at).toBeNull(); // classification only — no fabricated timestamp
  });

  it('quarantines unverifiable CONFIRMED rows as UNKNOWN', async () => {
    expect((await stateOf(eUnknown)).booking_state).toBe('UNKNOWN');
  });

  it('quarantines contradictory-signature rows as UNKNOWN (evidence must agree)', async () => {
    expect((await stateOf(eContra)).booking_state).toBe('UNKNOWN');
  });

  it('leaves non-CONFIRMED rows unclassified', async () => {
    expect((await stateOf(eSubmitted)).booking_state).toBeNull();
  });

  it('repair queue is EMPTY after classification — no historical row is rebookable', async () => {
    const store = new PostgresExecutionStore(pool);
    expect(await store.listPendingBookings(100)).toEqual([]);
  });

  it('quarantine listing surfaces exactly the UNKNOWN rows (bounded, ordered)', async () => {
    const store = new PostgresExecutionStore(pool);
    const q = await store.listBookingQuarantine(100);
    expect(q.map((x) => x.id).sort()).toEqual([eUnknown, eContra].sort());
  });

  it('re-applying migration 016 is idempotent — no evidence is mutated', async () => {
    const before = await pool.query(
      'SELECT id, booking_state, booked_at FROM executions ORDER BY executed_at ASC',
    );
    await applyMigrations(pool, ['016_mb00a_booking_classification.sql']);
    const after = await pool.query(
      'SELECT id, booking_state, booked_at FROM executions ORDER BY executed_at ASC',
    );
    expect(after.rows).toEqual(before.rows);
  });
});

// ── A-01 regression: migration replay must never re-classify ───────────

describeIf('A-01 regression: replay safety of the one-time historical classification', () => {
  let admin: Pool;
  let pool: Pool;
  let dbName: string;

  let eHistCanonical: string;
  let eHistLegacy: string;
  let eHistUnknown: string;
  let eNewLegit: string;

  beforeAll(async () => {
    try {
      admin = new Pool({ connectionString: ADMIN_DB_URL });
      dbName = `mb00a_replay_${randomUUID().slice(0, 8)}`;
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.query(`CREATE DATABASE ${dbName}`);
      await admin.end();
      pool = new Pool({ connectionString: dbUrlFor(dbName) });

      // 1. The forward-upgrade path: 013-era schema + historical rows.
      await applyMigrations(pool, PRE_014);
      await pool.query(`INSERT INTO tokens (mint) VALUES ('MINT_REPLAY')`);
      const sigId = (
        await pool.query(
          `INSERT INTO signals (token_mint, strategy, strategy_version, payload)
           VALUES ('MINT_REPLAY', 'S', '1', '{}') RETURNING id`,
        )
      ).rows[0].id;
      const histBuyProposal = (
        await pool.query(
          `INSERT INTO trade_proposals (trade_request_id, signal_id, token_mint, side, amount_sol, risk_decision, status)
           VALUES ('tr_replay_hist', $1, 'MINT_REPLAY', 'BUY', 0.05, '{}', 'EXECUTED') RETURNING id`,
          [sigId],
        )
      ).rows[0].id;

      const insExec = async (trId: string, sigText: string): Promise<string> =>
        (
          await pool.query(
            `INSERT INTO executions (proposal_id, trade_request_id, tx_signature, status)
             VALUES ($1, $2, $3, 'CONFIRMED') RETURNING id`,
            [histBuyProposal, trId, sigText],
          )
        ).rows[0].id;
      eHistCanonical = await insExec('tr_replay_canonical', 'sig_replay_canonical');
      eHistLegacy = await insExec('tr_replay_hist', 'sig_replay_legacy');
      eHistUnknown = await insExec('tr_replay_unknown', 'sig_replay_unknown');

      await applyMigrations(pool, ['014_sell_amount_model.sql', '015_fill_reconciliation.sql']);
      // One verifiably canonical booking from the old bookkeeper, one legacy
      // ledger row — the rest stays unverifiable.
      await pool.query(
        `UPDATE executions SET booked_at = NOW() WHERE tx_signature = 'sig_replay_canonical'`,
      );
      await pool.query(
        `INSERT INTO positions (token_mint, quantity, avg_cost_sol) VALUES ('MINT_REPLAY', 100, 0.0005)`,
      );
      const posId = (
        await pool.query(`SELECT id FROM positions WHERE token_mint = 'MINT_REPLAY'`)
      ).rows[0].id;
      await pool.query(
        `INSERT INTO position_fills (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature)
         VALUES ($1, 'tr_replay_hist', 'BUY', 100, 0.0005, 0.05, 'sig_replay_legacy')`,
        [posId],
      );

      // 2. FIRST application of 016 — the historical classification runs
      //    exactly once and stamps the durable marker.
      await applyMigrations(pool, ['016_mb00a_booking_classification.sql']);

      // 3. The post-upgrade regime: the bot creates a NEW legitimate
      //    CONFIRMED execution — canonically unbooked (repair queue).
      //    This is the row a naive replay would wrongly quarantine.
      const newProposalId = (
        await pool.query(
          `INSERT INTO trade_proposals (trade_request_id, signal_id, token_mint, side, amount_sol, sell_percent_bps, risk_decision, status)
           VALUES ('tr_replay_new', $1, 'MINT_REPLAY', 'BUY', 0.05, NULL, '{}', 'APPROVED') RETURNING id`,
          [sigId],
        )
      ).rows[0].id;
      eNewLegit = (
        await pool.query(
          `INSERT INTO executions (proposal_id, trade_request_id, tx_signature, status)
           VALUES ($1, 'tr_replay_new', 'sig_replay_new', 'CONFIRMED') RETURNING id`,
          [newProposalId],
        )
      ).rows[0].id;
    } catch (err) {
      annotateSetup('replay-safety-migrations', err);
    }
  });

  afterAll(async () => {
    await pool.end();
    admin = new Pool({ connectionString: ADMIN_DB_URL });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  const stateOf = async (id: string) =>
    (
      await pool.query(
        'SELECT booking_state, booked_at FROM executions WHERE id = $1', [id],
      )
    ).rows[0];

  it('first application classified the historical rows from verifiable evidence', async () => {
    expect((await stateOf(eHistCanonical)).booking_state).toBe('BOOKED');
    expect((await stateOf(eHistLegacy)).booking_state).toBe('BOOKED_LEGACY');
    expect((await stateOf(eHistUnknown)).booking_state).toBe('UNKNOWN');
    expect((await stateOf(eNewLegit)).booking_state).toBeNull(); // pending booking
  });

  it('reapplying the FULL migration runner keeps the new pending booking in the repair queue', async () => {
    // migrate.ts replays EVERY file on EVERY invocation — do exactly that.
    await applyMigrations(pool, ALL_FILES);

    // (4) The new legitimate execution is NOT quarantined: it stays
    // unclassified (booking_state NULL) and remains in the pending-booking
    // queue the repair runner consumes.
    const st = await stateOf(eNewLegit);
    expect(st.booking_state).toBeNull();
    expect(st.booked_at).toBeNull();
    const store = new PostgresExecutionStore(pool);
    const pending = await store.listPendingBookings(100);
    expect(pending.map((x) => x.id)).toContain(eNewLegit);

    // (5) The historical quarantined executions remain unchanged.
    expect((await stateOf(eHistUnknown)).booking_state).toBe('UNKNOWN');
    expect((await stateOf(eHistUnknown)).booked_at).toBeNull();
    expect((await stateOf(eHistCanonical)).booking_state).toBe('BOOKED');
    expect((await stateOf(eHistLegacy)).booking_state).toBe('BOOKED_LEGACY');
    // The whole quarantine is untouched.
    const quarantine = await store.listBookingQuarantine(100);
    expect(quarantine.map((x) => x.id)).toEqual([eHistUnknown]);
  });

  it('a SECOND replay is equally inert — the marker, not a wall clock, guards the classification', async () => {
    await applyMigrations(pool, ALL_FILES);
    await applyMigrations(pool, ALL_FILES);
    expect((await stateOf(eNewLegit)).booking_state).toBeNull();
    const store = new PostgresExecutionStore(pool);
    expect((await store.listPendingBookings(100)).map((x) => x.id)).toContain(eNewLegit);
    expect((await stateOf(eHistUnknown)).booking_state).toBe('UNKNOWN');
  });

  it('the durable marker exists exactly once — classification can never run twice', async () => {
    const r = await pool.query(
      `SELECT count(*)::int AS n FROM mb00a_migration_ledger
        WHERE id = '016_mb00a_booking_classification'`,
    );
    expect(r.rows[0].n).toBe(1);
  });
});

// ── canonical booking end-to-end: runner + PostgresFillBookkeeper ────────

describeIf('ReconciliationRunner + PostgresFillBookkeeper (canonical booking)', () => {
  let pool: Pool;
  let proposals: PostgresProposalStore;
  let executions: PostgresExecutionStore;
  let bookkeeper: PostgresFillBookkeeper;

  beforeAll(async () => {
    try {
      pool = new Pool({ connectionString: TEST_DB_URL });
      proposals = new PostgresProposalStore(pool);
      executions = new PostgresExecutionStore(pool);
      bookkeeper = new PostgresFillBookkeeper(pool);
      // Idempotent: makes this describe independent of execution order and
      // of any prior migration state in the test database.
      await applyMigrations(pool, ALL_FILES);
      await pool.query('SELECT 1'); // fail fast with an annotated error
    } catch (err) {
      annotateSetup('runner-suite-connect', err);
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query(
      // FK-safe reset: migration 020 binds failed_transaction_expenses to
      // executions and trade_proposals, so it must be truncated in the same
      // statement (matches the mb00bR2Acceptance/e2e reset contract).
      'TRUNCATE failed_transaction_expenses, executions, position_fills, positions, trade_proposals, signals, daily_pnl, tokens',
    );
    await pool.query(
      "INSERT INTO tokens (mint) VALUES ('R-mint-buy'), ('R-mint-sell'), ('R-mint-legacy'), ('R-mint-fail') ON CONFLICT DO NOTHING",
    );
  });

  class StubReconciler implements Reconciler {
    readonly name = 'stub';
    constructor(private readonly result: ReconciliationResult) {}
    async reconcile(): Promise<ReconciliationResult> {
      return this.result;
    }
  }

  // MB-00B: the stub carries the EXACT integer amounts the runner now
  // requires — derived exact-or-reject from the fixture SOL value.
  const confirmed = (sol: number, tokens: number, raw?: string, side: 'BUY' | 'SELL' = 'BUY'): ReconciliationResult => {
    const consideration = exactLamportsFromDisplay(sol)!;
    // MB-00B-R1 signed conventions: the wallet PAYS on a BUY (delta < 0) and
    // RECEIVES tokens (+); it RECEIVES SOL on a SELL (delta > 0) and pays out
    // tokens (−). The equation (fee = rent = other = 0 in these stubs):
    //   walletDelta = ±consideration, tokenDelta = ∓|qty|.
    const walletSign = side === 'BUY' ? -1n : 1n;
    const tokenSign = side === 'BUY' ? 1n : -1n;
    const rawQty = raw !== undefined ? BigInt(raw) : undefined;
    return {
      status: 'CONFIRMED',
      filledAmountSol: sol,
      filledTokenAmount: tokens,
      filledTokenAmountRaw: raw,
      considerationLamports: consideration.toString(),
      feeLamports: '0',
      rentLamports: '0',
      walletDeltaLamports: (walletSign * consideration).toString(),
      otherAttributedNetFlowLamports: '0',
      tokenQuantityRaw: raw ?? undefined,
      tokenDeltaRaw: rawQty !== undefined ? (tokenSign * rawQty).toString() : undefined,
      tokenDecimals: 6,
    };
  };

  /** Persist a proposal + a CONFIRMED-but-unbooked execution referencing it. */
  const seedUnbooked = async (
    mint: string,
    side: 'BUY' | 'SELL',
    bps = 10_000,
  ): Promise<{ exec: StoredExecution }> => {
    const pid = randomUUID();
    await proposals.save({
      id: pid,
      tradeRequestId: `tr:${pid}`,
      signalId: null as unknown as string,
      proposal: side === 'BUY' ? mkBuyProposal(mint) : mkSellProposal(mint, bps),
      decision: { allowed: true },
      status: 'SUBMITTED',
      createdAt: Date.now(),
    });
    const e = execRow({
      proposalId: pid,
      tradeRequestId: `tr:${pid}`,
      status: 'CONFIRMED',
    });
    await executions.save(e);
    return { exec: e };
  };

  /**
   * MB-00B-R4 (migration 024): materialize the CANONICAL ledger fill that
   * agrees with the booking evidence for an unbooked execution — the
   * fill/execution identity agreement (trade request, submission time,
   * signature, mint vs the proposal, side, decimals, quantities, amounts,
   * accounting date) the durable boundary requires for the initial
   * canonical booking stamp. The direct markBooked store-contract tests
   * exercise the REAL booking shape: fill + evidence from one input.
   */
  const seedCanonicalFillFor = async (e: StoredExecution, evidence: ExecutionFillEvidence): Promise<void> => {
    await pool.query(
      `INSERT INTO positions (token_mint, quantity, avg_cost_sol)
       VALUES ('R-mint-buy', 100, 0.0005) ON CONFLICT DO NOTHING`,
    );
    const posId = (await pool.query(`SELECT id FROM positions WHERE token_mint = 'R-mint-buy' LIMIT 1`)).rows[0].id;
    await pool.query(
      `INSERT INTO position_fills
         (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
          execution_id, token_mint, token_decimals, quantity_raw,
          consideration_lamports, fee_lamports, rent_lamports,
          wallet_delta_lamports, other_flow_lamports, token_delta_raw,
          booking_provenance, accounting_date, executed_at)
       VALUES ($1, $2, $3, 100, 0.0005, 0.05, $4,
               $5, 'R-mint-buy', $6, $7,
               $8, $9, $10,
               $11, $12, $13,
               'CANONICAL', (COALESCE($14::timestamptz, $15::timestamptz) AT TIME ZONE 'UTC')::date,
               $15::timestamptz)`,
      [
        posId, e.tradeRequestId, evidence.fillSide, e.txSignature,
        e.id, evidence.tokenDecimals ?? null, evidence.filledTokenAmountRaw ?? null,
        evidence.considerationLamports ?? null, evidence.feeLamports ?? null, evidence.rentLamports ?? null,
        evidence.walletDeltaLamports ?? null, evidence.otherFlowLamports ?? null, evidence.tokenDeltaRaw ?? null,
        evidence.verifiedExecutedAtMs !== undefined ? new Date(evidence.verifiedExecutedAtMs) : null,
        new Date(e.executedAt),
      ],
    );
  };

  it('books a confirmed BUY via the canonical bookkeeper and records evidence', async () => {
    const { exec } = await seedUnbooked('R-mint-buy', 'BUY');
    // MB-00A acceptance A-03: tests explicitly enable isolated fixture
    // execution — the default runner refuses to book (see the A-03 test).
    const runner = new ReconciliationRunner(
      executions, proposals, new StubReconciler(confirmed(0.05, 100, '100000000')), bookkeeper,
      { bookingAuthorized: true },
    );

    const r: RunnerResult = await runner.runOnce();
    expect(r.scanned).toBe(1);
    expect(r.resolved).toBe(1);
    expect(r.booked).toBe(1);
    expect(r.bookingFailures).toBe(0);

    const row = (await pool.query(
      `SELECT status, booked_at, booking_state, filled_amount_sol, filled_token_amount, filled_token_amount_raw, fill_side
         FROM executions WHERE id = $1`, [exec.id],
    )).rows[0];
    expect(row.status).toBe('CONFIRMED');
    expect(row.booked_at).not.toBeNull();
    expect(row.booking_state).toBe('BOOKED');
    expect(row.filled_amount_sol).toBe('0.05'); // exact wallet delta (stub fee = 0)
    expect(row.filled_token_amount).toBe('100');
    expect(row.filled_token_amount_raw).toBe('100000000');
    expect(row.fill_side).toBe('BUY');

    // MB-00B: the RAW/display unit mixing is FIXED. The authoritative exact
    // columns carry base units and lamports; the display columns are exact
    // derivations. (Replaces the MB-00A pinned-defect assertions — the fix
    // is now visible and deliberate.)
    const pos = (await pool.query(
      `SELECT quantity, avg_cost_sol, quantity_raw, total_cost_basis_lamports, token_decimals, cost_basis_state
         FROM positions WHERE token_mint = 'R-mint-buy'`,
    )).rows[0];
    expect(pos.quantity_raw).toBe('100000000'); // exact base units (100 tokens)
    expect(String(pos.total_cost_basis_lamports)).toBe('50000000'); // 0.05 SOL (stub fee = 0)
    expect(pos.token_decimals).toBe(6);
    expect(pos.cost_basis_state).toBe('EXACT');
    expect(Number(pos.quantity)).toBe(100); // derived display value
    expect(Number(pos.avg_cost_sol)).toBeCloseTo(0.0005, 12); // basis / display tokens

    const fill = (await pool.query(
      `SELECT trade_request_id, side, signature FROM position_fills`,
    )).rows;
    expect(fill).toHaveLength(1);
    expect(fill[0].trade_request_id).toBe(exec.tradeRequestId);
    expect(fill[0].signature).toBe(exec.txSignature);

    const prop = (await pool.query(
      `SELECT status FROM trade_proposals WHERE id = $1`, [exec.proposalId],
    )).rows[0];
    expect(prop.status).toBe('EXECUTED');

    // Repair queue drained.
    expect(await executions.listPendingBookings(10)).toEqual([]);
  });

  it('re-booking the same fill is a no-op — never a second fill, never double PnL', async () => {
    const { exec } = await seedUnbooked('R-mint-buy', 'BUY');
    const runner = new ReconciliationRunner(
      executions, proposals, new StubReconciler(confirmed(0.05, 100, '100000000')), bookkeeper,
      { bookingAuthorized: true },
    );
    await runner.runOnce();

    const input: FillBookingInput = {
      executionId: exec.id,
      proposalId: exec.proposalId,
      tradeRequestId: exec.tradeRequestId,
      tokenMint: 'R-mint-buy',
      side: 'BUY',
      considerationLamports: '50000000',
      feeLamports: '0',
      rentLamports: '0',
      walletDeltaLamports: '-50000000',
      otherAttributedNetFlowLamports: '0',
      tokenQuantityRaw: '100000000',
      tokenDeltaRaw: '100000000',
      tokenDecimals: 6,
      txSignature: exec.txSignature,
      executedAt: exec.executedAt,
    };
    const again = await bookkeeper.applyConfirmedFill(input);
    expect(again.alreadyBooked).toBe(true);
    expect(again.evidence).toBe('CANONICAL');

    expect((await pool.query('SELECT count(*)::int AS n FROM position_fills')).rows[0].n).toBe(1);

    // A second runner pass finds nothing to do.
    const r2 = await runner.runOnce();
    expect(r2.scanned).toBe(0);
    expect(r2.booked).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM position_fills')).rows[0].n).toBe(1);
  });

  it('books a confirmed SELL with realized PnL committed in the same transaction', async () => {
    // Establish the position through a booked BUY first.
    const buy = await seedUnbooked('R-mint-sell', 'BUY');
    const runner = new ReconciliationRunner(
      executions, proposals, new StubReconciler(confirmed(0.05, 100, '100000000')), bookkeeper,
      { bookingAuthorized: true },
    );
    await runner.runOnce();

    // The SELL: same position, partial proceeds.
    const sell = await seedUnbooked('R-mint-sell', 'SELL', 10_000);
    const sellRunner = new ReconciliationRunner(
      executions, proposals, new StubReconciler(confirmed(0.06, 100, '100000000', 'SELL')), bookkeeper,
      { bookingAuthorized: true },
    );
    const r = await sellRunner.runOnce();
    expect(r.booked).toBe(1);

    // MB-00B exact accounting: BUY basis = 50_000_000 lamports (0.05 SOL,
    // stub fee 0); SELL full-closes 100_000_000 units at 0.06 SOL gross with
    // no fee → allocated = ENTIRE basis (50_000_000), net proceeds
    // 60_000_000, realized = 10_000_000 lamports.
    const pnl = (await pool.query(
      `SELECT gross_proceeds_lamports, gross_realized_pnl_lamports, fees_lamports, net_realized_lamports, realized_pnl_sol
         FROM daily_pnl ORDER BY date DESC LIMIT 1`,
    )).rows[0];
    // MB-00B-R1 (B-01): gross proceeds, GROSS realized PnL (signed) and NET
    // realized PnL (signed) are separate columns; gross = proceeds − allocated.
    expect(String(pnl.gross_proceeds_lamports)).toBe('60000000');
    expect(String(pnl.gross_realized_pnl_lamports)).toBe('10000000');
    expect(String(pnl.fees_lamports)).toBe('0');
    expect(String(pnl.net_realized_lamports)).toBe('10000000');
    expect(Number(pnl.realized_pnl_sol)).toBeCloseTo(0.01, 12); // derived display

    const pos = (await pool.query(
      `SELECT quantity, closed_at, quantity_raw, total_cost_basis_lamports FROM positions WHERE token_mint = 'R-mint-sell'`,
    )).rows[0];
    // The MB-00A-pinned unit-mixing defect (99999900 raw units left open) is
    // FIXED: the full close zeroes quantity AND basis exactly.
    expect(pos.quantity_raw).toBe('0');
    expect(String(pos.total_cost_basis_lamports)).toBe('0');
    expect(Number(pos.quantity)).toBe(0);
    expect(pos.closed_at).not.toBeNull();

    const sellFill = (await pool.query(
      `SELECT allocated_cost_basis_lamports, net_proceeds_lamports, realized_pnl_lamports, booking_provenance
         FROM position_fills WHERE side = 'SELL'`,
    )).rows[0];
    expect(String(sellFill.allocated_cost_basis_lamports)).toBe('50000000');
    expect(String(sellFill.net_proceeds_lamports)).toBe('60000000');
    expect(String(sellFill.realized_pnl_lamports)).toBe('10000000');
    expect(sellFill.booking_provenance).toBe('CANONICAL');

    const row = (await pool.query(
      'SELECT booking_state, fill_side, filled_amount_sol FROM executions WHERE id = $1', [sell.exec.id],
    )).rows[0];
    expect(row.booking_state).toBe('BOOKED');
    expect(row.fill_side).toBe('SELL');
    expect(row.filled_amount_sol).toBe('0.06');

    // The BUY booking evidence survived untouched (COALESCE semantics).
    const buyRow = (await pool.query(
      'SELECT booking_state, fill_side FROM executions WHERE id = $1', [buy.exec.id],
    )).rows[0];
    expect(buyRow.booking_state).toBe('BOOKED');
    expect(buyRow.fill_side).toBe('BUY');
  });

  it('recovers a pre-existing CANONICAL ledger fill into the canonical booking stamp — nothing double-applied', async () => {
    // MB-00B-R4 (R4-03): the pre-existing fill is the CANONICAL bookkeeper's
    // own evidence with an incomplete execution stamp (the crash/restore
    // shape). The runner's LEDGER verdict carries the fill's provenance —
    // CANONICAL provenance recovers the CANONICAL booking stamp through
    // markBooked (verified convergence) and is NEVER mis-classified
    // BOOKED_LEGACY. (The LEGACY-provenance classification variant requires
    // a REGISTERED migration-era fill — constructible only through the real
    // migration sequence; it is verified in the R4 suite's upgrade block.)
    await pool.query(
      `INSERT INTO positions (token_mint, quantity, avg_cost_sol)
       VALUES ('R-mint-legacy', 100, 0.0005)`,
    );
    const posId = (await pool.query(
      `SELECT id FROM positions WHERE token_mint = 'R-mint-legacy'`,
    )).rows[0].id;

    const { exec } = await seedUnbooked('R-mint-legacy', 'BUY');
    // The fill agrees with the booking input the reconciler will produce
    // (the amounts below mirror confirmed(0.05, 100, '100000000')) and with
    // the execution row's submission-time basis — the identity agreement the
    // 024 trigger verifies for CANONICAL fills.
    await pool.query(
      `INSERT INTO position_fills
         (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
          execution_id, token_mint, token_decimals, quantity_raw,
          consideration_lamports, fee_lamports, rent_lamports,
          wallet_delta_lamports, other_flow_lamports, token_delta_raw,
          booking_provenance, accounting_date, executed_at)
       SELECT $1, $2, 'BUY', 100, 0.0005, 0.05, $3,
               $4, 'R-mint-legacy', 6, '100000000',
               '50000000', '0', '0',
               '-50000000', '0', '100000000',
               'CANONICAL', (e.executed_at AT TIME ZONE 'UTC')::date, e.executed_at
         FROM executions e WHERE e.id = $4`,
      [posId, exec.tradeRequestId, exec.txSignature, exec.id],
    );

    const runner = new ReconciliationRunner(
      executions, proposals, new StubReconciler(confirmed(0.05, 100, '100000000')), bookkeeper,
      { bookingAuthorized: true },
    );
    const r = await runner.runOnce();
    expect(r.booked).toBe(0); // nothing newly booked — already in the ledger
    expect(r.resolved).toBe(1);

    const row = (await pool.query(
      `SELECT booking_state, booked_at, filled_amount_sol, filled_token_amount FROM executions WHERE id = $1`,
      [exec.id],
    )).rows[0];
    // The CANONICAL recovery converges the canonical stamp — with its
    // booking timestamp and the verified evidence, never a legacy
    // classification and never a second fill.
    expect(row.booking_state).toBe('BOOKED');
    expect(row.booked_at).not.toBeNull();
    expect(row.filled_amount_sol).toBe('0.05');
    expect(row.filled_token_amount).toBe('100');

    expect((await pool.query('SELECT count(*)::int AS n FROM position_fills')).rows[0].n).toBe(1);
    expect(await executions.listPendingBookings(10)).toEqual([]);
  });

  it('never rebooks quarantined UNKNOWN rows', async () => {
    const { exec } = await seedUnbooked('R-mint-buy', 'BUY');
    await pool.query(
      `UPDATE executions SET booking_state = 'UNKNOWN' WHERE id = $1`, [exec.id],
    );

    const runner = new ReconciliationRunner(
      executions, proposals, new StubReconciler(confirmed(0.05, 100, '100000000')), bookkeeper,
      { bookingAuthorized: true },
    );
    const r = await runner.runOnce();
    expect(r.scanned).toBe(0); // quarantined row invisible to every pass
    expect(r.booked).toBe(0);

    const row = (await pool.query(
      'SELECT booking_state, booked_at FROM executions WHERE id = $1', [exec.id],
    )).rows[0];
    expect(row.booking_state).toBe('UNKNOWN');
    expect(row.booked_at).toBeNull();
    expect((await pool.query('SELECT count(*)::int AS n FROM position_fills')).rows[0].n).toBe(0);
    expect((await executions.listBookingQuarantine(10)).map((x) => x.id)).toContain(exec.id);
  });

  it('keeps a failed booking in the persistent repair queue (fail closed)', async () => {
    // SELL with no open position → the canonical bookkeeper must refuse.
    const { exec } = await seedUnbooked('R-mint-fail', 'SELL', 10_000);
    const runner = new ReconciliationRunner(
      executions, proposals, new StubReconciler(confirmed(0.06, 100, '100000000', 'SELL')), bookkeeper,
      { bookingAuthorized: true },
    );
    const r = await runner.runOnce();
    expect(r.bookingFailures).toBe(1);
    expect(r.errors).toBe(1);
    expect(r.booked).toBe(0);

    const pending = await executions.listPendingBookings(10);
    expect(pending.map((x) => x.id)).toContain(exec.id); // stays queued, not lost
    expect((await pool.query('SELECT count(*)::int AS n FROM position_fills')).rows[0].n).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM daily_pnl')).rows[0].n).toBe(0);
  });

  // ── A-02: markBooked replay semantics under a REAL server ─────────────

  it('markBooked identical replay is idempotent — recorded evidence never moves (A-02)', async () => {
    const { exec } = await seedUnbooked('R-mint-buy', 'BUY');
    const evidence = {
      // MB-00B-R2 (B-13): complete canonical evidence — partial canonical
      // evidence is refused at the database boundary (migration 019).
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
    };
    const bookedAt = Date.now() - 1_000;
    // MB-00B-R4 (migration 024): the initial canonical booking stamp
    // requires its agreeing CANONICAL ledger fill (the REAL booking shape).
    await seedCanonicalFillFor(exec, evidence);
    await executions.markBooked(exec.id, evidence, bookedAt);
    const afterFirst = (await pool.query(
      'SELECT booked_at, booking_state, filled_amount_sol, filled_token_amount, filled_token_amount_raw, fill_side FROM executions WHERE id = $1',
      [exec.id],
    )).rows[0];

    // MB-00B-R4 (R4-03): the typed convergence — replays are explicitly
    // ALREADY_BOOKED (persisted state verified), never a silent void.
    await expect(executions.markBooked(exec.id, evidence, bookedAt)).resolves.toEqual({ kind: 'ALREADY_BOOKED' });
    await expect(executions.markBooked(exec.id, evidence, Date.now())).resolves.toEqual({ kind: 'ALREADY_BOOKED' });

    const afterReplay = (await pool.query(
      'SELECT booked_at, booking_state, filled_amount_sol, filled_token_amount, filled_token_amount_raw, fill_side FROM executions WHERE id = $1',
      [exec.id],
    )).rows[0];
    expect(afterReplay).toEqual(afterFirst); // byte-identical row state
    expect(afterReplay.booking_state).toBe('BOOKED');
    expect(afterReplay.filled_amount_sol).toBe('0.05');
  });

  it('markBooked contradictory replay rejects with a typed conflict, original evidence preserved (A-02)', async () => {
    const { exec } = await seedUnbooked('R-mint-buy', 'BUY');
    // MB-00B-R4 (migration 024): the canonical stamp requires its fill.
    await seedCanonicalFillFor(exec, {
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
    await executions.markBooked(
      exec.id,
      {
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
      },
      Date.now() - 1_000,
    );

    await expect(
      executions.markBooked(
        exec.id,
        { filledAmountSol: '0.99', filledTokenAmount: '999', fillSide: 'SELL' },
        Date.now(),
      ),
    ).rejects.toThrow(BookingEvidenceConflictError);

    const row = (await pool.query(
      'SELECT booked_at, booking_state, filled_amount_sol, filled_token_amount, filled_token_amount_raw, fill_side FROM executions WHERE id = $1',
      [exec.id],
    )).rows[0];
    // Original evidence preserved verbatim — nothing overwritten.
    expect(row.filled_amount_sol).toBe('0.05');
    expect(row.filled_token_amount).toBe('100');
    expect(row.filled_token_amount_raw).toBe('100000000');
    expect(row.fill_side).toBe('BUY');
    expect(row.booking_state).toBe('BOOKED');
  });

  it('markBooked on a quarantined UNKNOWN row is a silent no-op even for contradictory evidence (A-02)', async () => {
    const { exec } = await seedUnbooked('R-mint-buy', 'BUY');
    await pool.query(`UPDATE executions SET booking_state = 'UNKNOWN' WHERE id = $1`, [exec.id]);

    // MB-00B-R4 (R4-03): the typed convergence — an explicit REJECTED, the
    // quarantine untouched (never a silent no-op, never a false success).
    await expect(
      executions.markBooked(
        exec.id,
        { filledAmountSol: '0.99', filledTokenAmount: '999', fillSide: 'SELL' },
        Date.now(),
      ),
    ).resolves.toEqual({ kind: 'REJECTED', reason: 'BOOKING_EXECUTION_QUARANTINED' });

    const row = (await pool.query(
      'SELECT booking_state, booked_at, filled_amount_sol FROM executions WHERE id = $1',
      [exec.id],
    )).rows[0];
    expect(row.booking_state).toBe('UNKNOWN');
    expect(row.booked_at).toBeNull();
    expect(row.filled_amount_sol).toBeNull();
  });

  it('concurrent identical markBooked replays serialize — evidence written exactly once (A-02)', async () => {
    const { exec } = await seedUnbooked('R-mint-buy', 'BUY');
    const evidence = {
      // MB-00B-R2 (B-13): complete canonical evidence (database boundary).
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
    };
    // MB-00B-R4 (migration 024): the canonical stamp requires its fill.
    await seedCanonicalFillFor(exec, evidence);
    await executions.markBooked(exec.id, evidence, Date.now());

    // Five racing identical replays across pool connections: every one must
    // resolve as ALREADY_BOOKED, and none may disturb the recorded evidence.
    const replays = await Promise.all(
      Array.from({ length: 5 }, () => executions.markBooked(exec.id, evidence, Date.now())),
    );
    for (const r of replays) expect(r).toEqual({ kind: 'ALREADY_BOOKED' });

    const row = (await pool.query(
      'SELECT booking_state, filled_amount_sol, filled_token_amount, filled_token_amount_raw, fill_side FROM executions WHERE id = $1',
      [exec.id],
    )).rows[0];
    expect(row.booking_state).toBe('BOOKED');
    expect(row.filled_amount_sol).toBe('0.05');
    expect(row.filled_token_amount).toBe('100');
    expect(row.filled_token_amount_raw).toBe('100000000');
    expect(row.fill_side).toBe('BUY');
  });

  it('concurrent contradictory markBooked replays: exactly one wins, the loser gets the typed conflict (A-02)', async () => {
    const { exec } = await seedUnbooked('R-mint-buy', 'BUY');
    const a = {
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
    };
    const b = {
      filledAmountSol: '0.99',
      filledTokenAmount: '999',
      filledTokenAmountRaw: '999000000',
      fillSide: 'SELL' as const,
      filledLamports: '99000000',
      feeLamports: '5000',
      tokenDecimals: 6,
      considerationLamports: '99000000',
      rentLamports: '0',
      walletDeltaLamports: '98995000',
      otherFlowLamports: '0',
      tokenDeltaRaw: '-999000000',
    };

    // MB-00B-R4 (migration 024): the canonical stamp requires its fill
    // agreeing with claim (a) — claim (b) is the contradictory replay.
    await seedCanonicalFillFor(exec, a);

    // Two racing claims on the same execution — the FOR UPDATE lock inside
    // markBooked serializes them, so exactly one commits and the other
    // observes committed evidence and rejects with the typed conflict.
    const results = await Promise.allSettled([
      executions.markBooked(exec.id, a, Date.now()),
      executions.markBooked(exec.id, b, Date.now()),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    // MB-00B-R5: the loser is refused in ONE of two legitimate shapes,
    // both enforcing the SAME integrity:
    //   • claim (a) reached the lock first → claim (b) re-reads the
    //     committed evidence and gets the TYPED A-02 conflict;
    //   • claim (b) reached the lock first → its stamp is refused by
    //     migration 024's mirror trigger (a canonical BOOKED stamp requires
    //     the AGREEING ledger fill) — the durable boundary refuses the
    //     contradictory claim before it can ever persist.
    const loser = (rejected[0] as PromiseRejectedResult).reason;
    const isTypedConflict = loser instanceof BookingEvidenceConflictError;
    const isDurableBoundary =
      !(loser instanceof BookingEvidenceConflictError) &&
      /agreeing CANONICAL ledger fill/.test(String((loser as Error).message));
    expect(isTypedConflict || isDurableBoundary).toBe(true);

    // The stored evidence is exactly ONE of the two claims — never a mix,
    // never both, never overwritten afterwards.
    const row = (await pool.query(
      'SELECT booking_state, filled_amount_sol, filled_token_amount, filled_token_amount_raw, fill_side FROM executions WHERE id = $1',
      [exec.id],
    )).rows[0];
    expect(row.booking_state).toBe('BOOKED');
    const isA = row.filled_amount_sol === '0.05' && row.filled_token_amount === '100' && row.fill_side === 'BUY';
    const isB = row.filled_amount_sol === '0.99' && row.filled_token_amount === '999' && row.fill_side === 'SELL';
    expect(isA !== isB).toBe(true); // exactly one claim owns the row

    // The losing claim stays contradictory forever: a sequential replay of
    // it now conflicts against the recorded evidence.
    await expect(executions.markBooked(exec.id, isA ? b : a, Date.now())).rejects.toThrow(
      BookingEvidenceConflictError,
    );
  });

  // ── A-03: fail-closed booking authorization boundary, end to end ──────

  it('default ReconciliationRunner refuses to book; only the explicitly authorized fixture books (A-03)', async () => {
    const { exec } = await seedUnbooked('R-mint-buy', 'BUY');

    // NO options — exactly how an unsupervised production instantiation
    // would be constructed. Canonical accounting must be refused.
    const unauthorized = new ReconciliationRunner(
      executions, proposals, new StubReconciler(confirmed(0.05, 100, '100000000')), bookkeeper,
    );
    const r = await unauthorized.runOnce();
    expect(r.scanned).toBe(1);
    expect(r.booked).toBe(0);
    expect(r.bookingUnauthorized).toBe(1);
    expect(r.bookingFailures).toBe(0);

    let row = (await pool.query(
      'SELECT booked_at, booking_state, filled_amount_sol FROM executions WHERE id = $1',
      [exec.id],
    )).rows[0];
    expect(row.booked_at).toBeNull(); // no booking evidence written
    expect(row.booking_state).toBeNull();
    expect(row.filled_amount_sol).toBeNull();
    expect((await pool.query('SELECT count(*)::int AS n FROM position_fills')).rows[0].n).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM daily_pnl')).rows[0].n).toBe(0);
    expect((await executions.listPendingBookings(10)).map((x) => x.id)).toContain(exec.id);

    // The SAME fixture, explicitly authorized for isolated test execution,
    // proceeds through the canonical bookkeeper.
    const authorized = new ReconciliationRunner(
      executions, proposals, new StubReconciler(confirmed(0.05, 100, '100000000')), bookkeeper,
      { bookingAuthorized: true },
    );
    const r2 = await authorized.runOnce();
    expect(r2.booked).toBe(1);
    expect(r2.bookingUnauthorized).toBe(0);

    row = (await pool.query(
      'SELECT booked_at, booking_state, filled_amount_sol FROM executions WHERE id = $1',
      [exec.id],
    )).rows[0];
    expect(row.booking_state).toBe('BOOKED');
    expect(row.filled_amount_sol).toBe('0.05');
    expect((await pool.query('SELECT count(*)::int AS n FROM position_fills')).rows[0].n).toBe(1);
  });
});
