import { config } from '../config';
import { logger } from '../utils/logger';
import { RiskEngine } from '../risk/engine';
import { ProposalOrchestrator } from '../orchestrator/orchestrator';
import { TradeExecutor } from '../execution/executor';
import { PaperExecutionProvider, StaticPriceOracle } from '../execution/paper';
import {
  PostgresRejectionStore,
  RejectionStore,
} from '../state/proposalRejections';
import { LiveExecutionProvider, parseWalletKey } from '../execution/live';
import { JupiterClient } from '../execution/jupiter';
import { SolanaRpcClient } from '../data/solanaRpc';
import { MockSecurityProvider } from '../security';
import { RugCheckProvider } from '../security/rugcheck';
import { HeliusMarketProvider } from '../data/helius';
import { IdempotencyService } from '../infra/idempotency';
import { getRedis } from '../infra/redis';
import { getPool } from '../infra/db';
import {
  RedisKillSwitch,
  ResilientKillSwitch,
  KillSwitchStore,
} from '../state/killSwitch';
import {
  ExactPnlStore,
  InMemoryPnlStore,
  PostgresPnlStore,
  PnlStore,
} from '../state/dailyPnl';
import { assertCoherentAccountingCluster } from '../state/inMemoryAccountingGate';
import { InMemoryPositionLedger } from '../state/positions/inMemoryLedger';
import { PostgresPositionLedger } from '../state/positions/postgresLedger';
import { PositionLedger } from '../state/positions/types';
import {
  InMemoryFillBookkeeper,
  PostgresFillBookkeeper,
  FillBookkeeper,
} from '../execution/fillBookkeeper';
import {
  InMemoryProposalStore,
  PostgresProposalStore,
  ProposalStore,
} from '../state/proposals';
import { inMemoryLegacyLedgerWitness } from '../state/legacyWitness';
import {
  InMemoryExecutionStore,
  PostgresExecutionStore,
  ExecutionStore,
  AccountingUnresolvedGate,
  FailedTxExpenseStore,
  InMemoryFailedTxExpenseStore,
  PostgresFailedTxExpenseStore,
  DayObligationProbe,
  DayObligationCounts,
} from '../state/executions';
import {
  InMemorySignalStore,
  PostgresSignalStore,
  SignalStore,
} from '../state/signals';
import {
  InMemoryTransactionAttemptStore,
  PostgresTransactionAttemptStore,
  TransactionAttemptStore,
} from '../state/txAttempts';
import {
  PostgresStrategyVerdictStore,
  InMemoryStrategyVerdictStore,
  StrategyVerdictStore,
} from '../state/strategyVerdicts';
import { StrategyGate } from '../risk/strategyGate';
import { resolveStrategyGateEnabled } from '../risk/gatePolicy';
import { ExecutionProvider } from '../execution/types';
import { SecurityProvider } from '../security/types';
import { EXIT_MONITOR_STRATEGY } from '../app/exitMonitor';
import { HttpLlmClient } from '../llm/client';
import { resolveDebateMode } from '../debate/mode';
import { DebateService } from '../debate/service';
import { ProductionDebateAdvisor, DebateAdvisor } from '../debate/advisor';
import {
  PostgresDebateStore,
  InMemoryDebateStore,
  DebateVerdictStore,
} from '../state/debateVerdicts';

export interface ProductionApp {
  killSwitch: KillSwitchStore;
  positions: PositionLedger;
  proposals: ProposalStore;
  executions: ExecutionStore;
  signals: SignalStore;
  pnl: PnlStore;
  verdicts: StrategyVerdictStore;
  security: SecurityProvider;
  market: HeliusMarketProvider | null;
  orchestrator: ProposalOrchestrator;
  executor: TradeExecutor;
  storeBackend: 'postgres' | 'memory';
  /** MB-00B-R7: the immutable failed-fee expense ledger (cluster member). */
  failedTxExpenses: FailedTxExpenseStore;
  /** MB-00C: the durable pre-broadcast attempt ledger (identity chain). */
  attempts: TransactionAttemptStore;
  /** Phase 2 advisory debate layer. Undefined when DEBATE_MODE=off. */
  debateAdvisor?: DebateAdvisor;
}

function selectSecurityProvider(): SecurityProvider {
  if (config.TRADING_MODE === 'live' && config.SECURITY_PROVIDER === 'mock') {
    logger.fatal(
      'CRITICAL: SECURITY_PROVIDER=mock is not allowed in TRADING_MODE=live.',
    );
    process.exit(1);
  }
  if (config.SECURITY_PROVIDER === 'mock') {
    logger.warn('SECURITY_PROVIDER=mock — only safe in paper mode.');
    return new MockSecurityProvider();
  }
  return new RugCheckProvider(config.RUGCHECK_API_URL);
}

/**
 * MB-00B-R3 (finding 7): non-transactional in-memory accounting is restricted
 * to EXPLICITLY AUTHORIZED test environments. The flag must be set in the
 * environment verbatim — it is never a default, and it can never authorize
 * TRADING_MODE=live (live mode ALWAYS requires a durable database).
 */
const IN_MEMORY_ACCOUNTING_AUTHORIZED_ENV = 'MB00B_IN_MEMORY_ACCOUNTING_AUTHORIZED';

function inMemoryAccountingAuthorized(): boolean {
  if (config.TRADING_MODE === 'live' || process.env.TRADING_MODE === 'live') {
    return false;
  }
  return process.env[IN_MEMORY_ACCOUNTING_AUTHORIZED_ENV] === 'true';
}

export function buildProductionApp(): ProductionApp {
  const redis = getRedis();
  // Audit fix M4: reads fail closed (and stay legible) during a Redis outage
  // instead of throwing opaque errors from every trade path.
  const killSwitch: KillSwitchStore = new ResilientKillSwitch(
    new RedisKillSwitch(redis as never),
    (err) =>
      logger.error(
        { event: 'KILL_SWITCH_STORE_ERROR', err },
        'Kill-switch store read failed — failing closed',
      ),
  );
  const idempotency = new IdempotencyService(redis as never);

  const security = selectSecurityProvider();

  const market = config.SOLANA_RPC_URL.includes('helius')
    ? new HeliusMarketProvider(
        extractHeliusKey(config.SOLANA_RPC_URL),
        config.SOLANA_RPC_URL,
      )
    : null;

  let storeBackend: 'postgres' | 'memory';
  let pnl: PnlStore;
  let positions: PositionLedger;
  let proposals: ProposalStore;
  let executions: ExecutionStore;
  let signals: SignalStore;
  let verdicts: StrategyVerdictStore;
  let rejectionStore: RejectionStore | undefined;

  const durableDatabaseUrl = process.env.DATABASE_URL;
  if (durableDatabaseUrl) {
    const pool = getPool();
    storeBackend = 'postgres';
    pnl = new PostgresPnlStore(pool);
    positions = new PostgresPositionLedger(pool);
    proposals = new PostgresProposalStore(pool);
    executions = new PostgresExecutionStore(pool);
    signals = new PostgresSignalStore(pool);
    verdicts = new PostgresStrategyVerdictStore(pool);
    rejectionStore = new PostgresRejectionStore(pool);
  } else if (inMemoryAccountingAuthorized()) {
    storeBackend = 'memory';
    logger.warn(
      {
        event: 'IN_MEMORY_ACCOUNTING_AUTHORIZED',
        env: IN_MEMORY_ACCOUNTING_AUTHORIZED_ENV,
        tradingMode: config.TRADING_MODE,
      },
      'DATABASE_URL not set — in-memory stores authorized for this TEST environment.',
    );
    pnl = new InMemoryPnlStore();
    const memoryPositions = new InMemoryPositionLedger();
    const memoryProposals = new InMemoryProposalStore();
    positions = memoryPositions;
    proposals = memoryProposals;
    // MB-00B-R4 (R4-06): the identity-aware legacy-ledger witness is WIRED —
    // the same full migration-023/024 predicate the durable boundary
    // verifies (positive bind + zero contradictions over the ledger's
    // LEGACY fills). Without it the store refuses every legacy
    // classification explicitly — the trusted-caller exception is gone.
    executions = new InMemoryExecutionStore(
      inMemoryLegacyLedgerWitness(memoryPositions, memoryProposals),
    );
    signals = new InMemorySignalStore();
    verdicts = new InMemoryStrategyVerdictStore();
  } else {
    throw new Error(
      `PRODUCTION_STARTUP_REFUSED_NO_DURABLE_DB(tradingMode=${config.TRADING_MODE}): ` +
        'DATABASE_URL is not set and in-memory accounting is not authorized ' +
        `(set ${IN_MEMORY_ACCOUNTING_AUTHORIZED_ENV}=true ONLY for test environments in paper mode) — ` +
        'persistent paper execution and live mode require a durable database',
    );
  }

  // MB-00C: the durable pre-broadcast attempt ledger — one store per
  // backend. Every broadcast attempt carries an immutable identity persisted
  // BEFORE the broadcast call; a live provider additionally REFUSES to
  // broadcast without it (assertEnabled), so a live execution can never
  // leave an invisible in-flight obligation behind after a crash.
  const attempts: TransactionAttemptStore =
    storeBackend === 'postgres'
      ? new PostgresTransactionAttemptStore(getPool())
      : new InMemoryTransactionAttemptStore(executions as InMemoryExecutionStore);

  // Rule 17 / audit fix H1: gate enablement semantics live in
  // src/risk/gatePolicy.ts (tested in tests/strategyGatePolicy.test.ts):
  // live → always on (fail-closed); paper/manual → off unless the operator
  // explicitly opts in via STRATEGY_GATE_ENABLED=true. A disabled gate means
  // "no strategy-level gating", NEVER "reject everything". The exit
  // monitor's strategy is always allowed regardless (exits must never wait
  // on an approvals row — failure mode C2).
  const strategyGateEnabled = resolveStrategyGateEnabled(
    config.TRADING_MODE,
    process.env.STRATEGY_GATE_ENABLED,
  );

  const strategyGate = new StrategyGate(verdicts, strategyGateEnabled, [
    EXIT_MONITOR_STRATEGY,
  ]);

  // Phase 2: advisory debate layer (docs/PHASE2_DESIGN.md §7).
  // resolveDebateMode is the single source of truth for the mode matrix:
  //   off (default) → advisor NOT constructed, zero behavioral delta.
  //   shadow        → advisor constructed (requires DATABASE_URL + LLM_* env).
  //                   Verdicts recorded + logged; outcome provably identical to off.
  //   advise        → additionally may inject DEBATE_VETO rejections.
  //                   Refuses to start in TRADING_MODE=live without DEBATE_ADVISE_LIVE=true.
  // Fatal on any required-env miss — never a silent no-op (§2.3 fail-loud).
  let debateAdvisor: DebateAdvisor | undefined;
  const debateResolution = resolveDebateMode({
    mode: config.DEBATE_MODE,
    tradingMode: config.TRADING_MODE,
    databaseUrl: config.DATABASE_URL,
    llmBaseUrl: config.LLM_BASE_URL,
    llmApiKey: config.LLM_API_KEY,
    llmModel: config.LLM_MODEL,
    adviseLive: config.DEBATE_ADVISE_LIVE,
  });
  if (debateResolution.construct && debateResolution.llm) {
    // The debate store is ALWAYS Postgres when constructed — debates never
    // run in memory-only mode (the audit trail must be persistent). The
    // InMemoryDebateStore exists only for unit tests of DebateService.
    const debateStore: DebateVerdictStore =
      storeBackend === 'postgres'
        ? new PostgresDebateStore(getPool())
        : new InMemoryDebateStore();
    const llmClient = new HttpLlmClient(
      debateResolution.llm.baseUrl,
      debateResolution.llm.apiKey,
    );
    // construct=true implies mode is 'shadow' | 'advise' (resolveDebateMode
    // never returns construct=true with mode='off'). The cast is local and
    // safe; the alternative (a discriminated union return type) would push
    // complexity into every caller for no real gain.
    const runtimeMode = debateResolution.mode as 'shadow' | 'advise';
    const debateService = new DebateService(llmClient, debateStore, {
      mode: runtimeMode,
      model: debateResolution.llm.model,
      perCallTimeoutMs: config.DEBATE_PER_CALL_TIMEOUT_MS,
      vetoConfidence: config.DEBATE_VETO_CONFIDENCE,
      windowMax: config.DEBATE_WINDOW_MAX,
      windowMs: config.DEBATE_WINDOW_MS,
      dailyMax: config.DEBATE_DAILY_MAX,
      dailyBudgetUsd: config.DEBATE_DAILY_BUDGET_USD,
      failureBreakerThreshold: config.DEBATE_FAILURE_BREAKER_THRESHOLD,
      failureBreakerOpenMs: config.DEBATE_FAILURE_BREAKER_OPEN_MS,
      claimLeaseMs: config.DEBATE_CLAIM_LEASE_MS,
      costPer1kInputUsd: config.LLM_COST_PER_1K_INPUT_USD,
      costPer1kOutputUsd: config.LLM_COST_PER_1K_OUTPUT_USD,
    });
    debateAdvisor = new ProductionDebateAdvisor(debateService, security);
    logger.info(
      { event: 'DEBATE_ADVISOR_CONSTRUCTED', mode: debateResolution.mode, model: debateResolution.llm.model },
      'Phase 2 debate advisor constructed',
    );
  } else {
    logger.info(
      { event: 'DEBATE_ADVISOR_OFF', mode: config.DEBATE_MODE },
      'Debate advisor not constructed (DEBATE_MODE=off)',
    );
  }

  const provider: ExecutionProvider =
    config.TRADING_MODE === 'live'
      ? new LiveExecutionProvider({
          jupiter: new JupiterClient(config.JUPITER_API_URL),
          rpc: new SolanaRpcClient(config.SOLANA_RPC_URL),
          wallet: parseWalletKey(config.WALLET_PRIVATE_KEY as string),
          maxQuoteAgeMs: config.MAX_QUOTE_AGE_MS,
          confirmTimeoutMs: config.LIVE_CONFIRM_TIMEOUT_MS,
          confirmPollMs: config.LIVE_CONFIRM_POLL_MS,
          // MB-00C (fail-closed): the live broadcast progression is recorded
          // durably — BROADCAST_STARTED is persisted BEFORE the send call and
          // a failed persistence refuses the send.
          attempts,
        })
      : new PaperExecutionProvider(new StaticPriceOracle({}));

  const riskEngine = new RiskEngine({
    killSwitch,
    pnl: pnl as PnlStore & ExactPnlStore,
    positions,
    // MB-00B-R1 (B-09): the executions store IS the authoritative persistent
    // unresolved-accounting gate (Postgres and in-memory both implement it).
    unresolvedGate: executions as ExecutionStore & AccountingUnresolvedGate,
    // MB-00C: the attempt ledger IS the authoritative unresolved-broadcast
    // gate — a transaction that may have landed blocks new exposure.
    attemptGate: attempts,
  });

  const orchestrator = new ProposalOrchestrator({
    riskEngine,
    security,
    idempotency,
    proposals,
    signals,
    strategyGate,
    rejectionStore, // Now properly passed
    debateAdvisor,
  });

  // MB-00B: one canonical bookkeeper per backend — the immediate confirm
  // path and the reconciliation runner share the same accounting engine.
  const bookkeeper: FillBookkeeper =
    storeBackend === 'postgres'
      ? new PostgresFillBookkeeper(getPool())
      : new InMemoryFillBookkeeper(
          positions as InMemoryPositionLedger,
          pnl as InMemoryPnlStore,
          executions,
          proposals,
        );

  // MB-00B-R2 (B-14): the immutable failed-transaction expense ledger —
  // wired per backend; the in-memory variant mirrors the day's expense
  // aggregate into the PnL store.
  const failedTxExpenses: FailedTxExpenseStore =
    storeBackend === 'postgres'
      ? new PostgresFailedTxExpenseStore(getPool())
      : new InMemoryFailedTxExpenseStore(pnl as InMemoryPnlStore);

  if (storeBackend === 'memory') {
    const memPnl = pnl as InMemoryPnlStore;
    const memExecutions = executions as InMemoryExecutionStore;
    // MB-00B-R7: the in-memory accounting cluster is verified COHERENT at
    // the composition root — ALL FIVE financial stores participate in ONE
    // accounting transaction gate. A future explicit-gate construction that
    // splits the cluster fails at STARTUP, before the first financial
    // operation (the operation boundaries refuse too — this is the
    // fail-fast layer).
    assertCoherentAccountingCluster(
      'production in-memory accounting cluster',
      [
        { label: 'positions', store: positions },
        { label: 'pnl', store: pnl },
        { label: 'executions', store: executions },
        { label: 'proposals', store: proposals },
        { label: 'failedTxExpenses', store: failedTxExpenses },
      ],
    );
    const probe: DayObligationProbe = {
      async countsForDay(accountingDate: string): Promise<DayObligationCounts> {
        const recordedSignatures = new Set(
          (await failedTxExpenses.listFailedTxExpenses(10_000)).map((e) => e.txSignature),
        );
        return memExecutions.countDayObligations(accountingDate, (sig) => recordedSignatures.has(sig));
      },
    };
    memPnl.wireObligations(probe);
  }

  const executor = new TradeExecutor({
    riskEngine,
    killSwitch,
    positions,
    proposals,
    executions,
    idempotency,
    provider,
    pnl,
    bookkeeper,
    failedTxExpenses,
    attempts,
  });

  logger.info(
    {
      tradingMode: config.TRADING_MODE,
      storeBackend,
      security: security.name,
      market: market?.name ?? 'none',
      executor: provider.name,
      strategyGateEnabled,
      debateMode: config.DEBATE_MODE,
      debateAdvisorActive: debateAdvisor !== undefined,
    },
    'Production app assembled',
  );

  return {
    killSwitch,
    positions,
    proposals,
    executions,
    signals,
    pnl,
    verdicts,
    security,
    market,
    orchestrator,
    executor,
    storeBackend,
    /** MB-00B-R7: the failed-fee expense store is part of the verified cluster. */
    failedTxExpenses,
    /** MB-00C: the durable pre-broadcast attempt ledger (identity chain). */
    attempts,
    debateAdvisor,
  };
}

function extractHeliusKey(rpcUrl: string): string {
  try {
    const u = new URL(rpcUrl);
    return u.searchParams.get('api-key') ?? '';
  } catch {
    return '';
  }
}
