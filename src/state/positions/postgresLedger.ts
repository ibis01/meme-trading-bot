import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import {
  ClosePositionInput,
  CloseResult,
  ExactPosition,
  OpenPositionInput,
  Position,
  PositionFill,
  PositionLedger,
} from './types';

/**
 * Rule 24: open/close are transactional. We lock the position row FOR UPDATE
 * so two concurrent fills cannot race on the average-cost computation.
 */
export class PostgresPositionLedger implements PositionLedger {
  constructor(private readonly pool: Pool) {}

  async open(input: OpenPositionInput): Promise<Position> {
    validateQuantity(input.quantity);
    validatePrice(input.priceSol);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const row = await client.query<PositionRow>(
        'SELECT * FROM positions WHERE token_mint = $1 FOR UPDATE',
        [input.tokenMint],
      );

      let updated: Position;
      if (row.rows.length === 0) {
        const inserted = await client.query<PositionRow>(
          `INSERT INTO positions (id, token_mint, quantity, avg_cost_sol, opened_at, updated_at)
           VALUES ($1, $2, $3, $4, NOW(), NOW())
           RETURNING *`,
          [randomUUID(), input.tokenMint, input.quantity, input.priceSol],
        );
        updated = rowToPosition(inserted.rows[0]);
      } else {
        const existing = rowToPosition(row.rows[0]);
        const newQty = existing.quantity + input.quantity;
        const newAvg =
          (existing.quantity * existing.avgCostSol +
            input.quantity * input.priceSol) /
          newQty;
        const updatedRow = await client.query<PositionRow>(
          `UPDATE positions
             SET quantity = $1, avg_cost_sol = $2, updated_at = NOW(), closed_at = NULL
           WHERE id = $3
           RETURNING *`,
          [newQty, newAvg, existing.id],
        );
        updated = rowToPosition(updatedRow.rows[0]);
      }

      await client.query(
        `INSERT INTO position_fills
           (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature, booking_provenance)
         VALUES ($1, $2, 'BUY', $3, $4, $5, $6, 'LEGACY')`,
        [
          updated.id,
          input.tradeRequestId,
          input.quantity,
          input.priceSol,
          input.quantity * input.priceSol,
          input.signature,
        ],
      );

      await client.query('COMMIT');
      return updated;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async close(input: ClosePositionInput): Promise<CloseResult> {
    validateQuantity(input.quantity);
    validatePrice(input.priceSol);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const row = await client.query<PositionRow>(
        'SELECT * FROM positions WHERE token_mint = $1 FOR UPDATE',
        [input.tokenMint],
      );
      if (row.rows.length === 0) throw new Error('NO_OPEN_POSITION');
      const existing = rowToPosition(row.rows[0]);
      if (existing.quantity <= 0) throw new Error('NO_OPEN_POSITION');
      if (input.quantity > existing.quantity)
        throw new Error('INSUFFICIENT_QUANTITY');

      const costBasisSol = input.quantity * existing.avgCostSol;
      const proceedsSol = input.quantity * input.priceSol;
      const realizedPnlSol = proceedsSol - costBasisSol;
      const remainingQuantity = existing.quantity - input.quantity;

      // THE FIX: Calculate closedAt in Node.js to avoid Postgres type conflicts.
      const closedAt = remainingQuantity === 0 ? new Date() : null;

      await client.query(
        `UPDATE positions
           SET quantity = $1, updated_at = NOW(), closed_at = $2
         WHERE id = $3`,
        [remainingQuantity, closedAt, existing.id],
      );

      await client.query(
        `INSERT INTO position_fills
           (position_id, trade_request_id, side, quantity, price_sol, total_sol, signature, booking_provenance)
         VALUES ($1, $2, 'SELL', $3, $4, $5, $6, 'LEGACY')`,
        [
          existing.id,
          input.tradeRequestId,
          input.quantity,
          input.priceSol,
          input.quantity * input.priceSol,
          input.signature,
        ],
      );

      await client.query('COMMIT');
      return { costBasisSol, realizedPnlSol, remainingQuantity };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async get(tokenMint: string): Promise<Position | null> {
    // Added AND quantity > 0 to prevent returning fully closed positions.
    const r = await this.pool.query<PositionRow>(
      'SELECT * FROM positions WHERE token_mint = $1 AND quantity > 0',
      [tokenMint],
    );
    return r.rows.length ? rowToPosition(r.rows[0]) : null;
  }

  async list(): Promise<Position[]> {
    const r = await this.pool.query<PositionRow>(
      'SELECT * FROM positions WHERE quantity > 0 ORDER BY opened_at ASC',
    );
    return r.rows.map(rowToPosition);
  }

  async getOpenCount(): Promise<number> {
    const r = await this.pool.query<{ c: string }>(
      'SELECT COUNT(*)::text AS c FROM positions WHERE quantity > 0',
    );
    return Number(r.rows[0].c);
  }

  async getFills(positionId: string): Promise<PositionFill[]> {
    const r = await this.pool.query<FillRow>(
      'SELECT * FROM position_fills WHERE position_id = $1 ORDER BY executed_at ASC',
      [positionId],
    );
    return r.rows.map(rowToFill);
  }

  /**
   * MB-00B: the authoritative exact position state. Returns the row
   * regardless of quantity; a row without exact columns (or a row stamped
   * LEGACY_AMBIGUOUS by migration 017) is reported as LEGACY_AMBIGUOUS —
   * the canonical bookkeeper refuses to mutate it.
   */
  async getExact(tokenMint: string): Promise<ExactPosition | null> {
    const r = await this.pool.query<PositionRow>(
      'SELECT * FROM positions WHERE token_mint = $1',
      [tokenMint],
    );
    if (r.rows.length === 0) return null;
    const row = r.rows[0];
    const exact =
      row.cost_basis_state === 'EXACT' &&
      row.quantity_raw !== null &&
      row.total_cost_basis_lamports !== null &&
      row.token_decimals !== null;
    return {
      positionId: row.id,
      tokenMint: row.token_mint,
      quantityRaw: row.quantity_raw ?? '',
      totalCostBasisLamports: row.total_cost_basis_lamports !== null ? String(row.total_cost_basis_lamports) : '',
      tokenDecimals: row.token_decimals ?? -1,
      costBasisState: exact ? 'EXACT' : 'LEGACY_AMBIGUOUS',
    };
  }
}

interface PositionRow {
  id: string;
  token_mint: string;
  quantity: string;
  avg_cost_sol: string;
  opened_at: Date;
  updated_at: Date;
  closed_at: Date | null;
  token_decimals: number | null;
  quantity_raw: string | null;
  total_cost_basis_lamports: string | number | null;
  cost_basis_state: string | null;
}

interface FillRow {
  id: string;
  position_id: string;
  trade_request_id: string;
  side: 'BUY' | 'SELL';
  quantity: string;
  price_sol: string;
  total_sol: string;
  signature: string | null;
  executed_at: Date;
}

function rowToPosition(r: PositionRow): Position {
  return {
    id: r.id,
    tokenMint: r.token_mint,
    // Display values: for EXACT rows they are derived from the authoritative
    // exact columns (bookkeeper keeps them in sync); for LEGACY_AMBIGUOUS
    // rows the stored display column is shown verbatim.
    quantity: Number(r.quantity),
    avgCostSol: Number(r.avg_cost_sol),
    openedAt: r.opened_at.getTime(),
    updatedAt: r.updated_at.getTime(),
    closedAt: r.closed_at ? r.closed_at.getTime() : undefined,
    quantityRaw: r.quantity_raw ?? undefined,
    totalCostBasisLamports:
      r.total_cost_basis_lamports !== null && r.total_cost_basis_lamports !== undefined
        ? String(r.total_cost_basis_lamports)
        : undefined,
    tokenDecimals: r.token_decimals,
    costBasisState: (r.cost_basis_state as Position['costBasisState']) ?? null,
  };
}

function rowToFill(r: FillRow): PositionFill {
  return {
    id: r.id,
    positionId: r.position_id,
    tradeRequestId: r.trade_request_id,
    side: r.side,
    quantity: Number(r.quantity),
    priceSol: Number(r.price_sol),
    totalSol: Number(r.total_sol),
    signature: r.signature ?? '',
    executedAt: r.executed_at.getTime(),
  };
}

function validateQuantity(q: number): void {
  if (!Number.isFinite(q) || q <= 0) throw new Error('INVALID_QUANTITY');
}

function validatePrice(p: number): void {
  if (!Number.isFinite(p) || p <= 0) throw new Error('INVALID_PRICE');
}
