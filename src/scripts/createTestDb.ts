import { Pool } from 'pg';
import { logger } from '../utils/logger';

/**
 * Creates the meme_bot_test database if it does not exist.
 * Connects to the default `postgres` admin DB, so it does not
 * depend on meme_bot_test existing yet.
 */

/**
 * CI hardening: some runners resolve `localhost` to ::1 (IPv6) while Docker
 * service port mappings are published on IPv4 only — ECONNREFUSED on every
 * connection. Normalize the loopback host of any provided URL to explicit
 * IPv4 (no-op wherever localhost already resolved to 127.0.0.1).
 */
function toIpv4Loopback(url: string): string {
  return url.replace(/(\/\/|@)localhost(?=:|\/|$)/g, '$1127.0.0.1');
}

/** Redact credentials before echoing a connection string anywhere. */
function redactUrl(url: string): string {
  return url.replace(/\/\/[^@/]+@/, '//***@');
}

async function main() {
  const adminUrl = toIpv4Loopback(
    process.env.ADMIN_DATABASE_URL
    ?? 'postgresql://user:pass@localhost:5432/postgres',
  );
  const pool = new Pool({ connectionString: adminUrl });
  try {
    await pool.query('CREATE DATABASE meme_bot_test');
    logger.info('Created database meme_bot_test');
  } catch (err: unknown) {
    const code = (err as { code?: string }).code;
    if (code === '42P04') {
      logger.info('Database meme_bot_test already exists — skipping');
    } else {
      // Emit a CI annotation carrying the REAL failure (class + message)
      // so a red integration job is diagnosable from the checks page alone.
      const e = err as { code?: string; message?: string };
      // eslint-disable-next-line no-console
      console.error(
        `::error::CREATE_DB_FAILED code=${e.code ?? 'N/A'} admin=${redactUrl(adminUrl)} :: ${e.message ?? String(err)}`,
      );
      throw err;
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  logger.fatal({ err }, 'createTestDb failed');
  process.exit(1);
});
