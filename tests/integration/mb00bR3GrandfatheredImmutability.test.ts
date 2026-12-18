/**
 * MB-00B-R3 FINAL BLOCKER — grandfathered-evidence bypass closure (migration
 * 021), REAL PostgreSQL.
 *
 * Migration 020's forward-binding trigger enforces complete canonical booking
 * evidence only when executions.canonical_evidence_grandfathered = FALSE, and
 * the flag itself was writable by any INSERT/UPDATE: a new row could
 * self-declare grandfathered = TRUE and escape the canonical evidence gate.
 * Migration 021 closes that bypass AT THE DATABASE BOUNDARY:
 *   - the grandfathered flag is IMMUTABLE after migration classification
 *     (INSERT TRUE refused; FALSE→TRUE refused; TRUE→FALSE refused);
 *   - a new NON-grandfathered BOOKED execution additionally requires a
 *     non-empty transaction signature, proposal identity, execution identity
 *     and a consistent booked_at;
 *   - the controlled historical path (migration 020's one-time ledger-guarded
 *     backfill, which always precedes 021 on every legitimate upgrade) is
 *     preserved verbatim: fresh, upgrade-from-R2 and double-replay stay
 *     correct, the MB-00A ledger marker contract stays exactly-one-row.
 *
 * Proves, against a real server:
 *   - every refusal demanded by the mandate (new TRUE inserts, FALSE→TRUE,
 *     TRUE→FALSE, signature-less BOOKED, incomplete-evidence BOOKED,
 *     identity-free BOOKED);
 *   - complete canonical BOOKED rows are ACCEPTED and stay non-grandfathered;
 *   - production write paths (bookkeeper, store markBooked) never assign the
 *     flag;
 *   - the in-memory backend matches the durable PostgreSQL contract
 *     (signature-less canonical booking refused with the same typed conflict);
 *   - the upgrade path still classifies historical rows exactly once, full
 *     migration replay (×2) stays inert, and direct SQL cannot bypass the
 *     evidence gate by toggling the grandfathered flag.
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
  InMemoryExecutionStore,
  BookingEvidenceConflictError,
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

function bookingFor(
  seeded: Seeded,
  o: {
    side: 'BUY' | 'SELL';
    considerationLamports: string;
    feeLamports: string;
    tokenQuantityRaw: string;
    executedAt: number;
    verifiedExecutedAtMs?: number;
  },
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
    walletDeltaLamports: expectedWalletDeltaLamports(o.side, o.considerationLamports, o.feeLamports, '0', '0').toString(),
    otherAttributedNetFlowLamports: '0',
    tokenQuantityRaw: o.tokenQuantityRaw,
    tokenDeltaRaw: (o.side === 'BUY' ? BigInt(o.tokenQuantityRaw) : -BigInt(o.tokenQuantityRaw)).toString(),
    tokenDecimals: DECIMALS,
    txSignature: `sig_${seeded.executionId}`,
    executedAt: o.executedAt,
    ...(o.verifiedExecutedAtMs !== undefined ? { verifiedExecutedAtMs: o.verifiedExecutedAtMs } : {}),
  };
}

/**
 * A COMPLETE canonical BOOKED execution shape — the only legal non-
 * grandfathered booking stamp (migration 020 evidence + migration 021
 * identity: signature, proposal, execution, booked_at).
 */
const CANONICAL_BOOKED_COLUMNS =
  `booked_at, booking_state, fill_side, filled_token_amount_raw, filled_lamports, fee_lamports,
   token_decimals, consideration_lamports, rent_lamports, wallet_delta_lamports,
   other_flow_lamports, token_delta_raw`;
const CANONICAL_BOOKED_BUY_VALUES =
  `NOW(), 'BOOKED', 'BUY', '100000000', '50000000', '5000', 6, '50000000', '0', '-50005000', '0', '100000000'`;

describeIf('MB-00B-R3 migration 021 — grandfathered-evidence bypass closed at the DB boundary', () => {
  let pool: Pool;
  let proposals: PostgresProposalStore;
  let executions: PostgresExecutionStore;

  beforeAll(async () => {
    // MB-00B-R4: the suite runs on its OWN scratch database (created at
    // the pinned pre-R4 migration set) — deterministic isolation from the
    // other suites and from any 024 boundary objects on the shared DB.
    const scratch = await createPreR4ScratchDatabase('r3gi', TEST_DB_URL);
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

  /** Insert a proposal + a complete canonical BOOKED execution via direct SQL. */
  const insertCanonicalBooked = async (
    overrides: { txSignature?: string | null } = {},
  ): Promise<{ proposalId: string; executionId: string; tradeRequestId: string }> => {
    const proposalId = randomUUID();
    const tradeRequestId = `tr:${proposalId}`;
    await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
    const executionId = randomUUID();
    await pool.query(
      `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
           ${CANONICAL_BOOKED_COLUMNS})
       VALUES ($1, $2, $3, $4, 'CONFIRMED', NOW(), ${CANONICAL_BOOKED_BUY_VALUES})`,
      [executionId, proposalId, tradeRequestId, overrides.txSignature ?? `sig_${executionId}`],
    );
    return { proposalId, executionId, tradeRequestId };
  };

  // ── the grandfathered flag is immutable, on EVERY write path ────────────

  describe('the grandfathered flag cannot be assigned outside the migration backfill', () => {
    beforeEach(reset);

    it('a NEW BOOKED row with canonical_evidence_grandfathered = TRUE is refused — even with COMPLETE canonical evidence', async () => {
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
               ${CANONICAL_BOOKED_COLUMNS}, canonical_evidence_grandfathered)
           VALUES ($1, $2, $3, 'sig-grandfathered-attempt', 'CONFIRMED', NOW(), ${CANONICAL_BOOKED_BUY_VALUES}, TRUE)`,
          [randomUUID(), proposalId, tradeRequestId],
        ),
      ).rejects.toThrow(/reserved for the one-time historical migration backfill/);
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
               ${CANONICAL_BOOKED_COLUMNS}, canonical_evidence_grandfathered)
           VALUES ($1, $2, $3, 'sig-grandfathered-attempt-2', 'CONFIRMED', NOW(), ${CANONICAL_BOOKED_BUY_VALUES}, TRUE)`,
          [randomUUID(), proposalId, tradeRequestId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('a NEW row in ANY state carrying the grandfathered flag is refused (unbooked rows too)', async () => {
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
               canonical_evidence_grandfathered)
           VALUES ($1, $2, $3, 'sig-unbooked-gran', 'SUBMITTED', NOW(), TRUE)`,
          [randomUUID(), proposalId, tradeRequestId],
        ),
      ).rejects.toThrow(/reserved for the one-time historical migration backfill/);
    });

    it('an existing FALSE row cannot be updated to TRUE (FALSE → TRUE refused)', async () => {
      const s = await seed('BUY');
      await expect(
        pool.query(
          `UPDATE executions SET canonical_evidence_grandfathered = TRUE WHERE id = $1`,
          [s.executionId],
        ),
      ).rejects.toThrow(/IMMUTABLE after migration classification/);
      await expect(
        pool.query(
          `UPDATE executions SET canonical_evidence_grandfathered = TRUE WHERE id = $1`,
          [s.executionId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('direct SQL cannot bypass the evidence gate by toggling the grandfathered flag', async () => {
      // The complete bypass chain an attacker would attempt: stamp the flag
      // TRUE on an incomplete row, then write the incomplete BOOKED stamp.
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      const executionId = randomUUID();
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, 'sig-bypass-attempt', 'CONFIRMED', NOW())`,
        [executionId, proposalId, tradeRequestId],
      );
      // (a) The flag toggle is refused BEFORE the evidence gate can be dodged.
      await expect(
        pool.query(
          `UPDATE executions SET canonical_evidence_grandfathered = TRUE,
             booked_at = NOW(), booking_state = 'BOOKED', fill_side = 'BUY'
           WHERE id = $1`,
          [executionId],
        ),
      ).rejects.toThrow(/IMMUTABLE after migration classification/);
      // (b) Without the (impossible) toggle, the incomplete BOOKED stamp is
      //     refused by migration 020's forward-binding trigger.
      await expect(
        pool.query(
          `UPDATE executions SET booked_at = NOW(), booking_state = 'BOOKED', fill_side = 'BUY'
           WHERE id = $1`,
          [executionId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      // The row is untouched: no evidence, no booking stamp, flag FALSE.
      const row = (
        await pool.query(
          `SELECT booking_state, booked_at, fill_side, canonical_evidence_grandfathered FROM executions WHERE id = $1`,
          [executionId],
        )
      ).rows[0];
      expect(row.booking_state).toBeNull();
      expect(row.booked_at).toBeNull();
      expect(row.fill_side).toBeNull();
      expect(row.canonical_evidence_grandfathered).toBe(false);
      // (c) The mirror-image corruption — stripping the evidence from a
      //     COMPLETE canonical row — is equally unwritable (migration 019's
      //     all-or-nothing binding); the toggle cannot unlock it either.
      const { executionId: bookedId } = await insertCanonicalBooked();
      await expect(
        pool.query(
          `UPDATE executions SET filled_lamports = NULL WHERE id = $1`,
          [bookedId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(
          `UPDATE executions SET canonical_evidence_grandfathered = TRUE WHERE id = $1`,
          [bookedId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  // ── canonical BOOKED identity: signature, proposal, execution, booked_at ──

  describe('a new non-grandfathered BOOKED execution requires its identity', () => {
    beforeEach(reset);

    it('a NEW BOOKED row WITHOUT a transaction signature is refused', async () => {
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
               ${CANONICAL_BOOKED_COLUMNS})
           VALUES ($1, $2, $3, NULL, 'CONFIRMED', NOW(), ${CANONICAL_BOOKED_BUY_VALUES})`,
          [randomUUID(), proposalId, tradeRequestId],
        ),
      ).rejects.toThrow(/canonical BOOKED identity is incomplete/);
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
               ${CANONICAL_BOOKED_COLUMNS})
           VALUES ($1, $2, $3, NULL, 'CONFIRMED', NOW(), ${CANONICAL_BOOKED_BUY_VALUES})`,
          [randomUUID(), proposalId, tradeRequestId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('a NEW BOOKED row with an EMPTY transaction signature is refused', async () => {
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
               ${CANONICAL_BOOKED_COLUMNS})
           VALUES ($1, $2, $3, '', 'CONFIRMED', NOW(), ${CANONICAL_BOOKED_BUY_VALUES})`,
          [randomUUID(), proposalId, tradeRequestId],
        ),
      ).rejects.toThrow(/canonical BOOKED identity is incomplete/);
    });

    it('a NEW BOOKED row WITHOUT booked_at is refused (consistent booked_at ⇔ BOOKED)', async () => {
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await proposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
               fill_side, filled_token_amount_raw, filled_lamports, fee_lamports,
               token_decimals, consideration_lamports, rent_lamports, wallet_delta_lamports,
               other_flow_lamports, token_delta_raw, booking_state)
           VALUES ($1, $2, $3, 'sig-no-booked-at', 'CONFIRMED', NOW(),
                   'BUY', '100000000', '50000000', '5000', 6, '50000000', '0', '-50005000', '0',
                   '100000000', 'BOOKED')`,
          [randomUUID(), proposalId, tradeRequestId],
        ),
      ).rejects.toThrow(/canonical BOOKED identity is incomplete/);
    });

    it('an identity-free canonical BOOKED row is refused (no proposal identity)', async () => {
      // The BEFORE trigger fires BEFORE the NOT NULL constraint, so the
      // refusal carries the migration-021 identity message (23514) — the
      // identity-free canonical BOOKED row is unwritable either way.
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
               ${CANONICAL_BOOKED_COLUMNS})
           VALUES ($1, $2, $3, 'sig-no-proposal', 'CONFIRMED', NOW(), ${CANONICAL_BOOKED_BUY_VALUES})`,
          [randomUUID(), null, `tr:${randomUUID()}`],
        ),
      ).rejects.toThrow(/canonical BOOKED identity is incomplete/);
      await expect(
        pool.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
               ${CANONICAL_BOOKED_COLUMNS})
           VALUES ($1, $2, $3, 'sig-no-proposal', 'CONFIRMED', NOW(), ${CANONICAL_BOOKED_BUY_VALUES})`,
          [randomUUID(), null, `tr:${randomUUID()}`],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('a COMPLETE canonical BOOKED row is ACCEPTED and stays non-grandfathered', async () => {
      const { executionId } = await insertCanonicalBooked();
      const row = (
        await pool.query(
          `SELECT booking_state, booked_at, tx_signature, canonical_evidence_grandfathered FROM executions WHERE id = $1`,
          [executionId],
        )
      ).rows[0];
      expect(row.booking_state).toBe('BOOKED');
      expect(row.booked_at).not.toBeNull();
      expect(row.tx_signature).not.toBeNull();
      expect(row.canonical_evidence_grandfathered).toBe(false);
    });

    it('the production booking path never assigns grandfathered status (bookkeeper + markBooked)', async () => {
      const bookkeeper = new PostgresFillBookkeeper(pool);
      const t = Date.UTC(2026, 11, 15, 12, 0, 0);
      // The canonical bookkeeper path (reconciliation repair + booking).
      const s = await seed('BUY', t);
      await bookkeeper.applyConfirmedFill(bookingFor(s, { side: 'BUY', considerationLamports: '50000000', feeLamports: '5000', tokenQuantityRaw: '100000000', executedAt: t }));
      let row = (
        await pool.query(`SELECT booking_state, canonical_evidence_grandfathered FROM executions WHERE id = $1`, [s.executionId])
      ).rows[0];
      expect(row.booking_state).toBe('BOOKED');
      expect(row.canonical_evidence_grandfathered).toBe(false);
      // The store markBooked path (identical semantics).
      const s2 = await seed('SELL', t);
      await executions.markBooked(
        s2.executionId,
        {
          filledAmountSol: '0.041995',
          filledTokenAmount: '60',
          filledTokenAmountRaw: '60000000',
          fillSide: 'SELL',
          filledLamports: '42000000',
          feeLamports: '5000',
          tokenDecimals: 6,
          considerationLamports: '42000000',
          rentLamports: '0',
          walletDeltaLamports: '41995000',
          otherFlowLamports: '0',
          tokenDeltaRaw: '-60000000',
        },
        Date.now(),
      );
      row = (
        await pool.query(`SELECT booking_state, canonical_evidence_grandfathered FROM executions WHERE id = $1`, [s2.executionId])
      ).rows[0];
      expect(row.booking_state).toBe('BOOKED');
      expect(row.canonical_evidence_grandfathered).toBe(false);
    });

    it('migration 021 objects exist after the fresh full-migration path', async () => {
      const objects = await pool.query(
        `SELECT 1 FROM pg_proc WHERE proname = 'prohibit_grandfathered_flag_assignment'
         UNION ALL
         SELECT 1 FROM pg_proc WHERE proname = 'enforce_canonical_booked_identity'
         UNION ALL
         SELECT 1 FROM pg_trigger WHERE tgname = 'executions_grandfathered_immutable' AND tgrelid = 'executions'::regclass
         UNION ALL
         SELECT 1 FROM pg_trigger WHERE tgname = 'executions_canonical_booked_identity' AND tgrelid = 'executions'::regclass
         UNION ALL
         SELECT 1 FROM mb00a_migration_ledger WHERE id = '021_mb00b_r3_grandfathered_immutability'`,
      );
      expect(objects.rowCount).toBe(5);
    });
  });

  // ── in-memory parity: the same canonical identity contract ──────────────

  describe('the in-memory backend matches the durable PostgreSQL contract (migration 021)', () => {
    it('a signature-less canonical booking is refused with the same typed conflict', async () => {
      const store = new InMemoryExecutionStore();
      await store.save({
        id: 'exec-no-sig',
        proposalId: 'p1',
        tradeRequestId: 'tr:1',
        txSignature: null,
        status: 'CONFIRMED',
        executedAt: Date.now(),
      });
      await expect(
        store.markBooked(
          'exec-no-sig',
          {
            filledAmountSol: '0.05',
            filledTokenAmount: '100',
            filledTokenAmountRaw: '100000000',
            fillSide: 'BUY',
            filledLamports: '50000000',
            feeLamports: '5000',
            tokenDecimals: 6,
            considerationLamports: '50000000',
            rentLamports: '0',
            walletDeltaLamports: '-50005000',
            otherFlowLamports: '0',
            tokenDeltaRaw: '100000000',
          },
          Date.now(),
        ),
      ).rejects.toThrow(BookingEvidenceConflictError);
      const row = (await store.getById('exec-no-sig'))!;
      expect(row.bookingState ?? null).toBeNull(); // nothing mutated
      expect(row.bookedAt ?? null).toBeNull();
    });

    it('an empty-signature canonical booking is refused; a non-finite booked_at is refused', async () => {
      const store = new InMemoryExecutionStore();
      const evidence = {
        filledAmountSol: '0.05',
        filledTokenAmount: '100',
        filledTokenAmountRaw: '100000000',
        fillSide: 'BUY' as const,
        filledLamports: '50000000',
        feeLamports: '5000',
        tokenDecimals: 6,
        considerationLamports: '50000000',
        rentLamports: '0',
        walletDeltaLamports: '-50005000',
        otherFlowLamports: '0',
        tokenDeltaRaw: '100000000',
      };
      await store.save({
        id: 'exec-empty-sig',
        proposalId: 'p1',
        tradeRequestId: 'tr:1',
        txSignature: '',
        status: 'CONFIRMED',
        executedAt: Date.now(),
      });
      await expect(
        store.markBooked('exec-empty-sig', evidence, Date.now()),
      ).rejects.toThrow(BookingEvidenceConflictError);
      await store.save({
        id: 'exec-sig-nan',
        proposalId: 'p2',
        tradeRequestId: 'tr:2',
        txSignature: 'sig_nan',
        status: 'CONFIRMED',
        executedAt: Date.now(),
      });
      await expect(store.markBooked('exec-sig-nan', evidence, NaN)).rejects.toThrow(
        BookingEvidenceConflictError,
      );
    });

    it('a complete canonical booking is accepted on the in-memory backend (parity)', async () => {
      const store = new InMemoryExecutionStore();
      const evidence = {
        filledAmountSol: '0.05',
        filledTokenAmount: '100',
        filledTokenAmountRaw: '100000000',
        fillSide: 'BUY' as const,
        filledLamports: '50000000',
        feeLamports: '5000',
        tokenDecimals: 6,
        considerationLamports: '50000000',
        rentLamports: '0',
        walletDeltaLamports: '-50005000',
        otherFlowLamports: '0',
        tokenDeltaRaw: '100000000',
      };
      await store.save({
        id: 'exec-ok',
        proposalId: 'p1',
        tradeRequestId: 'tr:1',
        txSignature: 'sig_ok',
        status: 'CONFIRMED',
        executedAt: Date.now(),
      });
      await store.markBooked('exec-ok', evidence, Date.UTC(2026, 11, 15, 12, 0, 0));
      const row = (await store.getById('exec-ok'))!;
      expect(row.bookingState).toBe('BOOKED');
      expect(row.bookedAt).toBe(Date.UTC(2026, 11, 15, 12, 0, 0));
    });
  });

  // ── the controlled historical path: upgrade from the accepted R2 state ──

  describe('the controlled historical path — upgrade 001→019 → 020 → 021, replay stays inert', () => {
    let scratchPool: Pool | null = null;
    let scratchDbName: string | null = null;

    const makeScratch = async (): Promise<Pool> => {
      const name = `mb00b_021_upgrade_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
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

    let histExecution = '';      // BOOKED without evidence → grandfathered by 020
    let legacyExecution = '';    // BOOKED_LEGACY without evidence → grandfathered by 020
    let canonicalExecution = ''; // complete canonical evidence → stays FALSE

    beforeAll(async () => {
      const p = await makeScratch();
      // 1. The accepted R2 state (001 → 019) — BEFORE 020/021 exist.
      await applyMigrations(p, ALL_FILES.filter((f) => f < '020'));
      const scratchProposals = new PostgresProposalStore(p);
      await p.query(`INSERT INTO tokens (mint) VALUES ($1) ON CONFLICT DO NOTHING`, [MINT]);
      // 2. Seed the pre-020 world:
      //    (a) a historical BOOKED row WITHOUT canonical fill evidence,
      const histProposal = mkProposal(randomUUID(), 'tr-hist', 'BUY');
      await scratchProposals.save(histProposal);
      histExecution = randomUUID();
      await p.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booked_at, booking_state)
         VALUES ($1, $2, 'tr-hist', 'sig-hist', 'CONFIRMED', NOW(), NOW(), 'BOOKED')`,
        [histExecution, histProposal.id],
      );
      //    (b) a historical BOOKED_LEGACY row WITHOUT evidence,
      const legacyProposal = mkProposal(randomUUID(), 'tr-legacy', 'BUY');
      await scratchProposals.save(legacyProposal);
      legacyExecution = randomUUID();
      await p.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, booking_state)
         VALUES ($1, $2, 'tr-legacy', 'sig-legacy', 'CONFIRMED', NOW(), 'BOOKED_LEGACY')`,
        [legacyExecution, legacyProposal.id],
      );
      //    (c) a row with COMPLETE canonical evidence.
      const canonicalProposal = mkProposal(randomUUID(), 'tr-canonical', 'BUY');
      await scratchProposals.save(canonicalProposal);
      canonicalExecution = randomUUID();
      await p.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at, ${CANONICAL_BOOKED_COLUMNS})
         VALUES ($1, $2, 'tr-canonical', 'sig-canonical', 'CONFIRMED', NOW(), ${CANONICAL_BOOKED_BUY_VALUES})`,
        [canonicalExecution, canonicalProposal.id],
      );
      // 3. Apply migration 020 (the one-time historical backfill — the ONLY
      //    legitimate path that assigns the grandfathered flag) and THEN
      //    migration 021 (the immutability lock).
      await applyMigrations(p, ALL_FILES.filter((f) => f >= '020'));
    });

    it('migration 020 classified ONLY the evidence-less historical rows as grandfathered; 021 locked the flag', async () => {
      const p = scratchPool!;
      const hist = (await p.query(`SELECT booking_state, canonical_evidence_grandfathered FROM executions WHERE id = $1`, [histExecution])).rows[0];
      const legacy = (await p.query(`SELECT booking_state, canonical_evidence_grandfathered FROM executions WHERE id = $1`, [legacyExecution])).rows[0];
      const canonical = (await p.query(`SELECT canonical_evidence_grandfathered FROM executions WHERE id = $1`, [canonicalExecution])).rows[0];
      expect(hist.booking_state).toBe('BOOKED');
      expect(hist.canonical_evidence_grandfathered).toBe(true);
      expect(legacy.booking_state).toBe('BOOKED_LEGACY');
      expect(legacy.canonical_evidence_grandfathered).toBe(true);
      expect(canonical.canonical_evidence_grandfathered).toBe(false);
      // Both ledger markers exist EXACTLY once (MB-00A marker contract).
      const markers = (await p.query(
        `SELECT id, count(*)::int AS n FROM mb00a_migration_ledger
         WHERE id IN ('020_mb00b_r3_financial_integrity', '021_mb00b_r3_grandfathered_immutability')
         GROUP BY id ORDER BY id`,
      )).rows;
      expect(markers).toEqual([
        { id: '020_mb00b_r3_financial_integrity', n: 1 },
        { id: '021_mb00b_r3_grandfathered_immutability', n: 1 },
      ]);
    });

    it('an existing TRUE row cannot be un-classified (TRUE → FALSE refused)', async () => {
      const p = scratchPool!;
      // On the evidence-less BOOKED historical row the flip is refused by TWO
      // independent layers (migration 020's evidence gate — the row would
      // become a non-grandfathered BOOKED row without evidence — AND migration
      // 021's immutability trigger); whichever fires first, the write is
      // rejected and the row is untouched.
      await expect(
        p.query(
          `UPDATE executions SET canonical_evidence_grandfathered = FALSE WHERE id = $1`,
          [histExecution],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      // On the BOOKED_LEGACY historical row migration 021's immutability
      // trigger is the SOLE gate (migration 020's evidence trigger only binds
      // booking_state = 'BOOKED') — the refusal carries the immutability
      // contract message, proving the trigger itself enforces immutability.
      await expect(
        p.query(
          `UPDATE executions SET canonical_evidence_grandfathered = FALSE WHERE id = $1`,
          [legacyExecution],
        ),
      ).rejects.toThrow(/IMMUTABLE after migration classification/);
      // Both historical rows are untouched.
      const hist = (await p.query(`SELECT canonical_evidence_grandfathered FROM executions WHERE id = $1`, [histExecution])).rows[0];
      const legacy = (await p.query(`SELECT canonical_evidence_grandfathered FROM executions WHERE id = $1`, [legacyExecution])).rows[0];
      expect(hist.canonical_evidence_grandfathered).toBe(true);
      expect(legacy.canonical_evidence_grandfathered).toBe(true);
    });

    it('a grandfathered row still receives converging evidence (TRUE → TRUE unchanged is accepted)', async () => {
      const p = scratchPool!;
      await p.query(
        `UPDATE executions SET fill_side = 'BUY', filled_token_amount_raw = '100000000',
           filled_lamports = '50000000', fee_lamports = '5000', token_decimals = 6,
           consideration_lamports = '50000000', rent_lamports = '0',
           wallet_delta_lamports = '-50005000', other_flow_lamports = '0',
           token_delta_raw = '100000000'
         WHERE id = $1`,
        [histExecution],
      );
      const hist = (await p.query(`SELECT canonical_evidence_grandfathered, fill_side FROM executions WHERE id = $1`, [histExecution])).rows[0];
      expect(hist.canonical_evidence_grandfathered).toBe(true); // unchanged
      expect(hist.fill_side).toBe('BUY'); // converging evidence persisted
    });

    it('post-021, no NEW row can reach the grandfathered escape hatch on the upgraded database', async () => {
      const p = scratchPool!;
      const proposalId = randomUUID();
      const tradeRequestId = `tr:${proposalId}`;
      await p.query(`INSERT INTO tokens (mint) VALUES ($1) ON CONFLICT DO NOTHING`, [MINT]);
      const scratchProposals = new PostgresProposalStore(p);
      await scratchProposals.save(mkProposal(proposalId, tradeRequestId, 'BUY'));
      // Incomplete BOOKED with the (forbidden) grandfathered self-declaration.
      await expect(
        p.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
               booked_at, booking_state, fill_side, canonical_evidence_grandfathered)
           VALUES ($1, $2, $3, 'sig-post-021-true', 'CONFIRMED', NOW(), NOW(), 'BOOKED', 'BUY', TRUE)`,
          [randomUUID(), proposalId, tradeRequestId],
        ),
      ).rejects.toThrow(/reserved for the one-time historical migration backfill/);
      // Incomplete BOOKED without it — refused by migration 020's trigger.
      await expect(
        p.query(
          `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at,
               booked_at, booking_state, fill_side)
           VALUES ($1, $2, $3, 'sig-post-021-false', 'CONFIRMED', NOW(), NOW(), 'BOOKED', 'BUY')`,
          [randomUUID(), proposalId, tradeRequestId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('FULL migration replay TWICE stays inert — no additional classification, no mutation, markers exactly one', async () => {
      const p = scratchPool!;
      const snapshot = async () =>
        (
          await p.query(
            `SELECT id, booking_state, booked_at, fill_side, canonical_evidence_grandfathered
               FROM executions ORDER BY id`,
          )
        ).rows;
      const stateBefore = await snapshot();
      const markersBefore = (await p.query(
        `SELECT id, count(*)::int AS n FROM mb00a_migration_ledger GROUP BY id ORDER BY id`,
      )).rows;
      await applyMigrations(p, ALL_FILES);
      await applyMigrations(p, ALL_FILES);
      expect(await snapshot()).toEqual(stateBefore);
      // Every marker — including BOTH one-time classification markers — is
      // still exactly one row; the replay never re-scans history.
      const markersAfter = (await p.query(
        `SELECT id, count(*)::int AS n FROM mb00a_migration_ledger GROUP BY id ORDER BY id`,
      )).rows;
      expect(markersAfter).toEqual(markersBefore);
      const markerMap = Object.fromEntries(markersAfter.map((r) => [r.id, r.n]));
      expect(markerMap['020_mb00b_r3_financial_integrity']).toBe(1);
      expect(markerMap['021_mb00b_r3_grandfathered_immutability']).toBe(1);
      // The grandfathered classification itself is unchanged after replay.
      const hist = (await p.query(`SELECT canonical_evidence_grandfathered FROM executions WHERE id = $1`, [histExecution])).rows[0];
      const legacy = (await p.query(`SELECT canonical_evidence_grandfathered FROM executions WHERE id = $1`, [legacyExecution])).rows[0];
      const canonical = (await p.query(`SELECT canonical_evidence_grandfathered FROM executions WHERE id = $1`, [canonicalExecution])).rows[0];
      expect(hist.canonical_evidence_grandfathered).toBe(true);
      expect(legacy.canonical_evidence_grandfathered).toBe(true);
      expect(canonical.canonical_evidence_grandfathered).toBe(false);
    });
  });
});
