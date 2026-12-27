import { randomUUID } from 'crypto';
import { ProposalOrchestrator } from '../orchestrator/orchestrator';
import { TradeExecutor } from '../execution/executor';
import { Signal } from '../strategy/types';
import { logger as _logger } from '../utils/logger';

import { PositionLedger } from '../state/positions/types';

export interface TradeHandlerDeps {
  orchestrator: ProposalOrchestrator;
  executor: TradeExecutor;
  positions: PositionLedger;
}

export interface TradeRequest {
  userId: number;
  kind: 'BUY' | 'SELL';
  tokenMint: string;
  amountSol?: number;
  /** SELL only: fraction of the position to close, in bps (10000 = full). */
  sellPercentBps?: number;
}

export interface TradeRequestResult {
  ok: boolean;
  message: string;
}

/**
 * Rule 5: user-originated trades follow the exact same pipeline as
 * strategy-originated trades. The Telegram handler is a Signal producer,
 * not an executor. It cannot bypass the Risk Engine.
 *
 * Rule 28: no AI involvement. No shortcuts.
 */
export class TelegramTradeHandler {
  constructor(private readonly deps: TradeHandlerDeps) {}

  async handle(request: TradeRequest): Promise<TradeRequestResult> {
    // Rule 35: reject obviously invalid input before producing a Signal.
    if (!isLikelyPubkey(request.tokenMint)) {
      return { ok: false, message: 'Invalid token mint.' };
    }

    // MB-00A (audit C4): side-discriminated sizing. Exactly one sizing
    // dimension per side; zero SOL is never a sizing instruction; malformed
    // or contradictory requests are rejected before any pipeline work.
    let amountSol: number | undefined;
    let sellPercentBps: number | undefined;
    if (request.kind === 'BUY') {
      if (request.sellPercentBps !== undefined) {
        return { ok: false, message: 'BUY must not carry a sell percentage.' };
      }
      const amount = request.amountSol ?? 0.05;
      if (!Number.isFinite(amount) || amount <= 0) {
        return { ok: false, message: 'Amount must be positive.' };
      }
      amountSol = amount;
    } else {
      if (request.amountSol !== undefined) {
        return {
          ok: false,
          message: 'SELL is sized by sell percentage, not by a SOL amount.',
        };
      }
      if (request.sellPercentBps !== undefined) {
        const bps = request.sellPercentBps;
        if (!Number.isInteger(bps) || bps < 1 || bps > 10_000) {
          return {
            ok: false,
            message: 'sellPercentBps must be an integer between 1 and 10000.',
          };
        }
        sellPercentBps = bps;
      } else {
        // Explicit boundary default: a manual SELL without a fraction closes
        // the FULL position (10000 bps). The sizing contract itself still
        // requires the value — it is set here, visibly, never inferred later.
        sellPercentBps = 10_000;
      }
    }

    const signal = this.buildSignal(request, amountSol, sellPercentBps);
    const orchResult = await this.deps.orchestrator.process(signal);

    if (orchResult.kind === 'REJECTED') {
      return {
        ok: false,
        message: `Risk Engine rejected: ${orchResult.stored.decision.reason ?? 'UNKNOWN'}`,
      };
    }
    if (orchResult.kind === 'DUPLICATE') {
      return { ok: false, message: 'This request was already processed.' };
    }
    if (orchResult.kind === 'ERROR') {
      return { ok: false, message: `Pipeline error: ${orchResult.reason}` };
    }

    const execResult = await this.deps.executor.execute(orchResult.stored);

    // Exhaustive switch — TypeScript proves every ExecuteResult variant is
    // handled; adding a new variant becomes a compile error, not a silent
    // fall-through to "unknown executor state".
    switch (execResult.kind) {
      case 'CONFIRMED':
        return {
          ok: true,
          message: `✅ Executed (paper). Signature: ${execResult.execution.txSignature?.slice(0, 12) ?? 'n/a'}…`,
        };
      case 'DUPLICATE':
        return { ok: false, message: 'Already executed.' };
      case 'REJECTED':
        return {
          ok: false,
          message: `Execution blocked: ${execResult.reason}`,
        };
      case 'FAILED':
        return { ok: false, message: `Execution failed: ${execResult.reason}` };
      case 'SUBMITTED':
        return { ok: true, message: '📤 Submitted — awaiting confirmation.' };
      case 'UNKNOWN_ATTEMPT':
      case 'UNKNOWN':
        return {
          ok: false,
          message: '⚠️ Execution UNKNOWN — manual reconciliation required.',
        };
      default: {
        // If this line fails to compile, ExecuteResult gained a variant
        // that handle() does not yet know about. Add a case above; do not
        // silence the error.
        const _exhaustive: never = execResult;
        return {
          ok: false,
          message: `Execution failed: unknown executor state (${String(_exhaustive)}).`,
        };
      }
    }
  }

  /**
   * Iterates all open positions and routes each through the SELL pipeline.
   * Rule 5: same pipeline, same gates, same executor as a manual /sell.
   * Rule 23: a failure on one position does not abort the others.
   */
  async closeAll(userId: number): Promise<TradeRequestResult> {
    const positions = await this.deps.positions.list();
    if (positions.length === 0) {
      return { ok: true, message: 'No open positions to close.' };
    }

    const results: string[] = [];
    let closed = 0;
    let failed = 0;

    for (const position of positions) {
      try {
        const r = await this.handle({
          userId,
          kind: 'SELL',
          tokenMint: position.tokenMint,
        });
        if (r.ok) {
          closed += 1;
          results.push(`✓ ${position.tokenMint.slice(0, 8)}…`);
        } else {
          failed += 1;
          results.push(`✗ ${position.tokenMint.slice(0, 8)}… — ${r.message}`);
        }
      } catch (err) {
        failed += 1;
        results.push(`✗ ${position.tokenMint.slice(0, 8)}… — unexpected error`);
        _logger.error(
          { event: 'CLOSEALL_ITEM_FAILED', tokenMint: position.tokenMint, err },
          'close-all item failed',
        );
      }
    }

    return {
      ok: failed === 0,
      message: `Close-all: ${closed} closed, ${failed} failed.\n${results.join('\n')}`,
    };
  }

  /**
   * Builds the Signal for a manual trade.
   *
   * Audit fix M8: no fabricated market snapshot. The previously-zeroed
   * snapshot (priceUsd: 0, liquidityUsd: 0, ...) was persisted as evidence
   * and would poison any downstream analytics. Manual trades carry no
   * snapshot; token-quality gating happens in the orchestrator via the
   * security provider (real RugCheck data), which is the authoritative path.
   */
  private buildSignal(
    request: TradeRequest,
    amountSol: number | undefined,
    sellPercentBps: number | undefined,
  ): Signal {
    return {
      id: randomUUID(),
      tokenMint: request.tokenMint,
      strategy: 'TELEGRAM_MANUAL',
      strategyVersion: '1.0.0',
      createdAt: Date.now(),
      side: request.kind,
      score: 0,
      // MB-00A: amountSol is BUY sizing only; SELL carries sellPercentBps.
      // No fabricated zero — absence is the honest representation (Rule 30).
      proposedAmountSol: amountSol,
      proposedSlippageBps: 150,
      proposedPriceImpactBps: 200,
      sellPercentBps,
      evidence: {
        indicators: {},
        entryReason: `telegram /${request.kind.toLowerCase()} by user ${request.userId} (manual — no market snapshot)`,
      },
    };
  }
}

function isLikelyPubkey(s: string): boolean {
  return s.length >= 32 && s.length <= 44 && /^[1-9A-HJ-NP-Za-km-z]+$/.test(s);
}
