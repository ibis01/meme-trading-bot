import { Pool } from 'pg';
import { TradeProposal, RiskDecision } from '../risk/types';
import { validateTradeSizing, SizingRejectionReason } from '../risk/sizing';
import {
  AccountingGate,
  applyAccountingGate,
  GateParticipatingStore,
  sharedInMemoryAccountingGate,
} from './inMemoryAccountingGate';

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
 * MB-00B-R5 (R5-01/R5-02): the guarded, SYNCHRONOUS proposal promotion
 * capability the in-memory convergence transaction uses. The in-memory
 * backend has no cross-store transaction; the convergence therefore applies
 * the execution mutation and the proposal promotion in ONE synchronous
 * (event-loop atomic) block, preceded by full validation and followed by
 * verification — with a pre-state snapshot restore when a fault or refusal
 * occurs between the two writes. Only bookable states promote
 * (APPROVED/SUBMITTED/UNKNOWN/CONFIRMED → EXECUTED); an already-EXECUTED
 * proposal is an idempotent no-op; every other state is an explicit refusal
 * — a promotion that did not happen is never reported as success.
 */
export type ProposalPromotionOutcome =
  | 'PROMOTED'
  | 'ALREADY_EXECUTED'
  | 'NOT_FOUND'
  | 'REFUSED_NON_BOOKABLE';

export const PROMOTABLE_PROPOSAL_STATES = ['APPROVED', 'SUBMITTED', 'UNKNOWN', 'CONFIRMED'];

export interface SynchronousProposalPromotion {
  /** The proposal's CURRENT status, read synchronously (validation input). */
  getProposalStatusSync(id: string): ProposalStatus | null;
  promoteToExecutedSync(id: string): ProposalPromotionOutcome;
  /** Rollback support: deep-capture the store state, restore it verbatim. */
  captureRollbackState(): unknown;
  restoreRollbackState(state: unknown): void;
}

/**
 * Duck-typed capability probe: the Postgres proposal store cannot offer a
 * synchronous mutation (the durable convergence promotes inside its own SQL
 * transaction and IGNORES this capability), while the in-memory store
 * implements it. Null when the store cannot offer the contract — the
 * in-memory convergence refuses (fail closed) rather than promoting outside
 * the atomic block.
 */
export function synchronousProposalPromotion(
  store: ProposalStore,
): SynchronousProposalPromotion | null {
  const candidate = store as unknown as Partial<SynchronousProposalPromotion>;
  return typeof candidate.promoteToExecutedSync === 'function' &&
    typeof candidate.getProposalStatusSync === 'function' &&
    typeof candidate.captureRollbackState === 'function' &&
    typeof candidate.restoreRollbackState === 'function'
    ? (store as unknown as SynchronousProposalPromotion)
    : null;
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

/**
 * MB-00B-R6: every ASYNC method of this store runs inside the SHARED
 * accounting transaction gate — the same boundary as the position ledger,
 * the PnL store, the execution store and the failed-fee expense store.
 */
export class InMemoryProposalStore implements ProposalStore, SynchronousProposalPromotion, GateParticipatingStore {
  private byId = new Map<string, StoredProposal>();
  private byRequest = new Map<string, string>();
  private order: string[] = [];

  /** MB-00B-R6: the gate this store participates in (set by the constructor). */
  declare readonly accountingGate: AccountingGate;

  constructor(gate: AccountingGate = sharedInMemoryAccountingGate) {
    applyAccountingGate(this, gate);
  }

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

  /**
   * MB-00B-R5 (R5-01): the guarded SYNCHRONOUS promotion — event-loop atomic
   * with the convergence's execution write. Full validation precedes the
   * single mutation; the outcome is explicit (never an assumed success).
   */
  promoteToExecutedSync(id: string): ProposalPromotionOutcome {
    const p = this.byId.get(id);
    if (!p) return 'NOT_FOUND';
    if (p.status === 'EXECUTED') return 'ALREADY_EXECUTED';
    if (!PROMOTABLE_PROPOSAL_STATES.includes(p.status)) return 'REFUSED_NON_BOOKABLE';
    this.byId.set(id, { ...p, status: 'EXECUTED' });
    return 'PROMOTED';
  }

  getProposalStatusSync(id: string): ProposalStatus | null {
    return this.byId.get(id)?.status ?? null;
  }

  /**
   * MB-00B-R5 (R5-04): deep state capture for rollback. Row objects are
   * replaced (never mutated in place) by every write path, so row-level
   * shallow copies fully capture the observable state.
   */
  captureRollbackState(): unknown {
    return {
      byId: new Map([...this.byId].map(([k, v]) => [k, { ...v }])),
      byRequest: new Map(this.byRequest),
      order: [...this.order],
    };
  }

  restoreRollbackState(state: unknown): void {
    const s = state as {
      byId: Map<string, StoredProposal>;
      byRequest: Map<string, string>;
      order: string[];
    };
    this.byId = new Map([...s.byId].map(([k, v]) => [k, { ...v }]));
    this.byRequest = new Map(s.byRequest);
    this.order = [...s.order];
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
