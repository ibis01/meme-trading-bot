/**
 * MB-00B-R3 (finding 7) — durable accounting at startup.
 *
 * Live mode refuses startup without DATABASE_URL. Persistent paper mode also
 * requires DATABASE_URL. In-memory accounting may only be enabled with the
 * explicit TEST-ONLY environment flag (MB00B_IN_MEMORY_ACCOUNTING_AUTHORIZED),
 * and the flag is DEAD in TRADING_MODE=live. The conditions are enforced in
 * executable code (buildProductionApp throws before any store is used), not
 * in comments.
 *
 * The scenarios RELOAD the configuration between runs (jest.resetModules +
 * fresh dynamic imports) — the config module is read at import time, so each
 * scenario is a fresh process-shaped import with its own environment.
 *
 * NOTE on SECURITY_PROVIDER in live scenarios: live + mock exits the process
 * by design (an accepted earlier boundary); the live scenarios below use the
 * real provider selection so they reach the durable-database gate itself.
 */

/**
 * A DUMMY base58 key (deterministic bytes — it opens no wallet, holds no
 * funds and is never parsed: the durable-database gate throws before the
 * provider is ever constructed). Its only role is passing the config-level
 * presence check so the LIVE scenarios reach the gate itself.
 */
const DUMMY_LIVE_WALLET_KEY = 'GAdFhyy8n88RPBg4ogkWqGgUwSz7SxukBbvF4S7aXnQ8s2nSTViag8WmaNrk3cBkCEdHH37ESD4YspnofHFM2Eq';

process.env.TRADING_MODE = 'paper';
process.env.SECURITY_PROVIDER = 'mock';
process.env.REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.TELEGRAM_AUTHORIZED_USER_IDS = '';
process.env.SOLANA_RPC_URL = 'https://api.mainnet-beta.solana.com';

jest.mock('../../src/infra/redis', () => {
  // A stand-in Redis client: the bootstrap must not depend on a REAL server
  // for its startup-gate semantics (the kill switch / idempotency wrappers
  // only hold the reference; nothing connects in these scenarios).
  const stub = { on: () => stub, once: () => stub, connect: async () => undefined, quit: async () => undefined, status: 'ready' };
  return {
    getRedis: () => stub,
    closeRedis: async () => undefined,
    __esModule: true,
  };
});
jest.mock('../../src/infra/db', () => {
  // Same for the Postgres pool: the gate decision happens BEFORE any query;
  // the pool object is only constructed and held.
  const stub = { query: async () => ({ rows: [] }), end: async () => undefined, connect: async () => ({ release: () => undefined, query: async () => ({ rows: [] }) }) };
  return {
    getPool: () => stub,
    closePool: async () => undefined,
    __esModule: true,
  };
});

type EnvOverrides = Record<string, string | undefined>;

async function bootstrapWith(env: EnvOverrides): Promise<import('../../src/app/productionBootstrap').ProductionApp> {
  jest.resetModules();
  const saved: EnvOverrides = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await import('../../src/config');
    const productionBootstrap = await import('../../src/app/productionBootstrap');
    return productionBootstrap.buildProductionApp();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('MB-00B-R3 — durable accounting startup gate (productionBootstrap)', () => {
  it('LIVE mode without DATABASE_URL refuses startup — even with the test-only flag set', async () => {
    await expect(
      bootstrapWith({
        TRADING_MODE: 'live',
        SECURITY_PROVIDER: 'rugcheck',
        DATABASE_URL: undefined,
        MB00B_IN_MEMORY_ACCOUNTING_AUTHORIZED: 'true',
        WALLET_PRIVATE_KEY: DUMMY_LIVE_WALLET_KEY,
        TELEGRAM_AUTHORIZED_USER_IDS: '000000000',
      }),
    ).rejects.toThrow(/PRODUCTION_STARTUP_REFUSED_NO_DURABLE_DB/);
  });

  it('persistent PAPER mode without DATABASE_URL refuses startup (no flag)', async () => {
    await expect(
      bootstrapWith({
        TRADING_MODE: 'paper',
        SECURITY_PROVIDER: 'mock',
        DATABASE_URL: undefined,
        MB00B_IN_MEMORY_ACCOUNTING_AUTHORIZED: undefined,
      }),
    ).rejects.toThrow(/PRODUCTION_STARTUP_REFUSED_NO_DURABLE_DB/);
  });

  it('persistent PAPER mode without DATABASE_URL and with a NON-verbatim flag refuses startup (fail closed)', async () => {
    await expect(
      bootstrapWith({
        TRADING_MODE: 'paper',
        SECURITY_PROVIDER: 'mock',
        DATABASE_URL: undefined,
        MB00B_IN_MEMORY_ACCOUNTING_AUTHORIZED: 'TRUE', // not the verbatim 'true'
      }),
    ).rejects.toThrow(/PRODUCTION_STARTUP_REFUSED_NO_DURABLE_DB/);
  });

  it('in-memory accounting is authorized ONLY in paper mode with the explicit test-only flag', async () => {
    const app = await bootstrapWith({
      TRADING_MODE: 'paper',
      SECURITY_PROVIDER: 'mock',
      DATABASE_URL: undefined,
      MB00B_IN_MEMORY_ACCOUNTING_AUTHORIZED: 'true',
    });
    expect(app.storeBackend).toBe('memory');
  });

  it('with DATABASE_URL the app runs on the durable Postgres backend (paper mode)', async () => {
    const app = await bootstrapWith({
      TRADING_MODE: 'paper',
      SECURITY_PROVIDER: 'mock',
      DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/unused_gate_test',
      MB00B_IN_MEMORY_ACCOUNTING_AUTHORIZED: undefined,
    });
    expect(app.storeBackend).toBe('postgres');
  });
});
