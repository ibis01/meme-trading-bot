import type { InMemoryTransactionAttemptStore } from './txAttempts';
import { Pool } from 'pg';
import { utcAccountingDate } from '../financial/exact';
import { PROMOTABLE_PROPOSAL_STATES, SynchronousProposalPromotion } from './proposals';
import {
  AccountingGate,
  applyAccountingGate,
  GateParticipatingStore,
  gateCoherence,
  gateCoherenceRefusal,
  sharedInMemoryAccountingGate,
} from './inMemoryAccountingGate';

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
  /**
   * MB-00B-R4 (R4-01): explicit accounting-date uncertainty on a booked
   * row — EXACTLY "no chain-verified execution time" (the truth table
   * accounting_date_uncertain = (verified_executed_at IS NULL), bound at
   * the database boundary by migration 024's
   * executions_accounting_time_binding_check). Absent/undefined on an
   * unbooked row. Never fabricated, never hidden after the evidence.
   */
  accountingDateUncertain?: boolean;
}

/**
 * MB-00B-R4 (R4-03): the explicit BOOKING CONVERGENCE RESULT — the typed
 * outcome of a financial-finalization attempt. A zero-row UPDATE must
 * NEVER be assumed to mean successful convergence; every caller verifies
 * the kind before promoting a proposal to EXECUTED or incrementing any
 * resolved/booked counter.
 *
 *   BOOKED          — the canonical booking was written and VERIFIED
 *                     durably (booked_at + BOOKED classification + complete
 *                     evidence present on the persisted row after the write).
 *   ALREADY_BOOKED  — the row already carries the verified canonical booking
 *                     (idempotent success; the persisted state was re-read
 *                     and verified).
 *   LEGACY_VERIFIED — the legacy classification converged against a
 *                     registered, identity-bound ledger fill and the
 *                     persisted BOOKED_LEGACY state was re-read and verified.
 *   REJECTED        — the convergence was refused (no authorization,
 *                     contradiction, quarantine, invalid state); the row is
 *                     untouched and the financial obligation stays visible.
 *   UNRESOLVED      — the target could not be established (missing row,
 *                     missing evidence, database failure); nothing inferred.
 */
export type BookingConvergenceResult =
  | { kind: 'BOOKED' }
  | { kind: 'ALREADY_BOOKED' }
  | { kind: 'LEGACY_VERIFIED' }
  | { kind: 'REJECTED'; reason: string }
  | { kind: 'UNRESOLVED'; reason: string };

// ── MB-00B-R5 (R5-01): the ATOMIC RECONCILIATION CONVERGENCE ────────────

/**
 * Test-only fault-injection seam for the convergence transaction (never set
 * in production code paths). Stages, in order:
 *   lock          — before the execution/proposal rows are locked and read;
 *   validate      — after the locks, before any classification decision;
 *   classification — before the booking classification is applied/verified;
 *   promotion     — between the classification and the proposal promotion
 *                   (the historical crash window: a classified execution
 *                   with an unpromoted proposal);
 *   verify        — before the affected-row re-reads;
 *   commit        — before COMMIT.
 * A fault at any stage must leave the FULL observable state unchanged
 * (rollback) — proven by the R5 fault-injection suites on both backends.
 */
export type ReconciliationConvergenceStage =
  | 'lock'
  | 'validate'
  | 'classification'
  | 'promotion'
  | 'verify'
  | 'commit';

export type ReconciliationConvergenceInput =
  | {
      /** Converge the legacy classification (the markLegacyBooked semantics). */
      mode: 'LEGACY';
      executionId: string;
      faultAt?: ReconciliationConvergenceStage;
    }
  | {
      /** Converge the canonical booking stamp (the markBooked semantics). */
      mode: 'CANONICAL';
      executionId: string;
      evidence: ExecutionFillEvidence;
      bookedAt: number;
      faultAt?: ReconciliationConvergenceStage;
    };

/**
 * MB-00B-R5 (R5-01): the outcome of the ONE authoritative convergence
 * transaction. The transaction locks and validates the execution and the
 * proposal rows plus the relevant ledger evidence, applies or verifies the
 * booking classification, promotes the proposal ONLY after the financial
 * convergence is established, verifies the affected rows, and commits —
 * any failure ROLLS BACK the whole convergence (network confirmation stays
 * durably visible only when the accounting converged; a refused convergence
 * leaves the obligation exactly as visible as before).
 *
 *   CONVERGED — committed: the classification is durable and the proposal
 *               promotion is durable (proposalPromoted distinguishes a fresh
 *               promotion from an idempotent ALREADY_EXECUTED no-op).
 *   REJECTED  — refused BEFORE any durable effect: missing/locked-away
 *               proposal, non-bookable proposal state, quarantine, missing
 *               identity-bound ledger evidence. The caller must NOT count a
 *               resolution (R5-02) — the obligation stays visible.
 *   UNRESOLVED — the target could not be established (missing execution);
 *               nothing inferred, nothing written.
 * Thrown typed errors (BookingEvidenceConflictError,
 * BookingStateMachineViolationError, BOOKING_* failures) roll the
 * transaction back and are classified by the caller's failure lane.
 */
export type ReconciliationConvergenceResult =
  | {
      kind: 'CONVERGED';
      classification: 'BOOKED' | 'ALREADY_BOOKED' | 'LEGACY_VERIFIED';
      proposalPromoted: boolean;
    }
  | { kind: 'REJECTED'; reason: string }
  | { kind: 'UNRESOLVED'; reason: string };

/**
 * MB-00B-R4 (R4-06): the identity-aware legacy-ledger witness — the
 * in-memory backend's ONLY source of legacy-ledger authorization (the
 * durable backend verifies the same facts through migration 023/024's
 * triggers and the store-level EXISTS guard). The witness receives the
 * full execution identity query and must apply the SAME predicate the
 * database boundary applies: a POSITIVE identity bind (execution_id match
 * or exact signature match over the full whitespace set) and ZERO
 * contradictions (execution_id, signature, token mint vs the proposal,
 * side vs the proposal and the row's fill_side) against a REGISTERED
 * historical legacy fill. A trade-request match alone authorizes nothing.
 */
export interface LegacyLedgerWitnessQuery {
  executionId: string;
  tradeRequestId: string;
  txSignature: string | null;
  proposalId: string;
  fillSide: 'BUY' | 'SELL' | null;
}

export interface LegacyLedgerWitness {
  hasLegacyFillForExecution(query: LegacyLedgerWitnessQuery): Promise<boolean>;
  /**
   * MB-00B-R4 (R4-05 parity): whether the immutable expense ledger carries
   * a verified failed-transaction fee for this signature — the in-memory
   * twin of the durable signature⇒failure contradiction guard. Optional:
   * when absent the in-memory backend cannot observe the expense ledger
   * and skips this one cross-check (documented intentional difference).
   */
  hasFailedTxExpense?(txSignature: string): boolean;
}

/** Only recovery of an immutable, already bound broadcast identity may fill
 * a previously missing execution signature. Never replaces one. */
export interface RecoverySignatureBinding {
  attemptId: string;
  executionId: string;
  proposalId: string;
  tradeRequestId: string;
  signature: string;
}
export interface FailedExpenseCursor { executedAt: number; id: string }

export interface ExecutionStore {
  save(e: StoredExecution): Promise<void>;
  getByRequestId(tradeRequestId: string): Promise<StoredExecution | null>;
  getBySignature(txSignature: string): Promise<StoredExecution | null>;
  getById(id: string): Promise<StoredExecution | null>;
  recoverBoundSignature(binding: RecoverySignatureBinding): Promise<boolean>;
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
   * MB-00C-R1 (C-05 items 1–3): the failed-fee EXPENSE COMPLETENESS sweep's
   * scan — FAILED executions carrying a chain signature. A crash between the
   * FAILED persist and the expense write used to leave the fee obligation
   * invisible forever (listUnresolved excludes FAILED rows; the repair queue
   * is CONFIRMED-only). Signature-less FAILED rows (the documented
   * pre-broadcast exemption) are NEVER returned. Deterministic executed_at
   * ASC, bounded retrieval — contract parity with listUnresolved.
   */
  listFailedWithSignature(limit: number, after?: FailedExpenseCursor): Promise<StoredExecution[]>;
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
   * MB-00B-R4 (R4-03): returns the explicit BookingConvergenceResult — the
   * caller MUST verify the kind before promoting a proposal or counting a
   * resolution (a zero-row write is never assumed to be success).
   * Throws:
   *   BookingEvidenceConflictError — contradictory immutable booking evidence.
   */
  markBooked(id: string, evidence: ExecutionFillEvidence, bookedAt: number): Promise<BookingConvergenceResult>;
  /**
   * MB-00A: classify a CONFIRMED execution as verified-booked via ledger
   * evidence (position_fills). No timestamp is written — we do not know one.
   * MB-00B-R4 (R4-03): returns the explicit BookingConvergenceResult —
   * LEGACY_VERIFIED only when the persisted classification is verified
   * after the write; REJECTED/UNRESOLVED never falsely report success.
   */
  markLegacyBooked(id: string): Promise<BookingConvergenceResult>;
  /**
   * MB-00B-R5 (R5-01): the ONE authoritative reconciliation convergence
   * transaction — lock + validate the execution and the proposal rows plus
   * the relevant ledger evidence, apply or verify the booking classification,
   * promote the proposal ONLY after the financial convergence is established,
   * verify the affected rows, commit; any failure rolls the whole convergence
   * back. The legacy classification and the proposal promotion are never two
   * separate operations again: the crash window between them is closed.
   *
   * `promotion` carries the SYNCHRONOUS proposal-promotion capability for the
   * in-memory backend (event-loop atomic with the execution write). The
   * durable backend promotes inside its own SQL transaction and ignores it.
   * The in-memory convergence FAILS CLOSED (typed refusal) when the caller
   * cannot offer the capability — a convergence without the ability to
   * promote is never half-applied.
   *
   * Throws:
   *   BookingEvidenceConflictError — contradictory immutable evidence
   *                                  (CANONICAL mode, thrown before any write).
   *   BookingStateMachineViolationError — a canonical stamp on a classified
   *                                  BOOKED_LEGACY row (never writable).
   */
  convergeReconciliation(
    input: ReconciliationConvergenceInput,
    promotion?: SynchronousProposalPromotion | null,
  ): Promise<ReconciliationConvergenceResult>;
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
    // MB-00B-R4 (R4-01): the chain-VERIFIED execution time is part of the
    // immutable evidence contract — a replay claiming a DIFFERENT verified
    // time (both present) is a typed contradiction; a replay without one is
    // less information (the recorded value survives via COALESCE).
    | 'verifiedExecutedAtMs'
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
    | 'bookedAt'
    // MB-00B-R4 (R4-01): the accounting-date uncertainty flag is part of the
    // booking contract — a value contradicting the truth table is a typed
    // refusal.
    | 'accountingDateUncertain';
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
 * MB-00B-R5 (R5-01/R5-02): module-private marker for a proposal-promotion
 * refusal INSIDE the atomic convergence block — the catch maps it to an
 * explicit typed REJECTED result after the rollback, so a refused promotion
 * is never reported as a converged (or counted) resolution.
 */
class ProposalPromotionRefusalError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'ProposalPromotionRefusalError';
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
  // MB-00B-R4 (R4-01): the chain-verified execution time is immutable
  // evidence — a replay claiming a DIFFERENT verified time (both present)
  // is a typed contradiction, never a silent COALESCE. A replay without a
  // verified time is less information (the recorded value survives).
  if (
    ev.verifiedExecutedAtMs !== undefined &&
    incoming.verifiedExecutedAtMs !== undefined &&
    ev.verifiedExecutedAtMs !== incoming.verifiedExecutedAtMs
  ) {
    conflicts.push({
      field: 'verifiedExecutedAtMs',
      existing: String(ev.verifiedExecutedAtMs),
      incoming: String(incoming.verifiedExecutedAtMs),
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

export class InMemoryExecutionStore implements ExecutionStore, AccountingUnresolvedGate, GateParticipatingStore {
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
   *
   * MB-00B-R4 (R4-06 parity): the trusted-caller exception is REMOVED.
   * markLegacyBooked requires POSITIVE authorization: the identity-aware
   * legacy-ledger witness (production wiring derives it from the position
   * ledger — the same facts the durable boundary verifies) is REQUIRED.
   * A store constructed without one refuses every legacy classification
   * with an explicit REJECTED convergence result — an unauthorized
   * classification can never succeed merely because no witness was
   * supplied. Every intentional backend difference is documented in the
   * audit (§12-R4).
   *
   * MB-00B-R3 (migration 023 parity): the durable boundary additionally
   * binds the legacy authorization to the EXACT execution identity and
   * freezes the financial identity/time fields of classified rows:
   *   • the witness receives the FULL execution identity query and applies
   *     the migration-023/024 predicate: a positive identity bind and zero
   *     contradictions against a registered historical legacy fill (a
   *     trade-request-only match authorizes nothing);
   *   • save() refuses to overwrite an existing classified row's financial
   *     identity (booking state, proposal, trade request, signature,
   *     executed_at, booked_at — the in-memory twin of
   *     executions_booked_legacy_identity_immutable and
   *     executions_canonical_time_immutable; the durable backend cannot
   *     even express this shape: save() is an INSERT whose PK conflicts);
   *   • markBooked refuses a BOOKED_LEGACY row (the durable trigger refuses
   *     the booking-timestamp fabrication a canonical stamp would write).
   *
   * MB-00B-R4 (migration 024 parity, R4-01/R4-02/R4-05): save() additionally
   * enforces the shared financial contract for NEW rows — the in-memory
   * twin of the durable boundary's forward-binding objects:
   *   • the accounting-time truth table (R4-01): a canonical BOOKED row's
   *     accountingDateUncertain must be EXACTLY (verifiedExecutedAtMs ===
   *     undefined) — the contradictory accepted state is refused;
   *   • canonical BOOKED completeness (migration 020 parity on INSERT): the
   *     complete canonical fill evidence set is required;
   *   • canonical BOOKED identity (migration 021 parity on INSERT): a
   *     non-empty signature + finite booked_at + proposal/execution identity;
   *   • FAILED is terminal (R4-05): a save that would resurrect a FAILED
   *     row into a bookable state is refused;
   *   • the signature⇒failure contradiction (R4-05): a canonical BOOKED row
   *     whose signature carries a failed-transaction expense is refused
   *     (the witness also exposes expense signatures — the in-memory twin
   *     of the durable expense-ledger cross-check).
   */
  /** MB-00B-R6: the gate this store participates in (set by the constructor). */
  declare readonly accountingGate: AccountingGate;

  constructor(
    private readonly legacyLedgerWitness?: LegacyLedgerWitness,
    /**
     * MB-00B-R6: the accounting transaction gate this store participates in.
     * Defaults to the shared in-memory cluster gate.
     */
    private readonly gate: AccountingGate = sharedInMemoryAccountingGate,
  ) {
    applyAccountingGate(this, this.gate);
  }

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
      // MB-00B-R4 (migration 024 parity, R4-05): the signature⇒failure
      // contradiction — a transaction signature cannot both FAIL (its fee
      // is recorded as an exact expense) and SUCCEED (its fill is booked).
      if (
        e.bookingState === 'BOOKED' &&
        e.txSignature &&
        this.legacyLedgerWitness?.hasFailedTxExpense?.(e.txSignature)
      ) {
        throw new BookingStateMachineViolationError(
          e.id,
          `the transaction signature already carries a verified failed-transaction expense — a transaction cannot both fail and succeed (migration 024 signature⇒failure contradiction guard)`,
        );
      }
    }
    // MB-00B-R4 (migration 024 parity, R4-05): FAILED is TERMINAL — a save
    // that would resurrect a FAILED row into a bookable state is refused
    // exactly like the durable executions_failed_terminal trigger.
    const existingForTerminality = this.byId.get(e.id);
    if (
      existingForTerminality &&
      existingForTerminality.status === 'FAILED' &&
      e.status !== 'FAILED'
    ) {
      throw new BookingStateMachineViolationError(
        e.id,
        `status=FAILED is terminal — a landed-failed transaction can never be resurrected into a bookable state (migration 024)`,
      );
    }
    // MB-00B-R4 (migration 024 parity, R4-01): the accounting-time truth
    // table — a canonical BOOKED row's uncertainty is EXACTLY "no verified
    // chain time" (verified_executed_at IS NULL). The contradictory
    // previously-accepted state (verified absent + uncertainty FALSE, or
    // verified present + uncertainty TRUE) is refused at the persistence
    // boundary. MB-00B-R4 (migration 020/021 parity on INSERT): a NEW
    // canonical BOOKED row carries the complete canonical fill evidence,
    // a non-empty signature and a finite booking timestamp.
    if (e.bookingState === 'BOOKED') {
      const expectedUncertain = e.fillEvidence?.verifiedExecutedAtMs === undefined;
      if ((e.accountingDateUncertain ?? false) !== expectedUncertain) {
        throw new BookingEvidenceConflictError(e.id, [
          {
            field: 'accountingDateUncertain',
            existing: String(e.accountingDateUncertain ?? false),
            incoming: `accounting_date_uncertain = (verified_executed_at IS NULL) = ${expectedUncertain} (migration 024 truth table)`,
          },
        ]);
      }
      const missing = missingCanonicalBookingEvidenceFields(
        e.fillEvidence ?? ({} as ExecutionFillEvidence),
      );
      if (missing.length > 0) {
        throw new BookingEvidenceConflictError(e.id, [
          {
            field: 'canonicalCompleteness',
            existing: `canonical booking evidence missing: ${missing.join(', ')}`,
            incoming: 'complete canonical evidence (migration 020 booking contract)',
          },
        ]);
      }
      if (!e.txSignature || e.txSignature === '') {
        throw new BookingEvidenceConflictError(e.id, [
          {
            field: 'txSignature',
            existing: e.txSignature ?? 'null',
            incoming:
              'non-empty transaction signature (migration 021 canonical-booked identity contract)',
          },
        ]);
      }
      if (!Number.isFinite(e.bookedAt ?? NaN)) {
        throw new BookingEvidenceConflictError(e.id, [
          {
            field: 'bookedAt',
            existing: String(e.bookedAt),
            incoming:
              'a finite booking timestamp (migration 021 canonical-booked identity contract)',
          },
        ]);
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

  private attempts?: InMemoryTransactionAttemptStore;

  /** Pair one concrete attempt store with this in-memory execution store. */
  linkAttemptStore(attempts: InMemoryTransactionAttemptStore): void {
    if (this.attempts && this.attempts !== attempts) throw new Error('Execution store already paired with a different attempt store');
    this.attempts = attempts;
  }

  getTerminalWitness(id: string): StoredExecution | null {
    return this.clone(this.byId.get(id));
  }

  async recoverBoundSignature(binding: RecoverySignatureBinding): Promise<boolean> {
    const attempt = this.attempts?.getRecoveryAttempt(binding.attemptId);
    if (!attempt || attempt.executionId !== binding.executionId ||
        attempt.tradeRequestId !== binding.tradeRequestId || attempt.proposalId !== binding.proposalId ||
        attempt.signature !== binding.signature ||
        !['BROADCAST_STARTED','SIGNATURE_RETURNED','AMBIGUOUS'].includes(attempt.phase) ||
        (attempt.tradingMode === 'live' && !attempt.walletPubkey?.trim())) return false;
    const row = this.byId.get(binding.executionId);
    if (!row || row.proposalId !== binding.proposalId || row.tradeRequestId !== binding.tradeRequestId ||
        !binding.signature || !['SUBMITTED','UNKNOWN'].includes(row.status) ||
        row.bookedAt || row.bookingState || row.fillEvidence) return false;
    if (row.txSignature === binding.signature) return true;
    if (row.txSignature !== null || this.bySignature.has(binding.signature)) return false;
    this.byId.set(row.id, { ...row, txSignature: binding.signature });
    this.bySignature.set(binding.signature, row.id);
    return true;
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

  async listFailedWithSignature(limit: number, after?: FailedExpenseCursor): Promise<StoredExecution[]> {
    // MB-00C-R1 (C-05 items 1–3): FAILED rows carrying a chain signature —
    // the expense-completeness sweep's scan. A whitespace-only signature is
    // treated as absent (the documented pre-broadcast exemption class).
    // Deterministic executed_at ASC — identical semantics to the Postgres
    // store (MB-00A contract parity). JS sort is stable, so insertion order
    // breaks exact ties.
    return this.byIdOrder
      .map((id) => this.byId.get(id)!)
      .filter(
        (e) =>
          e.status === 'FAILED' &&
          !!e.txSignature &&
          e.txSignature.trim() !== '',
      )
      .filter(e => !after || e.executedAt > after.executedAt || (e.executedAt === after.executedAt && e.id > after.id))
      .sort((a, b) => a.executedAt - b.executedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, limit)
      .map((e) => this.clone(e)!);
  }

  async markBooked(id: string, evidence: ExecutionFillEvidence, bookedAt: number): Promise<BookingConvergenceResult> {
    const e = this.byId.get(id);
    // MB-00B-R4 (R4-03): a missing target is UNRESOLVED — never a false
    // success.
    if (!e) return { kind: 'UNRESOLVED', reason: 'EXECUTION_NOT_FOUND' };
    // Quarantined rows (UNKNOWN) are immutable until a human resolves them —
    // never un-quarantined, never given fresh booking evidence (Rule 30).
    // The quarantine check PRECEDES conflict detection: an attempt to book
    // a quarantined row is an explicit REJECTED convergence, never a write.
    if (e.bookingState === 'UNKNOWN') {
      return { kind: 'REJECTED', reason: 'BOOKING_EXECUTION_QUARANTINED' };
    }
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
    // MB-00B-R4 (R4-01): includes the verified-execution-time field.
    const conflicts = detectBookingEvidenceConflicts(e, evidence);
    if (conflicts.length > 0) throw new BookingEvidenceConflictError(id, conflicts);
    // Idempotent replay: the row already carries the verified canonical
    // booking — re-read and report it explicitly (R4-03).
    if (e.bookedAt && e.bookingState === 'BOOKED') {
      return { kind: 'ALREADY_BOOKED' };
    }
    // COALESCE semantics: identical replay is a no-op; existing evidence,
    // timestamp and classification are never overwritten.
    const mergedBookingState = e.bookingState ?? 'BOOKED';
    const mergedEvidence = e.fillEvidence ?? { ...evidence };
    // The completeness/identity validations (migration 020/021 parity) and
    // the merge construction are SHARED with the R5 atomic convergence — one
    // definition inside buildCanonicalMergedRow, so the convergence can never
    // diverge from markBooked.
    const merged = this.buildCanonicalMergedRow(id, e, evidence, bookedAt, mergedBookingState, mergedEvidence);
    this.byId.set(id, merged);
    return { kind: 'BOOKED' };
  }

  /**
   * MB-00B-R5 (R5-01): the canonical merged row construction — the SINGLE
   * definition shared by markBooked and convergeReconciliation (COALESCE
   * semantics, the migration-024 truth table, complete canonical evidence).
   * Callers must have already run the A-02 conflict detection and the
   * already-booked idempotency gate.
   */
  private buildCanonicalMergedRow(
    id: string,
    e: StoredExecution,
    evidence: ExecutionFillEvidence,
    bookedAt: number,
    mergedBookingState: BookingState,
    mergedEvidence: ExecutionFillEvidence,
  ): StoredExecution {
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
    return {
      ...e,
      status: 'CONFIRMED',
      error: undefined,
      bookedAt: e.bookedAt ?? bookedAt,
      bookingState: mergedBookingState,
      fillEvidence: mergedEvidence,
      // MB-00B-R4 (R4-01, migration 024 truth-table parity): uncertainty is
      // EXACTLY "no chain-verified execution time" — identical to the
      // durable markBooked's resulting-verified CASE expression.
      accountingDateUncertain:
        (mergedEvidence.verifiedExecutedAtMs ?? e.fillEvidence?.verifiedExecutedAtMs) === undefined,
    };
  }

  async markLegacyBooked(id: string): Promise<BookingConvergenceResult> {
    const e = this.byId.get(id);
    // MB-00B-R4 (R4-03): a missing target is UNRESOLVED — never a false
    // success.
    if (!e) return { kind: 'UNRESOLVED', reason: 'EXECUTION_NOT_FOUND' };
    // Quarantined rows stay untouched (same immutability rule as markBooked).
    if (e.bookingState === 'UNKNOWN') {
      return { kind: 'REJECTED', reason: 'BOOKING_EXECUTION_QUARANTINED' };
    }
    // Already-classified rows: the persisted state is VERIFIED before it is
    // reported as converged (R4-03: an already-classified matching row may
    // be treated as successful only after its persisted state is verified —
    // the classification could only have been written by the authorized
    // paths, which the durable boundary enforces and this store guards).
    if (e.bookingState === 'BOOKED') {
      // A canonical booking is never converged as legacy.
      return { kind: 'ALREADY_BOOKED' };
    }
    if (e.bookingState === 'BOOKED_LEGACY') {
      return { kind: 'LEGACY_VERIFIED' };
    }
    // MB-00B-R4 (R4-06, migration 022/023/024 parity): BOOKED_LEGACY is
    // reserved for the accepted classification paths — POSITIVE
    // authorization is REQUIRED. The identity-aware witness applies the
    // full migration-023/024 predicate (positive bind + zero contradictions
    // against a registered historical legacy fill). Without a witness the
    // store has NO ledger visibility and refuses explicitly — a zero-row
    // or witness-less call is never assumed to mean success.
    if (!this.legacyLedgerWitness) {
      return { kind: 'REJECTED', reason: 'NO_LEGACY_LEDGER_WITNESS' };
    }
    const authorized = await this.legacyLedgerWitness.hasLegacyFillForExecution({
      executionId: e.id,
      tradeRequestId: e.tradeRequestId,
      txSignature: e.txSignature,
      proposalId: e.proposalId,
      fillSide: e.fillEvidence?.fillSide ?? null,
    });
    if (!authorized) {
      return {
        kind: 'REJECTED',
        reason: 'NO_IDENTITY_BOUND_REGISTERED_LEGACY_EVIDENCE',
      };
    }
    // No timestamp: we only KNOW the ledger evidence, not when it happened.
    this.byId.set(id, {
      ...e,
      bookingState: e.bookingState ?? 'BOOKED_LEGACY',
      fillEvidence: e.fillEvidence ?? null,
    });
    // Verify the persisted state after the write (R4-03: durable success is
    // verified, never assumed).
    const after = this.byId.get(id);
    if (after?.bookingState !== 'BOOKED_LEGACY') {
      return { kind: 'UNRESOLVED', reason: 'CLASSIFICATION_NOT_PERSISTED' };
    }
    return { kind: 'LEGACY_VERIFIED' };
  }

  /**
   * MB-00B-R5 (R5-04): deep state capture for rollback. Every write path on
   * this store REPLACES the row object (never mutates in place), so
   * clone-level row copies fully capture the observable state.
   */
  captureRollbackState(): unknown {
    return {
      byId: new Map([...this.byId].map(([k, v]) => [k, this.clone(v)!])),
      byRequest: new Map(this.byRequest),
      bySignature: new Map(this.bySignature),
      byIdOrder: [...this.byIdOrder],
    };
  }

  restoreRollbackState(state: unknown): void {
    const s = state as {
      byId: Map<string, StoredExecution>;
      byRequest: Map<string, string>;
      bySignature: Map<string, string>;
      byIdOrder: string[];
    };
    this.byId.clear();
    for (const [k, v] of s.byId) this.byId.set(k, this.clone(v)!);
    this.byRequest.clear();
    for (const [k, v] of s.byRequest) this.byRequest.set(k, v);
    this.bySignature.clear();
    for (const [k, v] of s.bySignature) this.bySignature.set(k, v);
    this.byIdOrder.length = 0;
    this.byIdOrder.push(...s.byIdOrder);
  }

  /**
   * MB-00B-R5 (R5-01): the ATOMIC RECONCILIATION CONVERGENCE — one
   * authoritative operation that validates the execution AND the proposal,
   * applies or verifies the booking classification, promotes the proposal
   * ONLY after the financial convergence is established, verifies the
   * affected rows and commits. The in-memory backend has no cross-store
   * transaction: the atomic block is (a) full validation BEFORE any write,
   * (b) a single SYNCHRONOUS write section with no intervening await
   * (event-loop atomic), (c) a pre-state snapshot restore when a fault or a
   * promotion refusal occurs between the execution write and the promotion —
   * a refused convergence never leaves a classified execution with an
   * unpromoted proposal (the historical crash window is closed).
   */
  async convergeReconciliation(
    input: ReconciliationConvergenceInput,
    promotion?: SynchronousProposalPromotion | null,
  ): Promise<ReconciliationConvergenceResult> {
    const fault = (stage: ReconciliationConvergenceStage): void => {
      if (input.faultAt === stage) throw new Error(`FAULT_INJECTED:${stage}`);
    };
    fault('lock');
    // MB-00B-R6/R7: the promotion target is a PARTICIPATING store of the
    // convergence envelope (its synchronous promotion and rollback snapshot
    // run inside the execution store's transaction). THE canonical coherence
    // resolver verifies that it participates in the SAME accounting gate —
    // a target WITHOUT a gate or with a DIFFERENT gate is a typed refusal
    // BEFORE any snapshot or write (fail closed, never a duck-typed crash
    // mid-envelope; MB-00B-R7).
    const promo = promotion ?? null;
    if (promo) {
      const coherence = gateCoherence([
        { label: 'executions', store: this },
        { label: 'promotion target', store: promo },
      ]);
      if (!coherence.coherent) {
        return { kind: 'REJECTED', reason: 'GATE_MISCONFIGURED' };
      }
    }
    const e = this.byId.get(input.executionId);
    if (!e) return { kind: 'UNRESOLVED', reason: 'EXECUTION_NOT_FOUND' };
    // Quarantined rows are immutable until a human resolves them.
    if (e.bookingState === 'UNKNOWN') {
      return { kind: 'REJECTED', reason: 'BOOKING_EXECUTION_QUARANTINED' };
    }
    fault('validate');
    // R5-02: the proposal is validated BEFORE any write. A missing proposal
    // or a non-bookable state is an explicit typed refusal — never a
    // half-applied convergence and never a counted resolution.
    if (!promo) {
      return { kind: 'REJECTED', reason: 'NO_PROMOTION_TARGET' };
    }
    const proposalStatus = promo.getProposalStatusSync(e.proposalId);
    if (proposalStatus === null) {
      return { kind: 'REJECTED', reason: 'PROPOSAL_NOT_FOUND' };
    }
    if (proposalStatus !== 'EXECUTED' && !PROMOTABLE_PROPOSAL_STATES.includes(proposalStatus)) {
      return { kind: 'REJECTED', reason: `PROPOSAL_NOT_BOOKABLE(status=${proposalStatus})` };
    }

    // Classification decision (pure reads — no write yet).
    let classification: 'BOOKED' | 'ALREADY_BOOKED' | 'LEGACY_VERIFIED';
    let executionWrite: StoredExecution | null = null;
    let expectedState: BookingState;
    if (input.mode === 'LEGACY') {
      if (e.bookingState === 'BOOKED') {
        // A canonical booking is never converged as legacy — but the row IS
        // financially complete, so the promotion may proceed (idempotent).
        classification = 'ALREADY_BOOKED';
        expectedState = 'BOOKED';
      } else if (e.bookingState === 'BOOKED_LEGACY') {
        classification = 'LEGACY_VERIFIED';
        expectedState = 'BOOKED_LEGACY';
      } else {
        // booking_state NULL: the identity-aware witness authorizes (the
        // migration-022/023/024 predicate; without positive authorization
        // the convergence is refused — nothing written).
        if (!this.legacyLedgerWitness) {
          return { kind: 'REJECTED', reason: 'NO_LEGACY_LEDGER_WITNESS' };
        }
        const authorized = await this.legacyLedgerWitness.hasLegacyFillForExecution({
          executionId: e.id,
          tradeRequestId: e.tradeRequestId,
          txSignature: e.txSignature,
          proposalId: e.proposalId,
          fillSide: e.fillEvidence?.fillSide ?? null,
        });
        if (!authorized) {
          return { kind: 'REJECTED', reason: 'NO_IDENTITY_BOUND_REGISTERED_LEGACY_EVIDENCE' };
        }
        // Re-read after the await — a concurrent convergence may have won.
        const eNow = this.byId.get(input.executionId);
        if (!eNow) return { kind: 'UNRESOLVED', reason: 'EXECUTION_NOT_FOUND' };
        if (eNow.bookingState === 'UNKNOWN') {
          return { kind: 'REJECTED', reason: 'BOOKING_EXECUTION_QUARANTINED' };
        }
        if (eNow.bookingState === 'BOOKED') {
          classification = 'ALREADY_BOOKED';
          expectedState = 'BOOKED';
        } else if (eNow.bookingState === 'BOOKED_LEGACY') {
          classification = 'LEGACY_VERIFIED';
          expectedState = 'BOOKED_LEGACY';
        } else {
          // The classification write: NO timestamp is fabricated; the network
          // confirmation is finalized durably WITH the classification.
          classification = 'LEGACY_VERIFIED';
          expectedState = 'BOOKED_LEGACY';
          executionWrite = { ...eNow, status: 'CONFIRMED', error: undefined, bookingState: 'BOOKED_LEGACY' };
        }
      }
    } else {
      // CANONICAL mode: the A-02 conflict detection precedes ANY write (a
      // contradictory replay is a typed refusal, original evidence kept);
      // the merge construction is the SHARED markBooked definition.
      const conflicts = detectBookingEvidenceConflicts(e, input.evidence);
      if (conflicts.length > 0) throw new BookingEvidenceConflictError(input.executionId, conflicts);
      if (e.bookingState === 'BOOKED_LEGACY') {
        throw new BookingStateMachineViolationError(
          input.executionId,
          'booking_state=BOOKED_LEGACY is immutable (migration 023): a legacy classification never gains a canonical booking timestamp or evidence — the classification is converged only through markLegacyBooked',
        );
      }
      if (e.bookedAt && e.bookingState === 'BOOKED') {
        classification = 'ALREADY_BOOKED';
        expectedState = 'BOOKED';
        // Idempotent status finalization (the COALESCE row itself is already
        // complete — the write below is a verified no-op replay).
        executionWrite = { ...e, status: 'CONFIRMED', error: undefined };
      } else {
        classification = 'BOOKED';
        expectedState = 'BOOKED';
        const mergedBookingState = e.bookingState ?? 'BOOKED';
        const mergedEvidence = e.fillEvidence ?? { ...input.evidence };
        executionWrite = this.buildCanonicalMergedRow(
          input.executionId, e, input.evidence, input.bookedAt, mergedBookingState, mergedEvidence,
        );
      }
    }

    // ── The ATOMIC BLOCK: synchronous, no awaits between the writes ──
    const execSnapshot = this.captureRollbackState();
    const proposalSnapshot = promo.captureRollbackState();
    try {
      fault('classification');
      if (executionWrite) {
        this.byId.set(input.executionId, executionWrite);
      }
      fault('promotion');
      const promotionOutcome = promo.promoteToExecutedSync(e.proposalId);
      if (promotionOutcome === 'NOT_FOUND') {
        throw new ProposalPromotionRefusalError('PROPOSAL_NOT_FOUND');
      }
      if (promotionOutcome === 'REFUSED_NON_BOOKABLE') {
        throw new ProposalPromotionRefusalError(
          `PROPOSAL_NOT_BOOKABLE(status=${promo.getProposalStatusSync(e.proposalId)})`,
        );
      }
      fault('verify');
      const after = this.byId.get(input.executionId);
      if (
        !after ||
        after.bookingState !== expectedState ||
        after.status !== 'CONFIRMED' ||
        (input.mode === 'CANONICAL' && classification === 'BOOKED' && !after.bookedAt)
      ) {
        throw new Error(
          `BOOKING_CONVERGENCE_NOT_PERSISTED(id=${input.executionId}: the convergence did not persist)`,
        );
      }
      fault('commit');
      return {
        kind: 'CONVERGED',
        classification,
        proposalPromoted: promotionOutcome === 'PROMOTED',
      };
    } catch (err) {
      // Any failure ROLLS BACK the whole convergence — both stores return to
      // their exact pre-convergence state.
      this.restoreRollbackState(execSnapshot);
      promo.restoreRollbackState(proposalSnapshot);
      if (err instanceof ProposalPromotionRefusalError) {
        return { kind: 'REJECTED', reason: err.reason };
      }
      throw err;
    }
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
  accounting_date_uncertain: boolean;
}

export class PostgresExecutionStore implements ExecutionStore, AccountingUnresolvedGate {
  constructor(private readonly pool: Pool) {}

  async save(e: StoredExecution): Promise<void> {
    // MB-00A: the FULL StoredExecution shape round-trips (contract parity with
    // the in-memory store — booking classification, timestamps and fill
    // evidence are never silently dropped at the persistence boundary).
    // MB-00B-R4 (R4-01): the chain-verified execution time and the explicit
    // accounting-date uncertainty flag are part of that shape — they were
    // previously dropped here, which let a classified row lose its verified
    // time and masked uncertainty. The uncertainty flag defaults to the
    // truth-table value for a classified row (never contradictory with
    // migration 024's executions_accounting_time_binding_check).
    const uncertainty =
      e.accountingDateUncertain ??
      (e.bookingState === 'BOOKED'
        ? e.fillEvidence?.verifiedExecutedAtMs === undefined
        : false);
    await this.pool.query(
      `INSERT INTO executions
         (id, proposal_id, trade_request_id, tx_signature, status, error, executed_at,
          booked_at, booking_state, filled_amount_sol, filled_token_amount, filled_token_amount_raw, fill_side,
          filled_lamports, fee_lamports, token_decimals,
          consideration_lamports, rent_lamports, wallet_delta_lamports, other_flow_lamports, token_delta_raw,
          verified_executed_at, accounting_date_uncertain)
       VALUES ($1,$2,$3,$4,$5,$6, to_timestamp($7/1000.0),
               to_timestamp($8/1000.0), $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21,
               to_timestamp($22/1000.0), $23)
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
        e.fillEvidence?.verifiedExecutedAtMs ?? null,
        uncertainty,
      ],
    );
  }

  async recoverBoundSignature(binding: RecoverySignatureBinding): Promise<boolean> {
    // The durable boundary verifies the original attempt and execution
    // identities together. No overwrite, no evidence or amount mutation.
    try {
      const result = await this.pool.query(
        `UPDATE executions e SET tx_signature = $5
          WHERE e.id = $2 AND e.proposal_id = $3 AND e.trade_request_id = $4
            AND e.status IN ('UNKNOWN','SUBMITTED') AND e.booked_at IS NULL
            AND e.booking_state IS NULL AND e.fill_side IS NULL
            AND (e.tx_signature IS NULL OR e.tx_signature = $5)
            AND EXISTS (SELECT 1 FROM transaction_attempts a
               WHERE a.id = $1 AND a.execution_id = e.id AND a.proposal_id = e.proposal_id
                 AND a.trade_request_id = e.trade_request_id AND a.signature = $5
                 AND a.phase IN ('BROADCAST_STARTED','SIGNATURE_RETURNED','AMBIGUOUS')
                 AND (a.trading_mode <> 'live' OR NULLIF(btrim(a.wallet_pubkey), '') IS NOT NULL))`,
        [binding.attemptId, binding.executionId, binding.proposalId, binding.tradeRequestId, binding.signature],
      );
      return result.rowCount === 1;
    } catch (err) {
      if ((err as { code?: string }).code === '23505') return false;
      throw err;
    }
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

  async listFailedWithSignature(limit: number, after?: FailedExpenseCursor): Promise<StoredExecution[]> {
    // MB-00C-R1 (C-05 items 1–3): FAILED rows carrying a chain signature —
    // the expense-completeness sweep's scan. Signature emptiness uses
    // migration 022's full whitespace set (space, tab, LF, CR — spelled as
    // chr() concatenation, semantically identical to the btrim binding the
    // boundary uses) — the signature-less pre-broadcast exemption class is
    // never returned. Deterministic executed_at ASC — identical semantics
    // to the in-memory store (MB-00A contract parity).
    const cursorSql = after ? 'AND (executed_at, id) > (SELECT executed_at, id FROM executions WHERE id = $2::uuid)' : '';
    const res = await this.pool.query<ExecutionRow>(
      `SELECT * FROM executions
       WHERE status = 'FAILED'
             AND tx_signature IS NOT NULL
             AND btrim(tx_signature, chr(32) || chr(9) || chr(10) || chr(13)) <> ''
       ${cursorSql} ORDER BY executed_at ASC, id ASC LIMIT $1`,
      after ? [limit, after.id] : [limit],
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
  async markBooked(id: string, evidence: ExecutionFillEvidence, bookedAt: number): Promise<BookingConvergenceResult> {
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
        // MB-00B-R4 (R4-03): an explicit UNRESOLVED — never a false success.
        await client.query('COMMIT');
        finished = true;
        return { kind: 'UNRESOLVED', reason: 'EXECUTION_NOT_FOUND' };
      }
      const existing = this.row(cur.rows[0]);

      // Quarantined rows (UNKNOWN) are immutable until a human resolves them
      // — no store method may un-quarantine a row or attach fresh booking
      // evidence to it (Rule 30: never fabricate financial evidence).
      if (existing.bookingState === 'UNKNOWN') {
        await client.query('COMMIT');
        finished = true;
        return { kind: 'REJECTED', reason: 'BOOKING_EXECUTION_QUARANTINED' };
      }

      // Acceptance item A-02: contradictory immutable evidence → typed
      // error, ROLLBACK, no write. Original evidence preserved verbatim.
      // MB-00B-R4 (R4-01): includes the verified-execution-time field.
      const conflicts = detectBookingEvidenceConflicts(existing, evidence);
      if (conflicts.length > 0) {
        throw new BookingEvidenceConflictError(id, conflicts);
      }

      // Idempotent replay: the row already carries the verified canonical
      // booking — report it explicitly after the persisted-state read (R4-03:
      // an already-classified matching row is successful only after its
      // persisted state is verified).
      if (existing.bookedAt && existing.bookingState === 'BOOKED') {
        await client.query('COMMIT');
        finished = true;
        return { kind: 'ALREADY_BOOKED' };
      }

      // COALESCE semantics: identical replay is a no-op; existing evidence,
      // timestamp and classification are never overwritten.
      // MB-00B-R4 (R4-01, migration 024 truth table): the uncertainty flag
      // is EXACTLY "the resulting verified_executed_at IS NULL" — computed
      // from the COALESCE result so the initial booking writes TRUE when no
      // chain-verified time exists and every replay stays byte-identical
      // (the flag was previously never written here, which left the
      // contradictory FALSE-without-verified-time shape writable).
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
               verified_executed_at = COALESCE(verified_executed_at, to_timestamp($15/1000.0)),
               accounting_date_uncertain =
                 (COALESCE(executions.verified_executed_at, to_timestamp($15/1000.0)) IS NULL)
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

      // MB-00B-R4 (R4-03): verify the persisted state after the write — the
      // durable success is read back, never assumed.
      const after = await client.query<ExecutionRow>(
        'SELECT * FROM executions WHERE id = $1',
        [id],
      );
      const persisted = after.rows[0];
      if (!persisted || !persisted.booked_at || persisted.booking_state !== 'BOOKED') {
        throw new Error(
          `BOOKING_CONVERGENCE_NOT_PERSISTED(id=${id}: the canonical booking stamp did not persist)`,
        );
      }

      await client.query('COMMIT');
      finished = true;
      return existing.bookedAt ? { kind: 'ALREADY_BOOKED' } : { kind: 'BOOKED' };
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

  async markLegacyBooked(id: string): Promise<BookingConvergenceResult> {
    // Classification only — no booking timestamp is fabricated here.
    //
    // MB-00B-R4 (R4-03): the EXPLICIT CONVERGENCE CONTRACT. The previous
    // void-returning implementation could affect zero rows and still return
    // "successfully" — the reconciliation runner could report resolution
    // before financial convergence existed. Now: the row is LOCKED, the
    // pre-state determines the outcome, the write's affected-row count and
    // the persisted post-state are VERIFIED, and the result is typed:
    //   LEGACY_VERIFIED — classified (or already classified) against an
    //                     identity-bound, REGISTERED legacy fill, verified
    //                     by re-read after the write.
    //   ALREADY_BOOKED  — the row already carries the canonical booking
    //                     (never converged as legacy).
    //   REJECTED        — quarantine, missing authorization (the migration
    //                     023/024 identity-bound REGISTERED-fill predicate)
    //                     or a boundary refusal (the database trigger's
    //                     exception aborts the transaction and surfaces here
    //                     as a thrown error — never swallowed into success).
    //   UNRESOLVED      — missing execution or a classification that did
    //                     not persist.
    const client = await this.pool.connect();
    let finished = false;
    try {
      await client.query('BEGIN');

      // Lock the row first: concurrent convergence attempts serialize here
      // and each re-reads the committed state of its predecessor.
      const cur = await client.query<ExecutionRow>(
        'SELECT * FROM executions WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (cur.rows.length === 0) {
        await client.query('COMMIT');
        finished = true;
        return { kind: 'UNRESOLVED', reason: 'EXECUTION_NOT_FOUND' };
      }
      const before = cur.rows[0];
      if (before.booking_state === 'UNKNOWN') {
        await client.query('COMMIT');
        finished = true;
        return { kind: 'REJECTED', reason: 'BOOKING_EXECUTION_QUARANTINED' };
      }
      if (before.booking_state === 'BOOKED') {
        // A canonical booking is never converged as legacy — the canonical
        // booking service remains the authoritative owner of completion.
        await client.query('COMMIT');
        finished = true;
        return { kind: 'ALREADY_BOOKED' };
      }
      if (before.booking_state === 'BOOKED_LEGACY') {
        // Already classified: the persisted state IS the verified evidence
        // (the classification could only have been written through the
        // authorized paths — migrations 022/023/024 enforce that at the
        // boundary). Verified by read, reported explicitly.
        await client.query('COMMIT');
        finished = true;
        return { kind: 'LEGACY_VERIFIED' };
      }

      // MB-00B-R3 (migration 023) + MB-00B-R4 (migration 024): the
      // authorization is IDENTITY-BOUND and, from migration 024 on,
      // REGISTRY-BOUND — the fill must positively bind to THIS execution
      // (execution_id match, or an exact signature match over the full
      // whitespace set), tolerate zero identity contradictions, AND be a
      // registered migration-era historical row. This is the store-level
      // twin of the database triggers; the triggers remain the authoritative
      // boundary and this EXISTS guard keeps the store contract fail-closed
      // on its own.
      //
      // SCHEMA-VERSION ADAPTATION (documented, audit §12-R4): the registry
      // table exists only from migration 024. The probe runs FIRST and the
      // guard SQL is selected accordingly, so the SAME binary runs against
      // the full 024 schema (registry-bound — the authoritative contract)
      // and against a pre-024 schema (the exact migration-023 identity-bound
      // contract, which that boundary enforced). A missing registry NEVER
      // widens anything: the 023 identity binding still applies in full, and
      // a pre-024 schema has no way to mint a registered legacy fill anyway.
      // (The probe is a separate statement because the planner resolves all
      // referenced relations upfront — a to_regclass guard INSIDE one
      // statement would still fail to plan on a pre-024 schema.)
      const registryProbe = await client.query<{ present: boolean }>(
        `SELECT to_regclass('mb00b_r4_legacy_fill_registry') IS NOT NULL AS present`,
      );
      const registryBound = registryProbe.rows[0].present;
      const updated = await client.query(
        registryBound
          ? `UPDATE executions SET booking_state = 'BOOKED_LEGACY'
         WHERE id = $1
           AND booking_state IS NULL
           AND EXISTS (
             SELECT 1
               FROM position_fills f
               JOIN mb00b_r4_legacy_fill_registry r ON r.fill_id = f.id
               JOIN trade_proposals tp ON tp.id = executions.proposal_id
              WHERE f.trade_request_id = executions.trade_request_id
                AND f.booking_provenance = 'LEGACY'
                AND (
                      (f.execution_id IS NOT NULL AND f.execution_id = executions.id)
                      OR
                      (f.signature IS NOT NULL AND btrim(f.signature, chr(32) || chr(9) || chr(10) || chr(13)) <> ''
                       AND executions.tx_signature IS NOT NULL AND btrim(executions.tx_signature, chr(32) || chr(9) || chr(10) || chr(13)) <> ''
                       AND f.signature = executions.tx_signature)
                    )
                AND (f.execution_id IS NULL OR f.execution_id = executions.id)
                AND (f.signature IS NULL OR btrim(f.signature, chr(32) || chr(9) || chr(10) || chr(13)) = ''
                     OR executions.tx_signature IS NULL OR btrim(executions.tx_signature, chr(32) || chr(9) || chr(10) || chr(13)) = ''
                     OR f.signature = executions.tx_signature)
                AND (f.token_mint IS NULL OR f.token_mint = tp.token_mint)
                AND f.side = tp.side
                AND (executions.fill_side IS NULL OR executions.fill_side = f.side)
           )`
          : `UPDATE executions SET booking_state = 'BOOKED_LEGACY'
         WHERE id = $1
           AND booking_state IS NULL
           AND EXISTS (
             SELECT 1
               FROM position_fills f
               JOIN trade_proposals tp ON tp.id = executions.proposal_id
              WHERE f.trade_request_id = executions.trade_request_id
                AND f.booking_provenance = 'LEGACY'
                AND (
                      (f.execution_id IS NOT NULL AND f.execution_id = executions.id)
                      OR
                      (f.signature IS NOT NULL AND btrim(f.signature, chr(32) || chr(9) || chr(10) || chr(13)) <> ''
                       AND executions.tx_signature IS NOT NULL AND btrim(executions.tx_signature, chr(32) || chr(9) || chr(10) || chr(13)) <> ''
                       AND f.signature = executions.tx_signature)
                    )
                AND (f.execution_id IS NULL OR f.execution_id = executions.id)
                AND (f.signature IS NULL OR btrim(f.signature, chr(32) || chr(9) || chr(10) || chr(13)) = ''
                     OR executions.tx_signature IS NULL OR btrim(executions.tx_signature, chr(32) || chr(9) || chr(10) || chr(13)) = ''
                     OR f.signature = executions.tx_signature)
                AND (f.token_mint IS NULL OR f.token_mint = tp.token_mint)
                AND f.side = tp.side
                AND (executions.fill_side IS NULL OR executions.fill_side = f.side)
           )`,
        [id],
      );
      if (updated.rowCount !== 1) {
        // Zero rows: no authorization, no convergence — an explicit typed
        // REJECTED, never an assumed success.
        await client.query('COMMIT');
        finished = true;
        return {
          kind: 'REJECTED',
          reason: 'NO_IDENTITY_BOUND_REGISTERED_LEGACY_EVIDENCE',
        };
      }

      // Verify the persisted post-state (R4-03: durable success is verified).
      const after = await client.query<ExecutionRow>(
        'SELECT * FROM executions WHERE id = $1',
        [id],
      );
      const persisted = after.rows[0];
      if (!persisted || persisted.booking_state !== 'BOOKED_LEGACY') {
        throw new Error(
          `BOOKING_CONVERGENCE_NOT_PERSISTED(id=${id}: the legacy classification did not persist)`,
        );
      }

      await client.query('COMMIT');
      finished = true;
      return { kind: 'LEGACY_VERIFIED' };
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

  /**
   * MB-00B-R5 (R5-01): the ATOMIC RECONCILIATION CONVERGENCE — ONE
   * authoritative PostgreSQL transaction. Locks the execution row and the
   * proposal row (SELECT … FOR UPDATE), validates the booking preconditions
   * (quarantine, proposal existence/bookability, A-02 evidence conflicts),
   * applies or verifies the booking classification, promotes the proposal
   * ONLY after the financial convergence is established, verifies the
   * affected rows, and commits. Any failure — a typed refusal, a thrown
   * conflict, a fault-injected or real database error — ROLLS BACK the
   * whole convergence: the legacy classification and the proposal promotion
   * are never two separate operations again, so the historical crash window
   * (a classified execution with an unpromoted proposal) is closed. The
   * network confirmation (status CONFIRMED) is finalized durably WITH the
   * classification; a refused convergence leaves the obligation exactly as
   * visible as before.
   *
   * The registry probe + the identity-bound LEGACY predicate are byte-
   * identical to markLegacyBooked (schema-version adaptation preserved);
   * the CANONICAL UPDATE is byte-identical to markBooked (COALESCE + the
   * migration-024 truth table). The `promotion` capability parameter is
   * IGNORED here — the durable backend promotes inside this transaction.
   */
  async convergeReconciliation(
    input: ReconciliationConvergenceInput,
    _promotion?: SynchronousProposalPromotion | null,
  ): Promise<ReconciliationConvergenceResult> {
    const fault = (stage: ReconciliationConvergenceStage): void => {
      if (input.faultAt === stage) throw new Error(`FAULT_INJECTED:${stage}`);
    };
    const client = await this.pool.connect();
    let finished = false;
    try {
      await client.query('BEGIN');
      fault('lock');

      // Lock the execution row first: concurrent convergence attempts
      // serialize here and each re-reads the committed state of its
      // predecessor.
      const cur = await client.query<ExecutionRow>(
        'SELECT * FROM executions WHERE id = $1 FOR UPDATE',
        [input.executionId],
      );
      if (cur.rows.length === 0) {
        await client.query('COMMIT');
        finished = true;
        return { kind: 'UNRESOLVED', reason: 'EXECUTION_NOT_FOUND' };
      }
      const existing = this.row(cur.rows[0]);
      if (existing.bookingState === 'UNKNOWN') {
        await client.query('COMMIT');
        finished = true;
        return { kind: 'REJECTED', reason: 'BOOKING_EXECUTION_QUARANTINED' };
      }

      fault('validate');
      // R5-02: the proposal is locked and validated BEFORE any write — a
      // missing proposal or a non-bookable state is an explicit typed
      // refusal, never a half-applied convergence.
      const propRes = await client.query<{ id: string; status: string }>(
        'SELECT id, status FROM trade_proposals WHERE id = $1 FOR UPDATE',
        [existing.proposalId],
      );
      if (propRes.rows.length === 0) {
        await client.query('COMMIT');
        finished = true;
        return { kind: 'REJECTED', reason: 'PROPOSAL_NOT_FOUND' };
      }
      const propStatus = propRes.rows[0].status;
      if (propStatus !== 'EXECUTED' && !PROMOTABLE_PROPOSAL_STATES.includes(propStatus as never)) {
        await client.query('COMMIT');
        finished = true;
        return { kind: 'REJECTED', reason: `PROPOSAL_NOT_BOOKABLE(status=${propStatus})` };
      }

      // Classification decision + write (all inside the open transaction).
      let classification: 'BOOKED' | 'ALREADY_BOOKED' | 'LEGACY_VERIFIED';
      let expectedState: string;
      if (input.mode === 'LEGACY') {
        if (existing.bookingState === 'BOOKED') {
          classification = 'ALREADY_BOOKED';
          expectedState = 'BOOKED';
        } else {
          fault('classification');
          if (existing.bookingState === 'BOOKED_LEGACY') {
            // Already classified: verified by read; the state machine (022)
            // guarantees CONFIRMED for classified rows.
            classification = 'LEGACY_VERIFIED';
            expectedState = 'BOOKED_LEGACY';
          } else {
            // booking_state NULL: the identity-bound, registry-bound
            // classification — byte-identical to markLegacyBooked's UPDATE —
            // plus the network-confirmation finalization in the SAME
            // statement (the 022 state machine validates the NEW row, so
            // classification + CONFIRMED land atomically).
            const registryProbe = await client.query<{ present: boolean }>(
              `SELECT to_regclass('mb00b_r4_legacy_fill_registry') IS NOT NULL AS present`,
            );
            const registryBound = registryProbe.rows[0].present;
            const identityPredicate = `
                EXISTS (
                  SELECT 1
                    FROM position_fills f
                    ${registryBound ? 'JOIN mb00b_r4_legacy_fill_registry r ON r.fill_id = f.id' : ''}
                    JOIN trade_proposals tp ON tp.id = executions.proposal_id
                   WHERE f.trade_request_id = executions.trade_request_id
                     AND f.booking_provenance = 'LEGACY'
                     AND (
                           (f.execution_id IS NOT NULL AND f.execution_id = executions.id)
                           OR
                           (f.signature IS NOT NULL AND btrim(f.signature, chr(32) || chr(9) || chr(10) || chr(13)) <> ''
                            AND executions.tx_signature IS NOT NULL AND btrim(executions.tx_signature, chr(32) || chr(9) || chr(10) || chr(13)) <> ''
                            AND f.signature = executions.tx_signature)
                         )
                     AND (f.execution_id IS NULL OR f.execution_id = executions.id)
                     AND (f.signature IS NULL OR btrim(f.signature, chr(32) || chr(9) || chr(10) || chr(13)) = ''
                          OR executions.tx_signature IS NULL OR btrim(executions.tx_signature, chr(32) || chr(9) || chr(10) || chr(13)) = ''
                          OR f.signature = executions.tx_signature)
                     AND (f.token_mint IS NULL OR f.token_mint = tp.token_mint)
                     AND f.side = tp.side
                     AND (executions.fill_side IS NULL OR executions.fill_side = f.side)
                )`;
            const updated = await client.query(
              `UPDATE executions
                  SET booking_state = 'BOOKED_LEGACY', status = 'CONFIRMED', error = NULL
                WHERE id = $1
                  AND booking_state IS NULL
                  AND ${identityPredicate}`,
              [input.executionId],
            );
            if (updated.rowCount !== 1) {
              await client.query('COMMIT');
              finished = true;
              return {
                kind: 'REJECTED',
                reason: 'NO_IDENTITY_BOUND_REGISTERED_LEGACY_EVIDENCE',
              };
            }
            classification = 'LEGACY_VERIFIED';
            expectedState = 'BOOKED_LEGACY';
          }
        }
      } else {
        // CANONICAL mode: A-02 conflict detection precedes ANY write.
        const conflicts = detectBookingEvidenceConflicts(existing, input.evidence);
        if (conflicts.length > 0) {
          throw new BookingEvidenceConflictError(input.executionId, conflicts);
        }
        fault('classification');
        // Byte-identical to markBooked's COALESCE UPDATE (which also
        // finalizes status CONFIRMED and the migration-024 truth table).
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
                 verified_executed_at = COALESCE(verified_executed_at, to_timestamp($15/1000.0)),
                 accounting_date_uncertain =
                   (COALESCE(executions.verified_executed_at, to_timestamp($15/1000.0)) IS NULL)
           WHERE id = $1`,
          [
            input.executionId,
            input.bookedAt,
            input.evidence.filledAmountSol,
            input.evidence.filledTokenAmount,
            input.evidence.filledTokenAmountRaw ?? null,
            input.evidence.fillSide,
            input.evidence.filledLamports ?? null,
            input.evidence.feeLamports ?? null,
            input.evidence.tokenDecimals ?? null,
            input.evidence.considerationLamports ?? null,
            input.evidence.rentLamports ?? null,
            input.evidence.walletDeltaLamports ?? null,
            input.evidence.otherFlowLamports ?? null,
            input.evidence.tokenDeltaRaw ?? null,
            input.evidence.verifiedExecutedAtMs ?? null,
          ],
        );
        classification =
          existing.bookedAt && existing.bookingState === 'BOOKED' ? 'ALREADY_BOOKED' : 'BOOKED';
        expectedState = 'BOOKED';
      }

      // ── R5-01: the proposal promotion — only AFTER the financial
      // convergence is established, INSIDE the same transaction. Guarded
      // (only bookable states promote); a zero-row promotion is re-read
      // under the held row lock: EXECUTED is the idempotent no-op, anything
      // else is a refusal that ROLLS THE WHOLE CONVERGENCE BACK.
      fault('promotion');
      const promoted = await client.query(
        `UPDATE trade_proposals SET status = 'EXECUTED'
          WHERE id = $1 AND status IN ('APPROVED','SUBMITTED','UNKNOWN','CONFIRMED')`,
        [existing.proposalId],
      );
      let proposalPromoted = false;
      if (promoted.rowCount === 0) {
        const nowStatus = await client.query<{ status: string }>(
          'SELECT status FROM trade_proposals WHERE id = $1',
          [existing.proposalId],
        );
        const s = nowStatus.rows[0]?.status;
        if (s !== 'EXECUTED') {
          // Zero-row promotion on a non-EXECUTED proposal — the convergence
          // is refused AS A WHOLE (rollback in the finally block).
          throw new Error(
            `BOOKING_PROPOSAL_PROMOTION_REFUSED(id=${existing.proposalId}: status=${s ?? 'MISSING'} — the convergence is rolled back, no resolution is counted)`,
          );
        }
      } else {
        proposalPromoted = true;
      }

      fault('verify');
      // Verify the affected rows (R4-03 discipline: durable success is read
      // back, never assumed) — execution AND proposal, before COMMIT.
      const afterExec = await client.query<ExecutionRow>(
        'SELECT * FROM executions WHERE id = $1',
        [input.executionId],
      );
      const persisted = afterExec.rows[0];
      if (
        !persisted ||
        persisted.booking_state !== expectedState ||
        persisted.status !== 'CONFIRMED' ||
        (input.mode === 'CANONICAL' && classification === 'BOOKED' && !persisted.booked_at)
      ) {
        throw new Error(
          `BOOKING_CONVERGENCE_NOT_PERSISTED(id=${input.executionId}: the convergence did not persist)`,
        );
      }
      const afterProp = await client.query<{ status: string }>(
        'SELECT status FROM trade_proposals WHERE id = $1',
        [existing.proposalId],
      );
      if (afterProp.rows[0]?.status !== 'EXECUTED') {
        throw new Error(
          `BOOKING_CONVERGENCE_NOT_PERSISTED(id=${input.executionId}: the proposal promotion did not persist)`,
        );
      }

      fault('commit');
      await client.query('COMMIT');
      finished = true;
      return { kind: 'CONVERGED', classification, proposalPromoted };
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
      // MB-00B-R4 (R4-01): the explicit accounting-date uncertainty round-
      // trips through the persistence boundary (it was previously dropped
      // on reconstruction, hiding the flag from every consumer).
      accountingDateUncertain: r.accounting_date_uncertain,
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
  /**
   * MB-00C-R1 (C-05 item 1): the expense-completeness sweep's NON-MUTATING
   * idempotency probe — whether an expense record already exists for the
   * signature. Strictly read-only: the probe never writes, so a scan pass
   * can never create an expense record as a side effect of checking one.
   */
  hasFailedTxExpense(txSignature: string): Promise<boolean>;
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

export class InMemoryFailedTxExpenseStore implements FailedTxExpenseStore, GateParticipatingStore {
  private readonly bySignature = new Map<string, FailedTxExpenseRecord>();
  private readonly order: string[] = [];

  /**
   * MB-00B-R2 (B-14): when a PnL store is wired, the day's expense column
   * mirrors the immutable record (same ordered mutation — event-loop
   * atomic in memory).
   */
  /** MB-00B-R6: the gate this store participates in (set by the constructor). */
  declare readonly accountingGate: AccountingGate;

  constructor(
    private readonly pnl?: {
      bookFailedTxFee(
        accountingDate: string,
        feeLamports: bigint,
        options?: { accountingDateUncertain?: boolean },
      ): Promise<void>;
    },
    /**
     * MB-00B-R6: the expense ledger participates in the SAME accounting
     * transaction gate as the stores it mirrors into — the record write and
     * its day-aggregate mirror are one transaction, never separated by a
     * foreign writer or a foreign rollback.
     */
    private readonly gate: AccountingGate = sharedInMemoryAccountingGate,
  ) {
    applyAccountingGate(this, this.gate);
  }

  async recordFailedTxExpense(rec: FailedTxExpenseRecord): Promise<void> {
    // MB-00B-R7: the record and its day mirror are ONE cross-store
    // transaction (the immutable ledger write + the PnL day aggregate).
    // The mirror target must participate in the SAME accounting gate —
    // a misconfigured wiring is refused fail closed BEFORE the ledger
    // write, so the expense is never recorded without its mirror's
    // isolation domain (a mixed-domain record would split the transaction
    // and let readers observe the ledger write while the mirror is still
    // pending). THE canonical coherence resolver — one semantics with the
    // booking/convergence boundaries.
    if (this.pnl) {
      const coherence = gateCoherence([
        { label: 'expense ledger', store: this },
        { label: 'pnl mirror target', store: this.pnl },
      ]);
      if (!coherence.coherent) {
        throw new Error(
          gateCoherenceRefusal(
            'the failed-fee record and its PnL day mirror are one cross-store transaction and must share ONE accounting transaction gate',
            coherence,
          ),
        );
      }
    }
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
      // MB-00B-R4 (R4-07): the expense's accounting-date uncertainty (the
      // B-08 policy — verified chain time absent ⇒ uncertain) feeds the day
      // completeness probe — a fee that could sit either side of the UTC
      // midnight never leaves the day VERIFIED.
      await this.pnl.bookFailedTxFee(rec.accountingDate, BigInt(rec.feeLamports), {
        accountingDateUncertain: rec.verifiedAtMs === undefined,
      });
    }
  }

  async listFailedTxExpenses(limit: number): Promise<FailedTxExpenseRecord[]> {
    return this.order
      .slice(-limit)
      .reverse()
      .map((sig) => ({ ...this.bySignature.get(sig)! }));
  }

  async hasFailedTxExpense(txSignature: string): Promise<boolean> {
    // MB-00C-R1 (C-05 item 1): the non-mutating idempotency probe — the Map
    // key IS the expense identity (the signature), so this is an exact,
    // strictly read-only existence check.
    return this.bySignature.has(txSignature);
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
  if (!/^[0-9]+$/.test(params.feeLamports)) {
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

  async hasFailedTxExpense(txSignature: string): Promise<boolean> {
    // MB-00C-R1 (C-05 item 1): the non-mutating idempotency probe — a
    // strictly read-only existence check on the immutable ledger's key
    // (the signature); the probe never writes.
    const res = await this.pool.query(
      'SELECT 1 FROM failed_transaction_expenses WHERE tx_signature = $1 LIMIT 1',
      [txSignature],
    );
    return res.rows.length > 0;
  }
}
