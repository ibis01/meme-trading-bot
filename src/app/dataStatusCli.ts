import { getPool, closePool } from '../infra/db';
import { config } from '../config';
import { logger } from '../utils/logger';
import {buildDataStatusReport,DataStatusRow} from './dataStatusReport';

async function main() {
  if (!config.DATABASE_URL) {
    logger.fatal('DATABASE_URL required');
    process.exit(1);
  }
  const pool = getPool();
  try {
    const res = await pool.query<DataStatusRow>(
      `SELECT token_mint, COUNT(*)::text AS count
         FROM price_bars
        GROUP BY token_mint
        ORDER BY COUNT(*) DESC`,
    );
    console.log(JSON.stringify(buildDataStatusReport(res.rows),null,2));
  } finally {
    await closePool();
  }
}
main().catch((err) => {
  logger.fatal({ err }, 'data:status failed');
  process.exit(1);
});
