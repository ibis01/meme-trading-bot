import { Pool } from 'pg';
import {
  ExactClosePositionInput,
  ExactClosePositionResult,
  ExactOpenPositionInput,
  ExactOpenPositionResult,
  PositionLedger,
} from '../state/positions/types';
import { ExactPnlStore, PnlStore } from '../state/dailyPnl';
import { ProposalStore } from '../state/proposals';
import {
  BookingEvidenceConflict,
  BookingEvidenceConflictError,
  detectBookingEvidenceConflicts,
  ExecutionFillEvidence,
  ExecutionStore,
  StoredExecution,
} from '../state/executions';
import {
  allocateCostBasis,
  isDigitString,
  lamports,
  lamportsToSolString,
  parseLamports,
  parseTokenUnits,
  subLamports,
  tokenDecimals as brandDecimals,
  tokenUnits,
  tokenUnitsToDisplayString,
  utcAccountingDate,
  Lamports,
} from '../financial/exact';
import { PositionFill } from '../state/positions/types';
import {
  AccountingGate,
  gateCoherence,
  gateCoherenceRefusal,
} from '../state/inMemoryAccountingGate';
import { logger } from '../utils/logger';

/**
 * Gate 1a — THE canonical fill-booking service (MB-00B exact accounting).
 *
 * BOTH the immediate confirmation path (TradeExecutor on a CONFIRMED
 * outcome) and the delayed reconciliation path (ReconciliationRunner after
 * RpcReconciler resolves a SUBMITTED/UNKNOWN execution) call
 * applyConfirmedFill() — there is exactly one accounting engine per store
 * backend, never a competing one.
 *
 * MB-00B contract (docs/audits/MB-00B-exact-financial-accounting.md):
 *
 * Identity binding — every confirmed fill is validated against its
 *   persisted execution row AND proposal row BEFORE any financial
 *   mutation: proposal id, trade request id, token mint, trade side and
 *   transaction signature must all agree; a mismatch is a typed
 *   BOOKING_IDENTITY_MISMATCH and NOTHING is written.
 *
 * Atomicity — Postgres performs ALL of the following in ONE transaction;
 *   an error at any stage rolls back every financial mutation:
 *     1. execution identity validation (+ idempotency gate)
 *     2. duplicate booking detection (+ ledger-evidence comparison)
 *     3. position locking (SELECT … FOR UPDATE)
 *     4. exact position mutation (integer base units + lamports)
 *     5. immutable fill insertion (full exact evidence)
 *     6. realized-PnL day update (integer lamports)
 *     7. booking-evidence persistence (execution row)
 *     8. execution/proposal status updates
 *
 * Rounding — SELL cost allocation uses exact floor division; the residual
 *   stays with the REMAINING position. A full close allocates the ENTIRE
 *   remaining cost basis. Quantities and basis can never go negative.
 *
 * Failure model (repair queue): any throw leaves the execution
 *   CONFIRMED-but-unbooked — the persistent repair queue surfaced by
 *   listPendingBookings(); new BUYs are blocked while it is non-empty.
 *   Quarantined (LEGACY_AMBIGUOUS) positions are refused (typed
 *   BOOKING_POSITION_AMBIGUOUS) — units are never guessed.
 *
 * faultAt — test-only fault-injection seam: throws once at the named stage
 *   so rollback can be proven at EVERY accounting mutation stage. It is
 *   never set in production code paths.
 */

export type BookingStage =
  | 'identity'
  | 'duplicate'
  | 'position-lock'
  | 'position-mutation'
  | 'fill-insert'
  | 'pnl'
  | 'evidence'
  | 'status';

export interface FillBookingInput {
  executionId: string;
  proposalId: string;
  tradeRequestId: string;
  tokenMint: string;
  side: 'BUY' | 'SELL';
  /**
   * Trade-only SOL: the wallet delta with fee, rent and attributed other
   * flows removed (lamports digit string, > 0). BUY = SOL spent on tokens;
   * SELL = gross sale proceeds. NEVER includes the fee or rent.
   */
  considerationLamports: string;
  /** Network + priority fee (lamports digit string, ≥ 0). */
  feeLamports: string;
  /** Wallet-ATTRIBUTED refundable rent, created − released (SIGNED lamports string). */
  rentLamports: string;
  /**
   * MB-00B-R1 (B-02): the AUTHORITATIVE actual wallet SOL delta, SIGNED
   * lamports string. The signed balance equation
   *   walletDelta = (BUY ? −consideration : +consideration) − fee − rent + other
   * is validated HERE before any financial mutation; fabricated or
   * inconsistent evidence is rejected.
   */
  walletDeltaLamports: string;
  /** MB-00B-R1 (B-02): attributed non-trade wallet SOL movements (SIGNED). */
  otherAttributedNetFlowLamports: string;
  /** EXACT token quantity magnitude in integer base units (digit string, > 0). */
  tokenQuantityRaw: string;
  /** MB-00B-R1 (B-04): SIGNED token base-unit delta (BUY > 0, SELL < 0). */
  tokenDeltaRaw: string;
  /** Validated token decimals (integer 0..30). */
  tokenDecimals: number;
  /** Transaction signature — REQUIRED (B-03): a missing signature never bypasses identity validation. */
  txSignature: string | null;
  /** Execution timestamp (epoch ms) — must equal the persisted execution row (B-08). */
  executedAt: number;
  /** MB-00B-R1 (B-08): chain-verified execution time (epoch ms) when available. */
  verifiedExecutedAtMs?: number;
}

export interface FillBookingOptions {
  /** Test-only fault injection: throw once at the named stage. */
  faultAt?: BookingStage;
}

export interface FillBookingResult {
  /** true when this fill had ALREADY been booked (idempotent re-run). */
  alreadyBooked: boolean;
  /**
   * MB-00A: what proves the earlier booking.
   *   CANONICAL — booked_at was set by a previous applyConfirmedFill run.
   *   LEDGER    — a position_fills row already exists for this
   *               trade_request_id. The caller uses this to converge the
   *               classification: LEDGER + LEGACY provenance →
   *               markLegacyBooked; LEDGER + CANONICAL provenance → the
   *               CANONICAL LEDGER RECOVERY (R4-03): the fill is the
   *               canonical bookkeeper's own evidence with an incomplete
   *               execution stamp — the canonical stamp is converged, the
   *               fill is NEVER mis-classified BOOKED_LEGACY.
   */
  evidence?: 'CANONICAL' | 'LEDGER';
  /**
   * MB-00B-R4 (R4-03): the booking_provenance of the pre-existing ledger
   * fill behind an LEDGER verdict ('CANONICAL' | 'LEGACY' | null for the
   * historical NULL-provenance shape). Callers MUST distinguish: a
   * CANONICAL ledger fill must never be presented to markLegacyBooked.
   */
  ledgerProvenance?: 'CANONICAL' | 'LEGACY' | null;
}

export interface FillBookkeeper {
  readonly name: string;
  applyConfirmedFill(
    input: FillBookingInput,
    options?: FillBookingOptions,
  ): Promise<FillBookingResult>;
  /** CONFIRMED executions that never got booked — the persistent repair queue. */
  listPendingBookings(limit: number): Promise<Array<{ executionId: string }>>;
}

// ── shared validation ───────────────────────────────────────────────────

const SIGNED_RE = /^-?\d+$/;

/**
 * The SIGNED BALANCE EQUATION (MB-00B-R1 B-02, authoritative definition):
 *
 *   BUY : walletDelta = −consideration − fee − rent + other
 *   SELL: walletDelta = +consideration − fee − rent + other
 *
 * `rent` is the wallet-attributed refundable rent (created − released) and
 * `other` the independently attributed non-trade wallet SOL movements.
 * Every booking validates this equation EXACTLY (integer lamports) before
 * any financial mutation; a contradiction is a typed rejection.
 */
export function expectedWalletDeltaLamports(
  side: 'BUY' | 'SELL',
  considerationLamports: string,
  feeLamports: string,
  rentLamports: string,
  otherAttributedNetFlowLamports: string,
): bigint {
  const tradeFlow = (side === 'BUY' ? -1n : 1n) * BigInt(considerationLamports);
  return tradeFlow - BigInt(feeLamports) - BigInt(rentLamports) + BigInt(otherAttributedNetFlowLamports);
}

export function validateBookingInput(input: FillBookingInput): void {
  const requirePositive = (v: string, what: string): void => {
    if (!isDigitString(v) || BigInt(v) <= 0n) {
      throw new Error(`UNUSABLE_FILL_AMOUNTS(${what}=${JSON.stringify(v)})`);
    }
  };
  const requireNonNegative = (v: string, what: string): void => {
    if (!isDigitString(v)) {
      throw new Error(`UNUSABLE_FILL_AMOUNTS(${what}=${JSON.stringify(v)})`);
    }
  };
  const requireSigned = (v: string, what: string): void => {
    if (!SIGNED_RE.test(v)) {
      throw new Error(`UNUSABLE_FILL_AMOUNTS(${what}=${JSON.stringify(v)})`);
    }
  };
  requirePositive(input.considerationLamports, 'consideration');
  requireNonNegative(input.feeLamports, 'fee');
  requirePositive(input.tokenQuantityRaw, 'tokens');
  requireSigned(input.rentLamports, 'rent');
  requireSigned(input.walletDeltaLamports, 'walletDelta');
  requireSigned(input.otherAttributedNetFlowLamports, 'otherFlow');
  requireSigned(input.tokenDeltaRaw, 'tokenDelta');
  // MB-00B-R1 (B-04): token movement direction — BUY receives tokens, SELL
  // pays them out; the signed delta must agree with the side, and the booked
  // quantity is its magnitude (never re-derived independently).
  const tokenDelta = BigInt(input.tokenDeltaRaw);
  if (input.side === 'BUY' && tokenDelta <= 0n) {
    throw new Error(`BOOKING_TOKEN_DIRECTION_CONFLICT(BUY requires a positive token delta, got ${input.tokenDeltaRaw})`);
  }
  if (input.side === 'SELL' && tokenDelta >= 0n) {
    throw new Error(`BOOKING_TOKEN_DIRECTION_CONFLICT(SELL requires a negative token delta, got ${input.tokenDeltaRaw})`);
  }
  const magnitude = (tokenDelta < 0n ? -tokenDelta : tokenDelta).toString();
  if (magnitude !== input.tokenQuantityRaw) {
    throw new Error(
      `BOOKING_TOKEN_DELTA_CONFLICT(|tokenDelta|=${magnitude} != tokenQuantityRaw=${input.tokenQuantityRaw})`,
    );
  }
  // MB-00B-R1 (B-02): the signed balance equation — the authoritative wallet
  // delta must be exactly consistent with direction, consideration, fees,
  // signed rent and attributed other flows. A ZERO wallet delta is valid
  // when the equation verifies; fabricated evidence is rejected here, BEFORE
  // any financial mutation.
  const expectedDelta = expectedWalletDeltaLamports(
    input.side,
    input.considerationLamports,
    input.feeLamports,
    input.rentLamports,
    input.otherAttributedNetFlowLamports,
  );
  const actualDelta = BigInt(input.walletDeltaLamports);
  if (actualDelta !== expectedDelta) {
    throw new Error(
      `BOOKING_WALLET_DELTA_CONFLICT(walletDelta=${input.walletDeltaLamports} but the signed balance equation requires ${expectedDelta.toString()} ` +
        `[${input.side}: tradeFlow=${(input.side === 'BUY' ? '-' : '+')}${input.considerationLamports}, fee=-${input.feeLamports}, rent=${input.rentLamports}, other=+${input.otherAttributedNetFlowLamports}])`,
    );
  }
  brandDecimals(input.tokenDecimals); // throws FINANCIAL_DECIMALS_INVALID
  if (!input.executionId || !input.proposalId || !input.tradeRequestId || !input.tokenMint) {
    throw new Error('UNUSABLE_FILL_AMOUNTS(identity fields empty)');
  }
  // MB-00B-R1 (B-03): a booking without a transaction signature never
  // bypasses identity validation — every provider (paper included) carries
  // a signature.
  if (!input.txSignature || input.txSignature.trim() === '') {
    throw new Error('BOOKING_SIGNATURE_REQUIRED');
  }
  if (!Number.isFinite(input.executedAt) || input.executedAt < 0) {
    throw new Error(`UNUSABLE_FILL_AMOUNTS(executedAt=${input.executedAt})`);
  }
  utcAccountingDate(input.executedAt); // throws on impossible timestamps
}

/**
 * The exact execution-row evidence a booking writes — derived ONCE from the
 * input so the bookkeeper's in-transaction write and any replay's evidence
 * are byte-identical (A-02 conflict detection compares exact text).
 */
export function buildExecutionEvidence(input: FillBookingInput): ExecutionFillEvidence {
  const walletDelta = BigInt(input.walletDeltaLamports);
  const walletDeltaMagnitude = (walletDelta < 0n ? -walletDelta : walletDelta).toString();
  return {
    // Legacy NUMERIC text columns carry the exact values, exact-string
    // serialized (never float-derived):
    filledAmountSol: lamportsToSolString(lamports(walletDeltaMagnitude)),
    filledTokenAmount: tokenUnitsToDisplayString(
      tokenUnits(input.tokenQuantityRaw),
      brandDecimals(input.tokenDecimals),
    ),
    filledTokenAmountRaw: input.tokenQuantityRaw,
    fillSide: input.side,
    filledLamports: walletDeltaMagnitude,
    feeLamports: input.feeLamports,
    tokenDecimals: input.tokenDecimals,
    // MB-00B-R1 complete immutable evidence (B-03):
    considerationLamports: input.considerationLamports,
    rentLamports: input.rentLamports,
    walletDeltaLamports: input.walletDeltaLamports,
    otherFlowLamports: input.otherAttributedNetFlowLamports,
    tokenDeltaRaw: input.tokenDeltaRaw,
    ...(input.verifiedExecutedAtMs !== undefined
      ? { verifiedExecutedAtMs: input.verifiedExecutedAtMs }
      : {}),
  };
}

/** SELL net proceeds = consideration − fee (fail-closed on nonsensical fills). */
export function computeNetProceeds(consideration: Lamports, fee: Lamports): Lamports {
  return subLamports(consideration, fee); // FINANCIAL_UNDERFLOW when fee > consideration
}

// ── Postgres (manual/live + postgres-backed paper) ──────────────────────

interface ExecutionRowLocked {
  id: string;
  proposal_id: string;
  trade_request_id: string;
  tx_signature: string | null;
  status: string;
  booked_at: Date | null;
  booking_state: string | null;
  executed_at: Date;
  verified_executed_at: Date | null;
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
}

interface ProposalRowLocked {
  id: string;
  token_mint: string;
  side: string;
  status: string;
}

interface PositionRowLocked {
  id: string;
  quantity_raw: string | null;
  total_cost_basis_lamports: string | number | null;
  cost_basis_state: string | null;
  token_decimals: number | null;
}

interface FillRowLocked {
  id: string;
  token_mint: string | null;
  side: string;
  quantity_raw: string | null;
  consideration_lamports: string | number | null;
  fee_lamports: string | number | null;
  rent_lamports: string | number | null;
  wallet_delta_lamports: string | number | null;
  other_flow_lamports: string | number | null;
  token_delta_raw: string | null;
  token_decimals: number | null;
  execution_id: string | null;
  accounting_date: string | Date | null;
  executed_at: Date | null;
  signature: string | null;
  booking_provenance: string | null;
  allocated_cost_basis_lamports: string | number | null;
  net_proceeds_lamports: string | number | null;
  realized_pnl_lamports: string | number | null;
  gross_realized_pnl_lamports: string | number | null;
}

export class PostgresFillBookkeeper implements FillBookkeeper {
  readonly name = 'postgres';
  constructor(private readonly pool: Pool) {}

  async applyConfirmedFill(
    input: FillBookingInput,
    options?: FillBookingOptions,
  ): Promise<FillBookingResult> {
    validateBookingInput(input);
    const client = await this.pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN');

      // ── Stage 1: execution identity validation + idempotency gate ──
      if (options?.faultAt === 'identity') throw new Error('FAULT_INJECTED:identity');
      const execRes = await client.query<ExecutionRowLocked>(
        `SELECT id, proposal_id, trade_request_id, tx_signature, status, booked_at, booking_state,
                executed_at, verified_executed_at,
                filled_amount_sol, filled_token_amount, filled_token_amount_raw, fill_side,
                filled_lamports, fee_lamports, token_decimals,
                consideration_lamports, rent_lamports, wallet_delta_lamports, other_flow_lamports, token_delta_raw
           FROM executions WHERE id = $1 FOR UPDATE`,
        [input.executionId],
      );
      if (execRes.rows.length === 0) throw new Error('EXECUTION_NOT_FOUND');
      const exec = execRes.rows[0];
      if (exec.status === 'FAILED') throw new Error('EXECUTION_ALREADY_FAILED');
      // MB-00B-R1 (B-07): canonical quarantine enforcement on the LOCKED row.
      // A historical UNKNOWN booking classification is immutable until a
      // human resolves it — booking MUST be refused before ANY mutation.
      if (exec.booking_state === 'UNKNOWN') {
        throw new Error('BOOKING_EXECUTION_QUARANTINED');
      }
      // MB-00B-R1 (B-07): a valid execution-state transition is required.
      // Bookable states: CONFIRMED (the repair queue) and SUBMITTED/UNKNOWN
      // (the reconciliation runner's resolve path books and THEN promotes
      // the row to CONFIRMED). FAILED rows are already refused above, and
      // quarantined (booking_state = UNKNOWN) rows are refused before ANY
      // mutation — a direct bookkeeper invocation cannot bypass quarantine.
      if (exec.status !== 'CONFIRMED' && exec.status !== 'SUBMITTED' && exec.status !== 'UNKNOWN') {
        throw new Error(`BOOKING_INVALID_EXECUTION_STATE(status=${exec.status})`);
      }
      // MB-00B-R4 (R4-03/R4-06 hardening): a legacy-classified row converges
      // ONLY through markLegacyBooked — a fresh canonical booking (a new
      // ledger fill + booking stamp on a classified row) is refused BEFORE
      // any mutation, in both backends (the durable 023 trigger refuses the
      // stamp anyway; the early typed refusal removes the downstream-failure-
      // after-mutation window entirely).
      if (exec.booking_state === 'BOOKED_LEGACY') {
        throw new Error(
          'BOOKING_INVALID_EXECUTION_STATE(booking_state=BOOKED_LEGACY — the legacy classification is immutable and converges only through markLegacyBooked)',
        );
      }
      // MB-00B-R1 (B-08): the caller's execution timestamp must equal the
      // PERSISTED execution row's submission time — callers can never shift
      // realized PnL to another accounting day.
      const persistedSubmittedMs = exec.executed_at.getTime();
      if (input.executedAt !== persistedSubmittedMs) {
        throw new Error(
          `BOOKING_TIMESTAMP_CONFLICT(input.executedAt=${input.executedAt} but the persisted execution row carries ${persistedSubmittedMs})`,
        );
      }
      // Chain-verified time: the row's value wins; a provider that claims a
      // DIFFERENT verified time contradicts stored evidence (typed refusal).
      // When the row has none, the provider's value (if any) is recorded at
      // the evidence stage (COALESCE — an identical replay cannot re-date it).
      if (
        exec.verified_executed_at !== null &&
        input.verifiedExecutedAtMs !== undefined &&
        input.verifiedExecutedAtMs !== exec.verified_executed_at.getTime()
      ) {
        throw new Error(
          `BOOKING_TIMESTAMP_CONFLICT(verifiedExecutedAtMs=${input.verifiedExecutedAtMs} but the persisted verified execution time is ${exec.verified_executed_at.getTime()})`,
        );
      }
      // The accounting date derives from the AUTHORITATIVE execution-time
      // policy: verified chain time when present (row or provider evidence),
      // else the persisted submission time. Uncertainty stays explicit when
      // no verified chain time exists — it is never fabricated.
      const verifiedMs =
        exec.verified_executed_at !== null
          ? exec.verified_executed_at.getTime()
          : input.verifiedExecutedAtMs;
      const accountingTimeMs = verifiedMs ?? persistedSubmittedMs;
      const accountingDate = utcAccountingDate(accountingTimeMs);
      if (exec.proposal_id !== input.proposalId) {
        throw new Error(
          `BOOKING_IDENTITY_MISMATCH:proposalId(exec=${exec.proposal_id} input=${input.proposalId})`,
        );
      }
      if (exec.trade_request_id !== input.tradeRequestId) {
        throw new Error(
          `BOOKING_IDENTITY_MISMATCH:tradeRequestId(exec=${exec.trade_request_id} input=${input.tradeRequestId})`,
        );
      }
      if (
        exec.tx_signature !== null &&
        exec.tx_signature !== '' &&
        input.txSignature !== null &&
        input.txSignature !== '' &&
        exec.tx_signature !== input.txSignature
      ) {
        throw new Error('BOOKING_IDENTITY_MISMATCH:txSignature');
      }
      // The proposal is the mint/side source of truth — bind the fill to it.
      // (The BOOKABLE-state check happens AFTER the idempotency gates: a
      // replay of an already-booked fill legitimately arrives while the
      // proposal is EXECUTED.)
      const propRes = await client.query<ProposalRowLocked>(
        'SELECT id, token_mint, side, status FROM trade_proposals WHERE id = $1 FOR UPDATE',
        [input.proposalId],
      );
      if (propRes.rows.length === 0) throw new Error('BOOKING_PROPOSAL_NOT_FOUND');
      const prop = propRes.rows[0];
      if (prop.token_mint !== input.tokenMint) {
        throw new Error(
          `BOOKING_IDENTITY_MISMATCH:tokenMint(proposal=${prop.token_mint} input=${input.tokenMint})`,
        );
      }
      if (prop.side !== input.side) {
        throw new Error(
          `BOOKING_IDENTITY_MISMATCH:side(proposal=${prop.side} input=${input.side})`,
        );
      }

      const evidence = buildExecutionEvidence(input);

      // Idempotency gate: canonically booked → identical replay is a no-op,
      // contradictory replay is a typed conflict (original evidence kept).
      if (exec.booked_at !== null) {
        const recorded = this.storedExecutionFromRow(exec);
        const conflicts = detectBookingEvidenceConflicts(recorded, evidence);
        if (conflicts.length > 0) {
          throw new BookingEvidenceConflictError(input.executionId, conflicts);
        }
        await client.query('COMMIT');
        committed = true;
        return { alreadyBooked: true, evidence: 'CANONICAL' };
      }

      // ── Stage 2: duplicate booking detection (ledger evidence) ──
      if (options?.faultAt === 'duplicate') throw new Error('FAULT_INJECTED:duplicate');
      const existingFills = await client.query<FillRowLocked>(
        `SELECT id, token_mint, side, quantity_raw, consideration_lamports, fee_lamports,
                rent_lamports, wallet_delta_lamports, other_flow_lamports, token_delta_raw,
                token_decimals, execution_id, to_char(accounting_date, 'YYYY-MM-DD') AS accounting_date,
                executed_at, signature,
                booking_provenance, allocated_cost_basis_lamports, net_proceeds_lamports,
                realized_pnl_lamports, gross_realized_pnl_lamports
           FROM position_fills WHERE trade_request_id = $1`,
        [input.tradeRequestId],
      );
      if (existingFills.rows.length > 0) {
        const f = existingFills.rows[0];
        // MB-00B-R3 (finding 8): execution-identity consistency — MULTIPLE
        // ledger rows for one trade request are ambiguous double-booked
        // evidence, never silently converged on "the first row".
        const conflicts: BookingEvidenceConflict[] = [];
        if (existingFills.rows.length > 1) {
          conflicts.push({
            field: 'duplicateLedgerRows',
            existing: `${existingFills.rows.length} position_fills rows claim trade_request_id=${input.tradeRequestId}`,
            incoming: 'exactly one ledger row per trade request',
          });
        }
        // Same booking must carry identical evidence; anything else is a
        // conflicting claim — typed rejection, original evidence preserved.
        // MB-00B-R1 (B-03): field-by-field comparison over EVERY authoritative
        // financial field (both-present rule: a replay that cannot derive a
        // field is less information, not a contradiction).
        if (f.side !== input.side) {
          conflicts.push({ field: 'fillSide', existing: f.side, incoming: input.side });
        }
        if (f.quantity_raw !== null && f.quantity_raw !== input.tokenQuantityRaw) {
          conflicts.push({ field: 'filledTokenAmountRaw', existing: f.quantity_raw, incoming: input.tokenQuantityRaw });
        }
        if (
          f.consideration_lamports !== null &&
          String(f.consideration_lamports) !== input.considerationLamports
        ) {
          conflicts.push({
            field: 'considerationLamports',
            existing: String(f.consideration_lamports),
            incoming: input.considerationLamports,
          });
        }
        if (f.fee_lamports !== null && String(f.fee_lamports) !== input.feeLamports) {
          conflicts.push({ field: 'feeLamports', existing: String(f.fee_lamports), incoming: input.feeLamports });
        }
        if (f.rent_lamports !== null && String(f.rent_lamports) !== input.rentLamports) {
          conflicts.push({ field: 'rentLamports', existing: String(f.rent_lamports), incoming: input.rentLamports });
        }
        if (f.wallet_delta_lamports !== null && String(f.wallet_delta_lamports) !== input.walletDeltaLamports) {
          conflicts.push({ field: 'walletDeltaLamports', existing: String(f.wallet_delta_lamports), incoming: input.walletDeltaLamports });
        }
        if (f.other_flow_lamports !== null && String(f.other_flow_lamports) !== input.otherAttributedNetFlowLamports) {
          conflicts.push({ field: 'otherFlowLamports', existing: String(f.other_flow_lamports), incoming: input.otherAttributedNetFlowLamports });
        }
        if (f.token_delta_raw !== null && f.token_delta_raw !== input.tokenDeltaRaw) {
          conflicts.push({ field: 'tokenDeltaRaw', existing: f.token_delta_raw, incoming: input.tokenDeltaRaw });
        }
        if (f.token_decimals !== null && f.token_decimals !== input.tokenDecimals) {
          conflicts.push({ field: 'tokenDecimals', existing: String(f.token_decimals), incoming: String(input.tokenDecimals) });
        }
        if (f.execution_id !== null && f.execution_id !== input.executionId) {
          conflicts.push({ field: 'executionId', existing: f.execution_id, incoming: input.executionId });
        }
        // MB-00B-R3 (finding 8): signature consistency — the ledger fill's
        // signature is authoritative evidence; a convergence replay claiming
        // a DIFFERENT signature is a conflicting claim (both-present rule:
        // a legacy row without a signature is less information, not a
        // contradiction).
        if (
          f.signature !== null &&
          f.signature !== '' &&
          input.txSignature !== null &&
          input.txSignature !== '' &&
          f.signature !== input.txSignature
        ) {
          conflicts.push({ field: 'txSignature', existing: f.signature, incoming: input.txSignature });
        }
        // MB-00B-R2 (B-03-R): the ledger convergence branch previously
        // retrieved token_mint, accounting_date and executed_at WITHOUT
        // comparing them. Every authoritative ledger field is now validated
        // before alreadyBooked is returned.
        if (f.token_mint !== null && f.token_mint !== input.tokenMint) {
          conflicts.push({ field: 'tokenMint', existing: f.token_mint, incoming: input.tokenMint });
        }
        // MB-00B-R2 (B-08-R): accounting_date and executed_at describe the
        // same event only when both sides were written on the same
        // authoritative time basis. A CANONICAL fill was written by this
        // bookkeeper from input.executedAt — which the BOOKING_TIMESTAMP_
        // CONFLICT check pins to the execution row's submission time — so
        // the comparison is a genuine integrity check (crash-window
        // replays). A LEGACY/NULL-provenance fill carries the legacy confirm
        // path's write time and its derived date — a different basis from
        // the reconciliation input's submission time, explicitly uncertain
        // under B-08-R (submission ≠ verified execution; the date without a
        // verified time could sit either side of a UTC midnight). Comparing
        // across bases would refuse legitimate legacy convergence, so the
        // time fields bind only on CANONICAL provenance.
        if (
          f.booking_provenance === 'CANONICAL' &&
          f.accounting_date !== null &&
          String(f.accounting_date) !== accountingDate
        ) {
          conflicts.push({ field: 'accountingDate', existing: String(f.accounting_date), incoming: accountingDate });
        }
        if (
          f.booking_provenance === 'CANONICAL' &&
          f.executed_at !== null &&
          f.executed_at.getTime() !== input.executedAt
        ) {
          conflicts.push({
            field: 'executedAt',
            existing: String(f.executed_at.getTime()),
            incoming: String(input.executedAt),
          });
        }
        // MB-00B-R2 (B-03-R): incomplete historical evidence is distinguished
        // from complete canonical evidence. The nullable both-present policy
        // is an accommodation for LEGACY rows whose exact amounts were never
        // derivable; a CANONICAL-provenance ledger row must carry EVERY
        // authoritative field — a canonical row with a missing field is
        // corrupt evidence, never a weaker historical record.
        const canonicalComplete =
          f.booking_provenance !== 'CANONICAL' ||
          (f.token_mint !== null &&
            f.quantity_raw !== null &&
            f.consideration_lamports !== null &&
            f.fee_lamports !== null &&
            f.rent_lamports !== null &&
            f.wallet_delta_lamports !== null &&
            f.other_flow_lamports !== null &&
            f.token_delta_raw !== null &&
            f.token_decimals !== null &&
            f.execution_id !== null &&
            f.accounting_date !== null &&
            f.executed_at !== null &&
            (f.side === 'BUY' ||
              (f.allocated_cost_basis_lamports !== null &&
                f.net_proceeds_lamports !== null &&
                f.realized_pnl_lamports !== null &&
                f.gross_realized_pnl_lamports !== null)));
        if (!canonicalComplete) {
          conflicts.push({
            field: 'canonicalCompleteness',
            existing: `booking_provenance=${String(f.booking_provenance)} with missing canonical fields`,
            incoming: 'complete canonical evidence',
          });
        }
        if (conflicts.length > 0) {
          throw new BookingEvidenceConflictError(input.executionId, conflicts);
        }
        await client.query('COMMIT');
        committed = true;
        return { alreadyBooked: true, evidence: 'LEDGER', ledgerProvenance: f.booking_provenance as 'CANONICAL' | 'LEGACY' | null };
      }

      // ── Stage 2.5: proposal bookability (B-15) — checked AFTER the
      // idempotency gates (a replay of an already-booked fill legitimately
      // arrives while the proposal is EXECUTED) and BEFORE the first
      // mutation: network confirmation (CONFIRMED) is distinct from
      // financial completion (EXECUTED), and EXECUTED is applied atomically
      // with the financial mutation in stage 8, never before booking.
      if (!['APPROVED', 'SUBMITTED', 'UNKNOWN', 'CONFIRMED'].includes(prop.status)) {
        throw new Error(`BOOKING_INVALID_PROPOSAL_STATE(status=${prop.status})`);
      }

      // ── Stage 3: position locking ──
      if (options?.faultAt === 'position-lock') throw new Error('FAULT_INJECTED:position-lock');
      const posRes = await client.query<PositionRowLocked>(
        `SELECT id, quantity_raw, total_cost_basis_lamports, cost_basis_state, token_decimals
           FROM positions WHERE token_mint = $1 FOR UPDATE`,
        [input.tokenMint],
      );
      const position = posRes.rows[0] ?? null;
      if (
        position &&
        (position.cost_basis_state !== 'EXACT' ||
          position.quantity_raw === null ||
          position.total_cost_basis_lamports === null ||
          position.token_decimals === null)
      ) {
        // Historical row with unknowable units — quarantined by migration
        // 017. NEVER guessed; explicit human repair is the only way back.
        throw new Error('BOOKING_POSITION_AMBIGUOUS');
      }

      // ── Stage 4: exact position mutation ──
      if (options?.faultAt === 'position-mutation') throw new Error('FAULT_INJECTED:position-mutation');
      const consideration = lamports(input.considerationLamports);
      const fee = lamports(input.feeLamports);
      const qty = tokenUnits(input.tokenQuantityRaw);
      let allocated: Lamports | null = null;
      let netProceeds: Lamports | null = null;
      let grossRealizedPnl: bigint | null = null;
      let realized: bigint | null = null;

      if (input.side === 'BUY') {
        // Fee policy: acquisition costs are capitalized into the basis ONCE.
        const acquisitionCost = lamports(consideration + fee);
        if (position && parseTokenUnits(position.quantity_raw!) > 0n) {
          // Average in — pure integer addition under the row lock.
          const newQty = parseTokenUnits(position.quantity_raw!) + qty;
          const newBasis = lamports(parseLamports(String(position.total_cost_basis_lamports)) + acquisitionCost);
          await client.query(
            `UPDATE positions
                SET quantity_raw = $1, total_cost_basis_lamports = $2,
                    quantity = $3, avg_cost_sol = $4,
                    updated_at = NOW(), closed_at = NULL
              WHERE id = $5`,
            [newQty.toString(), newBasis.toString(), displayQuantity(newQty, input.tokenDecimals), displayAvgCost(newBasis, newQty, input.tokenDecimals), position.id],
          );
        } else if (position) {
          // REOPEN of a fully closed position — lifecycle timestamp
          // (opened_at) is re-initialized per the MB-00B contract.
          await client.query(
            `UPDATE positions
                SET quantity_raw = $1, total_cost_basis_lamports = $2,
                    quantity = $3, avg_cost_sol = $4,
                    token_decimals = $5, cost_basis_state = 'EXACT',
                    opened_at = NOW(), updated_at = NOW(), closed_at = NULL
              WHERE id = $6`,
            [qty.toString(), acquisitionCost.toString(), displayQuantity(qty, input.tokenDecimals), displayAvgCost(acquisitionCost, qty, input.tokenDecimals), input.tokenDecimals, position.id],
          );
        } else {
          // First BUY for the mint. Plain INSERT first; if a concurrent
          // booking created the row in the meantime, fall through to a
          // locked re-read + additive update — the losing transaction
          // ADDS its amounts, never overwrites (no lost update).
          const inserted = await client.query<{ id: string }>(
            `INSERT INTO positions
               (id, token_mint, quantity_raw, total_cost_basis_lamports, token_decimals,
                cost_basis_state, quantity, avg_cost_sol, opened_at, updated_at)
             VALUES (gen_random_uuid(), $1, $2, $3, $4, 'EXACT', $5, $6, NOW(), NOW())
             ON CONFLICT (token_mint) DO NOTHING
             RETURNING id`,
            [input.tokenMint, qty.toString(), acquisitionCost.toString(), input.tokenDecimals, displayQuantity(qty, input.tokenDecimals), displayAvgCost(acquisitionCost, qty, input.tokenDecimals)],
          );
          if (inserted.rows.length === 0) {
            const raceRes = await client.query<PositionRowLocked>(
              `SELECT id, quantity_raw, total_cost_basis_lamports, cost_basis_state, token_decimals
                 FROM positions WHERE token_mint = $1 FOR UPDATE`,
              [input.tokenMint],
            );
            const raced = raceRes.rows[0];
            if (!raced || raced.cost_basis_state !== 'EXACT' || raced.quantity_raw === null || raced.total_cost_basis_lamports === null) {
              throw new Error('BOOKING_POSITION_AMBIGUOUS');
            }
            const racedQty = parseTokenUnits(raced.quantity_raw);
            const racedBasis = parseLamports(String(raced.total_cost_basis_lamports));
            if (racedQty > 0n) {
              const newQty = racedQty + qty;
              const newBasis = lamports(racedBasis + acquisitionCost);
              await client.query(
                `UPDATE positions
                    SET quantity_raw = $1, total_cost_basis_lamports = $2,
                        quantity = $3, avg_cost_sol = $4,
                        updated_at = NOW(), closed_at = NULL
                  WHERE id = $5`,
                [newQty.toString(), newBasis.toString(), displayQuantity(newQty, input.tokenDecimals), displayAvgCost(newBasis, newQty, input.tokenDecimals), raced.id],
              );
            } else {
              await client.query(
                `UPDATE positions
                    SET quantity_raw = $1, total_cost_basis_lamports = $2,
                        quantity = $3, avg_cost_sol = $4,
                        token_decimals = $5, cost_basis_state = 'EXACT',
                        opened_at = NOW(), updated_at = NOW(), closed_at = NULL
                  WHERE id = $6`,
                [qty.toString(), acquisitionCost.toString(), displayQuantity(qty, input.tokenDecimals), displayAvgCost(acquisitionCost, qty, input.tokenDecimals), input.tokenDecimals, raced.id],
              );
            }
          }
        }
      } else {
        // ── SELL ──
        if (!position || parseTokenUnits(position.quantity_raw!) <= 0n) {
          throw new Error('BOOKING_SELL_NO_POSITION');
        }
        const held = parseTokenUnits(position.quantity_raw!);
        const basis = parseLamports(String(position.total_cost_basis_lamports));
        if (qty > held) {
          // MB-00B: a confirmed SELL exceeding the recorded position is
          // NEVER clamped — reject; the fill enters the repair path.
          throw new Error(
            `BOOKING_SELL_EXCEEDS_POSITION(sold=${input.tokenQuantityRaw} held=${held.toString()})`,
          );
        }
        // Rounding policy: partial SELL → floor(basis × sold / held), the
        // residual stays with the remaining position; FULL close allocates
        // the ENTIRE remaining basis.
        allocated = qty === held ? basis : allocateCostBasis(basis, qty, held);
        try {
          netProceeds = computeNetProceeds(consideration, fee);
        } catch {
          // Fail-closed on an economically nonsensical fill (proceeds below
          // the attributable fee): never book a negative-proceeds SELL —
          // the row lands in the repair queue for human inspection.
          throw new Error('BOOKING_SELL_PROCEEDS_BELOW_FEE');
        }
        // MB-00B-R1 (B-01): GROSS realized PnL and NET realized PnL are
        // different quantities, both SIGNED integers:
        //   gross realized PnL = consideration − allocated cost basis
        //   net realized PnL   = gross realized PnL − selling fees
        // Acquisition fees were capitalized into the basis at BUY time and
        // are NEVER double-counted here.
        grossRealizedPnl = consideration - allocated; // signed (losses negative)
        realized = grossRealizedPnl - fee; // signed (losses negative)

        const remainingQty = held - qty;
        const remainingBasis = basis - allocated; // never negative by construction
        await client.query(
          `UPDATE positions
              SET quantity_raw = $1, total_cost_basis_lamports = $2,
                  quantity = $3, avg_cost_sol = $4,
                  updated_at = NOW(), closed_at = $5
            WHERE id = $6`,
          [
            remainingQty.toString(),
            remainingBasis.toString(),
            displayQuantity(remainingQty, input.tokenDecimals),
            displayAvgCost(remainingBasis, remainingQty, input.tokenDecimals),
            remainingQty === 0n ? new Date() : null,
            position.id,
          ],
        );
      }

      // ── Stage 4.5 (MB-00B-R4, R4-01): persist the row's chain-verified
      // execution time BEFORE the canonical fill insert — the fill's
      // accounting-date basis (UTC_DATE(verified OR executed)) and
      // migration 024's fill-identity agreement trigger observe the same
      // authoritative time basis the fill row carries. Same transaction;
      // a fault or failure here rolls back together with everything else.
      if (verifiedMs !== undefined) {
        await client.query(
          `UPDATE executions
              SET verified_executed_at = COALESCE(verified_executed_at, to_timestamp($1/1000.0))
            WHERE id = $2`,
          [verifiedMs, input.executionId],
        );
      }

      // ── Stage 5: immutable fill insertion (full exact evidence) ──
      if (options?.faultAt === 'fill-insert') throw new Error('FAULT_INJECTED:fill-insert');
      const posIdRes = await client.query<{ id: string }>(
        'SELECT id FROM positions WHERE token_mint = $1',
        [input.tokenMint],
      );
      const positionId = posIdRes.rows[0].id;
      const qtyDisplay = displayQuantity(qty, input.tokenDecimals);
      const considerationDisplay = lamportsToSolString(consideration);
      await client.query(
        `INSERT INTO position_fills
           (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature,
            execution_id, token_mint, token_decimals, quantity_raw,
            consideration_lamports, fee_lamports, rent_lamports,
            allocated_cost_basis_lamports, net_proceeds_lamports, realized_pnl_lamports,
            gross_realized_pnl_lamports, token_delta_raw, wallet_delta_lamports, other_flow_lamports,
            booking_provenance, accounting_date, executed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,'CANONICAL',$22, to_timestamp($23/1000.0))`,
        [
          positionId,
          input.tradeRequestId,
          input.side,
          qtyDisplay,
          displayPrice(consideration, qty, input.tokenDecimals),
          considerationDisplay,
          input.txSignature,
          input.executionId,
          input.tokenMint,
          input.tokenDecimals,
          input.tokenQuantityRaw,
          consideration.toString(),
          fee.toString(),
          input.rentLamports,
          input.side === 'SELL' ? allocated!.toString() : null,
          input.side === 'SELL' ? netProceeds!.toString() : null,
          input.side === 'SELL' ? realized!.toString() : null,
          input.side === 'SELL' ? grossRealizedPnl!.toString() : null,
          input.tokenDeltaRaw,
          input.walletDeltaLamports,
          input.otherAttributedNetFlowLamports,
          accountingDate,
          input.executedAt,
        ],
      );

      // ── Stage 6: realized-PnL day update (SELL only; attributed to the
      //    EXECUTION-time UTC date per the B-08 policy, never the
      //    booking/processing date). MB-00B-R1 (B-01): gross proceeds, gross
      //    realized PnL (signed) and net realized PnL (signed) are separate
      //    columns.
      if (options?.faultAt === 'pnl') throw new Error('FAULT_INJECTED:pnl');
      if (input.side === 'SELL') {
        await client.query(
          `INSERT INTO daily_pnl
             (date, gross_proceeds_lamports, gross_realized_pnl_lamports, fees_lamports, net_realized_lamports, realized_pnl_sol)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (date)
           DO UPDATE SET
             gross_proceeds_lamports = daily_pnl.gross_proceeds_lamports + $2,
             gross_realized_pnl_lamports = daily_pnl.gross_realized_pnl_lamports + $3,
             fees_lamports = daily_pnl.fees_lamports + $4,
             net_realized_lamports = daily_pnl.net_realized_lamports + $5,
             realized_pnl_sol = daily_pnl.realized_pnl_sol + $6,
             updated_at = NOW()`,
          [accountingDate, consideration.toString(), grossRealizedPnl!.toString(), fee.toString(), realized!.toString(), signedSolDisplayText(realized!)],
        );
      }

      // ── Stage 7: booking evidence persistence ──
      if (options?.faultAt === 'evidence') throw new Error('FAULT_INJECTED:evidence');
      await client.query(
        `UPDATE executions
           SET status = 'CONFIRMED', booked_at = NOW(), error = NULL,
               booking_state = 'BOOKED',
               filled_amount_sol = $2, filled_token_amount = $3,
               filled_token_amount_raw = $4, fill_side = $5,
               filled_lamports = $6, fee_lamports = $7, token_decimals = $8,
               consideration_lamports = $9, rent_lamports = $10,
               wallet_delta_lamports = $11, other_flow_lamports = $12,
               token_delta_raw = $13,
               verified_executed_at = COALESCE(verified_executed_at, $14),
               accounting_date_uncertain = $15
         WHERE id = $1`,
        [
          input.executionId,
          evidence.filledAmountSol,
          evidence.filledTokenAmount,
          evidence.filledTokenAmountRaw,
          evidence.fillSide,
          evidence.filledLamports,
          evidence.feeLamports,
          evidence.tokenDecimals,
          evidence.considerationLamports,
          evidence.rentLamports,
          evidence.walletDeltaLamports,
          evidence.otherFlowLamports,
          evidence.tokenDeltaRaw,
          verifiedMs !== undefined ? new Date(verifiedMs) : null,
          // MB-00B-R2 (B-08-R): explicit accounting-date uncertainty — when
          // no chain-verified execution time exists, the accounting date
          // could be off by a UTC-midnight boundary. The uncertainty is
          // RECORDED (never silently accepted) and the entry gate refuses
          // new exposure while uncertain SELLs sit in the applicable risk
          // period.
          verifiedMs === undefined,
        ],
      );

      // ── Stage 8: proposal EXECUTED — MB-00B-R2 (B-15): the final
      // accounting status is applied INSIDE the booking transaction, so
      // financial completion is atomic with the financial mutation. A crash
      // between confirmation and booking leaves the proposal CONFIRMED
      // (network state) — never EXECUTED. Guarded: only bookable states
      // promote (the row is FOR UPDATE locked since stage 1).
      if (options?.faultAt === 'status') throw new Error('FAULT_INJECTED:status');
      const promoted = await client.query(
        `UPDATE trade_proposals SET status = 'EXECUTED'
          WHERE id = $1 AND status IN ('APPROVED','SUBMITTED','UNKNOWN','CONFIRMED')`,
        [input.proposalId],
      );
      if (promoted.rowCount === 0) {
        throw new Error(`BOOKING_INVALID_PROPOSAL_STATE(status=${prop.status})`);
      }

      await client.query('COMMIT');
      committed = true;
      return { alreadyBooked: false };
    } catch (err) {
      if (!committed) {
        await client.query('ROLLBACK');
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async listPendingBookings(limit: number): Promise<Array<{ executionId: string }>> {
    // MB-00B-R1 (B-07): the repair queue EXCLUDES quarantined
    // (booking_state = 'UNKNOWN') and already-classified historical rows
    // (BOOKED / BOOKED_LEGACY) — only unclassified CONFIRMED-unbooked rows
    // are pending; identical semantics to the store's query.
    const res = await this.pool.query<{ id: string }>(
      `SELECT id FROM executions
       WHERE status = 'CONFIRMED' AND booked_at IS NULL AND booking_state IS NULL
       ORDER BY executed_at ASC LIMIT $1`,
      [limit],
    );
    return res.rows.map((r) => ({ executionId: r.id }));
  }

  /** Rebuilds a StoredExecution evidence view from the locked row. */
  private storedExecutionFromRow(exec: ExecutionRowLocked): StoredExecution {
    const fillEvidence: ExecutionFillEvidence | null =
      exec.filled_amount_sol !== null &&
      exec.filled_token_amount !== null &&
      (exec.fill_side === 'BUY' || exec.fill_side === 'SELL')
        ? {
            filledAmountSol: exec.filled_amount_sol,
            filledTokenAmount: exec.filled_token_amount,
            filledTokenAmountRaw: exec.filled_token_amount_raw ?? undefined,
            fillSide: exec.fill_side,
            filledLamports:
              exec.filled_lamports !== null && exec.filled_lamports !== undefined
                ? String(exec.filled_lamports)
                : undefined,
            feeLamports:
              exec.fee_lamports !== null && exec.fee_lamports !== undefined
                ? String(exec.fee_lamports)
                : undefined,
            tokenDecimals: exec.token_decimals ?? undefined,
            considerationLamports:
              exec.consideration_lamports !== null && exec.consideration_lamports !== undefined
                ? String(exec.consideration_lamports)
                : undefined,
            rentLamports:
              exec.rent_lamports !== null && exec.rent_lamports !== undefined
                ? String(exec.rent_lamports)
                : undefined,
            walletDeltaLamports:
              exec.wallet_delta_lamports !== null && exec.wallet_delta_lamports !== undefined
                ? String(exec.wallet_delta_lamports)
                : undefined,
            otherFlowLamports:
              exec.other_flow_lamports !== null && exec.other_flow_lamports !== undefined
                ? String(exec.other_flow_lamports)
                : undefined,
            tokenDeltaRaw: exec.token_delta_raw ?? undefined,
            verifiedExecutedAtMs:
              exec.verified_executed_at !== null ? exec.verified_executed_at.getTime() : undefined,
          }
        : null;
    return {
      id: exec.id,
      proposalId: exec.proposal_id,
      tradeRequestId: exec.trade_request_id,
      txSignature: exec.tx_signature,
      status: 'CONFIRMED',
      executedAt: 0,
      bookedAt: exec.booked_at ? exec.booked_at.getTime() : null,
      fillEvidence,
    };
  }
}

// ── exact → display derivation helpers (presentation columns only) ──────

function displayQuantity(units: bigint, decimals: number): string {
  return tokenUnitsToDisplayString(tokenUnits(units), brandDecimals(decimals));
}

function displayPrice(consideration: bigint, units: bigint, decimals: number): string {
  // Display-only derived price: consideration SOL / display token units.
  const qtyDisplay = Number(displayQuantity(units, decimals));
  return qtyDisplay > 0 ? String(lamportsToDisplayNumber(consideration) / qtyDisplay) : '0';
}

function displayAvgCost(basis: bigint, units: bigint, decimals: number): string {
  // Display-only derived average cost: basis SOL / display token units.
  const qtyDisplay = Number(displayQuantity(units, decimals));
  return qtyDisplay > 0 ? String(lamportsToDisplayNumber(basis) / qtyDisplay) : '0';
}

function lamportsToDisplayNumber(v: bigint): number {
  return Number(v) / 1_000_000_000;
}

/**
 * Signed lamports → exact SOL decimal text for the legacy NUMERIC display
 * column (negative-aware; never float-derived, never scientific notation).
 */
function signedSolDisplayText(v: bigint): string {
  const sign = v < 0n ? '-' : '';
  const abs = (v < 0n ? -v : v).toString().padStart(10, '0');
  const intPart = abs.slice(0, abs.length - 9);
  const fracPart = abs.slice(abs.length - 9).replace(/0+$/, '');
  return `${sign}${fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart}`;
}

// ── In-memory (paper mode / unit tests) ─────────────────────────────────

/**
 * MB-00B-R5 (R5-04): the rollback capability the failure-safe in-memory
 * accounting operation requires from EVERY store it mutates. The in-memory
 * backend has no cross-store transaction: the bookkeeper therefore captures
 * a deep pre-state snapshot of each store before the first mutation and
 * restores ALL of them verbatim when any later mutation stage fails — the
 * observable end state after a failure is byte-identical to the pre-booking
 * state, matching the Postgres transaction's rollback semantics.
 */
export interface RollbackCapableStore {
  captureRollbackState(): unknown;
  restoreRollbackState(state: unknown): void;
}

function toRollbackCapable(s: unknown): RollbackCapableStore | null {
  const c = s as Partial<RollbackCapableStore> | null;
  return c &&
    typeof c.captureRollbackState === 'function' &&
    typeof c.restoreRollbackState === 'function'
    ? (s as RollbackCapableStore)
    : null;
}

/**
 * In-memory canonical bookkeeper — SAME identity binding, SAME conflict
 * rules, SAME rounding policies and SAME fee attribution as the Postgres
 * bookkeeper (contract parity, proven by the shared test suites). Memory
 * has no cross-store transaction; the mutation sequence is therefore
 * ordered so that all validation (identity, duplicates, conflicts,
 * ambiguity) happens BEFORE the first mutation, mirroring the fail-closed
 * Postgres behaviour.
 */
export class InMemoryFillBookkeeper implements FillBookkeeper {
  readonly name = 'memory';
  private readonly booked = new Set<string>();
  /**
   * MB-00B-R4 (R4-06): the booking serialization chain. Memory has no
   * cross-store transaction and no row locks; interleaved concurrent
   * bookings could otherwise both pass stage 2 (duplicate detection) and
   * both mutate the position (a double-counted fill). Serializing
   * applyConfirmedFill per instance gives each booking the same
   * read-mutate-verify view of the stores the Postgres transaction gets
   * from SELECT … FOR UPDATE — every booking sees its predecessor's
   * committed state. A failed booking never poisons the chain.
   */
  private bookingChain: Promise<unknown> = Promise.resolve();
  /**
   * MB-00B-R6 (B7): fail-closed latch — set when a booking's rollback itself
   * failed (a store could not be restored). The observable state can no
   * longer be guaranteed, so the bookkeeper refuses EVERY further booking.
   */
  private rollbackCompromised = false;

  constructor(
    private readonly positions: PositionLedger & {
      openExact(input: ExactOpenPositionInput): Promise<ExactOpenPositionResult>;
      closeExact(input: ExactClosePositionInput): Promise<ExactClosePositionResult>;
      findFillByTradeRequestId(tradeRequestId: string): PositionFill | null;
    },
    private readonly pnl: ExactPnlStore & PnlStore,
    private readonly executions: ExecutionStore,
    private readonly proposals: ProposalStore,
  ) {}

  async applyConfirmedFill(
    input: FillBookingInput,
    options?: FillBookingOptions,
  ): Promise<FillBookingResult> {
    validateBookingInput(input);
    if (this.rollbackCompromised) {
      // MB-00B-R6 (B7): a previous rollback could not restore every store —
      // the cluster state can no longer be trusted. Fail closed, typed,
      // BEFORE any mutation.
      throw new Error(
        'BOOKING_ROLLBACK_COMPROMISED — a previous booking rollback could not restore every store; the observable accounting state can no longer be guaranteed and the bookkeeper refuses further bookings (fail-closed, MB-00B-R6)',
      );
    }
    const gate = this.requireSharedGate();
    // MB-00B-R4 (R4-06): stages 2–8 run SERIALIZED (see bookingChain) so
    // concurrent identical/contradictory bookings observe each other's
    // committed state exactly like the locked Postgres transaction — no
    // interleaved double-mutation, no lost duplicate detection.
    //
    // MB-00B-R6: the WHOLE envelope (snapshot capture → mutations → commit
    // or restore) runs inside the SHARED accounting transaction gate — the
    // same boundary every participating store method uses. No unrelated
    // writer (executor status write, failed-fee mirror, proposal transition,
    // reconciliation convergence, a second bookkeeper instance) can commit
    // between the snapshot capture and the rollback, so the R5 whole-store
    // restore can never erase an independently committed operation, and no
    // reader can observe a partially applied transaction (R6-01).
    const run = this.bookingChain.then(() =>
      gate.runExclusive(() => this.applyConfirmedFillLocked(input, options)),
    );
    this.bookingChain = run.catch(() => undefined);
    return run;
  }

  /**
   * MB-00B-R6/R7: the participating stores must share ONE accounting gate
   * (transaction isolation is a property of the CLUSTER, not of the
   * bookkeeper instance). Refused fail closed before any snapshot or
   * mutation through THE canonical coherence resolver — one semantics with
   * every other gate-coherence boundary (MB-00B-R7).
   */
  private requireSharedGate(): AccountingGate {
    const report = gateCoherence([
      { label: 'positions', store: this.positions },
      { label: 'pnl', store: this.pnl },
      { label: 'executions', store: this.executions },
      { label: 'proposals', store: this.proposals },
    ]);
    if (!report.coherent) {
      throw new Error(
        gateCoherenceRefusal(
          'the in-memory booking envelope requires every participating store (positions, PnL, executions, proposals) to share ONE accounting transaction gate before it snapshots or mutates state (shared accounting transaction gate, MB-00B-R6)',
          report,
        ),
      );
    }
    return report.gate;
  }

  private async applyConfirmedFillLocked(
    input: FillBookingInput,
    options?: FillBookingOptions,
  ): Promise<FillBookingResult> {
    const throwIfFault = (stage: BookingStage): void => {
      if (options?.faultAt === stage) throw new Error(`FAULT_INJECTED:${stage}`);
    };

    // ── Stage 1: execution identity validation ──
    throwIfFault('identity');
    const exec = await this.executions.getById(input.executionId);
    if (!exec) throw new Error('EXECUTION_NOT_FOUND');
    if (exec.status === 'FAILED') throw new Error('EXECUTION_ALREADY_FAILED');
    // MB-00B-R1 (B-07): quarantined executions are immutable — direct
    // invocations are refused exactly like the Postgres bookkeeper.
    if (exec.bookingState === 'UNKNOWN') {
      throw new Error('BOOKING_EXECUTION_QUARANTINED');
    }
    // MB-00B-R1 (B-07): valid state transition — CONFIRMED (repair queue),
    // SUBMITTED/UNKNOWN (the reconciliation runner's resolve path). FAILED
    // is refused above; quarantined rows are refused before ANY mutation.
    if (exec.status !== 'CONFIRMED' && exec.status !== 'SUBMITTED' && exec.status !== 'UNKNOWN') {
      throw new Error(`BOOKING_INVALID_EXECUTION_STATE(status=${exec.status})`);
    }
    // MB-00B-R4 (R4-03/R4-06 hardening): a legacy-classified row converges
    // ONLY through markLegacyBooked — identical to the Postgres bookkeeper
    // (contract parity). Refused BEFORE any mutation, removing the
    // downstream-failure-after-mutation window (a stage-7 markBooked throw
    // after positions/PnL were already mutated).
    if (exec.bookingState === 'BOOKED_LEGACY') {
      throw new Error(
        'BOOKING_INVALID_EXECUTION_STATE(booking_state=BOOKED_LEGACY — the legacy classification is immutable and converges only through markLegacyBooked)',
      );
    }
    // MB-00B-R1 (B-08): the persisted execution time is authoritative.
    if (input.executedAt !== exec.executedAt) {
      throw new Error(
        `BOOKING_TIMESTAMP_CONFLICT(input.executedAt=${input.executedAt} but the persisted execution row carries ${exec.executedAt})`,
      );
    }
    if (
      exec.bookedAt &&
      exec.fillEvidence?.verifiedExecutedAtMs !== undefined &&
      input.verifiedExecutedAtMs !== undefined &&
      input.verifiedExecutedAtMs !== exec.fillEvidence.verifiedExecutedAtMs
    ) {
      throw new Error(
        `BOOKING_TIMESTAMP_CONFLICT(verifiedExecutedAtMs=${input.verifiedExecutedAtMs} but the persisted verified execution time is ${exec.fillEvidence.verifiedExecutedAtMs})`,
      );
    }
    if (exec.proposalId !== input.proposalId) {
      throw new Error(`BOOKING_IDENTITY_MISMATCH:proposalId(exec=${exec.proposalId} input=${input.proposalId})`);
    }
    if (exec.tradeRequestId !== input.tradeRequestId) {
      throw new Error(`BOOKING_IDENTITY_MISMATCH:tradeRequestId`);
    }
    if (
      exec.txSignature &&
      input.txSignature &&
      exec.txSignature !== input.txSignature
    ) {
      throw new Error('BOOKING_IDENTITY_MISMATCH:txSignature');
    }
    const proposal = await this.proposals.getById(input.proposalId);
    if (!proposal) throw new Error('BOOKING_PROPOSAL_NOT_FOUND');
    if (proposal.proposal.tokenMint !== input.tokenMint) {
      throw new Error(
        `BOOKING_IDENTITY_MISMATCH:tokenMint(proposal=${proposal.proposal.tokenMint} input=${input.tokenMint})`,
      );
    }
    if (proposal.proposal.side !== input.side) {
      throw new Error(
        `BOOKING_IDENTITY_MISMATCH:side(proposal=${proposal.proposal.side} input=${input.side})`,
      );
    }

    const evidence = buildExecutionEvidence(input);

    // MB-00B-R2 (B-08-R): the accounting date derives from the authoritative
    // execution-time policy — chain-verified time when present (row or
    // provider evidence), else the persisted submission time — IDENTICAL to
    // the Postgres bookkeeper. Uncertainty stays explicit: without a
    // verified chain time the date could sit either side of a UTC midnight.
    const verifiedMs = exec.fillEvidence?.verifiedExecutedAtMs ?? input.verifiedExecutedAtMs;
    const accountingDate = utcAccountingDate(verifiedMs ?? input.executedAt);

    // Idempotency gate — CANONICAL.
    if (exec.bookedAt) {
      const conflicts = detectBookingEvidenceConflicts(exec, evidence);
      if (conflicts.length > 0) {
        throw new BookingEvidenceConflictError(input.executionId, conflicts);
      }
      return { alreadyBooked: true, evidence: 'CANONICAL' };
    }

    // ── Stage 2: duplicate booking detection (ledger evidence) ──
    throwIfFault('duplicate');
    const existingFill = this.positions.findFillByTradeRequestId(input.tradeRequestId);
    if (existingFill) {
      // MB-00B-R1 (B-03): field-by-field comparison over EVERY authoritative
      // financial field (both-present rule).
      const conflicts: BookingEvidenceConflict[] = [];
      if (existingFill.side !== input.side) {
        conflicts.push({ field: 'fillSide', existing: existingFill.side, incoming: input.side });
      }
      if (
        existingFill.quantityRaw !== undefined &&
        existingFill.quantityRaw !== input.tokenQuantityRaw
      ) {
        conflicts.push({
          field: 'filledTokenAmountRaw',
          existing: existingFill.quantityRaw,
          incoming: input.tokenQuantityRaw,
        });
      }
      if (
        existingFill.considerationLamports !== undefined &&
        existingFill.considerationLamports !== input.considerationLamports
      ) {
        conflicts.push({
          field: 'considerationLamports',
          existing: existingFill.considerationLamports,
          incoming: input.considerationLamports,
        });
      }
      if (
        existingFill.feeLamports !== undefined &&
        existingFill.feeLamports !== input.feeLamports
      ) {
        conflicts.push({ field: 'feeLamports', existing: existingFill.feeLamports, incoming: input.feeLamports });
      }
      if (
        existingFill.rentLamports !== undefined &&
        existingFill.rentLamports !== input.rentLamports
      ) {
        conflicts.push({ field: 'rentLamports', existing: existingFill.rentLamports, incoming: input.rentLamports });
      }
      if (
        existingFill.walletDeltaLamports !== undefined &&
        existingFill.walletDeltaLamports !== input.walletDeltaLamports
      ) {
        conflicts.push({ field: 'walletDeltaLamports', existing: existingFill.walletDeltaLamports, incoming: input.walletDeltaLamports });
      }
      if (
        existingFill.otherFlowLamports !== undefined &&
        existingFill.otherFlowLamports !== input.otherAttributedNetFlowLamports
      ) {
        conflicts.push({ field: 'otherFlowLamports', existing: existingFill.otherFlowLamports, incoming: input.otherAttributedNetFlowLamports });
      }
      if (
        existingFill.tokenDeltaRaw !== undefined &&
        existingFill.tokenDeltaRaw !== input.tokenDeltaRaw
      ) {
        conflicts.push({ field: 'tokenDeltaRaw', existing: existingFill.tokenDeltaRaw, incoming: input.tokenDeltaRaw });
      }
      if (
        existingFill.tokenDecimals !== undefined &&
        existingFill.tokenDecimals !== input.tokenDecimals
      ) {
        conflicts.push({ field: 'tokenDecimals', existing: String(existingFill.tokenDecimals), incoming: String(input.tokenDecimals) });
      }
      // MB-00B-R2 (B-03-R) + MB-00B-R3 (finding 8): execution-identity and
      // signature consistency — IDENTICAL to the Postgres bookkeeper
      // (contract parity): the ledger fill's execution reference and its
      // signature are authoritative evidence; a convergence replay claiming
      // a DIFFERENT value is a conflicting claim.
      if (
        existingFill.executionId !== undefined &&
        existingFill.executionId !== input.executionId
      ) {
        conflicts.push({ field: 'executionId', existing: existingFill.executionId, incoming: input.executionId });
      }
      if (
        existingFill.signature !== '' &&
        input.txSignature !== null &&
        input.txSignature !== '' &&
        existingFill.signature !== input.txSignature
      ) {
        conflicts.push({ field: 'txSignature', existing: existingFill.signature, incoming: input.txSignature });
      }
      // MB-00B-R2 (B-03-R): the retrieved-but-never-compared authoritative
      // ledger fields (tokenMint, accountingDate, executedAt) are validated
      // before alreadyBooked is returned — identical semantics to the
      // Postgres bookkeeper.
      if (existingFill.tokenMint !== undefined && existingFill.tokenMint !== input.tokenMint) {
        conflicts.push({ field: 'tokenMint', existing: existingFill.tokenMint, incoming: input.tokenMint });
      }
      // MB-00B-R2 (B-08-R): time-basis fields bind only on CANONICAL
      // provenance — a legacy fill's executedAt/accountingDate were written
      // on the legacy confirm path's clock, not the execution row's
      // submission-time basis (see the Postgres bookkeeper for the full
      // rationale).
      if (
        existingFill.bookingProvenance === 'CANONICAL' &&
        existingFill.accountingDate !== undefined &&
        existingFill.accountingDate !== accountingDate
      ) {
        conflicts.push({ field: 'accountingDate', existing: existingFill.accountingDate, incoming: accountingDate });
      }
      if (
        existingFill.bookingProvenance === 'CANONICAL' &&
        existingFill.executedAt !== input.executedAt
      ) {
        conflicts.push({
          field: 'executedAt',
          existing: String(existingFill.executedAt),
          incoming: String(input.executedAt),
        });
      }
      // MB-00B-R2 (B-03-R): incomplete historical evidence vs complete
      // canonical evidence — a CANONICAL-provenance ledger fill must carry
      // every authoritative field; a missing field is corrupt evidence,
      // never a weaker historical record.
      const canonicalComplete =
        existingFill.bookingProvenance !== 'CANONICAL' ||
        (existingFill.tokenMint !== undefined &&
          existingFill.quantityRaw !== undefined &&
          existingFill.considerationLamports !== undefined &&
          existingFill.feeLamports !== undefined &&
          existingFill.rentLamports !== undefined &&
          existingFill.walletDeltaLamports !== undefined &&
          existingFill.otherFlowLamports !== undefined &&
          existingFill.tokenDeltaRaw !== undefined &&
          existingFill.tokenDecimals !== undefined &&
          existingFill.accountingDate !== undefined &&
          (existingFill.side === 'BUY' ||
            (existingFill.allocatedCostBasisLamports !== undefined &&
              existingFill.netProceedsLamports !== undefined &&
              existingFill.realizedPnlLamports !== undefined &&
              existingFill.grossRealizedPnlLamports !== undefined)));
      if (!canonicalComplete) {
        conflicts.push({
          field: 'canonicalCompleteness',
          existing: `booking_provenance=${String(existingFill.bookingProvenance)} with missing canonical fields`,
          incoming: 'complete canonical evidence',
        });
      }
      if (conflicts.length > 0) {
        throw new BookingEvidenceConflictError(input.executionId, conflicts);
      }
      return {
        alreadyBooked: true,
        evidence: 'LEDGER',
        ledgerProvenance: existingFill.bookingProvenance ?? null,
      };
    }

    // ── Stage 2.5: proposal bookability (B-15) — AFTER the idempotency
    // gates (a replay arrives while the proposal is EXECUTED) and BEFORE
    // the first mutation.
    if (!['APPROVED', 'SUBMITTED', 'UNKNOWN', 'CONFIRMED'].includes(proposal.status)) {
      throw new Error(`BOOKING_INVALID_PROPOSAL_STATE(status=${proposal.status})`);
    }

    // ── MB-00B-R5 (R5-04): FAILURE-SAFE ACCOUNTING. Serialization alone
    // cannot undo a partial mutation sequence: from here on the operation
    // captures a deep pre-state snapshot of EVERY store it is about to
    // mutate, applies the mutation stages, and on ANY failure (a fault
    // injection, a refused promotion, a store error) restores ALL stores to
    // their exact pre-booking state — the Postgres transaction's rollback
    // semantics, reproduced in memory. A store that cannot offer the
    // capability is a fail-closed refusal BEFORE any mutation.
    const rollbackStores = [
      this.positions,
      this.pnl,
      this.executions,
      this.proposals,
    ].map((s) => toRollbackCapable(s));
    if (rollbackStores.some((s) => s === null)) {
      throw new Error(
        'BOOKING_ROLLBACK_UNSUPPORTED — the in-memory accounting operation requires rollback-capable stores (failure-safe accounting, MB-00B-R5): refusing to book with a partial-mutation risk',
      );
    }
    const snapshots = rollbackStores.map((s) => s!.captureRollbackState());
    const hadBooked = this.booked.has(input.executionId);
    try {
      // ── Stage 3+4: exact position mutation (validation inside) ──
      throwIfFault('position-lock');
      throwIfFault('position-mutation');
      const consideration = lamports(input.considerationLamports);
      const fee = lamports(input.feeLamports);
      const exactInput = {
        tokenMint: input.tokenMint,
        tradeRequestId: input.tradeRequestId,
        quantityRaw: input.tokenQuantityRaw,
        considerationLamports: input.considerationLamports,
        feeLamports: input.feeLamports,
        rentLamports: input.rentLamports,
        walletDeltaLamports: input.walletDeltaLamports,
        otherAttributedNetFlowLamports: input.otherAttributedNetFlowLamports,
        tokenDeltaRaw: input.tokenDeltaRaw,
        tokenDecimals: input.tokenDecimals,
        signature: input.txSignature ?? '',
        executedAt: input.executedAt,
        // MB-00B-R4 (R4-01): the AUTHORITATIVE accounting date — the same
        // verified-time-or-submission-time policy the Postgres bookkeeper and
        // the daily-PnL booking use — passed through so the ledger fill's
        // accounting_date matches every other consumer of the same event
        // (backend parity; previously the in-memory fill derived the date
        // from the submission time alone).
        accountingDate,
      };
      let allocated: string | null = null;
      let netProceeds: string | null = null;
      let grossRealizedPnl: string | null = null;
      let realized: string | null = null;
      if (input.side === 'BUY') {
        await this.positions.openExact(exactInput);
      } else {
        const close = await this.positions.closeExact(exactInput);
        allocated = close.allocatedCostBasisLamports;
        netProceeds = close.netProceedsLamports;
        grossRealizedPnl = close.grossRealizedPnlLamports;
        realized = close.realizedPnlLamports;
      }

      // ── Stage 6: realized-PnL day update (SELL only) ──
      throwIfFault('pnl');
      if (input.side === 'SELL') {
        // MB-00B-R1 (B-01): gross proceeds, gross realized PnL (SIGNED) and
        // net realized PnL (SIGNED) are separate quantities.
        await this.pnl.bookExact({
          accountingDate,
          grossProceedsLamports: consideration,
          grossRealizedPnlLamports: BigInt(grossRealizedPnl!),
          feesLamports: fee,
          netRealizedLamports: BigInt(realized!), // SIGNED — losses are negative
        });
      }
      void allocated;
      void netProceeds;

      // ── Stage 7: booking evidence persistence ──
      throwIfFault('evidence');
      await this.executions.markBooked(input.executionId, evidence, Date.now());

      this.booked.add(input.executionId);
      // ── Stage 8: proposal EXECUTED — MB-00B-R2 (B-15): the final accounting
      // status is part of the same failure-safe mutation sequence as the
      // financial mutation (one atomic rollback envelope in memory; one
      // transaction in Postgres). Guarded: only bookable proposal states
      // promote. A fault here now ROLLS EVERYTHING BACK instead of surfacing
      // the inconsistency (the historical memory gap).
      throwIfFault('status');
      const promoted = ['APPROVED', 'SUBMITTED', 'UNKNOWN', 'CONFIRMED'].includes(proposal.status);
      if (!promoted) {
        throw new Error(`BOOKING_INVALID_PROPOSAL_STATE(status=${proposal.status})`);
      }
      await this.proposals.updateStatus(input.proposalId, 'EXECUTED');
      return { alreadyBooked: false };
    } catch (err) {
      // R5-04: the whole accounting operation is one atomic unit — restore
      // every store (reverse order for symmetry) and the booked-set marker.
      // MB-00B-R6 (B7): each restore is best-effort and INDEPENDENT — a
      // failing restore never aborts the remaining restores, never replaces
      // the ORIGINAL booking error, and latches the bookkeeper fail-closed.
      let restoreFailure: unknown = null;
      for (let i = rollbackStores.length - 1; i >= 0; i -= 1) {
        try {
          rollbackStores[i]!.restoreRollbackState(snapshots[i]);
        } catch (restoreErr) {
          restoreFailure ??= restoreErr;
          this.rollbackCompromised = true;
        }
      }
      if (!hadBooked) this.booked.delete(input.executionId);
      if (restoreFailure !== null) {
        logger.error(
          {
            event: 'BOOKING_ROLLBACK_COMPROMISED',
            executionId: input.executionId,
            bookingError: String(err),
            restoreError: String(restoreFailure),
          },
          'A rollback restore failed — the bookkeeper refuses further bookings (fail-closed, MB-00B-R6)',
        );
      }
      throw err;
    }
  }

  async listPendingBookings(limit: number): Promise<Array<{ executionId: string }>> {
    // In-memory bookings are applied inline; an exception leaves the
    // execution unclaimed and it stays in listUnresolved() instead.
    void limit;
    return [];
  }
}

/** Keeps the logger import referenced for structured repair events. */
void logger;
