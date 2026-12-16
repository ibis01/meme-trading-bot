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
   * Trade-only SOL: the wallet delta with fee and rent effects removed
   * (lamports digit string, > 0). BUY = SOL spent on tokens; SELL = gross
   * SOL proceeds. NEVER includes the fee or rent.
   */
  considerationLamports: string;
  /** Network + priority fee (lamports digit string, ≥ 0). */
  feeLamports: string;
  /** Refundable rent balance change, created − released (SIGNED lamports string). */
  rentLamports: string;
  /** Total wallet SOL delta magnitude for the tx (lamports digit string, > 0). */
  filledLamports: string;
  /** EXACT token quantity in integer base units (digit string, > 0). */
  tokenQuantityRaw: string;
  /** Validated token decimals (integer 0..30). */
  tokenDecimals: number;
  txSignature: string | null;
  /** Execution timestamp (epoch ms) — drives the UTC accounting date. */
  executedAt: number;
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
   *               trade_request_id (legacy confirm path). The caller uses
   *               this to classify the execution as BOOKED_LEGACY.
   */
  evidence?: 'CANONICAL' | 'LEDGER';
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
  requirePositive(input.considerationLamports, 'consideration');
  requireNonNegative(input.feeLamports, 'fee');
  requirePositive(input.filledLamports, 'filledSol');
  requirePositive(input.tokenQuantityRaw, 'tokens');
  if (!SIGNED_RE.test(input.rentLamports)) {
    throw new Error(`UNUSABLE_FILL_AMOUNTS(rent=${JSON.stringify(input.rentLamports)})`);
  }
  brandDecimals(input.tokenDecimals); // throws FINANCIAL_DECIMALS_INVALID
  if (!input.executionId || !input.proposalId || !input.tradeRequestId || !input.tokenMint) {
    throw new Error('UNUSABLE_FILL_AMOUNTS(identity fields empty)');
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
  return {
    // Legacy NUMERIC text columns carry the exact values, exact-string
    // serialized (never float-derived):
    filledAmountSol: lamportsToSolString(lamports(input.filledLamports)),
    filledTokenAmount: tokenUnitsToDisplayString(
      tokenUnits(input.tokenQuantityRaw),
      brandDecimals(input.tokenDecimals),
    ),
    filledTokenAmountRaw: input.tokenQuantityRaw,
    fillSide: input.side,
    filledLamports: input.filledLamports,
    feeLamports: input.feeLamports,
    tokenDecimals: input.tokenDecimals,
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
  filled_amount_sol: string | null;
  filled_token_amount: string | null;
  filled_token_amount_raw: string | null;
  fill_side: string | null;
  filled_lamports: string | number | null;
  fee_lamports: string | number | null;
  token_decimals: number | null;
}

interface ProposalRowLocked {
  id: string;
  token_mint: string;
  side: string;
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
  execution_id: string | null;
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
        `SELECT id, proposal_id, trade_request_id, tx_signature, status, booked_at,
                filled_amount_sol, filled_token_amount, filled_token_amount_raw, fill_side,
                filled_lamports, fee_lamports, token_decimals
           FROM executions WHERE id = $1 FOR UPDATE`,
        [input.executionId],
      );
      if (execRes.rows.length === 0) throw new Error('EXECUTION_NOT_FOUND');
      const exec = execRes.rows[0];
      if (exec.status === 'FAILED') throw new Error('EXECUTION_ALREADY_FAILED');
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
      const propRes = await client.query<ProposalRowLocked>(
        'SELECT id, token_mint, side FROM trade_proposals WHERE id = $1 FOR UPDATE',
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
      const existingFill = await client.query<FillRowLocked>(
        `SELECT id, token_mint, side, quantity_raw, consideration_lamports, fee_lamports, execution_id
           FROM position_fills WHERE trade_request_id = $1 LIMIT 1`,
        [input.tradeRequestId],
      );
      if (existingFill.rows.length > 0) {
        const f = existingFill.rows[0];
        // Same booking must carry identical evidence; anything else is a
        // conflicting claim — typed rejection, original evidence preserved.
        const conflicts: BookingEvidenceConflict[] = [];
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
            field: 'filledAmountSol',
            existing: String(f.consideration_lamports),
            incoming: input.considerationLamports,
          });
        }
        if (f.execution_id !== null && f.execution_id !== input.executionId) {
          conflicts.push({ field: 'executionId', existing: f.execution_id, incoming: input.executionId });
        }
        if (conflicts.length > 0) {
          throw new BookingEvidenceConflictError(input.executionId, conflicts);
        }
        await client.query('COMMIT');
        committed = true;
        return { alreadyBooked: true, evidence: 'LEDGER' };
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
      const accountingDate = utcAccountingDate(input.executedAt);
      let allocated: Lamports | null = null;
      let netProceeds: Lamports | null = null;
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
        realized = netProceeds - allocated; // signed (losses negative)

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
            booking_provenance, accounting_date, executed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'CANONICAL',$18, to_timestamp($19/1000.0))`,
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
          accountingDate,
          input.executedAt,
        ],
      );

      // ── Stage 6: realized-PnL day update (SELL only; attributed to the
      //    EXECUTION-time UTC date, never the booking/processing date) ──
      if (options?.faultAt === 'pnl') throw new Error('FAULT_INJECTED:pnl');
      if (input.side === 'SELL') {
        await client.query(
          `INSERT INTO daily_pnl
             (date, gross_realized_lamports, fees_lamports, net_realized_lamports, realized_pnl_sol)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (date)
           DO UPDATE SET
             gross_realized_lamports = daily_pnl.gross_realized_lamports + $2,
             fees_lamports = daily_pnl.fees_lamports + $3,
             net_realized_lamports = daily_pnl.net_realized_lamports + $4,
             realized_pnl_sol = daily_pnl.realized_pnl_sol + $5,
             updated_at = NOW()`,
          [accountingDate, consideration.toString(), fee.toString(), realized!.toString(), signedSolDisplayText(realized!)],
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
               filled_lamports = $6, fee_lamports = $7, token_decimals = $8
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
        ],
      );

      // ── Stage 8: proposal EXECUTED ──
      if (options?.faultAt === 'status') throw new Error('FAULT_INJECTED:status');
      await client.query("UPDATE trade_proposals SET status = 'EXECUTED' WHERE id = $1", [
        input.proposalId,
      ]);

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
    const res = await this.pool.query<{ id: string }>(
      `SELECT id FROM executions
       WHERE status = 'CONFIRMED' AND booked_at IS NULL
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

  constructor(
    private readonly positions: PositionLedger & {
      openExact(input: ExactOpenPositionInput): Promise<ExactOpenPositionResult>;
      closeExact(input: ExactClosePositionInput): Promise<ExactClosePositionResult>;
      findFillByTradeRequestId(tradeRequestId: string): { side: string; quantityRaw?: string; considerationLamports?: string } | null;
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
    const throwIfFault = (stage: BookingStage): void => {
      if (options?.faultAt === stage) throw new Error(`FAULT_INJECTED:${stage}`);
    };

    // ── Stage 1: execution identity validation ──
    throwIfFault('identity');
    const exec = await this.executions.getById(input.executionId);
    if (!exec) throw new Error('EXECUTION_NOT_FOUND');
    if (exec.status === 'FAILED') throw new Error('EXECUTION_ALREADY_FAILED');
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
          field: 'filledAmountSol',
          existing: existingFill.considerationLamports,
          incoming: input.considerationLamports,
        });
      }
      if (conflicts.length > 0) {
        throw new BookingEvidenceConflictError(input.executionId, conflicts);
      }
      return { alreadyBooked: true, evidence: 'LEDGER' };
    }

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
      tokenDecimals: input.tokenDecimals,
      signature: input.txSignature ?? '',
      executedAt: input.executedAt,
    };
    let allocated: string | null = null;
    let netProceeds: string | null = null;
    let realized: string | null = null;
    if (input.side === 'BUY') {
      await this.positions.openExact(exactInput);
    } else {
      const close = await this.positions.closeExact(exactInput);
      allocated = close.allocatedCostBasisLamports;
      netProceeds = close.netProceedsLamports;
      realized = close.realizedPnlLamports;
    }

    // ── Stage 6: realized-PnL day update (SELL only) ──
    throwIfFault('pnl');
    if (input.side === 'SELL') {
      await this.pnl.bookExact({
        accountingDate: utcAccountingDate(input.executedAt),
        grossRealizedLamports: consideration,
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
    // ── Stage 8: proposal EXECUTED (the runner mirrors this for the
    //    reconciliation path; the executor path promotes separately) ──
    throwIfFault('status');
    return { alreadyBooked: false };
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
