import { Pool } from 'pg';
import { utcAccountingDate } from '../financial/exact';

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
 *
 * MB-00B-R1 (B-03): the evidence is the COMPLETE immutable financial record —
 * every authoritative field a replay must be compared against is persisted
 * here (consideration, signed rent, SIGNED wallet delta, attributed
 * additional flows, SIGNED token delta) plus the wallet-delta magnitude for
 * MB-00A compatibility. SIGNED quantities are exact signed decimal strings.
 */
export interface ExecutionFillEvidence {
  /** SOL spent (BUY) or received (SELL) — exact text. */
  filledAmountSol: string;
  /** Token units (display units) — exact text. */
  filledTokenAmount: string;
  /** EXACT raw base units (abs booked quantity) when derivable (Gate 2). */
  filledTokenAmountRaw?: string;
  /** Booking side; must match the proposal's side. */
  fillSide: 'BUY' | 'SELL';
  /** MB-00B: total wallet SOL delta magnitude (lamports digit string, ≥ 0). */
  filledLamports?: string;
  /** MB-00B: network + priority fee (lamports digit string, ≥ 0). */
  feeLamports?: string;
  /** MB-00B: validated token decimals of the traded mint. */
  tokenDecimals?: number;
  /** MB-00B-R1: trade consideration (lamports digit string, > 0). */
  considerationLamports?: string;
  /** MB-00B-R1: wallet-attributed refundable rent, created − released (SIGNED). */
  rentLamports?: string;
  /** MB-00B-R1: actual wallet SOL delta (SIGNED lamports string). */
  walletDeltaLamports?: string;
  /** MB-00B-R1: attributed non-trade wallet SOL movements (SIGNED). */
  otherFlowLamports?: string;
  /** MB-00B-R1: SIGNED token base-unit delta (direction-verified). */
  tokenDeltaRaw?: string;
  /**
   * MB-00B-R1 (B-08): chain-VERIFIED transaction execution time (epoch ms,
   * e.g. RPC blockTime × 1000). Absent = verified chain time unavailable —
   * the uncertainty is preserved, never fabricated.
   */
  verifiedExecutedAtMs?: number;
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
   * — an identical replay is idempotent and never overwrites or fabricates
   * evidence.
   *
   * Acceptance item A-02: a replay carrying CONTRADICTORY booking evidence
   * (a different SOL amount, token amount, raw base-unit quantity or side
   * than what was already recorded) rejects with a typed
   * BookingEvidenceConflictError — the original evidence is preserved
   * verbatim, nothing is overwritten. Absence of a field in the incoming
   * evidence is NOT a contradiction (less information, not different).
   * Throws:
   *   BookingEvidenceConflictError — contradictory immutable booking evidence.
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

/**
 * MB-00B-R1 (B-09): the authoritative persistent unresolved-accounting state
 * used by the fail-closed entry gate. Counts executions whose accounting is
 * not settled:
 *   • SUBMITTED / UNKNOWN — outcome not resolved on-chain yet;
 *   • CONFIRMED but never canonically booked and not yet classified — the
 *     persistent repair queue (booking_state IS NULL, booked_at IS NULL).
 * Verified-booked rows (BOOKED / BOOKED_LEGACY) and quarantined historical
 * rows (booking_state = UNKNOWN) do NOT count — they are final or frozen for
 * human investigation, not an open accounting obligation.
 * Consumers MUST fail closed when this count cannot be established.
 *
 * MB-00B-R2 (B-08-R/B-09-R): an empty repair queue is NOT complete financial
 * state. `countUncertainTiming` counts booked SELLs whose accounting date is
 * NOT chain-verified (accounting_date_uncertain) and whose accounting date
 * falls in the applicable risk-period window (`fromUtcDate`, typically the
 * day before today) — a UTC-midnight-straddling execution without verified
 * chain time could conceal losses from the daily-loss gate, so new exposure
 * is refused until the window is clean. Consumers MUST fail closed when the
 * count cannot be established.
 */
export interface AccountingUnresolvedGate {
  countUnresolvedAccounting(): Promise<number>;
  countUncertainTiming(fromUtcDate: string): Promise<number>;
}

/**
 * MB-00A (acceptance item A-02): one field of contradictory booking
 * evidence — the value already recorded vs the value a replay claimed.
 */
export interface BookingEvidenceConflict {
  field:
    | 'filledAmountSol'
    | 'filledTokenAmount'
    | 'filledTokenAmountRaw'
    | 'fillSide'
    | 'filledLamports'
    | 'feeLamports'
    | 'tokenDecimals'
    | 'considerationLamports'
    | 'rentLamports'
    | 'walletDeltaLamports'
    | 'otherFlowLamports'
    | 'tokenDeltaRaw'
    | 'executionId'
    // MB-00B-R2 (B-03-R): every authoritative ledger field is compared —
    // including the fields the convergence branch previously retrieved
    // without comparing — and canonical evidence must be COMPLETE.
    | 'tokenMint'
    | 'accountingDate'
    | 'executedAt'
    | 'canonicalCompleteness'
    // MB-00B-R3 (finding 8): signature and execution-identity consistency —
    // the ledger fill's signature (and its execution reference) is part of
    // the authoritative evidence a convergence replay must agree with.
    | 'txSignature'
    | 'duplicateLedgerRows'
    // MB-00B-R3 FINAL BLOCKER (migration 021 parity): the canonical-booked-
    // identity completeness refusal — a BOOKED stamp without a finite
    // booking timestamp. This is a COMPLETENESS refusal (no timestamp was
    // derivable for the stamp), NOT the A-02 replay-contradiction rule:
    // identical replays keep the original timestamp via COALESCE unchanged.
    | 'bookedAt';
  existing: string;
  incoming: string;
}

/**
 * MB-00B-R3 (migration 022 parity): typed refusal for a booking-state
 * machine violation on the in-memory backend — the twin of migration 022's
 * NOT VALID CHECK constraints (a financially-booked class requires the
 * verified CONFIRMED outcome; BOOKED requires its booking timestamp).
 * The message intentionally starts with `BOOKING_` so the reconciliation
 * runner's failure classifier routes it into the booking-failure lane.
 */
export class BookingStateMachineViolationError extends Error {
  constructor(
    readonly executionId: string,
    readonly violation: string,
  ) {
    super(`BOOKING_STATE_MACHINE_VIOLATION(${executionId}): ${violation}`);
    this.name = 'BookingStateMachineViolationError';
  }
}

/**
 * MB-00A (acceptance item A-02): typed conflict error for a booking replay
 * whose immutable evidence contradicts what was already recorded.
 *
 * The message intentionally starts with `BOOKING_` so the reconciliation
 * runner's failure classifier routes it into the booking-failure lane
 * (repair queue / diagnostics) rather than the generic error lane.
 * The ORIGINAL evidence is never modified by any caller of markBooked —
 * this error is thrown BEFORE any write is attempted.
 */
export class BookingEvidenceConflictError extends Error {
  constructor(
    readonly executionId: string,
    readonly conflicts: readonly BookingEvidenceConflict[],
  ) {
    super(
      `BOOKING_EVIDENCE_CONFLICT(${executionId}): ` +
        conflicts
          .map((c) => `${c.field} recorded=${c.existing} replay=${c.incoming}`)
          .join('; ') +
        ' — two different fills claim the same execution; original evidence preserved, nothing written',
    );
    this.name = 'BookingEvidenceConflictError';
  }
}

/**
 * MB-00A (acceptance item A-02): shared, backend-independent conflict
 * detection — the SINGLE definition of "contradictory booking evidence",
 * used verbatim by the in-memory and the Postgres store (contract parity).
 *
 * Rules:
 *   • filledAmountSol / filledTokenAmount / fillSide — conflicting whenever
 *     a recorded value exists and the incoming value differs (exact text
 *     comparison: amounts are NUMERIC text, never floats — Gate 2).
 *   • filledTokenAmountRaw / filledLamports / feeLamports / tokenDecimals —
 *     conflicting only when BOTH sides carry a value and they differ. A
 *     replay that simply cannot derive a field is LESS information, not a
 *     contradiction; the recorded value survives via COALESCE.
 *   • bookedAt is deliberately NOT a conflict field: it is provenance
 *     metadata for WHEN the booking happened, and the canonical flow
 *     legitimately re-asserts bookings with a fresh wall-clock claim
 *     (the bookkeeper's transaction already holds the authoritative
 *     original). COALESCE keeps the original — a replay can never
 *     back-date or re-date a booking, it just cannot move it.
 */
export function detectBookingEvidenceConflicts(
  existing: StoredExecution,
  incoming: ExecutionFillEvidence,
): BookingEvidenceConflict[] {
  const ev = existing.fillEvidence;
  if (!ev) return [];
  const conflicts: BookingEvidenceConflict[] = [];
  if (ev.filledAmountSol !== undefined && ev.filledAmountSol !== incoming.filledAmountSol) {
    conflicts.push({
      field: 'filledAmountSol',
      existing: ev.filledAmountSol,
      incoming: incoming.filledAmountSol,
    });
  }
  if (ev.filledTokenAmount !== undefined && ev.filledTokenAmount !== incoming.filledTokenAmount) {
    conflicts.push({
      field: 'filledTokenAmount',
      existing: ev.filledTokenAmount,
      incoming: incoming.filledTokenAmount,
    });
  }
  if (
    ev.filledTokenAmountRaw !== undefined &&
    incoming.filledTokenAmountRaw !== undefined &&
    ev.filledTokenAmountRaw !== incoming.filledTokenAmountRaw
  ) {
    conflicts.push({
      field: 'filledTokenAmountRaw',
      existing: ev.filledTokenAmountRaw,
      incoming: incoming.filledTokenAmountRaw,
    });
  }
  if (
    ev.filledLamports !== undefined &&
    incoming.filledLamports !== undefined &&
    ev.filledLamports !== incoming.filledLamports
  ) {
    conflicts.push({
      field: 'filledLamports',
      existing: ev.filledLamports,
      incoming: incoming.filledLamports,
    });
  }
  if (
    ev.feeLamports !== undefined &&
    incoming.feeLamports !== undefined &&
    ev.feeLamports !== incoming.feeLamports
  ) {
    conflicts.push({
      field: 'feeLamports',
      existing: ev.feeLamports,
      incoming: incoming.feeLamports,
    });
  }
  if (
    ev.tokenDecimals !== undefined &&
    incoming.tokenDecimals !== undefined &&
    ev.tokenDecimals !== incoming.tokenDecimals
  ) {
    conflicts.push({
      field: 'tokenDecimals',
      existing: String(ev.tokenDecimals),
      incoming: String(incoming.tokenDecimals),
    });
  }
  // ── MB-00B-R1 (B-03): the remaining authoritative fields are compared the
  // same way — a replay that cannot derive a field is LESS information (the
  // recorded value survives via COALESCE); a replay that claims a DIFFERENT
  // value for a recorded field is a typed conflict.
  for (const field of [
    'considerationLamports',
    'rentLamports',
    'walletDeltaLamports',
    'otherFlowLamports',
    'tokenDeltaRaw',
  ] as const) {
    const recorded = ev[field];
    const claimed = incoming[field];
    if (recorded !== undefined && claimed !== undefined && recorded !== claimed) {
      conflicts.push({ field, existing: recorded, incoming: claimed });
    }
  }
  if (ev.fillSide !== incoming.fillSide) {
    conflicts.push({
      field: 'fillSide',
      existing: ev.fillSide,
      incoming: incoming.fillSide,
    });
  }
  return conflicts;
}

/**
 * MB-00B-R3 (migration 020 booking contract): the canonical fill evidence
 * fields a NON-grandfathered BOOKED execution must carry — byte-identical to
 * migration 020's forward-binding database trigger and to migration 019's
 * ALL-OR-NOTHING executions binding. The legacy display columns
 * (filled_amount_sol / filled_token_amount) are deliberately NOT part of the
 * completeness contract: the EXACT raw fields are the authoritative evidence.
 */
export function missingCanonicalBookingEvidenceFields(e: ExecutionFillEvidence): string[] {
  const required: Array<[string, unknown]> = [
    ['fill_side', e.fillSide],
    ['filled_token_amount_raw', e.filledTokenAmountRaw],
    ['filled_lamports', e.filledLamports],
    ['fee_lamports', e.feeLamports],
    ['token_decimals', e.tokenDecimals],
    ['consideration_lamports', e.considerationLamports],
    ['rent_lamports', e.rentLamports],
    ['wallet_delta_lamports', e.walletDeltaLamports],
    ['other_flow_lamports', e.otherFlowLamports],
    ['token_delta_raw', e.tokenDeltaRaw],
  ];
  return required
    .filter(([, v]) => v === undefined || v === null)
    .map(([name]) => name);
}

export class InMemoryExecutionStore implements ExecutionStore, AccountingUnresolvedGate {
  private readonly byId = new Map<string, StoredExecution>();
  private readonly byRequest = new Map<string, string>();
  private readonly bySignature = new Map<string, string>();
  private readonly byIdOrder: string[] = [];

  /**
   * MB-00B-R3 (migration 022 parity): the durable PostgreSQL boundary binds
   * the booking state machine and the BOOKED_LEGACY ledger-evidence
   * precondition. The in-memory twin carries the SAME contract where the
   * backend can observe the facts:
   *   • save() refuses a financially-booked classification on a row whose
   *     execution status is not CONFIRMED, and a BOOKED stamp without its
   *     booking timestamp (migration 022 NOT VALID CHECK parity);
   *   • updateStatus refuses to move a financially-booked row out of the
   *     verified CONFIRMED state (FAILED/SUBMITTED/UNKNOWN are never
   *     financially booked — migration 022 state machine parity);
   *   • markLegacyBooked consults the injected legacy-ledger witness when
   *     one is provided (migration 022 LEGACY-fill precondition parity).
   *     Without an injected witness the in-memory backend keeps the
   *     trusted-caller contract — it has no ledger visibility of its own,
   *     and every production call site invokes markLegacyBooked only after
   *     the canonical bookkeeper's LEDGER verdict (documented exception,
   *     audit §13).
   *
   * MB-00B-R3 (migration 023 parity): the durable boundary additionally
   * binds the legacy authorization to the EXACT execution identity and
   * freezes the financial identity/time fields of classified rows:
   *   • the witness receives the execution's signature alongside its trade
   *     request; an identity-aware witness authorizes only an exact
   *     signature match (the in-memory twin of migration 023's
   *     executions_booked_legacy_identity trigger — a trade-request-only
   *     witness cannot prove the bind and authorizes nothing);
   *   • save() refuses to overwrite an existing classified row's financial
   *     identity (booking state, proposal, trade request, signature,
   *     executed_at, booked_at — the in-memory twin of
   *     executions_booked_legacy_identity_immutable and
   *     executions_canonical_time_immutable; the durable backend cannot
   *     even express this shape: save() is an INSERT whose PK conflicts);
   *   • markBooked refuses a BOOKED_LEGACY row (the durable trigger refuses
   *     the booking-timestamp fabrication a canonical stamp would write).
   */
  constructor(
    private readonly legacyLedgerWitness?: {
      hasLegacyFill(tradeRequestId: string, txSignature?: string | null): boolean;
    },
  ) {}

  async save(e: StoredExecution): Promise<void> {
    // MB-00B-R3 (migration 022 parity): the booking state machine binds
    // in-memory persistence exactly like the PostgreSQL CHECK constraints
    // bind durable rows. A financially-booked class requires the verified
    // CONFIRMED outcome; BOOKED additionally requires its booking timestamp.
    if (e.bookingState === 'BOOKED' || e.bookingState === 'BOOKED_LEGACY') {
      if (e.status !== 'CONFIRMED') {
        throw new BookingStateMachineViolationError(
          e.id,
          `booking_state=${e.bookingState} requires status=CONFIRMED (got ${e.status}) — a FAILED/SUBMITTED/UNKNOWN outcome is never financially booked (migration 022 state machine)`,
        );
      }
      if (e.bookingState === 'BOOKED' && !e.bookedAt) {
        throw new BookingStateMachineViolationError(
          e.id,
          'booking_state=BOOKED requires booked_at — a booking stamp without its booking timestamp is unwritable (migration 022 state machine)',
        );
      }
    }
    // MB-00B-R3 (migration 023 parity): the financial identity of a
    // CLASSIFIED row is immutable — the in-memory twin of migration 023's
    // executions_booked_legacy_identity_immutable and
    // executions_canonical_time_immutable triggers (and of the durable
    // save() shape, which cannot even express an overwrite: the INSERT's
    // PRIMARY KEY conflicts). A re-save that changes the booking state,
    // proposal identity, trade-request identity, signature, submission
    // time or booking timestamp of a classified row is refused — identical
    // rewrites (the production idempotent replay shape) stay no-ops.
    const existing = this.byId.get(e.id);
    if (
      existing &&
      (existing.bookingState === 'BOOKED' || existing.bookingState === 'BOOKED_LEGACY')
    ) {
      if (
        e.bookingState !== existing.bookingState ||
        e.proposalId !== existing.proposalId ||
        e.tradeRequestId !== existing.tradeRequestId ||
        (e.txSignature ?? null) !== (existing.txSignature ?? null) ||
        e.executedAt !== existing.executedAt ||
        (e.bookedAt ?? null) !== (existing.bookedAt ?? null)
      ) {
        throw new BookingStateMachineViolationError(
          e.id,
          `the financial identity of a booking_state=${existing.bookingState} row is immutable (migration 023): booking state, proposal, trade request, signature, executed_at and booked_at can never change after classification — identical rewrites stay idempotent`,
        );
      }
    }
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
    if (!e) return;
    // MB-00B-R3 (migration 022 parity): a financially-booked row can never
    // leave the verified CONFIRMED state — FAILED/SUBMITTED/UNKNOWN are
    // never financially booked (PostgreSQL NOT VALID CHECK parity).
    if (
      (e.bookingState === 'BOOKED' || e.bookingState === 'BOOKED_LEGACY') &&
      status !== 'CONFIRMED'
    ) {
      throw new BookingStateMachineViolationError(
        id,
        `booking_state=${e.bookingState} cannot transition to status=${status} — financially booked rows stay CONFIRMED (migration 022 state machine)`,
      );
    }
    this.byId.set(id, { ...e, status, error });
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
    // The quarantine check PRECEDES conflict detection: an attempt to book
    // a quarantined row is silently ignored, never an error and never a write.
    if (e.bookingState === 'UNKNOWN') return;
    // MB-00B-R3 (migration 023 parity): a canonical booking stamp writes a
    // booking timestamp — the durable trigger refuses exactly that on a
    // non-grandfathered BOOKED_LEGACY row (a legacy classification never
    // gains a booking timestamp; the in-memory twin refuses too).
    if (e.bookingState === 'BOOKED_LEGACY') {
      throw new BookingStateMachineViolationError(
        id,
        'booking_state=BOOKED_LEGACY is immutable (migration 023): a legacy classification never gains a canonical booking timestamp or evidence — the classification is converged only through markLegacyBooked',
      );
    }
    // Acceptance item A-02: contradictory immutable evidence → typed error,
    // thrown BEFORE any mutation. Original evidence preserved verbatim.
    const conflicts = detectBookingEvidenceConflicts(e, evidence);
    if (conflicts.length > 0) throw new BookingEvidenceConflictError(id, conflicts);
    // COALESCE semantics: identical replay is a no-op; existing evidence,
    // timestamp and classification are never overwritten.
    const mergedBookingState = e.bookingState ?? 'BOOKED';
    const mergedEvidence = e.fillEvidence ?? { ...evidence };
    // MB-00B-R3 (migration 020 parity): a CANONICAL booking stamp (BOOKED —
    // distinct from the grandfathered/legacy classifications) must carry
    // COMPLETE canonical fill evidence. This is the in-memory twin of
    // migration 020's forward-binding database trigger: an incomplete
    // canonical claim is a typed refusal BEFORE any mutation, never a
    // booked row with missing immutable evidence. A replay that cannot
    // derive a field is LESS information (A-02) and keeps the already-stored
    // evidence — so completeness is evaluated on the MERGED evidence.
    if (mergedBookingState === 'BOOKED') {
      const missing = missingCanonicalBookingEvidenceFields(mergedEvidence);
      if (missing.length > 0) {
        throw new BookingEvidenceConflictError(id, [
          {
            field: 'canonicalCompleteness',
            existing: `canonical booking evidence missing: ${missing.join(', ')}`,
            incoming: 'complete canonical evidence (migration 020 booking contract)',
          },
        ]);
      }
      // MB-00B-R3 FINAL BLOCKER (migration 021 parity): a canonical BOOKED
      // stamp must additionally carry a NON-EMPTY transaction signature and a
      // finite booking timestamp — the in-memory twin of migration 021's
      // canonical-booked-identity database trigger. The in-memory backend has
      // no grandfathered rows (every row is canonical), so the contract
      // applies unconditionally here. Execution identity (id) and proposal
      // identity (proposalId) are structurally guaranteed by StoredExecution.
      if (!e.txSignature || e.txSignature === '') {
        throw new BookingEvidenceConflictError(id, [
          {
            field: 'txSignature',
            existing: e.txSignature ?? 'null',
            incoming:
              'non-empty transaction signature (migration 021 canonical-booked identity contract)',
          },
        ]);
      }
      if (!Number.isFinite(bookedAt)) {
        throw new BookingEvidenceConflictError(id, [
          {
            field: 'bookedAt',
            existing: String(bookedAt),
            incoming:
              'a finite booking timestamp (migration 021 canonical-booked identity contract)',
          },
        ]);
      }
    }
    const merged: StoredExecution = {
      ...e,
      status: 'CONFIRMED',
      error: undefined,
      bookedAt: e.bookedAt ?? bookedAt,
      bookingState: mergedBookingState,
      fillEvidence: mergedEvidence,
    };
    this.byId.set(id, merged);
  }

  async markLegacyBooked(id: string): Promise<void> {
    const e = this.byId.get(id);
    if (!e) return;
    // Quarantined rows stay untouched (same immutability rule as markBooked).
    if (e.bookingState === 'UNKNOWN') return;
    // MB-00B-R3 (migration 022): BOOKED_LEGACY is reserved for the
    // accepted classification paths. When the legacy-ledger witness is
    // injected, the classification requires the ledger-evidence
    // precondition — the in-memory twin of migration 022's trigger and of
    // the Postgres store's EXISTS guard. Without a witness the trusted-
    // caller contract applies (no ledger visibility; documented exception).
    // MB-00B-R3 (migration 023): the authorization is IDENTITY-BOUND — the
    // witness receives the execution's signature; an identity-aware
    // witness authorizes only an exact signature match (the in-memory
    // twin of migration 023's executions_booked_legacy_identity trigger).
    if (
      this.legacyLedgerWitness &&
      !this.legacyLedgerWitness.hasLegacyFill(e.tradeRequestId, e.txSignature)
    ) {
      return;
    }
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

  /**
   * MB-00B-R1 (B-09): authoritative unresolved-accounting count — identical
   * semantics to the Postgres store (contract parity). SUBMITTED/UNKNOWN
   * outcomes plus CONFIRMED-but-unbooked repair-queue rows; verified and
   * quarantined rows do not count.
   */
  async countUnresolvedAccounting(): Promise<number> {
    return this.byIdOrder
      .map((id) => this.byId.get(id)!)
      .filter(
        (e) =>
          e.status === 'SUBMITTED' ||
          e.status === 'UNKNOWN' ||
          (e.status === 'CONFIRMED' && !e.bookedAt && (e.bookingState === undefined || e.bookingState === null)),
      )
      .length;
  }

  /**
   * MB-00B-R2 (B-08-R): booked SELLs without a chain-verified execution
   * time whose accounting date falls in the applicable risk-period window
   * — identical semantics to the Postgres store (contract parity). The
   * accounting date of an in-memory fill is derived from the authoritative
   * execution-time policy (verified time when present, else the persisted
   * submission time).
   */
  async countUncertainTiming(fromUtcDate: string): Promise<number> {
    return this.byIdOrder
      .map((id) => this.byId.get(id)!)
      .filter(
        (e) =>
          !!e.bookedAt &&
          e.fillEvidence?.fillSide === 'SELL' &&
          e.fillEvidence?.verifiedExecutedAtMs === undefined &&
          utcAccountingDate(e.fillEvidence?.verifiedExecutedAtMs ?? e.executedAt) >= fromUtcDate,
      )
      .length;
  }

  /**
   * MB-00B-R3 (finding 6): submission-date-scoped day-obligation counts —
   * identical semantics to the Postgres completeness probe (contract
   * parity). `hasExpense` consults the expense ledger for landed-FAILED
   * signatures without a store dependency.
   */
  countDayObligations(
    accountingDate: string,
    hasExpense: (txSignature: string) => boolean,
  ): DayObligationCounts {
    const counts: DayObligationCounts = { open: 0, quarantined: 0, missingExpenses: 0 };
    for (const id of this.byIdOrder) {
      const e = this.byId.get(id)!;
      // Submission-date scoping: a booking can only land on or after its
      // submission date, so only obligations submitted on or before the
      // probed day can belong to it.
      if (utcAccountingDate(e.executedAt) > accountingDate) continue;
      if (e.bookingState === 'UNKNOWN') {
        counts.quarantined += 1;
        continue;
      }
      if (
        e.status === 'SUBMITTED' ||
        e.status === 'UNKNOWN' ||
        (e.status === 'CONFIRMED' && !e.bookedAt && (e.bookingState === undefined || e.bookingState === null))
      ) {
        counts.open += 1;
      }
      if (
        e.status === 'FAILED' &&
        e.txSignature &&
        !e.txSignature.startsWith(PAPER_TX_SIGNATURE_PREFIX) &&
        !hasExpense(e.txSignature)
      ) {
        counts.missingExpenses += 1;
      }
    }
    return counts;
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
  filled_lamports: string | number | null;
  fee_lamports: string | number | null;
  token_decimals: number | null;
  consideration_lamports: string | number | null;
  rent_lamports: string | number | null;
  wallet_delta_lamports: string | number | null;
  other_flow_lamports: string | number | null;
  token_delta_raw: string | null;
  verified_executed_at: Date | null;
}

export class PostgresExecutionStore implements ExecutionStore, AccountingUnresolvedGate {
  constructor(private readonly pool: Pool) {}

  async save(e: StoredExecution): Promise<void> {
    // MB-00A: the FULL StoredExecution shape round-trips (contract parity with
    // the in-memory store — booking classification, timestamps and fill
    // evidence are never silently dropped at the persistence boundary).
    await this.pool.query(
      `INSERT INTO executions
         (id, proposal_id, trade_request_id, tx_signature, status, error, executed_at,
          booked_at, booking_state, filled_amount_sol, filled_token_amount, filled_token_amount_raw, fill_side,
          filled_lamports, fee_lamports, token_decimals,
          consideration_lamports, rent_lamports, wallet_delta_lamports, other_flow_lamports, token_delta_raw)
       VALUES ($1,$2,$3,$4,$5,$6, to_timestamp($7/1000.0),
               to_timestamp($8/1000.0), $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
       ON CONFLICT (tx_signature) DO NOTHING`,
      [
        e.id, e.proposalId, e.tradeRequestId, e.txSignature, e.status, e.error ?? null, e.executedAt,
        e.bookedAt ?? null, e.bookingState ?? null,
        e.fillEvidence?.filledAmountSol ?? null,
        e.fillEvidence?.filledTokenAmount ?? null,
        e.fillEvidence?.filledTokenAmountRaw ?? null,
        e.fillEvidence?.fillSide ?? null,
        e.fillEvidence?.filledLamports ?? null,
        e.fillEvidence?.feeLamports ?? null,
        e.fillEvidence?.tokenDecimals ?? null,
        e.fillEvidence?.considerationLamports ?? null,
        e.fillEvidence?.rentLamports ?? null,
        e.fillEvidence?.walletDeltaLamports ?? null,
        e.fillEvidence?.otherFlowLamports ?? null,
        e.fillEvidence?.tokenDeltaRaw ?? null,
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

  /**
   * MB-00A (acceptance item A-02): canonical booking finalization with
   * evidence-conflict detection, race-safe by construction.
   *
   * The row is locked (SELECT ... FOR UPDATE) inside an explicit
   * transaction, so concurrent identical replays serialize: the first
   * writes, the rest observe the committed evidence and become no-ops.
   * A contradictory replay observes the recorded evidence and rejects with
   * BookingEvidenceConflictError BEFORE any write — the original evidence
   * is preserved verbatim (the UPDATE below is COALESCE-only on top of
   * that). Quarantined (UNKNOWN) rows are silently immutable, and the
   * quarantine check happens on the LOCKED row, so it cannot race with a
   * concurrent quarantine write either.
   */
  async markBooked(id: string, evidence: ExecutionFillEvidence, bookedAt: number): Promise<void> {
    const client = await this.pool.connect();
    let finished = false;
    try {
      await client.query('BEGIN');

      // Lock the row first: concurrent replays of the same execution queue
      // up here and each re-reads the committed state of its predecessor.
      const cur = await client.query<ExecutionRow>(
        'SELECT * FROM executions WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (cur.rows.length === 0) {
        // Unknown execution: nothing to book, nothing to contradict.
        await client.query('COMMIT');
        finished = true;
        return;
      }
      const existing = this.row(cur.rows[0]);

      // Quarantined rows (UNKNOWN) are immutable until a human resolves them
      // — no store method may un-quarantine a row or attach fresh booking
      // evidence to it (Rule 30: never fabricate financial evidence).
      if (existing.bookingState === 'UNKNOWN') {
        await client.query('COMMIT');
        finished = true;
        return;
      }

      // Acceptance item A-02: contradictory immutable evidence → typed
      // error, ROLLBACK, no write. Original evidence preserved verbatim.
      const conflicts = detectBookingEvidenceConflicts(existing, evidence);
      if (conflicts.length > 0) {
        throw new BookingEvidenceConflictError(id, conflicts);
      }

      // COALESCE semantics: identical replay is a no-op; existing evidence,
      // timestamp and classification are never overwritten.
      await client.query(
        `UPDATE executions
           SET status = 'CONFIRMED',
               error = NULL,
               booked_at = COALESCE(booked_at, to_timestamp($2/1000.0)),
               booking_state = COALESCE(booking_state, 'BOOKED'),
               filled_amount_sol = COALESCE(filled_amount_sol, $3),
               filled_token_amount = COALESCE(filled_token_amount, $4),
               filled_token_amount_raw = COALESCE(filled_token_amount_raw, $5),
               fill_side = COALESCE(fill_side, $6),
               filled_lamports = COALESCE(filled_lamports, $7),
               fee_lamports = COALESCE(fee_lamports, $8),
               token_decimals = COALESCE(token_decimals, $9),
               consideration_lamports = COALESCE(consideration_lamports, $10),
               rent_lamports = COALESCE(rent_lamports, $11),
               wallet_delta_lamports = COALESCE(wallet_delta_lamports, $12),
               other_flow_lamports = COALESCE(other_flow_lamports, $13),
               token_delta_raw = COALESCE(token_delta_raw, $14),
               verified_executed_at = COALESCE(verified_executed_at, to_timestamp($15/1000.0))
         WHERE id = $1`,
        [
          id,
          bookedAt,
          evidence.filledAmountSol,
          evidence.filledTokenAmount,
          evidence.filledTokenAmountRaw ?? null,
          evidence.fillSide,
          evidence.filledLamports ?? null,
          evidence.feeLamports ?? null,
          evidence.tokenDecimals ?? null,
          evidence.considerationLamports ?? null,
          evidence.rentLamports ?? null,
          evidence.walletDeltaLamports ?? null,
          evidence.otherFlowLamports ?? null,
          evidence.tokenDeltaRaw ?? null,
          evidence.verifiedExecutedAtMs ?? null,
        ],
      );

      await client.query('COMMIT');
      finished = true;
    } finally {
      if (!finished) {
        // ROLLBACK outside an active transaction is a harmless no-op, so
        // this is safe even when the failure was already a ROLLBACK.
        try {
          await client.query('ROLLBACK');
        } catch {
          /* connection already broken — release below still runs */
        }
      }
      client.release();
    }
  }

  async markLegacyBooked(id: string): Promise<void> {
    // Classification only — no booking timestamp is fabricated here.
    // Quarantined rows stay untouched (same immutability rule as markBooked).
    //
    // MB-00B-R3 (migration 022): BOOKED_LEGACY is reserved for the accepted
    // classification paths — the store itself refuses to classify a row
    // unless a LEGACY-provenance ledger fill exists for the row's trade
    // request (the same precondition the canonical bookkeeper verifies
    // before its LEDGER verdict, and the ONLY condition under which the
    // executor / reconciliation runner call this method).
    //
    // MB-00B-R3 (migration 023): the authorization is IDENTITY-BOUND — the
    // fill must positively bind to THIS execution (execution_id match, or
    // an exact signature match over the full whitespace set) and tolerate
    // zero identity contradictions (execution_id, signature, token mint
    // against the proposal, side against the proposal and the row's own
    // fill_side). This is the store-level twin of migration 023's
    // executions_booked_legacy_identity trigger; the trigger remains the
    // authoritative database boundary, and this EXISTS guard keeps the
    // store contract fail-closed on its own — an unauthorized legacy
    // classification writes zero rows.
    await this.pool.query(
      `UPDATE executions SET booking_state = COALESCE(booking_state, 'BOOKED_LEGACY')
       WHERE id = $1
         AND (booking_state IS NULL OR booking_state <> 'UNKNOWN')
         AND EXISTS (
           SELECT 1
             FROM position_fills f
             JOIN trade_proposals tp ON tp.id = executions.proposal_id
            WHERE f.trade_request_id = executions.trade_request_id
              AND f.booking_provenance = 'LEGACY'
              AND (
                    (f.execution_id IS NOT NULL AND f.execution_id = executions.id)
                    OR
                    (f.signature IS NOT NULL AND btrim(f.signature, E' \t\n\r') <> ''
                     AND executions.tx_signature IS NOT NULL AND btrim(executions.tx_signature, E' \t\n\r') <> ''
                     AND f.signature = executions.tx_signature)
                  )
              AND (f.execution_id IS NULL OR f.execution_id = executions.id)
              AND (f.signature IS NULL OR btrim(f.signature, E' \t\n\r') = ''
                   OR executions.tx_signature IS NULL OR btrim(executions.tx_signature, E' \t\n\r') = ''
                   OR f.signature = executions.tx_signature)
              AND (f.token_mint IS NULL OR f.token_mint = tp.token_mint)
              AND f.side = tp.side
              AND (executions.fill_side IS NULL OR executions.fill_side = f.side)
         )`,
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

  /**
   * MB-00B-R1 (B-09): ONE authoritative SQL count over the persistent state —
   * SUBMITTED/UNKNOWN outcomes plus CONFIRMED-unbooked-unclassified repair
   * rows. Quarantined (booking_state='UNKNOWN') and verified-booked rows are
   * excluded — identical semantics to the in-memory store.
   */
  async countUnresolvedAccounting(): Promise<number> {
    const res = await this.pool.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM executions
       WHERE status IN ('SUBMITTED','UNKNOWN')
          OR (status = 'CONFIRMED' AND booked_at IS NULL AND booking_state IS NULL)`,
    );
    return Number(res.rows[0].n);
  }

  /**
   * MB-00B-R2 (B-08-R): booked SELLs whose accounting date is NOT
   * chain-verified (accounting_date_uncertain, written by the canonical
   * bookkeeper at booking time) and whose accounting date falls in the
   * applicable risk-period window — the SELL's realized PnL could belong
   * to either side of a UTC midnight and is not yet final for the
   * daily-loss gate.
   */
  async countUncertainTiming(fromUtcDate: string): Promise<number> {
    const res = await this.pool.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n
         FROM executions e
         JOIN position_fills f ON f.execution_id = e.id
        WHERE e.booked_at IS NOT NULL
          AND e.accounting_date_uncertain = TRUE
          AND f.side = 'SELL'
          AND f.accounting_date >= $1::date`,
      [fromUtcDate],
    );
    return Number(res.rows[0].n);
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
            filledLamports:
              r.filled_lamports !== null && r.filled_lamports !== undefined
                ? String(r.filled_lamports)
                : undefined,
            feeLamports:
              r.fee_lamports !== null && r.fee_lamports !== undefined
                ? String(r.fee_lamports)
                : undefined,
            tokenDecimals: r.token_decimals ?? undefined,
            considerationLamports:
              r.consideration_lamports !== null && r.consideration_lamports !== undefined
                ? String(r.consideration_lamports)
                : undefined,
            rentLamports:
              r.rent_lamports !== null && r.rent_lamports !== undefined
                ? String(r.rent_lamports)
                : undefined,
            walletDeltaLamports:
              r.wallet_delta_lamports !== null && r.wallet_delta_lamports !== undefined
                ? String(r.wallet_delta_lamports)
                : undefined,
            otherFlowLamports:
              r.other_flow_lamports !== null && r.other_flow_lamports !== undefined
                ? String(r.other_flow_lamports)
                : undefined,
            tokenDeltaRaw: r.token_delta_raw ?? undefined,
            verifiedExecutedAtMs:
              r.verified_executed_at !== null && r.verified_executed_at !== undefined
                ? r.verified_executed_at.getTime()
                : undefined,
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

// ── MB-00B-R2 (B-14): immutable exact failed-transaction expense ledger ──

/**
 * MB-00B-R2 (B-14): one verified failed-transaction fee expense. A FAILED
 * on-chain transaction still pays its network fee — the expense is real
 * money with exact evidence (the failed tx's meta.fee), recorded
 * IMMUTABLY. No position is ever created for a failed trade.
 *
 * Durable pre-broadcast identity (which execution owns a broadcast attempt
 * before its outcome exists) remains an MB-00C dependency: only VERIFIED
 * failed fees — a transaction signature plus its on-chain fee evidence —
 * are recorded here; unattributable burn is never estimated or fabricated.
 */
export interface FailedTxExpenseRecord {
  executionId: string;
  proposalId: string;
  tradeRequestId: string;
  /** Signature of the FAILED on-chain transaction — the expense identity. */
  txSignature: string;
  /** Exact fee expense of the failed transaction (lamports digit string, ≥ 0). */
  feeLamports: string;
  /**
   * Chain-verified failure time (epoch ms) when the RPC supplied the
   * TOP-LEVEL blockTime (MB-00B-R3 finding 3). ABSENT = uncertainty
   * preserved — the accounting date was derived from the authoritative
   * submission-time policy and the observation time is NEVER labeled
   * chain-verified.
   */
  verifiedAtMs?: number;
  /** UTC accounting date of the expense (YYYY-MM-DD). */
  accountingDate: string;
}

export interface FailedTxExpenseStore {
  /** Idempotent by tx signature — a re-observed failure never double-counts. */
  recordFailedTxExpense(rec: FailedTxExpenseRecord): Promise<void>;
  listFailedTxExpenses(limit: number): Promise<FailedTxExpenseRecord[]>;
}

/**
 * MB-00B-R3 (finding 5): a replay of the SAME expense signature claiming
 * DIFFERENT evidence (fee, execution identity or accounting day) is a
 * contradictory replay — REJECTED with this typed error, the original
 * immutable record preserved. An identical replay stays an idempotent
 * no-op (re-observed failures never double-count).
 */
export class FailedTxExpenseConflictError extends Error {
  constructor(
    readonly txSignature: string,
    readonly conflicts: readonly string[],
  ) {
    super(
      `FAILED_TX_EXPENSE_CONFLICT(${txSignature}): ` +
        conflicts.join('; ') +
        ' — a contradictory replay of a recorded immutable expense was refused; the original record is preserved',
    );
    this.name = 'FailedTxExpenseConflictError';
  }
}

/** Shared backend-independent contradictory-replay detection (contract parity). */
function failedExpenseConflicts(
  existing: FailedTxExpenseRecord,
  incoming: FailedTxExpenseRecord,
): string[] {
  const conflicts: string[] = [];
  if (existing.feeLamports !== incoming.feeLamports) {
    conflicts.push(`feeLamports recorded=${existing.feeLamports} replay=${incoming.feeLamports}`);
  }
  if (existing.executionId !== incoming.executionId) {
    conflicts.push(`executionId recorded=${existing.executionId} replay=${incoming.executionId}`);
  }
  if (existing.proposalId !== incoming.proposalId) {
    conflicts.push(`proposalId recorded=${existing.proposalId} replay=${incoming.proposalId}`);
  }
  if (existing.tradeRequestId !== incoming.tradeRequestId) {
    conflicts.push(`tradeRequestId recorded=${existing.tradeRequestId} replay=${incoming.tradeRequestId}`);
  }
  if (existing.accountingDate !== incoming.accountingDate) {
    conflicts.push(`accountingDate recorded=${existing.accountingDate} replay=${incoming.accountingDate}`);
  }
  // Verified-time presence is part of the immutable evidence: a replay
  // claiming a DIFFERENT verified time contradicts the record; claiming a
  // time when none was recorded (or vice versa) contradicts the recorded
  // uncertainty.
  if ((existing.verifiedAtMs ?? null) !== (incoming.verifiedAtMs ?? null)) {
    conflicts.push(
      `verifiedAtMs recorded=${existing.verifiedAtMs !== undefined ? String(existing.verifiedAtMs) : 'null'} replay=${incoming.verifiedAtMs !== undefined ? String(incoming.verifiedAtMs) : 'null'}`,
    );
  }
  return conflicts;
}

export class InMemoryFailedTxExpenseStore implements FailedTxExpenseStore {
  private readonly bySignature = new Map<string, FailedTxExpenseRecord>();
  private readonly order: string[] = [];

  /**
   * MB-00B-R2 (B-14): when a PnL store is wired, the day's expense column
   * mirrors the immutable record (same ordered mutation — event-loop
   * atomic in memory).
   */
  constructor(private readonly pnl?: { bookFailedTxFee(accountingDate: string, feeLamports: bigint): Promise<void> }) {}

  async recordFailedTxExpense(rec: FailedTxExpenseRecord): Promise<void> {
    const existing = this.bySignature.get(rec.txSignature);
    if (existing) {
      // MB-00B-R3 (finding 5): identical replay → idempotent no-op;
      // CONTRADICTORY replay → typed rejection, original preserved.
      const conflicts = failedExpenseConflicts(existing, rec);
      if (conflicts.length > 0) {
        throw new FailedTxExpenseConflictError(rec.txSignature, conflicts);
      }
      return;
    }
    this.bySignature.set(rec.txSignature, { ...rec });
    this.order.push(rec.txSignature);
    if (this.pnl) {
      await this.pnl.bookFailedTxFee(rec.accountingDate, BigInt(rec.feeLamports));
    }
  }

  async listFailedTxExpenses(limit: number): Promise<FailedTxExpenseRecord[]> {
    return this.order
      .slice(-limit)
      .reverse()
      .map((sig) => ({ ...this.bySignature.get(sig)! }));
  }
}

// ── MB-00B-R3 (finding 5): FAILED-identity binding + expense construction ─

/**
 * The paper provider's documented simulation-signature convention
 * (paper.ts): `paper_<uuid>` / `paper_fail_<uuid>`. Simulation failures
 * never landed on chain and paid no fee — they carry NO expense obligation
 * and are excluded from missing-expense completeness obligations.
 */
export const PAPER_TX_SIGNATURE_PREFIX = 'paper_';

/**
 * MB-00B-R3 (finding 5): the authoritative expense-record construction.
 * The accounting date follows the B-08 policy: the chain-verified failure
 * time when present, else the execution's persisted SUBMISSION time — the
 * observation time is never labeled chain-verified (finding 3), and the
 * uncertainty stays explicit through the absent verifiedAtMs.
 */
export function buildFailedTxExpenseRecord(params: {
  executionId: string;
  proposalId: string;
  tradeRequestId: string;
  txSignature: string;
  feeLamports: string;
  verifiedFailedAtMs?: number;
  /** The execution row's persisted submission time (epoch ms). */
  submissionTimeMs: number;
}): FailedTxExpenseRecord {
  if (!/^\d+$/.test(params.feeLamports)) {
    throw new Error(`FAILED_TX_EXPENSE_INVALID_FEE(${params.feeLamports})`);
  }
  const accountingTimeMs = params.verifiedFailedAtMs ?? params.submissionTimeMs;
  return {
    executionId: params.executionId,
    proposalId: params.proposalId,
    tradeRequestId: params.tradeRequestId,
    txSignature: params.txSignature,
    feeLamports: params.feeLamports,
    ...(params.verifiedFailedAtMs !== undefined ? { verifiedAtMs: params.verifiedFailedAtMs } : {}),
    accountingDate: utcAccountingDate(accountingTimeMs),
  };
}

/**
 * MB-00B-R3 (finding 5): an expense must bind to a GENUINE FAILED execution
 * identity — the referenced execution row must exist, carry status FAILED,
 * and carry the SAME transaction signature as the expense. Anything else is
 * a binding refusal: expenses are never attached to executions that did not
 * verifiably land and fail on chain.
 */
export async function assertFailedExecutionBinding(
  executions: Pick<ExecutionStore, 'getById'>,
  executionId: string,
  txSignature: string,
): Promise<void> {
  const exec = await executions.getById(executionId);
  if (!exec || exec.status !== 'FAILED' || exec.txSignature !== txSignature) {
    throw new Error(
      `FAILED_TX_EXPENSE_BINDING_REFUSED(execution=${executionId}): a failed-transaction expense must bind to a genuine FAILED execution carrying the same transaction signature`,
    );
  }
}

/**
 * MB-00B-R3 (finding 6): day-obligation counts for the completeness probe.
 * Every count is submission-date-scoped (`submission date ≤ the probed day`)
 * — a booking can only land on or after its submission date, so an open
 * obligation submitted on or before the day could still belong to it, and
 * no day can claim VERIFIED_ZERO while such an obligation exists.
 */
export interface DayObligationCounts {
  /** Open accounting obligations: SUBMITTED/UNKNOWN outcomes plus CONFIRMED-unbooked-unclassified repair rows. */
  open: number;
  /** Quarantined financial events (booking_state = UNKNOWN) — amounts unknowable, days unverifiable. */
  quarantined: number;
  /** Landed-FAILED executions with a real (non-simulation) signature and NO expense record — missing known fee obligations. */
  missingExpenses: number;
}

/** Backend-neutral obligation probe used by the completeness probe. */
export interface DayObligationProbe {
  countsForDay(accountingDate: string): Promise<DayObligationCounts>;
}

export class PostgresFailedTxExpenseStore implements FailedTxExpenseStore {
  constructor(private readonly pool: Pool) {}

  async recordFailedTxExpense(rec: FailedTxExpenseRecord): Promise<void> {
    // MB-00B-R2 (B-14) + MB-00B-R3 (finding 5): the immutable expense row
    // AND the day's expense aggregate are written in ONE transaction — the
    // accounting day and the expense ledger can never disagree. Idempotent
    // by tx signature: an IDENTICAL replay writes nothing (the day
    // aggregate moves only when the row was actually inserted); a
    // CONTRADICTORY replay (different fee, execution identity or accounting
    // day for the same signature) is a typed rejection — the original
    // immutable record is preserved verbatim.
    const client = await this.pool.connect();
    let finished = false;
    try {
      await client.query('BEGIN');
      const existing = await client.query<{
        execution_id: string;
        proposal_id: string;
        trade_request_id: string;
        fee_lamports: string | number;
        verified_at: Date | null;
        accounting_date: string | Date;
      }>(
        `SELECT execution_id, proposal_id, trade_request_id, fee_lamports,
                verified_at, accounting_date
           FROM failed_transaction_expenses WHERE tx_signature = $1 FOR UPDATE`,
        [rec.txSignature],
      );
      if (existing.rows.length > 0) {
        const e = existing.rows[0];
        const recorded: FailedTxExpenseRecord = {
          executionId: e.execution_id,
          proposalId: e.proposal_id,
          tradeRequestId: e.trade_request_id,
          txSignature: rec.txSignature,
          feeLamports: String(e.fee_lamports),
          ...(e.verified_at !== null ? { verifiedAtMs: e.verified_at.getTime() } : {}),
          accountingDate:
            e.accounting_date instanceof Date
              ? e.accounting_date.toISOString().slice(0, 10)
              : String(e.accounting_date).slice(0, 10),
        };
        const conflicts = failedExpenseConflicts(recorded, rec);
        await client.query('COMMIT');
        finished = true;
        if (conflicts.length > 0) {
          throw new FailedTxExpenseConflictError(rec.txSignature, conflicts);
        }
        return; // identical replay — idempotent no-op
      }
      const inserted = await client.query(
        `INSERT INTO failed_transaction_expenses
           (execution_id, proposal_id, trade_request_id, tx_signature,
            fee_lamports, verified_at, accounting_date, accounting_date_uncertain)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::date, $6::timestamptz IS NULL)
         RETURNING id`,
        [
          rec.executionId,
          rec.proposalId,
          rec.tradeRequestId,
          rec.txSignature,
          rec.feeLamports,
          // MB-00B-R3 (finding 3): verified_at stays NULL when no
          // chain-verified failure time exists — uncertainty is persisted,
          // the observation time is never labeled chain-verified.
          rec.verifiedAtMs !== undefined ? new Date(rec.verifiedAtMs) : null,
          rec.accountingDate,
        ],
      );
      if (inserted.rowCount === 1) {
        await client.query(
          `INSERT INTO daily_pnl (date, failed_tx_fees_lamports)
           VALUES ($1::date, $2)
           ON CONFLICT (date)
           DO UPDATE SET failed_tx_fees_lamports = daily_pnl.failed_tx_fees_lamports + $2,
                         updated_at = NOW()`,
          [rec.accountingDate, BigInt(rec.feeLamports).toString()],
        );
      }
      await client.query('COMMIT');
      finished = true;
    } finally {
      if (!finished) {
        try {
          await client.query('ROLLBACK');
        } catch {
          /* connection already broken — release below still runs */
        }
      }
      client.release();
    }
  }

  async listFailedTxExpenses(limit: number): Promise<FailedTxExpenseRecord[]> {
    const res = await this.pool.query<{
      execution_id: string;
      proposal_id: string;
      trade_request_id: string;
      tx_signature: string;
      fee_lamports: string | number;
      verified_at: Date;
      accounting_date: string | Date;
    }>(
      `SELECT execution_id, proposal_id, trade_request_id, tx_signature,
              fee_lamports, verified_at, accounting_date
         FROM failed_transaction_expenses
        ORDER BY verified_at DESC LIMIT $1`,
      [limit],
    );
    return res.rows.map((r) => ({
      executionId: r.execution_id,
      proposalId: r.proposal_id,
      tradeRequestId: r.trade_request_id,
      txSignature: r.tx_signature,
      feeLamports: String(r.fee_lamports),
      ...(r.verified_at !== null ? { verifiedAtMs: r.verified_at.getTime() } : {}),
      accountingDate:
        r.accounting_date instanceof Date
          ? r.accounting_date.toISOString().slice(0, 10)
          : String(r.accounting_date).slice(0, 10),
    }));
  }
}
