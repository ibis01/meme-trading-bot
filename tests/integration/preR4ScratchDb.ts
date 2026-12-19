import { Pool } from 'pg';
import { randomUUID } from 'crypto';

/**
 * MB-00B-R4: a self-contained scratch database for the PRE-R4 integration
 * suites. Those suites verify the migration-016..023 boundary and seed
 * HISTORICAL FIXTURES (LEGACY ledger fills, direct canonical BOOKED rows
 * without their ledger fill, pre-binding expense shapes) that migration 024
 * forbids BY DESIGN for new writes. Running them on the persistent shared
 * test database would put 024's boundary objects in their way (TRUNCATE
 * resets do not remove triggers). Each suite therefore owns a unique
 * database: created here, migrated with the suite's pinned file set, and
 * dropped afterwards — deterministic isolation, no cross-suite
 * contamination, no hidden retries.
 *
 * The COMPOSITE 001→024 boundary (every pre-R4 invariant re-proven under
 * 024 plus every R4 rule) is verified by
 * tests/integration/mb00bR4FinancialIntegrity.test.ts.
 */
export async function createPreR4ScratchDatabase(
  suiteKey: string,
  testDatabaseUrl: string,
): Promise<{ pool: Pool; dbName: string }> {
  const dbName = `mb00b_pre_r4_${suiteKey}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const adminUrl = testDatabaseUrl.replace(/\/[^/]+$/, '/postgres');
  const admin = new Pool({ connectionString: adminUrl });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${dbName}`);
  } finally {
    await admin.end();
  }
  const pool = new Pool({
    connectionString: testDatabaseUrl.replace(/\/[^/]+$/, `/${dbName}`),
  });
  // MB-00B-R4 §15 (fixture/flakiness): a pool whose idle connections are
  // terminated by a WITH (FORCE) drop (57P01) during teardown emits an
  // 'error' event — an UNHANDLED event would fail the suite even though the
  // pool is being discarded anyway. Test-pool terminations are logged, not
  // crash surfaces (this is authorized test-cleanup plumbing, not a retry
  // or a hidden failure path — a REAL query error still throws normally).
  pool.on('error', (err) => {
    // eslint-disable-next-line no-console
    console.warn(
      `[preR4ScratchDb:${dbName}] idle pool client terminated during teardown:`,
      err instanceof Error ? err.message : err,
    );
  });
  return { pool, dbName };
}

export async function dropPreR4ScratchDatabase(dbName: string, testDatabaseUrl: string): Promise<void> {
  const adminUrl = testDatabaseUrl.replace(/\/[^/]+$/, '/postgres');
  const admin = new Pool({ connectionString: adminUrl });
  try {
    try {
      // Plain drop first — the suite's pool was ended, so no connection
      // should remain. WITH (FORCE) is the fallback for a leaked
      // connection: it terminates the leaked client (authorized test
      // cleanup) instead of leaking the database.
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } catch {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
}
