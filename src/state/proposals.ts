import { Pool } from 'pg';
import { TradeProposal, RiskDecision } from '../risk/types';
import { validateTradeSizing, SizingRejectionReason } from '../risk/sizing';

export type ProposalStatus =
  | 'PENDING'
  | 'APPROVED'
  | 'REJECTED'
  | 'SUBMITTED'
  // MB-00B-R2 (B-15): network confirmation is DISTINCT from financial
  // completion. CONFIRMED = the trade landed on-chain but its fill is not
  // booked yet; EXECUTED is applied only atomically with the booking.
  | 'CONFIRMED'
  | 'EXECUTED'
  | 'UNKNOWN'
  | 'FAILED';

export interface StoredProposal {
  id: string;
  tradeRequestId: string;
  signalId: string;
  proposal: TradeProposal;
  decision: RiskDecision;
  status: ProposalStatus;
  createdAt: number;
}

export class ProposalSizingError extends Error {
  constructor(public readonly reason: SizingRejectionReason) {
    super(`PROPOSAL_SIZING_INVALID:${reason}`);
    this.name = 'ProposalSizingError';
  }
}

export interface ProposalStore {
  save(p: StoredProposal): Promise<void>;
  getByRequestId(tradeRequestId: string): Promise<StoredProposal | null>;
  getById(id: string): Promise<StoredProposal | null>;
  updateStatus(id: string, status: ProposalStatus): Promise<void>;
  listRecent(limit: number): Promise<StoredProposal[]>;
}

/**
 * MB-00A (audit C4): side-discriminated serialization.
 *   BUY  → amount_sol NOT NULL and > 0; sell_percent_bps NULL.
 *   SELL → amount_sol NULL; sell_percent_bps integer 1..10000.
 * Violations throw (fail closed) — they are never coerced or silently
 * stored; the database CHECK constraints enforce the same contract.
 */
function sizingColumns(p: TradeProposal): { amountSol: number | null; sellPercentBps: number | null } {
  const reason = validateTradeSizing(p);
  if (reason) throw new ProposalSizingError(reason);
  return p.side === 'BUY'
    ? { amountSol: p.amountSol as number, sellPercentBps: null }
    : { amountSol: null, sellPercentBps: p.sellPercentBps as number };
}

/**
 * MB-00A: deserialization trusts the constraint-guarded sizing COLUMNS as the
 * sizing truth (never the JSON blob, which historical rows may have written
 * before the contract existed). The JSON blob remains the source for every
 * other proposal field (security evidence, slippage, ...).
 */
function sizingFromRow(side: 'BUY' | 'SELL', amountSol: string | null, sellPercentBps: number | null): Pick<TradeProposal, 'amountSol' | 'sellPercentBps'> {
  return side === 'BUY'
    ? { amountSol: amountSol === null ? undefined : Number(amountSol), sellPercentBps: undefined }
    : { amountSol: undefined, sellPercentBps: sellPercentBps ?? undefined };
}

function proposalFromJson(json: { proposal: TradeProposal; decision: RiskDecision }, side: 'BUY' | 'SELL', amountSol: string | null, sellPercentBps: number | null): TradeProposal {
  return { ...json.proposal, ...sizingFromRow(side, amountSol, sellPercentBps) };
}

export class InMemoryProposalStore implements ProposalStore {
  private readonly byId = new Map<string, StoredProposal>();
  private readonly byRequest = new Map<string, string>();
  private readonly order: string[] = [];

  async save(p: StoredProposal): Promise<void> {
    // Persistence boundary enforces the same contract the DB does.
    sizingColumns(p.proposal);
    if (!this.byId.has(p.id)) this.order.push(p.id);
    this.byId.set(p.id, p);
    this.byRequest.set(p.tradeRequestId, p.id);
  }

  async getByRequestId(tradeRequestId: string): Promise<StoredProposal | null> {
    const id = this.byRequest.get(tradeRequestId);
    return id ? this.byId.get(id) ?? null : null;
  }

  async getById(id: string): Promise<StoredProposal | null> {
    return this.byId.get(id) ?? null;
  }

  async updateStatus(id: string, status: ProposalStatus): Promise<void> {
    const p = this.byId.get(id);
    if (p) this.byId.set(id, { ...p, status });
  }

  async listRecent(limit: number): Promise<StoredProposal[]> {
    return this.order.slice(-limit).reverse().map((id) => this.byId.get(id)!);
  }
}

interface ProposalRow {
  id: string;
  trade_request_id: string;
  signal_id: string;
  side: 'BUY' | 'SELL';
  amount_sol: string | null;
  sell_percent_bps: number | null;
  risk_decision: { proposal: TradeProposal; decision: RiskDecision };
  status: ProposalStatus;
  created_at: Date;
}

export class PostgresProposalStore implements ProposalStore {
  constructor(private readonly pool: Pool) {}

  async save(p: StoredProposal): Promise<void> {
    const sizing = sizingColumns(p.proposal);
    await this.pool.query(
      `INSERT INTO trade_proposals
         (id, trade_request_id, signal_id, token_mint, side, amount_sol, sell_percent_bps, risk_decision, status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, to_timestamp($10/1000.0))
       ON CONFLICT (trade_request_id) DO NOTHING`,
      [
        p.id,
        p.tradeRequestId,
        p.signalId,
        p.proposal.tokenMint,
        p.proposal.side,
        sizing.amountSol,
        sizing.sellPercentBps,
        JSON.stringify({ proposal: p.proposal, decision: p.decision }),
        p.status,
        p.createdAt,
      ],
    );
  }

  private rowToStored(r: ProposalRow): StoredProposal {
    return {
      id: r.id,
      tradeRequestId: r.trade_request_id,
      signalId: r.signal_id,
      proposal: proposalFromJson(r.risk_decision, r.side, r.amount_sol, r.sell_percent_bps),
      decision: r.risk_decision.decision,
      status: r.status,
      createdAt: r.created_at.getTime(),
    };
  }

  async getByRequestId(tradeRequestId: string): Promise<StoredProposal | null> {
    const res = await this.pool.query<ProposalRow>(
      'SELECT * FROM trade_proposals WHERE trade_request_id = $1',
      [tradeRequestId],
    );
    return res.rows.length ? this.rowToStored(res.rows[0]) : null;
  }

  async getById(id: string): Promise<StoredProposal | null> {
    const res = await this.pool.query<ProposalRow>(
      'SELECT * FROM trade_proposals WHERE id = $1',
      [id],
    );
    return res.rows.length ? this.rowToStored(res.rows[0]) : null;
  }

  async updateStatus(id: string, status: ProposalStatus): Promise<void> {
    await this.pool.query('UPDATE trade_proposals SET status = $1 WHERE id = $2', [status, id]);
  }

  async listRecent(limit: number): Promise<StoredProposal[]> {
    const res = await this.pool.query<ProposalRow>(
      'SELECT * FROM trade_proposals ORDER BY created_at DESC LIMIT $1',
      [limit],
    );
    return res.rows.map((r) => this.rowToStored(r));
  }
}
