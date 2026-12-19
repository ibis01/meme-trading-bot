import { Pool } from 'pg';
import { lamports, Lamports, shiftUtcDate } from '../financial/exact';
import { DayObligationCounts, DayObligationProbe } from './executions';
import {
  AccountingGate,
  accountingGateOf,
  applyAccountingGate,
  GateParticipatingStore,
  gateCoherenceRefusal,
  sharedInMemoryAccountingGate,
} from './inMemoryAccountingGate';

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
 * MB-00B-R2 (B-14): verified failed-transaction fee expenses are accounted
 * in their own column (failedTxFeesLamports) — immutable exact expenses,
 * never merged into the selling-fee definition.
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
  /** Σ verified failed-transaction fee expenses of that date (≥ 0, B-14). */
  failedTxFeesLamports: Lamports;
  /**
   * MB-00B-R2 (B-11): explicit provenance of the day's exact record.
   *   RECORDED  — a daily_pnl record exists (the day's exact columns are
   *               authoritative);
   *   NO_RECORD — no record exists: the day's PnL is UNKNOWN, not verified
   *               zero. "Distinguish verified zero PnL from unknown
   *               historical PnL" — a missing record is never silently
   *               reported as zero.
   */
  provenance: 'RECORDED' | 'NO_RECORD';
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

/**
 * MB-00B-R2 (B-11): completeness state of one accounting day, derived from
 * authoritative evidence — NOT from the mere existence of a daily_pnl row
 * (an empty automatic repair queue is not complete financial state):
 *
 *   VERIFIED_ZERO     — no canonical SELL fills and no failed-tx expenses
 *                       exist for the date AND no record exists AND no open
 *                       financial obligation could still belong to the day
 *                       (MB-00B-R3 finding 6): the day's zero PnL is
 *                       verified, not assumed.
 *   RECORDED_COMPLETE — a record exists and every exact column equals the
 *                       Σ of its booked fills (+ failed-tx expenses), with
 *                       no open obligation outstanding.
 *   INCOMPLETE        — a record exists but does NOT reconcile with the
 *                       booked fills/expenses (missing or double booking),
 *                       OR an open obligation (SUBMITTED/UNKNOWN outcome,
 *                       CONFIRMED-unbooked repair row) or a missing
 *                       failed-fee expense record could still belong to
 *                       the day.
 *   UNKNOWN           — the day's accounting cannot be verified (e.g.
 *                       LEGACY fills whose exact amounts were never
 *                       derivable, a quarantined financial event, or a
 *                       probe failure).
 */
export type DayAccountingState = 'VERIFIED_ZERO' | 'RECORDED_COMPLETE' | 'INCOMPLETE' | 'UNKNOWN';

export interface DayAccountingStatus {
  state: DayAccountingState;
  provenance: 'RECORDED' | 'NO_RECORD';
  /** Σ canonical SELL fills for the date, when the backend can compute it. */
  fillSums: {
    grossProceedsLamports: bigint;
    grossRealizedPnlLamports: bigint;
    feesLamports: bigint;
    netRealizedLamports: bigint;
    failedTxFeesLamports: bigint;
    /**
     * MB-00B-R4 (R4-07): expenses in scope whose failure time was not
     * chain-verified (accounting_date_uncertain) — the fee could sit either
     * side of the UTC midnight; any count > 0 keeps the day UNKNOWN.
     */
    uncertainFailedTxFees: number;
  } | null;
}

export interface ExactPnlStore {
  /** Exact day breakdown; zeroed day with provenance NO_RECORD when absent. */
  getExact(accountingDate: string): Promise<DailyPnlExact>;
  /**
   * Adds one immutable fill's exact contribution to the accounting day.
   * Attributed to the EXECUTION-time UTC date passed in, never the
   * processing date.
   */
  bookExact(booking: ExactPnlBooking): Promise<DailyPnlExact>;
  /**
   * MB-00B-R2 (B-14): records one verified failed-transaction fee expense
   * into the day's accounting (immutable, idempotent at the expense store).
   * MB-00B-R4 (R4-07): the caller passes the expense's accounting-date
   * uncertainty so the completeness probe can refuse a VERIFIED day while
   * an unverified-timing fee is in scope.
   */
  bookFailedTxFee(
    accountingDate: string,
    feeLamports: Lamports,
    options?: { accountingDateUncertain?: boolean },
  ): Promise<void>;
  /**
   * MB-00B-R2 (B-11): authoritative completeness probe for one accounting
   * day — reconciles the day record against its booked fills and expenses.
   * Throws when the underlying state is unavailable; callers MUST fail
   * closed on both throws and on INCOMPLETE/UNKNOWN states.
   */
  getDayAccountingStatus(accountingDate: string): Promise<DayAccountingStatus>;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function zeroDay(): DailyPnlExact {
  return {
    grossProceedsLamports: lamports(0n),
    grossRealizedPnlLamports: 0n,
    feesLamports: lamports(0n),
    netRealizedLamports: 0n,
    failedTxFeesLamports: lamports(0n),
    provenance: 'NO_RECORD',
  };
}

export class InMemoryPnlStore implements PnlStore, ExactPnlStore, GateParticipatingStore {
  private store = new Map<string, number>();
  private exactStore = new Map<string, DailyPnlExact>();
  /**
   * MB-00B-R2 (B-11): the per-date booking journal — the authoritative
   * record of what was booked into each day, used by the completeness probe
   * to reconcile the stored day row against its inputs.
   */
  private journal = new Map<string, ExactPnlBooking[]>();
  private failedFeeJournal = new Map<string, { total: bigint; uncertainCount: number }>();

  private obligations?: DayObligationProbe;

  /**
   * MB-00B-R6: the store participates in the SHARED accounting transaction
   * gate (every async method) — the same boundary as the position ledger,
   * the execution store and the proposal store.
   */
  /** MB-00B-R6: the gate this store participates in (set by the constructor). */
  declare readonly accountingGate: AccountingGate;

  constructor(
    obligations?: DayObligationProbe,
    private readonly gate: AccountingGate = sharedInMemoryAccountingGate,
  ) {
    this.obligations = obligations;
    applyAccountingGate(this, this.gate);
  }

  wireObligations(probe: DayObligationProbe): void {
    // MB-00B-R7: the day-completeness probe reads OTHER financial stores
    // (the execution obligation counts + the expense ledger) from INSIDE
    // this store's gated day-check methods. A gate-participating probe
    // store in a DIFFERENT gate would let the synchronous obligation read
    // observe a mid-transaction state — refused fail closed (typed
    // configuration error, consistent with every other coherence boundary).
    // A probe that participates in NO gate (a test closure / a composition-
    // root adapter over gated stores) cannot be verified here; the
    // production composition roots assert the WHOLE cluster coherence at
    // startup (assertCoherentAccountingCluster, MB-00B-R7).
    const probeGate = accountingGateOf(probe);
    if (probeGate !== null && probeGate !== this.accountingGate) {
      throw new Error(
        gateCoherenceRefusal(
          'the day-completeness probe reads other financial stores inside this store\'s gated day checks and must participate in the SAME accounting transaction gate as the PnL store it feeds',
          {
            coherent: false,
            kind: 'MIXED_GATES',
            detail: `the participating stores must share ONE accounting gate (got probe=${probeGate.name}, pnl=${this.accountingGate.name})`,
          },
        ),
      );
    }
    this.obligations = probe;
  }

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
    // MB-00B-R2 (B-11): NO_RECORD is explicit — an absent day is unknown,
    // never silently reported as verified zero.
    return day ? { ...day, provenance: 'RECORDED' } : zeroDay();
  }

  /**
   * MB-00B-R2 (B-12): the read-modify-write is fully SYNCHRONOUS — the
   * previous version awaited getExact between the read and the write, an
   * asynchronous read-modify-write race where two concurrent bookings for
   * the same accounting date could both observe the same "current" day and
   * one update would be silently lost. In a single-threaded event loop a
   * synchronous read-modify-write is atomic; a booking failure throws
   * BEFORE any map mutation (failure atomicity).
   */
  async bookExact(booking: ExactPnlBooking): Promise<DailyPnlExact> {
    const cur = this.exactStore.get(booking.accountingDate);
    const provenance = cur ? 'RECORDED' : 'NO_RECORD';
    const base = cur ?? zeroDay();
    const next: DailyPnlExact = {
      grossProceedsLamports: lamports(base.grossProceedsLamports + booking.grossProceedsLamports),
      grossRealizedPnlLamports: base.grossRealizedPnlLamports + booking.grossRealizedPnlLamports,
      feesLamports: lamports(base.feesLamports + booking.feesLamports),
      netRealizedLamports: base.netRealizedLamports + booking.netRealizedLamports,
      failedTxFeesLamports: cur ? cur.failedTxFeesLamports : lamports(0n),
      provenance,
    };
    this.exactStore.set(booking.accountingDate, next);
    const journal = this.journal.get(booking.accountingDate) ?? [];
    journal.push({ ...booking });
    this.journal.set(booking.accountingDate, journal);
    // Keep the legacy float view consistent (derived from the exact values).
    this.store.set(
      booking.accountingDate,
      Number(next.netRealizedLamports) / 1_000_000_000,
    );
    return { ...next };
  }

  /** MB-00B-R2 (B-14): failed-fee expense into the day (atomic, same RMW). */
  async bookFailedTxFee(
    accountingDate: string,
    feeLamports: Lamports,
    options?: { accountingDateUncertain?: boolean },
  ): Promise<void> {
    const cur = this.exactStore.get(accountingDate);
    const next: DailyPnlExact = {
      grossProceedsLamports: cur ? cur.grossProceedsLamports : lamports(0n),
      grossRealizedPnlLamports: cur ? cur.grossRealizedPnlLamports : 0n,
      feesLamports: cur ? cur.feesLamports : lamports(0n),
      netRealizedLamports: cur ? cur.netRealizedLamports : 0n,
      failedTxFeesLamports: lamports((cur ? cur.failedTxFeesLamports : 0n) + feeLamports),
      provenance: 'RECORDED',
    };
    this.exactStore.set(accountingDate, next);
    const journal = this.failedFeeJournal.get(accountingDate) ?? { total: 0n, uncertainCount: 0 };
    this.failedFeeJournal.set(accountingDate, {
      total: journal.total + feeLamports,
      // MB-00B-R4 (R4-07): the uncertain-timing count feeds the completeness
      // probe — a fee booked without a chain-verified failure time could
      // belong to either side of a UTC midnight (never silently certain).
      uncertainCount:
        journal.uncertainCount + (options?.accountingDateUncertain === true ? 1 : 0),
    });
    this.store.set(accountingDate, Number(next.netRealizedLamports) / 1_000_000_000);
  }

  /**
   * MB-00B-R5 (R5-04): deep state capture for the bookkeeper's failure-safe
   * rollback. bigint values are immutable; the journal arrays are copied
   * per-entry so a restore cannot alias a mutated entry.
   */
  captureRollbackState(): unknown {
    return {
      store: new Map(this.store),
      exactStore: new Map([...this.exactStore].map(([k, v]) => [k, { ...v }])),
      journal: new Map([...this.journal].map(([k, v]) => [k, v.map((b) => ({ ...b }))])),
      failedFeeJournal: new Map([...this.failedFeeJournal].map(([k, v]) => [k, { ...v }])),
    };
  }

  restoreRollbackState(state: unknown): void {
    const s = state as {
      store: Map<string, number>;
      exactStore: Map<string, DailyPnlExact>;
      journal: Map<string, ExactPnlBooking[]>;
      failedFeeJournal: Map<string, { total: bigint; uncertainCount: number }>;
    };
    this.store = new Map(s.store);
    this.exactStore = new Map([...s.exactStore].map(([k, v]) => [k, { ...v }]));
    this.journal = new Map([...s.journal].map(([k, v]) => [k, v.map((b) => ({ ...b }))]));
    this.failedFeeJournal = new Map([...s.failedFeeJournal].map(([k, v]) => [k, { ...v }]));
  }

  /**
   * MB-00B-R2 (B-11): completeness probe — reconciles the stored day against
   * its booking journal. Mismatch → INCOMPLETE (a lost update or corrupt
   * state); no fills and no record → VERIFIED_ZERO.
   *
   * MB-00B-R5 (R5-03): the UNCERTAIN-TIMING WINDOW. An uncertain failed fee
   * recorded on date D (the B-08 submission-time policy — no chain-verified
   * failure time) is potentially attributable to D or D+1: the fee could sit
   * either side of a UTC midnight (submitted just before, landed just
   * after). The probe of day X therefore treats uncertain failed fees
   * recorded on [X−1, X] as IN SCOPE — the same one-day look-back the
   * existing uncertain-SELL policy applies for the risk gate — and keeps
   * the day UNKNOWN while one is in scope. A fee can never precede its
   * submission, so days before X−1 are never affected. The daily SUMS stay
   * assigned to the RECORDED accounting date (never moved); missing or
   * uncertain fees are never silently treated as zero.
   */
  async getDayAccountingStatus(accountingDate: string): Promise<DayAccountingStatus> {
    const day = this.exactStore.get(accountingDate);
    const fills = this.journal.get(accountingDate) ?? [];
    const failedFees = this.failedFeeJournal.get(accountingDate) ?? { total: 0n, uncertainCount: 0 };
    const windowStart = shiftUtcDate(accountingDate, -1);
    const windowUncertainFailedFees =
      (this.failedFeeJournal.get(windowStart)?.uncertainCount ?? 0) +
      failedFees.uncertainCount;
    const fillSums = {
      grossProceedsLamports: fills.reduce((a, b) => a + b.grossProceedsLamports, 0n),
      grossRealizedPnlLamports: fills.reduce((a, b) => a + b.grossRealizedPnlLamports, 0n),
      feesLamports: fills.reduce((a, b) => a + b.feesLamports, 0n),
      netRealizedLamports: fills.reduce((a, b) => a + b.netRealizedLamports, 0n),
      failedTxFeesLamports: failedFees.total,
      // MB-00B-R5 (R5-03): uncertain-timing expenses IN THE WINDOW — the
      // recorded day AND the adjacent day the fee could have landed on.
      uncertainFailedTxFees: windowUncertainFailedFees,
    };
    const obligations: DayObligationCounts = this.obligations
      ? await this.obligations.countsForDay(accountingDate)
      : { open: 0, quarantined: 0, missingExpenses: 0 };
    if (obligations.quarantined > 0) {
      return { state: 'UNKNOWN', provenance: day ? 'RECORDED' : 'NO_RECORD', fillSums };
    }
    // MB-00B-R4 (R4-07) + MB-00B-R5 (R5-03): an uncertain failed-fee timing
    // in the window makes the day unverifiable — the fee's expense (a real
    // loss) could belong to this day or the adjacent one; new exposure waits
    // (fail closed). The fee is never silently treated as zero.
    if (windowUncertainFailedFees > 0) {
      return { state: 'UNKNOWN', provenance: day ? 'RECORDED' : 'NO_RECORD', fillSums };
    }
    if (!day && fills.length === 0 && failedFees.total === 0n) {
      if (obligations.open === 0 && obligations.missingExpenses === 0) {
        return { state: 'VERIFIED_ZERO', provenance: 'NO_RECORD', fillSums };
      }
      return { state: 'INCOMPLETE', provenance: 'NO_RECORD', fillSums };
    }
    if (!day) {
      return { state: 'INCOMPLETE', provenance: 'NO_RECORD', fillSums };
    }
    const matches =
      day.grossProceedsLamports === fillSums.grossProceedsLamports &&
      day.grossRealizedPnlLamports === fillSums.grossRealizedPnlLamports &&
      day.feesLamports === fillSums.feesLamports &&
      day.netRealizedLamports === fillSums.netRealizedLamports &&
      day.failedTxFeesLamports === fillSums.failedTxFeesLamports;
    if (matches && obligations.open === 0 && obligations.missingExpenses === 0) {
      return { state: 'RECORDED_COMPLETE', provenance: 'RECORDED', fillSums };
    }
    return {
      state: 'INCOMPLETE',
      provenance: 'RECORDED',
      fillSums,
    };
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
      failed_tx_fees_lamports: string | number | null;
    }>(
      `SELECT gross_proceeds_lamports, gross_realized_pnl_lamports, fees_lamports,
              net_realized_lamports, failed_tx_fees_lamports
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
      failedTxFeesLamports: lamports(String(r.failed_tx_fees_lamports ?? '0')),
      provenance: 'RECORDED',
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
      failedTxFeesLamports: lamports(0n),
      provenance: 'RECORDED',
    };
  }

  /** MB-00B-R2 (B-14): failed-fee expense into the day (atomic upsert). */
  async bookFailedTxFee(
    accountingDate: string,
    feeLamports: Lamports,
    // MB-00B-R4 (R4-07): the durable backend derives the day's uncertain-
    // timing expense count from the immutable expense TABLE in the
    // completeness probe (the flag lives on the row); the journal-based
    // in-memory backend consumes it instead. Kept in the signature for
    // contract parity.
    _options?: { accountingDateUncertain?: boolean },
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO daily_pnl (date, failed_tx_fees_lamports)
       VALUES ($1, $2)
       ON CONFLICT (date)
       DO UPDATE SET failed_tx_fees_lamports = daily_pnl.failed_tx_fees_lamports + $2,
                     updated_at = NOW()`,
      [accountingDate, feeLamports.toString()],
    );
  }

  /**
   * MB-00B-R2 (B-11): completeness probe — reconciles the daily_pnl row
   * against the Σ of its CANONICAL SELL fills and failed-tx expenses.
   * LEGACY fills on the date make the day unverifiable (UNKNOWN — their
   * exact amounts were never derivable); a row that disagrees with its
   * fills is INCOMPLETE; a clean day with neither fills nor expenses nor a
   * record is VERIFIED_ZERO.
   *
   * MB-00B-R3 (finding 6): the probe also counts the day's open FINANCIAL
   * OBLIGATIONS (identical submission-date-scoped semantics to the
   * in-memory probe — contract parity):
   *   • quarantined financial events (booking_state = UNKNOWN) make the day
   *     UNKNOWN — their amounts are unknowable, their days unverifiable;
   *   • open obligations (SUBMITTED/UNKNOWN outcomes, CONFIRMED-unbooked
   *     repair rows) and landed-FAILED executions with a real (non-
   *     simulation) signature but NO expense record make the day INCOMPLETE
   *     — a day must never be VERIFIED_ZERO merely because the fill table
   *     and the daily PnL table are both empty.
   * A booking can only land on or after its submission date, so only
   * obligations submitted on or before the probed day can belong to it.
   */
  async getDayAccountingStatus(accountingDate: string): Promise<DayAccountingStatus> {
    const sums = await this.pool.query<{
      proceeds: string;
      gross_pnl: string;
      fees: string;
      net: string;
      legacy_count: string;
      failed_fees: string;
      uncertain_fees: string;
      quarantined: string;
      open: string;
      missing_expenses: string;
    }>(
      `WITH fill_sums AS (
         SELECT
           COALESCE(SUM(consideration_lamports)      FILTER (WHERE side = 'SELL'), 0)::text AS proceeds,
           COALESCE(SUM(gross_realized_pnl_lamports) FILTER (WHERE side = 'SELL'), 0)::text AS gross_pnl,
           COALESCE(SUM(fee_lamports)                FILTER (WHERE side = 'SELL'), 0)::text AS fees,
           COALESCE(SUM(realized_pnl_lamports)       FILTER (WHERE side = 'SELL'), 0)::text AS net,
           COUNT(*) FILTER (WHERE booking_provenance = 'LEGACY')::text AS legacy_count
         FROM position_fills WHERE accounting_date = $1::date
       ), expense_sums AS (
         SELECT
           -- MB-00B-R5 (R5-03): the day's SUM stays assigned to the RECORDED
           -- accounting date (never moved to another day).
           COALESCE(SUM(fee_lamports) FILTER (WHERE accounting_date = $1::date), 0)::text AS failed_fees,
           -- MB-00B-R4 (R4-07) + MB-00B-R5 (R5-03): the UNCERTAIN-TIMING
           -- WINDOW — an uncertain failed fee recorded on D could belong to
           -- D or D+1 (submitted just before, landed just after a UTC
           -- midnight, no verified block time). The probe of day X counts
           -- uncertain fees recorded on [X-1, X] — the same one-day look-
           -- back the uncertain-SELL policy applies. A fee can never
           -- precede its submission, so earlier days are never affected.
           COUNT(*) FILTER (WHERE accounting_date_uncertain = TRUE
             AND accounting_date >= ($1::date - INTERVAL '1 day')
             AND accounting_date <= $1::date)::text AS uncertain_fees
         FROM failed_transaction_expenses
        WHERE accounting_date >= ($1::date - INTERVAL '1 day')
          AND accounting_date <= $1::date
       ), obligations AS (
         SELECT
           COUNT(*) FILTER (WHERE booking_state = 'UNKNOWN')::text AS quarantined,
           COUNT(*) FILTER (WHERE (
             status IN ('SUBMITTED', 'UNKNOWN')
             OR (status = 'CONFIRMED' AND booked_at IS NULL AND booking_state IS NULL)
           ))::text AS open,
           COUNT(*) FILTER (WHERE status = 'FAILED'
             AND tx_signature IS NOT NULL AND tx_signature <> ''
             AND tx_signature NOT LIKE 'paper\\_%' ESCAPE '\\'
             AND NOT EXISTS (
               SELECT 1 FROM failed_transaction_expenses e
                WHERE e.tx_signature = executions.tx_signature
             ))::text AS missing_expenses
         FROM executions
        WHERE (executed_at AT TIME ZONE 'UTC')::date <= $1::date
       )
       SELECT fill_sums.proceeds, fill_sums.gross_pnl, fill_sums.fees, fill_sums.net,
              fill_sums.legacy_count, expense_sums.failed_fees, expense_sums.uncertain_fees,
              obligations.quarantined, obligations.open, obligations.missing_expenses
         FROM fill_sums CROSS JOIN expense_sums CROSS JOIN obligations`,
      [accountingDate],
    );
    const s = sums.rows[0];
    const fillSums = {
      grossProceedsLamports: BigInt(s.proceeds),
      grossRealizedPnlLamports: BigInt(s.gross_pnl),
      feesLamports: BigInt(s.fees),
      netRealizedLamports: BigInt(s.net),
      failedTxFeesLamports: BigInt(s.failed_fees),
      // MB-00B-R4 (R4-07): uncertain-timing expenses in scope.
      uncertainFailedTxFees: Number(s.uncertain_fees),
    };
    const obligations = {
      quarantined: Number(s.quarantined),
      open: Number(s.open),
      missingExpenses: Number(s.missing_expenses),
    };
    if (BigInt(s.legacy_count) > 0n) {
      // Historical LEGACY fills: exact amounts unknowable — the day cannot
      // be verified complete or zero (explicit historical classification).
      const day = await this.getExact(accountingDate);
      return {
        state: 'UNKNOWN',
        provenance: day.provenance,
        fillSums,
      };
    }
    if (obligations.quarantined > 0) {
      // Quarantined financial events could belong to any day up to the
      // probed one — the day's accounting is unverifiable while one sits in
      // scope (identical to the in-memory probe's UNKNOWN).
      const day = await this.getExact(accountingDate);
      return {
        state: 'UNKNOWN',
        provenance: day.provenance,
        fillSums,
      };
    }
    // MB-00B-R4 (R4-07) + MB-00B-R5 (R5-03): an uncertain failed-fee timing
    // in the WINDOW (the recorded day or the adjacent day the fee could
    // have landed on) makes the day unverifiable — the fee's expense (a
    // real loss) could belong to this day or the next; new exposure waits
    // (fail closed). Missing or uncertain fees are never treated as zero.
    if (Number(s.uncertain_fees) > 0) {
      const day = await this.getExact(accountingDate);
      return {
        state: 'UNKNOWN',
        provenance: day.provenance,
        fillSums,
      };
    }

    const row = await this.pool.query<{
      gross_proceeds_lamports: string | number;
      gross_realized_pnl_lamports: string | number;
      fees_lamports: string | number;
      net_realized_lamports: string | number;
      failed_tx_fees_lamports: string | number | null;
    }>(
      `SELECT gross_proceeds_lamports, gross_realized_pnl_lamports, fees_lamports,
              net_realized_lamports, failed_tx_fees_lamports
         FROM daily_pnl WHERE date = $1::date`,
      [accountingDate],
    );

    if (row.rows.length === 0) {
      if (
        fillSums.grossProceedsLamports === 0n &&
        fillSums.grossRealizedPnlLamports === 0n &&
        fillSums.feesLamports === 0n &&
        fillSums.netRealizedLamports === 0n &&
        fillSums.failedTxFeesLamports === 0n
      ) {
        if (obligations.open === 0 && obligations.missingExpenses === 0) {
          return { state: 'VERIFIED_ZERO', provenance: 'NO_RECORD', fillSums };
        }
        // No record, no fills, no expenses — but an obligation submitted on
        // or before this day could still belong to it. Never VERIFIED_ZERO.
        return { state: 'INCOMPLETE', provenance: 'NO_RECORD', fillSums };
      }
      // Fills/expenses exist but the day record never received them.
      return { state: 'INCOMPLETE', provenance: 'NO_RECORD', fillSums };
    }
    const r = row.rows[0];
    const matches =
      BigInt(String(r.gross_proceeds_lamports)) === fillSums.grossProceedsLamports &&
      BigInt(String(r.gross_realized_pnl_lamports)) === fillSums.grossRealizedPnlLamports &&
      BigInt(String(r.fees_lamports)) === fillSums.feesLamports &&
      BigInt(String(r.net_realized_lamports)) === fillSums.netRealizedLamports &&
      BigInt(String(r.failed_tx_fees_lamports ?? '0')) === fillSums.failedTxFeesLamports;
    if (matches && obligations.open === 0 && obligations.missingExpenses === 0) {
      return { state: 'RECORDED_COMPLETE', provenance: 'RECORDED', fillSums };
    }
    // Either the row disagrees with its inputs, or an open obligation /
    // missing expense record could still belong to the day.
    return {
      state: 'INCOMPLETE',
      provenance: 'RECORDED',
      fillSums,
    };
  }
}
