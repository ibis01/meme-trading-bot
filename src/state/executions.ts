import { Pool } from 'pg';

export type ExecutionStatus = 'SUBMITTED' | 'UNKNOWN' | 'CONFIRMED' | 'FAILED';

/**
 * MB-00A: booking-state classification for CONFIRMED executions
 * (migration 016 + docs/audits/MB-00A-storage-integrity.md).
 *
 *   BOOKED        — verified: the canonical FillBookkeeper recorded this fill
 *                   (booked_at set inside its transaction).
 *   BOOKED_LEGACY — verified: a position_fills row exists for this execution's
 *                   trade_request_id (booked by the legacy confirm path), but
 *                   no canonical booked_at timestamp exists. We record the
 *                   classification only — booking timestamps are NEVER
 *                   fabricated.
 *   UNKNOWN       — historical ambiguity: CONFIRMED, no booked_at, no ledger
 *                   evidence. Quarantined for investigation; NEVER surfaced to
 *                   the repair queue, NEVER automatically rebooked.
 *
 * A CONFIRMED row with booking_state NULL has not been classified yet — under
 * the canonical booking regime (post-migration) that is exactly the pending
 * repair queue, which is what listPendingBookings() surfaces.
 * There is deliberately NO auto-derived 'UNBOOKED' state: unbooked is the
 * NULL state itself, and historical rows are quarantined as UNKNOWN instead
 * of being guessed (Rule 30: never fabricate financial evidence).
 */
export type BookingState = 'BOOKED' | 'BOOKED_LEGACY' | 'UNKNOWN';

/**
 * MB-00A: execution fill evidence (migration 015 columns, persisted verbatim).
 * Amounts are exact NUMERIC text — no float rounding at the storage boundary
 * (Gate 2). filledTokenAmountRaw is the bigint base-unit string when known.
 */
export interface ExecutionFillEvidence {
  /** SOL spent (BUY) or received (SELL) — exact text. */
  filledAmountSol: string;
  /** Token units (display units) — exact text. */
  filledTokenAmount: string;
  /** EXACT raw base units when derivable (bigint string, Gate 2). */
  filledTokenAmountRaw?: string;
  /** Booking side; must match the proposal's side. */
  fillSide: 'BUY' | 'SELL';
}

export interface StoredExecution {
  id: string;
  proposalId: string;
  tradeRequestId: string;
  txSignature: string | null;
  status: ExecutionStatus;
  error?: string;
  executedAt: number;
  /** Canonical booking timestamp (null/absent = not canonically booked). */
  bookedAt?: number | null;
  /** MB-00A classification (null/absent = not yet classified). */
  bookingState?: BookingState | null;
  /** Fill evidence recorded at booking time. */
  fillEvidence?: ExecutionFillEvidence | null;
}

export interface ExecutionStore {
  save(e: StoredExecution): Promise<void>;
  getByRequestId(tradeRequestId: string): Promise<StoredExecution | null>;
  getBySignature(txSignature: string): Promise<StoredExecution | null>;
  getById(id: string): Promise<StoredExecution | null>;
  updateStatus(id: string, status: ExecutionStatus, error?: string): Promise<void>;
  /** P1-7: executions that need reconciliation. */
  listUnresolved(limit: number): Promise<StoredExecution[]>;
  /**
   * MB-00A / Gate 1a repair queue: CONFIRMED executions whose fill has not
   * been booked. Verified-booked rows (BOOKED, BOOKED_LEGACY) and quarantined
   * historical rows (UNKNOWN) are NEVER returned — historical confirmed
   * executions cannot be accidentally rebooked. Deterministic order
   * (executed_at ASC), bounded retrieval.
   */
  listPendingBookings(limit: number): Promise<StoredExecution[]>;
  /**
   * MB-00A: record canonical booking finalization with fill evidence.
   * Evidence is written verbatim (never transformed); existing booking
   * evidence (booked_at / fill columns) is preserved via COALESCE semantics
   * — an idempotent re-run never overwrites or fabricates evidence.
   */
  markBooked(id: string, evidence: ExecutionFillEvidence, bookedAt: number): Promise<void>;
  /**
   * MB-00A: classify a CONFIRMED execution as verified-booked via ledger
   * evidence (position_fills). No timestamp is written — we do not know one.
   */
  markLegacyBooked(id: string): Promise<void>;
  /**
   * MB-00A: quarantined historical rows (booking_state = UNKNOWN) for
   * manual investigation. Never auto-processed.
   */
  listBookingQuarantine(limit: number): Promise<StoredExecution[]>;
}

export class InMemoryExecutionStore implements ExecutionStore {
  private readonly byId = new Map<string, StoredExecution>();
  private readonly byRequest = new Map<string, string>();
  private readonly bySignature = new Map<string, string>();
  private readonly byIdOrder: string[] = [];

  async save(e: StoredExecution): Promise<void> {
    // Rule 24: tx_signature uniqueness — refuse duplicates silently
    if (e.txSignature && this.bySignature.has(e.txSignature)) return;
    if (!this.byId.has(e.id)) this.byIdOrder.push(e.id);
    this.byId.set(e.id, { ...e });
    this.byRequest.set(e.tradeRequestId, e.id);
    if (e.txSignature) this.bySignature.set(e.txSignature, e.id);
  }

  async getByRequestId(tradeRequestId: string): Promise<StoredExecution | null> {
    const id = this.byRequest.get(tradeRequestId);
    return id ? this.clone(this.byId.get(id)) : null;
  }

  async getBySignature(txSignature: string): Promise<StoredExecution | null> {
    const id = this.bySignature.get(txSignature);
    return id ? this.clone(this.byId.get(id)) : null;
  }

  async getById(id: string): Promise<StoredExecution | null> {
    return this.clone(this.byId.get(id));
  }

  async updateStatus(id: string, status: ExecutionStatus, error?: string): Promise<void> {
    const e = this.byId.get(id);
    if (e) this.byId.set(id, { ...e, status, error });
  }

  async listUnresolved(limit: number): Promise<StoredExecution[]> {
    // Deterministic executed_at ASC — identical semantics to the Postgres
    // store (MB-00A contract parity). JS sort is stable, so insertion order
    // breaks exact ties.
    return this.byIdOrder
      .map((id) => this.byId.get(id)!)
      .filter((e) => e.status === 'SUBMITTED' || e.status === 'UNKNOWN')
      .sort((a, b) => a.executedAt - b.executedAt)
      .slice(0, limit)
      .map((e) => this.clone(e)!);
  }

  async listPendingBookings(limit: number): Promise<StoredExecution[]> {
    // Repair queue: CONFIRMED, never canonically booked, not yet classified.
    // BOOKED / BOOKED_LEGACY (verified) and UNKNOWN (quarantined) are excluded.
    // Deterministic executed_at ASC — identical to the Postgres store.
    return this.byIdOrder
      .map((id) => this.byId.get(id)!)
      .filter(
        (e) =>
          e.status === 'CONFIRMED' &&
          !e.bookedAt &&
          (e.bookingState === undefined || e.bookingState === null),
      )
      .sort((a, b) => a.executedAt - b.executedAt)
      .slice(0, limit)
      .map((e) => this.clone(e)!);
  }

  async markBooked(id: string, evidence: ExecutionFillEvidence, bookedAt: number): Promise<void> {
    const e = this.byId.get(id);
    if (!e) return;
    // Quarantined rows (UNKNOWN) are immutable until a human resolves them —
    // never un-quarantined, never given fresh booking evidence (Rule 30).
    if (e.bookingState === 'UNKNOWN') return;
    // COALESCE semantics: never overwrite existing booking evidence.
    const merged: StoredExecution = {
      ...e,
      status: 'CONFIRMED',
      error: undefined,
      bookedAt: e.bookedAt ?? bookedAt,
      bookingState: e.bookingState ?? 'BOOKED',
      fillEvidence: e.fillEvidence ?? { ...evidence },
    };
    this.byId.set(id, merged);
  }

  async markLegacyBooked(id: string): Promise<void> {
    const e = this.byId.get(id);
    if (!e) return;
    // Quarantined rows stay untouched (same immutability rule as markBooked).
    if (e.bookingState === 'UNKNOWN') return;
    // No timestamp: we only KNOW the ledger evidence, not when it happened.
    this.byId.set(id, {
      ...e,
      bookingState: e.bookingState ?? 'BOOKED_LEGACY',
      fillEvidence: e.fillEvidence ?? null,
    });
  }

  async listBookingQuarantine(limit: number): Promise<StoredExecution[]> {
    return this.byIdOrder
      .map((id) => this.byId.get(id)!)
      .filter((e) => e.bookingState === 'UNKNOWN')
      .sort((a, b) => a.executedAt - b.executedAt)
      .slice(0, limit)
      .map((e) => this.clone(e)!);
  }

  /** Snapshot clones — callers must not mutate store state (Rule 32). */
  private clone(e: StoredExecution | undefined): StoredExecution | null {
    if (!e) return null;
    return {
      ...e,
      fillEvidence: e.fillEvidence ? { ...e.fillEvidence } : e.fillEvidence,
    };
  }
}

interface ExecutionRow {
  id: string;
  proposal_id: string;
  trade_request_id: string;
  tx_signature: string | null;
  status: ExecutionStatus;
  error: string | null;
  executed_at: Date;
  booked_at: Date | null;
  booking_state: string | null;
  filled_amount_sol: string | null;
  filled_token_amount: string | null;
  filled_token_amount_raw: string | null;
  fill_side: string | null;
}

export class PostgresExecutionStore implements ExecutionStore {
  constructor(private readonly pool: Pool) {}

  async save(e: StoredExecution): Promise<void> {
    // MB-00A: the FULL StoredExecution shape round-trips (contract parity with
    // the in-memory store — booking classification, timestamps and fill
    // evidence are never silently dropped at the persistence boundary).
    await this.pool.query(
      `INSERT INTO executions
         (id, proposal_id, trade_request_id, tx_signature, status, error, executed_at,
          booked_at, booking_state, filled_amount_sol, filled_token_amount, filled_token_amount_raw, fill_side)
       VALUES ($1,$2,$3,$4,$5,$6, to_timestamp($7/1000.0),
               to_timestamp($8/1000.0), $9, $10, $11, $12, $13)
       ON CONFLICT (tx_signature) DO NOTHING`,
      [
        e.id, e.proposalId, e.tradeRequestId, e.txSignature, e.status, e.error ?? null, e.executedAt,
        e.bookedAt ?? null, e.bookingState ?? null,
        e.fillEvidence?.filledAmountSol ?? null,
        e.fillEvidence?.filledTokenAmount ?? null,
        e.fillEvidence?.filledTokenAmountRaw ?? null,
        e.fillEvidence?.fillSide ?? null,
      ],
    );
  }

  async getByRequestId(tradeRequestId: string): Promise<StoredExecution | null> {
    const res = await this.pool.query<ExecutionRow>('SELECT * FROM executions WHERE trade_request_id = $1 LIMIT 1', [tradeRequestId]);
    return res.rows.length ? this.row(res.rows[0]) : null;
  }

  async getBySignature(txSignature: string): Promise<StoredExecution | null> {
    const res = await this.pool.query<ExecutionRow>('SELECT * FROM executions WHERE tx_signature = $1', [txSignature]);
    return res.rows.length ? this.row(res.rows[0]) : null;
  }

  async getById(id: string): Promise<StoredExecution | null> {
    const res = await this.pool.query<ExecutionRow>('SELECT * FROM executions WHERE id = $1', [id]);
    return res.rows.length ? this.row(res.rows[0]) : null;
  }

  async updateStatus(id: string, status: ExecutionStatus, error?: string): Promise<void> {
    await this.pool.query('UPDATE executions SET status = $1, error = $2 WHERE id = $3', [status, error ?? null, id]);
  }

  async listUnresolved(limit: number): Promise<StoredExecution[]> {
    const res = await this.pool.query<ExecutionRow>(
      "SELECT * FROM executions WHERE status IN ('SUBMITTED','UNKNOWN') ORDER BY executed_at ASC LIMIT $1",
      [limit],
    );
    return res.rows.map((r) => this.row(r));
  }

  async listPendingBookings(limit: number): Promise<StoredExecution[]> {
    // MB-00A: the repair queue is CONFIRMED + never canonically booked +
    // not yet classified. booking_state='BOOKED'/'BOOKED_LEGACY' rows carry
    // verified booking evidence; 'UNKNOWN' rows are historical quarantines —
    // none of them may ever be re-booked automatically.
    const res = await this.pool.query<ExecutionRow>(
      `SELECT * FROM executions
       WHERE status = 'CONFIRMED' AND booked_at IS NULL AND booking_state IS NULL
       ORDER BY executed_at ASC LIMIT $1`,
      [limit],
    );
    return res.rows.map((r) => this.row(r));
  }

  async markBooked(id: string, evidence: ExecutionFillEvidence, bookedAt: number): Promise<void> {
    // MB-00A: quarantined rows (UNKNOWN) are immutable until a human resolves
    // them — no store method may un-quarantine a row or attach fresh booking
    // evidence to it (Rule 30: never fabricate financial evidence).
    await this.pool.query(
      `UPDATE executions
         SET status = 'CONFIRMED',
             error = NULL,
             booked_at = COALESCE(booked_at, to_timestamp($2/1000.0)),
             booking_state = COALESCE(booking_state, 'BOOKED'),
             filled_amount_sol = COALESCE(filled_amount_sol, $3),
             filled_token_amount = COALESCE(filled_token_amount, $4),
             filled_token_amount_raw = COALESCE(filled_token_amount_raw, $5),
             fill_side = COALESCE(fill_side, $6)
       WHERE id = $1 AND (booking_state IS NULL OR booking_state <> 'UNKNOWN')`,
      [
        id,
        bookedAt,
        evidence.filledAmountSol,
        evidence.filledTokenAmount,
        evidence.filledTokenAmountRaw ?? null,
        evidence.fillSide,
      ],
    );
  }

  async markLegacyBooked(id: string): Promise<void> {
    // Classification only — no booking timestamp is fabricated here.
    // Quarantined rows stay untouched (same immutability rule as markBooked).
    await this.pool.query(
      `UPDATE executions SET booking_state = COALESCE(booking_state, 'BOOKED_LEGACY')
       WHERE id = $1 AND (booking_state IS NULL OR booking_state <> 'UNKNOWN')`,
      [id],
    );
  }

  async listBookingQuarantine(limit: number): Promise<StoredExecution[]> {
    const res = await this.pool.query<ExecutionRow>(
      `SELECT * FROM executions WHERE booking_state = 'UNKNOWN' ORDER BY executed_at ASC LIMIT $1`,
      [limit],
    );
    return res.rows.map((r) => this.row(r));
  }

  private row(r: ExecutionRow): StoredExecution {
    const fillEvidence: ExecutionFillEvidence | null =
      r.filled_amount_sol !== null &&
      r.filled_token_amount !== null &&
      (r.fill_side === 'BUY' || r.fill_side === 'SELL')
        ? {
            filledAmountSol: r.filled_amount_sol,
            filledTokenAmount: r.filled_token_amount,
            filledTokenAmountRaw: r.filled_token_amount_raw ?? undefined,
            fillSide: r.fill_side,
          }
        : null;
    return {
      id: r.id,
      proposalId: r.proposal_id,
      tradeRequestId: r.trade_request_id,
      txSignature: r.tx_signature,
      status: r.status,
      error: r.error ?? undefined,
      executedAt: r.executed_at.getTime(),
      bookedAt: r.booked_at ? r.booked_at.getTime() : null,
      bookingState: (r.booking_state as BookingState | null) ?? null,
      fillEvidence,
    };
  }
}
