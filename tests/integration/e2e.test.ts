/**
 * Integration test against REAL Postgres + Redis.
 * Requires:
 *   docker compose -f docker/docker-compose.yml up -d postgres redis
 *   npm run db:create:test
 * Run with:
 *   npm run test:integration
 *
 * Without INTEGRATION=1, this file skips so `npm test` stays fast and hermetic.
 */
import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';

const RUN = process.env.INTEGRATION === '1';
const describeIf = RUN ? describe : describe.skip;

/**
 * CI hardening: some runners resolve `localhost` to ::1 (IPv6) while Docker
 * service port mappings are published on IPv4 only — ECONNREFUSED on every
 * connection. Normalize the loopback host to explicit IPv4 (no-op where
 * localhost already resolved to 127.0.0.1).
 */
const toIpv4Loopback = (url: string): string =>
  url.replace(/(\/\/|@)localhost(?=:|\/|$)/g, '$1127.0.0.1');

const TEST_DB_URL = toIpv4Loopback(
  process.env.TEST_DATABASE_URL
  ?? 'postgresql://user:pass@localhost:5432/meme_bot_test',
);
const TEST_REDIS_URL = toIpv4Loopback(
  process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1',
);

// Point config at the test DB/Redis BEFORE any src module loads.
process.env.DATABASE_URL = TEST_DB_URL;
process.env.REDIS_URL = TEST_REDIS_URL;
process.env.TRADING_MODE = 'paper';
process.env.SECURITY_PROVIDER = 'mock';
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.TELEGRAM_AUTHORIZED_USER_IDS = '';

describeIf('E2E: pipeline + restart durability', () => {
  let pool: Pool;

  beforeAll(async () => {
    try {
      pool = new Pool({ connectionString: TEST_DB_URL });
      // Apply migrations.
      const dir = path.join(process.cwd(), 'db', 'migrations');
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
      for (const f of files) {
        await pool.query(fs.readFileSync(path.join(dir, f), 'utf8'));
      }
      // Clean slate — order matters (FKs).
      await pool.query('TRUNCATE failed_transaction_expenses, position_fills, positions, executions, trade_proposals, signals, tokens RESTART IDENTITY CASCADE');
      // portfolio_state is legacy (P0-4 moved live position state to `positions`).
      // Reset it anyway so any leftover consumers see a clean slate.
      await pool.query('UPDATE portfolio_state SET open_positions = 0');
      await pool.query('DELETE FROM daily_pnl');
      // Phase 2: clear the debate verdicts + claim tables (migrations 012/013).
      await pool.query('DELETE FROM debate_verdicts');
      await pool.query('DELETE FROM debate_claims');
      // Phase 1: clear the proposal rejections audit table (migration 011).
      await pool.query('DELETE FROM proposal_rejections');
    } catch (err) {
      // Surface the REAL setup failure as a CI annotation (visible on the
      // checks page) — the raw jest log is often truncated in the UI.
      const e = err as { code?: string; message?: string };
      // eslint-disable-next-line no-console
      console.error(`::error::E2E_SETUP_FAILED code=${e.code ?? 'N/A'} :: ${e.message ?? String(err)}`);
      throw err;
    }
  });

  afterAll(async () => {
    // Close the app's Postgres pool so Jest can exit cleanly.
    try {
      const { closePool } = await import('../../src/infra/db');
      await closePool();
    } catch { /* ignore */ }
    await pool.end();
  });

  it('runs a full paper tick and persists every stage', async () => {
    // Fresh process imports so config picks up env we set above.
    jest.resetModules();
    const { buildProductionApp } = await import('../../src/app/productionBootstrap');
    const { SignalLoop } = await import('../../src/app/signalLoop');
    const { FixtureFeed } = await import('../../src/data/feed');
    const { MomentumStrategy, defaultMomentumConfig } = await import('../../src/strategy/momentum');
    const { closeRedis } = await import('../../src/infra/redis');
    const { closePool } = await import('../../src/infra/db');

    const tokenMint = `TEST_MINT_${randomUUID()}`;
    const snapshots = [{
      tokenMint,
      fetchedAt: Date.now(),
      priceUsd: 0.001,
      liquidityUsd: 250_000,
      volume24hUsd: 1_200_000,
      holderCount: 3_200,
      top10HolderPercent: 22,
      smartWalletNetFlowUsd: 8_500,
      priceChange5mPercent: 6.4,
      priceChange1hPercent: 14.1,
    }];

    const app = buildProductionApp();
    const loop = new SignalLoop(
      {
        feed: new FixtureFeed(snapshots),
        strategy: new MomentumStrategy(defaultMomentumConfig),
        strategyContext: { equitySol: 10, riskPerTradeSol: 0.1, maxPositionSol: 0.1 },
        orchestrator: app.orchestrator,
        executor: app.executor,
      },
      { intervalMs: 60_000 },
    );

    const tick = await loop.runOnce();
    expect(tick.signals).toBe(1);
    expect(tick.approved).toBe(1);
    expect(tick.executed).toBe(1);
    expect(tick.failed).toBe(0);

    // Verify DB state.
    const tokens = await pool.query('SELECT mint FROM tokens WHERE mint = $1', [tokenMint]);
    expect(tokens.rows).toHaveLength(1);

    const signals = await pool.query('SELECT id FROM signals WHERE token_mint = $1', [tokenMint]);
    expect(signals.rows).toHaveLength(1);

    const proposals = await pool.query('SELECT status FROM trade_proposals WHERE token_mint = $1', [tokenMint]);
    expect(proposals.rows).toHaveLength(1);
    expect(proposals.rows[0].status).toBe('EXECUTED');

    const executions = await pool.query('SELECT status, tx_signature FROM executions');
    expect(executions.rows.length).toBeGreaterThanOrEqual(1);
    expect(executions.rows[0].status).toBe('CONFIRMED');
    expect(executions.rows[0].tx_signature).toMatch(/^paper_/);

    const open = await pool.query("SELECT COUNT(*)::int AS c FROM positions WHERE quantity > 0");
    expect(open.rows[0].c).toBeGreaterThanOrEqual(1);

    await closeRedis();
    await closePool();
  });

  it('state survives a simulated process restart', async () => {
    // Kill the pool from the previous test to simulate a restart.
    jest.resetModules();
    const { getPool, closePool } = await import('../../src/infra/db');
    const freshPool = getPool();

    // Assert the data from the previous run is visible through a brand-new pool.
    const count = await freshPool.query('SELECT COUNT(*)::int AS c FROM executions');
    expect(count.rows[0].c).toBeGreaterThanOrEqual(1);

    const props = await freshPool.query("SELECT COUNT(*)::int AS c FROM trade_proposals WHERE status = 'EXECUTED'");
    expect(props.rows[0].c).toBeGreaterThanOrEqual(1);

    const pos = await freshPool.query("SELECT COUNT(*)::int AS c FROM positions WHERE quantity > 0");
    expect(pos.rows[0].c).toBeGreaterThanOrEqual(1);

    await closePool();
  });
});
