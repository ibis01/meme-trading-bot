/**
 * MB-00C — durable pre-broadcast attempt identity on REAL PostgreSQL.
 *
 * Verifies at the database boundary what the unit suites verify in memory:
 *   - the fresh 001→025 migration path (no ledger marker — the ledger is
 *     scoped to one-time DATA writes per migration 016; 025 is pure
 *     idempotent schema),
 *   - the upgrade path from the merged MB-00B state (001→024) with the
 *     historical rows preserved verbatim,
 *   - full-migration REPLAY inertness,
 *   - the direct-SQL attack matrix (forged terminal states, identity
 *     rewrites, backwards phases, signature overwrites, DELETE, duplicate
 *     live attempts, duplicate signatures),
 *   - the store's transactional behavior (fault injection at every mutation
 *     boundary leaves the row unchanged),
 *   - concurrency (two workers, one attempt),
 *   - the full durable recovery chain (attempt → reconciler → execution row
 *     → canonical PostgresFillBookkeeper booking → terminal attempt),
 *   - the fail-closed risk-gate count from the durable store.
 */
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PostgresTransactionAttemptStore, TransactionAttemptRefusalError } from '../../src/state/txAttempts';
import { PostgresExecutionStore, PostgresFailedTxExpenseStore, StoredExecution } from '../../src/state/executions';
import { PostgresProposalStore, StoredProposal } from '../../src/state/proposals';
import { PostgresPositionLedger } from '../../src/state/positions/postgresLedger';
import { PostgresPnlStore } from '../../src/state/dailyPnl';
import { PostgresFillBookkeeper } from '../../src/execution/fillBookkeeper';
import { ReconciliationRunner } from '../../src/execution/reconciliationRunner';
import { Reconciler, ReconciliationResult } from '../../src/execution/reconciliation';

const RUN = process.env.INTEGRATION === '1';
const describeIf = RUN ? describe : describe.skip;

const toIpv4Loopback = (url: string): string =>
  url.replace(/([/]|@)localhost(?=:|[/]|$)/g, '$1127.0.0.1');

const TEST_DB_URL = toIpv4Loopback(
  process.env.TEST_DATABASE_URL ?? 'postgresql://user:pass@127.0.0.1:5432/meme_bot_test',
);
const ADMIN_DB_URL = toIpv4Loopback(
  process.env.ADMIN_DATABASE_URL ?? 'postgresql://user:pass@127.0.0.1:5432/postgres',
);

function annotateSetup(stage: string, err: unknown): never {
  const e = err as { code?: string; message?: string };
  // eslint-disable-next-line no-console
  console.error(`::error::MB00C_SETUP_FAILED stage=${stage} code=${e.code ?? 'N/A'} :: ${e.message ?? String(err)}`);
  throw err;
}

const MIGRATIONS_DIR = path.join(process.cwd(), 'db', 'migrations');
const ALL_FILES = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
const THROUGH_024 = ALL_FILES.filter((f) => parseInt(f.slice(0, 3), 10) <= 24);

async function applyMigrations(pool: Pool, files: string[]): Promise<void> {
  for (const f of files) {
    await pool.query(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
  }
}

async function createScratchDatabase(suiteKey: string): Promise<{ pool: Pool; dbName: string }> {
  const dbName = `mb00c_${suiteKey}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const admin = new Pool({ connectionString: ADMIN_DB_URL });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
  } finally {
    await admin.end();
  }
  const pool = new Pool({ connectionString: TEST_DB_URL.replace(/[/][^/]+$/, `/${dbName}`) });
  pool.on('error', () => undefined); // teardown noise only
  return { pool, dbName };
}

const MARKERS = async (pool: Pool) =>
  (await pool.query('SELECT id, count(*)::int AS n FROM mb00a_migration_ledger GROUP BY id ORDER BY id')).rows;

const CONFIRMED_EXACT: ReconciliationResult = {
  status: 'CONFIRMED',
  filledAmountSol: 0.1,
  filledTokenAmount: 100,
  filledPriceUsd: 0,
  considerationLamports: '100000000',
  feeLamports: '5000',
  rentLamports: '0',
  walletDeltaLamports: '-100005000',
  otherAttributedNetFlowLamports: '0',
  tokenQuantityRaw: '100000000',
  tokenDeltaRaw: '100000000',
  tokenDecimals: 6,
  verifiedExecutedAtMs: Date.UTC(2026, 11, 20, 12, 0, 0),
};

function mkProposal(id: string, tradeRequestId: string, mint = 'MB00C-MINT'): StoredProposal {
  return {
    id,
    tradeRequestId,
    signalId: null as unknown as string,
    status: 'APPROVED',
    createdAt: Date.now(),
    decision: { allowed: true },
    proposal: {
      tokenMint: mint,
      side: 'BUY',
      amountSol: 0.05,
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
  };
}

const stubReconciler = (result: ReconciliationResult): Reconciler => ({
  name: 'stub',
  async reconcile() { return { ...result }; },
});

describeIf('MB-00C attempt identity (real PostgreSQL) — fresh 001→025', () => {
  let pool: Pool;

  beforeAll(async () => {
    try {
      const scratch = await createScratchDatabase('fresh');
      pool = scratch.pool;
      await applyMigrations(pool, ALL_FILES);
    } catch (err) {
      annotateSetup('mb00c-fresh', err);
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  it('records NO ledger marker (the ledger is scoped to one-time DATA writes; 025 is pure idempotent schema) and installs the boundary objects', async () => {
    const markers = await MARKERS(pool);
    // The nine historical markers (016..024) remain exactly one row each —
    // migration 025 adds none (pure schema, replay-inert without one).
    expect(markers.length).toBe(9);
    expect(markers.map((m) => m.id)).not.toContain('025_mb00c_broadcast_attempt_identity');
    for (const m of markers) expect(m.n).toBe(1);

    const triggers = await pool.query(
      `SELECT tgname FROM pg_trigger WHERE tgrelid = 'transaction_attempts'::regclass AND NOT tgisinternal ORDER BY tgname`,
    );
    expect(triggers.rows.map((t) => t.tgname).sort()).toEqual([
      'transaction_attempts_identity_immutable',
      'transaction_attempts_lifecycle',
      'transaction_attempts_no_delete',
    ]);

    const indexes = await pool.query(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'transaction_attempts' ORDER BY indexname`,
    );
    const names = indexes.rows.map((r) => r.indexname);
    expect(names).toContain('transaction_attempts_live_unique');
    expect(names).toContain('transaction_attempts_signature_unique');
    expect(names).toContain('transaction_attempts_pkey');
    expect(names).toContain('transaction_attempts_request_number_unique');
  });

  it('R2 direct SQL and app refuse signed live outcomes without broadcast and unverified post-broadcast release', async () => {
    const attempts = new PostgresTransactionAttemptStore(pool);
    const req = 'r2-sql-' + randomUUID();
    const a = await attempts.prepareAttempt({ proposalId: randomUUID(), tradeRequestId: req,
      providerName:'live', tradingMode:'live', walletPubkey:'fixture-wallet', idempotencyKey:req, now:Date.now() });
    await attempts.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash:'ab'.repeat(32) }, Date.now());
    await attempts.recordProgression(a.id, 'SIGNED', { signature:req, recentBlockhash:'fixture-hash' }, Date.now());
    await expect(attempts.bindExecution(a.id,{ executionId:randomUUID(), signature:req, outcomeStatus:'FAILED' },Date.now())).rejects.toThrow(TransactionAttemptRefusalError);
    await expect(pool.query("UPDATE transaction_attempts SET phase='FAILED', outcome_status='FAILED' WHERE id=$1",[a.id])).rejects.toMatchObject({code:'P0001'});
    expect((await attempts.getById(a.id))?.phase).toBe('SIGNED');
    expect((await attempts.claimBroadcast(a.id,req,Date.now())).granted).toBe(true);
    await expect(pool.query(`UPDATE transaction_attempts SET phase='RELEASED', release_proof='claimed',release_reason='claimed',
      release_evidence_source='unverified',release_observed_at=NOW(),release_chain_evidence=$2 WHERE id=$1`,[a.id,JSON.stringify({method:'invented',signatures:[req]})])).rejects.toMatchObject({code:'P0001'});
    expect((await attempts.getById(a.id))?.phase).toBe('BROADCAST_STARTED');
  });

  describe('the direct-SQL attack matrix', () => {
    const seedAttempt = async (tradeRequestId: string): Promise<string> => {
      const id = randomUUID();
      // A PREPARED row carries no evidence (the lifecycle trigger refuses a
      // signature/hash/outcome on INSERT); evidence is set via UPDATE.
      await pool.query(
        `INSERT INTO transaction_attempts
           (id, proposal_id, trade_request_id, attempt_number, provider_name, trading_mode,
            wallet_pubkey, idempotency_key, phase, created_at, updated_at)
         VALUES ($1, $2, $3, 1, 'live', 'paper', 'W', 'exec:' || $3, 'PREPARED', NOW(), NOW())`,
        [id, randomUUID(), tradeRequestId],
      );
      return id;
    };
    const giveSignature = async (id: string, signature: string) => {
      await pool.query(
        `UPDATE transaction_attempts SET signature = $2, phase = 'SIGNATURE_RETURNED', updated_at = NOW() WHERE id = $1`,
        [id, signature],
      );
    };
    const rowOf = async (id: string) =>
      (await pool.query(`SELECT * FROM transaction_attempts WHERE id = $1`, [id])).rows[0];

    it('refuses a forged terminal INSERT — an attempt is born PREPARED only', async () => {
      await expect(
        pool.query(
          `INSERT INTO transaction_attempts
             (proposal_id, trade_request_id, attempt_number, provider_name, trading_mode,
              idempotency_key, signature, execution_id, outcome_status, phase)
           VALUES ($1, 'sig:forge', 1, 'live', 'paper', 'exec:sig:forge',
                   'sig-forge', '00000000-0000-0000-0000-000000000001', 'CONFIRMED', 'CONFIRMED')`,
          [randomUUID()],
        ),
      ).rejects.toMatchObject({ code: 'P0001' });
      expect((await pool.query(`SELECT 1 FROM transaction_attempts WHERE trade_request_id = 'sig:forge'`)).rowCount).toBe(0);
    });

    it('refuses a PREPARED INSERT carrying evidence (signature/hash/outcome)', async () => {
      await expect(
        pool.query(
          `INSERT INTO transaction_attempts
             (proposal_id, trade_request_id, attempt_number, provider_name, trading_mode,
              idempotency_key, signature, phase)
           VALUES ($1, 'sig:forge2', 1, 'live', 'paper', 'exec:sig:forge2', 'sig-x', 'PREPARED')`,
          [randomUUID()],
        ),
      ).rejects.toMatchObject({ code: 'P0001' });
    });

    it('refuses the identity rewrite of a live attempt', async () => {
      const id = await seedAttempt('sig:ident');
      await expect(
        pool.query(`UPDATE transaction_attempts SET trade_request_id = 'sig:stolen' WHERE id = $1`, [id]),
      ).rejects.toMatchObject({ code: 'P0001' });
      expect((await rowOf(id)).trade_request_id).toBe('sig:ident');
    });

    it('refuses a backwards phase (the lifecycle never regresses)', async () => {
      const id = await seedAttempt('sig:back');
      // Setup walks the legal progression first (a PREPARED→BROADCAST_STARTED
      // jump is itself refused — see the jump test below).
      await pool.query(`UPDATE transaction_attempts SET message_hash = '${'ab'.repeat(32)}', phase = 'MESSAGE_BUILT', updated_at = NOW() WHERE id = $1`, [id]);
      // MB-00C-R1 (C-04): the direct-SQL walk binds the durable local
      // signature evidence — a BROADCAST_STARTED grant requires it.
      await pool.query(`UPDATE transaction_attempts SET signature = 'sig-back', recent_blockhash = '11111111111111111111111111111111', phase = 'SIGNED', updated_at = NOW() WHERE id = $1`, [id]);
      await pool.query(`UPDATE transaction_attempts SET phase = 'BROADCAST_STARTED', updated_at = NOW() WHERE id = $1`, [id]);
      await expect(
        pool.query(`UPDATE transaction_attempts SET phase = 'PREPARED' WHERE id = $1`, [id]),
      ).rejects.toMatchObject({ code: 'P0001' });
      expect((await rowOf(id)).phase).toBe('BROADCAST_STARTED');
    });

    it('refuses the BROADCAST_STARTED jump without the build/sign progression', async () => {
      const id = await seedAttempt('sig:jump');
      await expect(
        pool.query(`UPDATE transaction_attempts SET phase = 'BROADCAST_STARTED', updated_at = NOW() WHERE id = $1`, [id]),
      ).rejects.toMatchObject({ code: 'P0001' });
      expect((await rowOf(id)).phase).toBe('PREPARED');
    });

    it('refuses the signature overwrite (set-once — two identities cannot claim one attempt)', async () => {
      const id = await seedAttempt('sig:overwrite');
      await giveSignature(id, 'sig-first');
      await expect(
        pool.query(`UPDATE transaction_attempts SET signature = 'sig-second' WHERE id = $1`, [id]),
      ).rejects.toMatchObject({ code: 'P0001' });
      expect((await rowOf(id)).signature).toBe('sig-first');
    });

    it('refuses the execution re-binding (set-once)', async () => {
      const id = await seedAttempt('sig:rebind');
      await giveSignature(id, 'sig-rb');
      await pool.query(
        `UPDATE transaction_attempts SET execution_id = '11111111-1111-1111-1111-111111111111',
           outcome_status = 'CONFIRMED', phase = 'CONFIRMED', updated_at = NOW() WHERE id = $1`,
        [id],
      );
      await expect(
        pool.query(`UPDATE transaction_attempts SET execution_id = '22222222-2222-2222-2222-222222222222' WHERE id = $1`, [id]),
      ).rejects.toMatchObject({ code: 'P0001' });
    });

    it('refuses CONFIRMED without a signature and without the bound execution', async () => {
      const id = await seedAttempt('sig:nosig');
      await expect(
        pool.query(
          `UPDATE transaction_attempts SET outcome_status = 'CONFIRMED', phase = 'CONFIRMED', updated_at = NOW() WHERE id = $1`,
          [id],
        ),
      ).rejects.toMatchObject({ code: 'P0001' });
      expect((await rowOf(id)).phase).toBe('PREPARED');
    });

    it('refuses RELEASE without the documented proof and QUARANTINE without a reason', async () => {
      const id = await seedAttempt('sig:release');
      await expect(
        pool.query(`UPDATE transaction_attempts SET phase = 'RELEASED', updated_at = NOW() WHERE id = $1`, [id]),
      ).rejects.toMatchObject({ code: 'P0001' });
      await expect(
        pool.query(`UPDATE transaction_attempts SET phase = 'QUARANTINED', updated_at = NOW() WHERE id = $1`, [id]),
      ).rejects.toMatchObject({ code: 'P0001' });
      expect((await rowOf(id)).phase).toBe('PREPARED');
    });

    it('freezes terminal rows against ANY update and refuses DELETE', async () => {
      const id = await seedAttempt('sig:frozen');
      await giveSignature(id, 'sig-frozen');
      await pool.query(
        `UPDATE transaction_attempts SET execution_id = '11111111-1111-1111-1111-111111111111',
           outcome_status = 'FAILED', phase = 'FAILED', updated_at = NOW() WHERE id = $1`,
        [id],
      );
      await expect(
        pool.query(`UPDATE transaction_attempts SET outcome_error = 'x' WHERE id = $1`, [id]),
      ).rejects.toMatchObject({ code: 'P0001' });
      await expect(
        pool.query(`DELETE FROM transaction_attempts WHERE id = $1`, [id]),
      ).rejects.toMatchObject({ code: 'P0001' });
      expect((await rowOf(id)).phase).toBe('FAILED');
    });

    it('refuses a SECOND LIVE attempt for one trade request (unique index, 23505) and duplicate signatures / attempt numbers', async () => {
      await seedAttempt('sig:dup');
      // Second live attempt (attempt_number 2 — the unique pair is free, the
      // LIVE-phase partial index is what refuses).
      await expect(
        pool.query(
          `INSERT INTO transaction_attempts
             (proposal_id, trade_request_id, attempt_number, provider_name, trading_mode,
              idempotency_key, phase)
           VALUES ($1, 'sig:dup', 2, 'live', 'paper', 'exec:sig:dup', 'PREPARED')`,
          [randomUUID()],
        ),
      ).rejects.toMatchObject({ code: '23505' });
      // Duplicate signature across TWO rows (a signature can only be set via
      // UPDATE — the trigger forbids it on PREPARED INSERTs), refused by the
      // signature partial unique index.
      const b = await seedAttempt('sig:dup2');
      await giveSignature(b, 'sig-shared');
      const c = await seedAttempt('sig:dup3');
      await expect(
        pool.query(
          `UPDATE transaction_attempts SET signature = 'sig-shared', phase = 'SIGNATURE_RETURNED', updated_at = NOW() WHERE id = $1`,
          [c],
        ),
      ).rejects.toMatchObject({ code: '23505' });
      // Same (trade_request_id, attempt_number).
      await expect(
        pool.query(
          `INSERT INTO transaction_attempts
             (proposal_id, trade_request_id, attempt_number, provider_name, trading_mode,
              idempotency_key, phase)
           VALUES ($1, 'sig:dup', 1, 'live', 'paper', 'exec:sig:dup-b', 'PREPARED')`,
          [randomUUID()],
        ),
      ).rejects.toMatchObject({ code: '23505' });
    });
  });

  describe('store behavior, fault rollback and concurrency', () => {
    it('drives the full progression, binding, advance, release and quarantine through the durable store', async () => {
      const store = new PostgresTransactionAttemptStore(pool);
      const a = await store.prepareAttempt({
        proposalId: randomUUID(),
        tradeRequestId: 'sig:store-full',
        providerName: 'live',
        tradingMode: 'paper',
        walletPubkey: 'W-full',
        idempotencyKey: 'exec:sig:store-full',
        now: Date.now(),
      });
      let cur = await store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }, Date.now());
      // MB-00C-R1 (C-04): SIGNED binds the durable LOCAL signature evidence.
      cur = await store.recordProgression(a.id, 'SIGNED', { signature: 'sig-store-full', recentBlockhash: '11111111111111111111111111111111' }, Date.now());
      cur = await store.recordProgression(a.id, 'BROADCAST_STARTED', undefined, Date.now());
      cur = await store.recordProgression(a.id, 'SIGNATURE_RETURNED', { signature: 'sig-store-full' }, Date.now());
      expect(cur.phase).toBe('SIGNATURE_RETURNED');
      // Duplicate callback — idempotent no-op.
      const again = await store.recordProgression(a.id, 'SIGNATURE_RETURNED', { signature: 'sig-store-full' }, Date.now());
      expect(again.signature).toBe('sig-store-full');
      await store.bindExecution(a.id, { executionId: '11111111-1111-1111-1111-111111111111', signature: 'sig-store-full', outcomeStatus: 'SUBMITTED' }, Date.now());
      const bound = await store.getById(a.id);
      expect(bound?.phase).toBe('AMBIGUOUS');
      const base = await store.countUnresolvedAttempts();
      await store.advanceToExecutionOutcome(a.id, { outcomeStatus: 'CONFIRMED' }, Date.now());
      expect((await store.getById(a.id))?.phase).toBe('CONFIRMED');
      expect(await store.countUnresolvedAttempts()).toBe(base - 1);
    });

    it.each(['before-write', 'after-write', 'commit'] as const)(
      'fault injection at %s rolls the mutation back — the row is unchanged',
      async (stage) => {
        const store = new PostgresTransactionAttemptStore(pool, { faultAt: stage });
        const plain = new PostgresTransactionAttemptStore(pool);
        const a = await plain.prepareAttempt({
          proposalId: randomUUID(),
          tradeRequestId: `sig:fault-${stage}`,
          providerName: 'live',
          tradingMode: 'paper',
          idempotencyKey: `exec:sig:fault-${stage}`,
          now: Date.now(),
        });
        await expect(
          store.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: 'cd'.repeat(32) }, Date.now()),
        ).rejects.toThrow(`FAULT_INJECTED:${stage}`);
        const row = (await pool.query(`SELECT * FROM transaction_attempts WHERE id = $1`, [a.id])).rows[0];
        expect(row.phase).toBe('PREPARED');
        expect(row.message_hash).toBeNull();
        expect(row.updated_at.getTime()).toBe(row.created_at.getTime());
      },
    );

    it('two workers prepareAttempt for one trade request: exactly one attempt wins (row lock + live unique)', async () => {
      const a = new PostgresTransactionAttemptStore(pool);
      const b = new PostgresTransactionAttemptStore(pool);
      const input = {
        proposalId: randomUUID(),
        tradeRequestId: 'sig:race-prepare',
        providerName: 'live',
        tradingMode: 'paper',
        idempotencyKey: 'exec:sig:race-prepare',
        now: Date.now(),
      };
      const [first, second] = await Promise.allSettled([a.prepareAttempt(input), b.prepareAttempt(input)]);
      const fulfilled = [first, second].filter((r) => r.status === 'fulfilled');
      expect(fulfilled.length).toBe(1);
      const rows = (await pool.query(`SELECT * FROM transaction_attempts WHERE trade_request_id = 'sig:race-prepare'`)).rows;
      expect(rows.length).toBe(1);
      expect(rows[0].attempt_number).toBe(1);
    });

    it('two workers bindExecution concurrently: exactly one convergence wins, the loser no-ops or refuses', async () => {
      const store = new PostgresTransactionAttemptStore(pool);
      const a = await store.prepareAttempt({
        proposalId: randomUUID(),
        tradeRequestId: 'sig:race-bind',
        providerName: 'live',
        tradingMode: 'paper',
        idempotencyKey: 'exec:sig:race-bind',
        now: Date.now(),
      });
      await store.recordProgression(a.id, 'SIGNATURE_RETURNED', { signature: 'sig-race-bind' }, Date.now());
      const results = await Promise.allSettled([
        store.bindExecution(a.id, { executionId: '11111111-1111-1111-1111-111111111111', signature: 'sig-race-bind', outcomeStatus: 'CONFIRMED' }, Date.now()),
        store.bindExecution(a.id, { executionId: '11111111-1111-1111-1111-111111111111', signature: 'sig-race-bind', outcomeStatus: 'CONFIRMED' }, Date.now()),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      expect(fulfilled.length).toBeGreaterThanOrEqual(1);
      const row = (await pool.query(`SELECT * FROM transaction_attempts WHERE id = $1`, [a.id])).rows[0];
      expect(row.phase).toBe('CONFIRMED');
      expect(row.execution_id).toBe('11111111-1111-1111-1111-111111111111');
      expect(row.resolved_at).toBeTruthy();
    });
  });

  describe('the full durable recovery chain (attempt → reconciler → canonical booking)', () => {
    // A clean attempt ledger: the attack-matrix rows above stay live by
    // design (they are unresolved obligations); these tests need exact counts.
    beforeEach(async () => {
      await pool.query('TRUNCATE transaction_attempts');
    });

    it('recovery creates the execution FROM the attempt identity and the canonical bookkeeper books it', async () => {
      const tokens = new Pool({ connectionString: pool.options.connectionString });
      await pool.query(`INSERT INTO tokens (mint) VALUES ('MB00C-MINT') ON CONFLICT DO NOTHING`);
      void tokens;
      const attempts = new PostgresTransactionAttemptStore(pool);
      const executions = new PostgresExecutionStore(pool);
      const proposals = new PostgresProposalStore(pool);
      const positions = new PostgresPositionLedger(pool);
      const pnl = new PostgresPnlStore(pool);
      const proposal = mkProposal(randomUUID(), 'sig:recovered');
      await proposals.save(proposal);
      const a = await attempts.prepareAttempt({
        proposalId: proposal.id,
        tradeRequestId: 'sig:recovered',
        providerName: 'live',
        tradingMode: 'paper',
        idempotencyKey: 'exec:sig:recovered',
        now: Date.UTC(2026, 11, 20, 11, 59, 0),
      });
      await attempts.recordProgression(a.id, 'MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }, Date.now());
      // MB-00C-R1 (C-04): the durable local signature is bound BEFORE the broadcast grant.
      await attempts.recordProgression(a.id, 'SIGNED', { signature: 'sig-pg-recovered', recentBlockhash: '11111111111111111111111111111111' }, Date.now());
      await attempts.recordProgression(a.id, 'BROADCAST_STARTED', undefined, Date.now());
      await attempts.recordProgression(a.id, 'SIGNATURE_RETURNED', { signature: 'sig-pg-recovered' }, Date.now());

      const runner = new ReconciliationRunner(
        executions, proposals, stubReconciler(CONFIRMED_EXACT),
        new PostgresFillBookkeeper(pool),
        { bookingAuthorized: true, attempts },
      );
      const rr = await runner.runOnce(50);
      expect(rr.attemptsExecutionsCreated).toBe(1);
      expect(rr.attemptsBound).toBeGreaterThanOrEqual(1);
      expect(rr.resolved).toBe(1);
      expect(rr.booked).toBe(1);

      const exec: StoredExecution | null = await executions.getBySignature('sig-pg-recovered');
      expect(exec?.status).toBe('CONFIRMED');
      expect(exec?.bookedAt).toBeTruthy();
      expect(exec?.executedAt).toBe(Date.UTC(2026, 11, 20, 11, 59, 0));
      expect(exec?.bookingState).toBe('BOOKED');
      const attempt = await attempts.getById(a.id);
      expect(attempt?.phase).toBe('CONFIRMED');
      expect(attempt?.executionId).toBe(exec?.id);
      expect(await attempts.countUnresolvedAttempts()).toBe(0);
      const position = await positions.getExact('MB00C-MINT');
      expect(position?.quantityRaw).toBe('100000000');
      expect(position?.costBasisState).toBe('EXACT');
      void pnl;
    });

    it('R2 binds the durable local signature to the already-bound execution ID, rejecting SQL grafts', async () => {
      const attempts = new PostgresTransactionAttemptStore(pool);
      const executions = new PostgresExecutionStore(pool);
      const proposals = new PostgresProposalStore(pool);
      const req='r2-bound-' + randomUUID();
      const proposal=mkProposal(randomUUID(),req);
      await proposals.save(proposal);
      const a=await attempts.prepareAttempt({proposalId:proposal.id,tradeRequestId:req,providerName:'fixture',tradingMode:'paper',idempotencyKey:req,now:Date.now()});
      await attempts.recordProgression(a.id,'MESSAGE_BUILT',{messageHash:'ab'.repeat(32)},Date.now());
      await attempts.recordProgression(a.id,'SIGNED',{signature:req,recentBlockhash:'fixture-hash'},Date.now());
      expect((await attempts.claimBroadcast(a.id,req,Date.now())).granted).toBe(true);
      const original: StoredExecution={id:randomUUID(),proposalId:proposal.id,tradeRequestId:req,txSignature:null,status:'UNKNOWN',executedAt:Date.now()};
      await executions.save(original);
      await attempts.bindExecution(a.id,{executionId:original.id,signature:null,outcomeStatus:'UNKNOWN'},Date.now());
      await expect(pool.query('UPDATE executions SET tx_signature=$2 WHERE id=$1',[original.id,'r2-wrong'])).rejects.toMatchObject({code:'23514'});
      expect(await executions.recoverBoundSignature({attemptId:randomUUID(),executionId:original.id,proposalId:proposal.id,tradeRequestId:req,signature:req})).toBe(false);
      expect((await executions.getById(original.id))?.txSignature).toBeNull();
      const runner=new ReconciliationRunner(executions,proposals,stubReconciler(CONFIRMED_EXACT),
        new PostgresFillBookkeeper(pool),{bookingAuthorized:true,attempts});
      const result=await runner.runOnce(50);
      expect(result.attemptsExecutionsCreated).toBe(0);
      expect((await executions.getBySignature(req))?.id).toBe(original.id);
      expect((await executions.getById(original.id))?.bookingState).toBe('BOOKED');
      expect((await attempts.getById(a.id))?.phase).toBe('CONFIRMED');
      expect((await attempts.getById(a.id))?.executionId).toBe(original.id);
    });

    it('R2 PostgreSQL bounded fee cursor reaches newer obligations and reports failed writes accurately', async () => {
      const executions=new PostgresExecutionStore(pool);
      const proposals=new PostgresProposalStore(pool);
      const expenses=new PostgresFailedTxExpenseStore(pool);
      const older='r2-pg-old-'+randomUUID();
      const newer='r2-pg-new-'+randomUUID();
      const now=Date.now();
      for (const [i,sig] of [older,newer].entries()) {
        const p=mkProposal(randomUUID(),sig);
        await proposals.save(p);
        await executions.save({id:randomUUID(),proposalId:p.id,tradeRequestId:sig,txSignature:sig,status:'FAILED',executedAt:now+i});
      }
      const runner=new ReconciliationRunner(executions,proposals,stubReconciler({status:'FAILED',failedFeeLamports:'5000'}),
        new PostgresFillBookkeeper(pool),{failedTxExpenses:expenses});
      expect((await runner.runOnce(1)).failedExpenseRecorded).toBe(1);
      expect(await expenses.hasFailedTxExpense(older)).toBe(true);
      const spy=jest.spyOn(expenses,'recordFailedTxExpense').mockRejectedValueOnce(new Error('fixture failure'));
      const second=await runner.runOnce(1);
      expect(second.failedExpenseRecorded).toBe(0);
      expect(second.failedExpenseUnresolved).toBe(1);
      spy.mockRestore();
      await runner.runOnce(1);
      await runner.runOnce(1);
      expect(await expenses.hasFailedTxExpense(newer)).toBe(true);
    });

    it('the durable unresolved count feeds the fail-closed risk gate', async () => {
      const attempts = new PostgresTransactionAttemptStore(pool);
      await attempts.prepareAttempt({
        proposalId: randomUUID(),
        tradeRequestId: 'sig:gate-count',
        providerName: 'live',
        tradingMode: 'paper',
        idempotencyKey: 'exec:sig:gate-count',
        now: Date.now(),
      });
      expect(await attempts.countUnresolvedAttempts()).toBe(0); // PREPARED — diagnostics only
      const a = await attempts.getByRequestId('sig:gate-count');
      await attempts.recordProgression(a!.id, 'MESSAGE_BUILT', { messageHash: 'ab'.repeat(32) }, Date.now());
      // MB-00C-R1 (C-04): the broadcast grant requires the durable local
      // signature evidence — bound at SIGNED before the claim.
      await attempts.recordProgression(a!.id, 'SIGNED', { signature: 'sig-gate-count', recentBlockhash: '11111111111111111111111111111111' }, Date.now());
      await attempts.recordProgression(a!.id, 'BROADCAST_STARTED', undefined, Date.now());
      expect(await attempts.countUnresolvedAttempts()).toBe(1);
      // MB-00C-R1 (C-03): the manual release carries STRUCTURED evidence —
      // a may-have-landed phase requires the authoritative non-landing
      // chain evidence (the queried signatures); arbitrary text is refused.
      await expect(attempts.releaseAttempt(a!.id, 'BLOCKHASH_EXPIRED_MULTI_QUERY_PROOF:manual-v1' as unknown as Parameters<PostgresTransactionAttemptStore['releaseAttempt']>[1], Date.now()))
        .rejects.toThrow(TransactionAttemptRefusalError);
      expect(await attempts.countUnresolvedAttempts()).toBe(1);
      await expect(attempts.releaseAttempt(a!.id, {
        reason: 'AUTHORITATIVE_NON_LANDING',
        evidenceSource: 'RPC_MULTI_QUERY',
        observedAtMs: Date.now(),
        chainEvidence: {
          method: 'getTransaction+getSignatureStatuses+getSignaturesForAddress',
          signatures: ['sig-gate-count'],
        },
      }, Date.now())).rejects.toThrow(TransactionAttemptRefusalError);
      expect(await attempts.countUnresolvedAttempts()).toBe(1);
      const retained = await attempts.getById(a!.id);
      expect(retained?.phase).toBe('BROADCAST_STARTED');
      expect(retained?.releaseChainEvidence).toBeNull();
    });
  });
});

describeIf('MB-00C attempt identity (real PostgreSQL) — upgrade from merged MB-00B + replay inertness', () => {
  let pool: Pool;

  beforeAll(async () => {
    try {
      const scratch = await createScratchDatabase('upgrade');
      pool = scratch.pool;
      // The merged MB-00B state: 001→024, seeded with a small historical
      // financial snapshot through the real stores.
      await applyMigrations(pool, THROUGH_024);
      await pool.query(`INSERT INTO tokens (mint) VALUES ('MB00C-MINT') ON CONFLICT DO NOTHING`);
      const proposals = new PostgresProposalStore(pool);
      const proposal = mkProposal(randomUUID(), 'sig:historical');
      await proposals.save(proposal);
      await pool.query(
        `INSERT INTO executions (id, proposal_id, trade_request_id, tx_signature, status, executed_at)
         VALUES ($1, $2, $3, 'sig-historical', 'CONFIRMED', to_timestamp($4/1000.0))`,
        [randomUUID(), proposal.id, 'sig:historical', Date.UTC(2026, 12, 19, 20, 1, 40)],
      );
    } catch (err) {
      annotateSetup('mb00c-upgrade', err);
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  it('the forward-only 025 adds the boundary WITHOUT touching any historical row', async () => {
    const before = (await pool.query(`SELECT * FROM executions ORDER BY id`)).rows;
    const beforeProposals = (await pool.query(`SELECT * FROM trade_proposals ORDER BY id`)).rows;
    await applyMigrations(pool, ['025_mb00c_broadcast_attempt_identity.sql']);
    const after = (await pool.query(`SELECT * FROM executions ORDER BY id`)).rows;
    const afterProposals = (await pool.query(`SELECT * FROM trade_proposals ORDER BY id`)).rows;
    expect(after).toEqual(before);
    expect(afterProposals).toEqual(beforeProposals);
    expect((await pool.query(`SELECT COUNT(*)::int AS n FROM transaction_attempts`)).rows[0].n).toBe(0);
    const markers = await MARKERS(pool);
    expect(markers.length).toBe(9);
    expect(markers.every((m) => m.n === 1)).toBe(true);
  });

  it('R3 upgrade preserves the original signature-less live record and refuses a false terminal outcome', async () => {
    const id=randomUUID(), request='r3-historical-'+randomUUID();
    await pool.query(`INSERT INTO transaction_attempts(id,proposal_id,trade_request_id,attempt_number,provider_name,trading_mode,wallet_pubkey,idempotency_key,phase)
      VALUES ($1,$2,$3,1,'fixture','live','fixture-wallet',$3,'PREPARED')`,[id,randomUUID(),request]);
    await pool.query("UPDATE transaction_attempts SET phase='MESSAGE_BUILT' WHERE id=$1",[id]);
    await pool.query("UPDATE transaction_attempts SET phase='BROADCAST_STARTED' WHERE id=$1",[id]);
    const before=(await pool.query('SELECT * FROM transaction_attempts WHERE id=$1',[id])).rows[0];
    await applyMigrations(pool,ALL_FILES.filter(f=>parseInt(f.slice(0,3),10)>=26));
    await expect(pool.query("UPDATE transaction_attempts SET phase='FAILED',outcome_status='FAILED' WHERE id=$1",[id])).rejects.toMatchObject({code:'P0001'});
    await expect(pool.query("UPDATE transaction_attempts SET signature='fictional-graft',phase='SIGNATURE_RETURNED' WHERE id=$1",[id])).rejects.toMatchObject({code:'P0001'});
    const attempts=new PostgresTransactionAttemptStore(pool);
    await expect(attempts.advanceToExecutionOutcome(id,{outcomeStatus:'FAILED'},Date.now())).rejects.toThrow(TransactionAttemptRefusalError);
    expect((await pool.query('SELECT * FROM transaction_attempts WHERE id=$1',[id])).rows[0]).toEqual({...before,recent_blockhash:null,release_reason:null,release_evidence_source:null,release_observed_at:null,release_chain_evidence:null});
    expect(await attempts.countUnresolvedAttempts()).toBe(1);
  });

  it('FULL migration replay ×2 is byte-inert (historical rows + markers + boundary objects unchanged)', async () => {
    const snapshot = async () => ({
      executions: (await pool.query(`SELECT * FROM executions ORDER BY id`)).rows,
      proposals: (await pool.query(`SELECT * FROM trade_proposals ORDER BY id`)).rows,
      markers: await MARKERS(pool),
      triggers: (await pool.query(
        `SELECT tgname FROM pg_trigger WHERE tgrelid = 'transaction_attempts'::regclass AND NOT tgisinternal ORDER BY tgname`,
      )).rows,
    });
    const before = await snapshot();
    await applyMigrations(pool, ALL_FILES);
    await applyMigrations(pool, ALL_FILES);
    const after = await snapshot();
    expect(after).toEqual(before);
    // The boundary objects still enforce after the replays.
    await expect(
      pool.query(
        `INSERT INTO transaction_attempts
           (proposal_id, trade_request_id, attempt_number, provider_name, trading_mode,
            idempotency_key, signature, execution_id, outcome_status, phase)
         VALUES ($1, 'sig:replay-attack', 1, 'live', 'paper', 'exec:x', 'sig-ra', '11111111-1111-1111-1111-111111111111', 'CONFIRMED', 'CONFIRMED')`,
        [randomUUID()],
      ),
    ).rejects.toMatchObject({ code: 'P0001' });
  });
});

// These fixtures persist terminal executions by design. Isolate them from
// the earlier shared recovery/fee fixture so accounting counts stay exact.
describeIf('R3 terminal authority (isolated PostgreSQL fixtures)', () => {
  it.each(['FAILED','CONFIRMED'] as const)('R3 live terminal %s requires persisted matching execution and actual status', async status => {
    const {pool}=await createScratchDatabase('r3_terminal');
    try {
      await applyMigrations(pool, ALL_FILES);
      const attempts=new PostgresTransactionAttemptStore(pool);
      const executions=new PostgresExecutionStore(pool);
      const proposals=new PostgresProposalStore(pool);
      await pool.query("INSERT INTO tokens (mint) VALUES ('MB00C-MINT') ON CONFLICT DO NOTHING");
      const req='r3-terminal-'+randomUUID(), proposal=mkProposal(randomUUID(),req);
      await proposals.save(proposal);
      const a=await attempts.prepareAttempt({proposalId:proposal.id,tradeRequestId:req,providerName:'fixture',tradingMode:'live',walletPubkey:'fixture-wallet',idempotencyKey:req,now:Date.now()});
      await attempts.recordProgression(a.id,'MESSAGE_BUILT',{messageHash:'ab'.repeat(32)},Date.now());
      await attempts.recordProgression(a.id,'SIGNED',{signature:req,recentBlockhash:'fixture-hash'},Date.now());
      await attempts.claimBroadcast(a.id,req,Date.now());
      const forge=(executionId:string|null)=>pool.query('UPDATE transaction_attempts SET phase=$2,outcome_status=$2,execution_id=$3 WHERE id=$1',[a.id,status,executionId]);
      const before=await attempts.getById(a.id);
      await expect(forge(null)).rejects.toMatchObject({code:'P0001'});
      await expect(forge(randomUUID())).rejects.toMatchObject({code:'P0001'});
      const wrongProposal=mkProposal(randomUUID(),req+'-wrong');
      await proposals.save(wrongProposal);
      const wrongId=randomUUID();
      await executions.save({id:wrongId,proposalId:wrongProposal.id,tradeRequestId:wrongProposal.tradeRequestId,txSignature:req+'-wrong',status,executedAt:Date.now()});
      await expect(forge(wrongId)).rejects.toMatchObject({code:'P0001'});
      expect(await attempts.getById(a.id)).toEqual(before);
      const rightId=randomUUID();
      await executions.save({id:rightId,proposalId:proposal.id,tradeRequestId:req,txSignature:req,status:'UNKNOWN',executedAt:Date.now()});
      await attempts.bindExecution(a.id,{executionId:rightId,signature:req,outcomeStatus:'UNKNOWN'},Date.now());
      await expect(forge(rightId)).rejects.toMatchObject({code:'P0001'});
      await expect(attempts.advanceToExecutionOutcome(a.id,{outcomeStatus:status},Date.now())).rejects.toThrow(TransactionAttemptRefusalError);
      expect((await attempts.getById(a.id))?.phase).toBe('AMBIGUOUS');
      await executions.updateStatus(rightId,status);
      const resolved=await attempts.advanceToExecutionOutcome(a.id,{outcomeStatus:status},Date.now());
      expect(resolved.phase).toBe(status);
      expect(resolved.executionId).toBe(rightId);
      expect(await attempts.advanceToExecutionOutcome(a.id,{outcomeStatus:status},Date.now())).toEqual(resolved);
    } finally {
      await pool.end();
    }
  });
});
