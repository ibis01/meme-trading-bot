import { Pool } from 'pg';
import { lamports, Lamports } from '../financial/exact';

export interface PnlStore {
  getToday(): Promise<number>;
  addSol(delta: number): Promise<number>;
}

/** MB-00B: exact breakdown of one accounting day (integer lamports). */
export interface DailyPnlExact {
  /** Σ trade consideration of SELL fills booked on this date (≥ 0). */
  grossRealizedLamports: Lamports;
  /** Σ attributable selling fees of that date (≥ 0). */
  feesLamports: Lamports;
  /** Σ realized net PnL of that date (SIGNED bigint — a losing day is negative). */
  netRealizedLamports: bigint;
}

/** MB-00B: exact booking of one immutable fill into one accounting day. */
export interface ExactPnlBooking {
  /** Execution-time UTC accounting date (YYYY-MM-DD) — NOT the booking date. */
  accountingDate: string;
  /** Trade consideration (SELL only; BUY contributes nothing). ≥ 0. */
  grossRealizedLamports: Lamports;
  /** Attributable fee (SELL only; BUY fees are capitalized into cost basis). ≥ 0. */
  feesLamports: Lamports;
  /** Realized net PnL (SIGNED bigint; 0 for BUY fills). */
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
    return day
      ? { ...day }
      : {
          grossRealizedLamports: lamports(0n),
          feesLamports: lamports(0n),
          netRealizedLamports: 0n,
        };
  }

  async bookExact(booking: ExactPnlBooking): Promise<DailyPnlExact> {
    const cur = await this.getExact(booking.accountingDate);
    const next: DailyPnlExact = {
      grossRealizedLamports: lamports(cur.grossRealizedLamports + booking.grossRealizedLamports),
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
      gross_realized_lamports: string | number;
      fees_lamports: string | number;
      net_realized_lamports: string | number;
    }>(
      `SELECT gross_realized_lamports, fees_lamports, net_realized_lamports
         FROM daily_pnl WHERE date = $1`,
      [accountingDate],
    );
    if (res.rows.length === 0) {
      return {
        grossRealizedLamports: lamports(0n),
        feesLamports: lamports(0n),
        netRealizedLamports: 0n,
      };
    }
    const r = res.rows[0];
    return {
      grossRealizedLamports: lamports(String(r.gross_realized_lamports)),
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
      gross_realized_lamports: string;
      fees_lamports: string;
      net_realized_lamports: string;
    }>(
      `INSERT INTO daily_pnl
         (date, gross_realized_lamports, fees_lamports, net_realized_lamports)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (date)
       DO UPDATE SET
         gross_realized_lamports = daily_pnl.gross_realized_lamports + $2,
         fees_lamports = daily_pnl.fees_lamports + $3,
         net_realized_lamports = daily_pnl.net_realized_lamports + $4,
         updated_at = NOW()
       RETURNING gross_realized_lamports, fees_lamports, net_realized_lamports`,
      [
        booking.accountingDate,
        booking.grossRealizedLamports.toString(),
        booking.feesLamports.toString(),
        booking.netRealizedLamports.toString(),
      ],
    );
    const r = res.rows[0];
    return {
      grossRealizedLamports: lamports(r.gross_realized_lamports),
      feesLamports: lamports(r.fees_lamports),
      netRealizedLamports: BigInt(r.net_realized_lamports),
    };
  }
}
