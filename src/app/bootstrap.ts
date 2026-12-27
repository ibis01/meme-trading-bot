import { RiskEngine } from '../risk/engine';
import { ProposalOrchestrator } from '../orchestrator/orchestrator';
import { TradeExecutor } from '../execution/executor';
import { PaperExecutionProvider, StaticPriceOracle } from '../execution/paper';
import { InMemoryFillBookkeeper } from '../execution/fillBookkeeper';
import { MockSecurityProvider } from '../security';
import { IdempotencyService, RedisLike } from '../infra/idempotency';
import { InMemoryKillSwitch } from '../state/killSwitch';
import { assertCoherentAccountingCluster } from '../state/inMemoryAccountingGate';
import { InMemoryPnlStore } from '../state/dailyPnl';
import { InMemoryPositionLedger } from '../state/positions/inMemoryLedger';
import { InMemoryProposalStore } from '../state/proposals';
import { InMemoryExecutionStore } from '../state/executions';
import { inMemoryLegacyLedgerWitness } from '../state/legacyWitness';
import { InMemorySignalStore } from '../state/signals';
import { InMemoryTransactionAttemptStore } from '../state/txAttempts';

/** In-memory Redis for local paper runs. Real runs use ioredis. */
class LocalRedis implements RedisLike {
  private store = new Map<string, { v: string; exp: number }>();
  async set(key: string, value: string, _m: 'PX', ttl: number, _f: 'NX') {
    const now = Date.now();
    const cur = this.store.get(key);
    if (cur && cur.exp > now) return null;
    this.store.set(key, { v: value, exp: now + ttl });
    return 'OK' as const;
  }
  async del(key: string) { return this.store.delete(key) ? 1 : 0; }
  async exists(key: string) {
    // MB-00C-R1 (C-05 item 4): the non-mutating active-execution probe.
    const cur = this.store.get(key);
    return cur && cur.exp > Date.now() ? 1 : 0;
  }
}

/**
 * Composition root for PAPER mode only.
 * Everything is in-memory. No Postgres, no Redis, no Solana RPC.
 * Task 012+ will provide a production bootstrap that swaps these for real stores.
 */
export function buildPaperApp(prices: Record<string, number> = {}) {
  const killSwitch = new InMemoryKillSwitch();
  const pnl = new InMemoryPnlStore();
  const positions = new InMemoryPositionLedger();
  const proposals = new InMemoryProposalStore();
  const executions = new InMemoryExecutionStore(
    inMemoryLegacyLedgerWitness(positions, proposals),
  );
  const signals = new InMemorySignalStore();
  // MB-00C: the durable pre-broadcast attempt ledger — every paper execution
  // carries an immutable attempt identity (prepared → bound) so the paper
  // path exercises the SAME lifecycle contract as live.
  const attempts = new InMemoryTransactionAttemptStore(executions);
  const idempotency = new IdempotencyService(new LocalRedis());
  const security = new MockSecurityProvider();
  const oracle = new StaticPriceOracle(prices);
  const provider = new PaperExecutionProvider(oracle);

  const riskEngine = new RiskEngine({ killSwitch, pnl, positions, unresolvedGate: executions, attemptGate: attempts });
  const orchestrator = new ProposalOrchestrator({
    riskEngine, security, idempotency, proposals, signals,
  });
  // MB-00B: the confirm path books through the canonical bookkeeper.
  const bookkeeper = new InMemoryFillBookkeeper(
    positions,
    pnl,
    executions,
    proposals,
  );
  // MB-00B-R7: the paper cluster is verified COHERENT at the composition
  // root — every financial store constructed here participates in ONE
  // accounting transaction gate. A future explicit-gate construction that
  // splits the cluster fails at STARTUP, before the first financial
  // operation (the operation boundaries refuse too — this is the
  // fail-fast layer). No failed-fee expense store exists in paper mode:
  // simulation failures carry no on-chain fee obligation
  // (PAPER_TX_SIGNATURE_PREFIX is excluded from completeness).
  assertCoherentAccountingCluster('paper in-memory accounting cluster', [
    { label: 'positions', store: positions },
    { label: 'pnl', store: pnl },
    { label: 'executions', store: executions },
    { label: 'proposals', store: proposals },
  ]);
  const executor = new TradeExecutor({
    riskEngine, killSwitch, positions, proposals, executions, idempotency, provider, pnl,
    bookkeeper,
    attempts,
  });

  return {
    killSwitch, pnl, positions, proposals, executions, signals,
    security, orchestrator, executor,
    /** MB-00C: the pre-broadcast attempt ledger (identity chain). */
    attempts,
  };
}
