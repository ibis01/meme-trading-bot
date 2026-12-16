import { Pool } from 'pg';
import { lamports, Lamports } from '../financial/exact';

export interface PnlStore {
  getToday(): Promise<number>;
  addSol(delta: number): Promise<number>;
}

/**
 * MB-00B: exact breakdown of one accounting day (integer lamports).
 *
 * MB-00B-R1 (B-01): GROSS PROCEEDS and GROSS REALIZED PNL are different
 * quantities and are recorded separately:
 *
 *   grossProceedsLamports   = Σ trade consideration of the day's SELL fills
 *                             (the sale side of each trade — ≥ 0).
 *   grossRealizedPnlLamports = Σ (consideration − allocated cost basis)
 *                             (SIGNED — a losing day is negative).
 *   feesLamports            = Σ attributable selling fees (≥ 0).
 *   netRealizedLamports     = gross realized PnL − fees (SIGNED).
 *
 * Acquisition fees are capitalized into cost basis exactly once (BUY day)
 * and are never re-counted here.
 */
export interface DailyPnlExact {
  /** Σ trade consideration of SELL fills booked on this date (≥ 0). */
  grossProceedsLamports: Lamports;
  /** Σ (consideration − allocated basis) of that date (SIGNED bigint). */
  grossRealizedPnlLamports: bigint;
  /** Σ attributable selling fees of that date (≥ 0). */
  feesLamports: Lamports;
  /** Σ realized NET PnL of that date = gross realized PnL − fees (SIGNED). */
  netRealizedLamports: bigint;
}

/** MB-00B: exact booking of one immutable fill into one accounting day. */
export interface ExactPnlBooking {
  /** Execution-time UTC accounting date (YYYY-MM-DD) — NOT the booking date. */
  accountingDate: string;
  /** Trade consideration / gross sale proceeds (SELL only; BUY: nothing). ≥ 0. */
  grossProceedsLamports: Lamports;
  /** Gross realized PnL = consideration − allocated basis (SIGNED; SELL only). */
  grossRealizedPnlLamports: bigint;
  /** Attributable selling fee (SELL only; BUY fees are capitalized). ≥ 0. */
  feesLamports: Lamports;
  /** Net realized PnL = gross realized PnL − fee (SIGNED bigint; 0 for BUY). */
  netRealizedLamports: bigint;
}

export interface ExactPnlStore {
  /** Exact day breakdown; zeroed day when absent. */
  getExact(accountingDate: string): Promise<DailyPnlExact>;
  /**
   * Adds one immutable fill's exact contribution to the accounting day.
   * Attributed to the EXECUTION-time UTC date passed in, never the
   * processing date.
   */
  bookExact(booking: ExactPnlBooking): Promise<DailyPnlExact>;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

const ZERO_DAY: DailyPnlExact = {
  grossProceedsLamports: lamports(0n),
  grossRealizedPnlLamports: 0n,
  feesLamports: lamports(0n),
  netRealizedLamports: 0n,
};

function zeroDay(): DailyPnlExact {
  return { ...ZERO_DAY, grossProceedsLamports: lamports(0n), feesLamports: lamports(0n) };
}

export class InMemoryPnlStore implements PnlStore, ExactPnlStore {
  private store = new Map<string, number>();
  private exactStore = new Map<string, DailyPnlExact>();

  async getToday(): Promise<number> {
    return this.store.get(todayUtc()) ?? 0;
  }
  async addSol(delta: number): Promise<number> {
    const key = todayUtc();
    const next = (this.store.get(key) ?? 0) + delta;
    this.store.set(key, next);
    return next;
  }

  async getExact(accountingDate: string): Promise<DailyPnlExact> {
    const day = this.exactStore.get(accountingDate);
    return day ? { ...day } : zeroDay();
  }

  async bookExact(booking: ExactPnlBooking): Promise<DailyPnlExact> {
    const cur = await this.getExact(booking.accountingDate);
    const next: DailyPnlExact = {
      grossProceedsLamports: lamports(cur.grossProceedsLamports + booking.grossProceedsLamports),
      grossRealizedPnlLamports: cur.grossRealizedPnlLamports + booking.grossRealizedPnlLamports,
      feesLamports: lamports(cur.feesLamports + booking.feesLamports),
      netRealizedLamports: cur.netRealizedLamports + booking.netRealizedLamports,
    };
    this.exactStore.set(booking.accountingDate, next);
    // Keep the legacy float view consistent (derived from the exact values).
    this.store.set(
      booking.accountingDate,
      Number(next.netRealizedLamports) / 1_000_000_000,
    );
    return { ...next };
  }
}

export class PostgresPnlStore implements PnlStore, ExactPnlStore {
  constructor(private readonly pool: Pool) {}

  async getToday(): Promise<number> {
    const res = await this.pool.query<{ realized_pnl_sol: string }>(
      'SELECT realized_pnl_sol FROM daily_pnl WHERE date = $1',
      [todayUtc()],
    );
    return res.rows.length ? Number(res.rows[0].realized_pnl_sol) : 0;
  }

  async addSol(delta: number): Promise<number> {
    const res = await this.pool.query<{ realized_pnl_sol: string }>(
      `INSERT INTO daily_pnl (date, realized_pnl_sol)
       VALUES ($1, $2)
       ON CONFLICT (date)
       DO UPDATE SET realized_pnl_sol = daily_pnl.realized_pnl_sol + $2,
                     updated_at = NOW()
       RETURNING realized_pnl_sol`,
      [todayUtc(), delta],
    );
    return Number(res.rows[0].realized_pnl_sol);
  }

  async getExact(accountingDate: string): Promise<DailyPnlExact> {
    const res = await this.pool.query<{
      gross_proceeds_lamports: string | number;
      gross_realized_pnl_lamports: string | number;
      fees_lamports: string | number;
      net_realized_lamports: string | number;
    }>(
      `SELECT gross_proceeds_lamports, gross_realized_pnl_lamports, fees_lamports, net_realized_lamports
         FROM daily_pnl WHERE date = $1`,
      [accountingDate],
    );
    if (res.rows.length === 0) {
      return zeroDay();
    }
    const r = res.rows[0];
    return {
      grossProceedsLamports: lamports(String(r.gross_proceeds_lamports)),
      grossRealizedPnlLamports: BigInt(String(r.gross_realized_pnl_lamports)),
      feesLamports: lamports(String(r.fees_lamports)),
      netRealizedLamports: BigInt(String(r.net_realized_lamports)),
    };
  }

  /**
   * Exact atomic upsert of one fill's contribution. NOTE: the Postgres
   * FillBookkeeper performs this same statement INSIDE its booking
   * transaction (atomicity); this method exists for stores that book
   * outside a single transaction (in-memory parity) and for tests.
   */
  async bookExact(booking: ExactPnlBooking): Promise<DailyPnlExact> {
    const res = await this.pool.query<{
      gross_proceeds_lamports: string;
      gross_realized_pnl_lamports: string;
      fees_lamports: string;
      net_realized_lamports: string;
    }>(
      `INSERT INTO daily_pnl
         (date, gross_proceeds_lamports, gross_realized_pnl_lamports, fees_lamports, net_realized_lamports)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (date)
       DO UPDATE SET
         gross_proceeds_lamports = daily_pnl.gross_proceeds_lamports + $2,
         gross_realized_pnl_lamports = daily_pnl.gross_realized_pnl_lamports + $3,
         fees_lamports = daily_pnl.fees_lamports + $4,
         net_realized_lamports = daily_pnl.net_realized_lamports + $5,
         updated_at = NOW()
       RETURNING gross_proceeds_lamports, gross_realized_pnl_lamports, fees_lamports, net_realized_lamports`,
      [
        booking.accountingDate,
        booking.grossProceedsLamports.toString(),
        booking.grossRealizedPnlLamports.toString(),
        booking.feesLamports.toString(),
        booking.netRealizedLamports.toString(),
      ],
    );
    const r = res.rows[0];
    return {
      grossProceedsLamports: lamports(r.gross_proceeds_lamports),
      grossRealizedPnlLamports: BigInt(r.gross_realized_pnl_lamports),
      feesLamports: lamports(r.fees_lamports),
      netRealizedLamports: BigInt(r.net_realized_lamports),
    };
  }
}
