import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * MB-00B-R6 — THE IN-MEMORY ACCOUNTING TRANSACTION GATE.
 *
 * The R5 rollback implementation (captureRollbackState → mutate → restore on
 * failure) is only SOUND when nothing else can mutate the participating
 * stores between the snapshot capture and the restore. The R4-06 booking
 * chain serializes only ONE bookkeeper's OWN bookings; an unrelated writer
 * (the executor's status writes, an independent proposal transition, the
 * failed-fee expense mirror, a second bookkeeper instance, a reconciliation
 * convergence) that commits inside that window was ERASED by the whole-store
 * restore (R6-01, reproduced deterministically by
 * tests/financial/mb00bR6Isolation.test.ts).
 *
 * The correction is a SHARED transaction boundary across the participating
 * stores: every financial store method (read or write) and every accounting
 * envelope (booking, convergence) runs inside ONE gate. A transaction holds
 * the gate from its first validation/snapshot to its commit (or restore) —
 * unrelated writers QUEUE behind it, so a rollback can never erase an
 * independently committed operation and readers can never observe a
 * partially applied transaction. This is the in-memory analogue of the
 * PostgreSQL backend's single authoritative transaction with row locks
 * (contract parity, MB-00B-R5 §12-R5).
 *
 * Reentrancy: the gate uses AsyncLocalStorage to recognize calls made
 * INSIDE the current transaction (the booking envelope's own store calls,
 * the convergence's synchronous promotion, the day-completeness probe's
 * internal reads) and runs them inline — a nested store call never
 * deadlocks against the transaction that is already holding the gate.
 * Everything executed within a transaction's async context is part of that
 * transaction (its writes roll back with it).
 *
 * The default cluster gate is the module-level `sharedInMemoryAccountingGate`
 * used by every in-memory store constructed WITHOUT an explicit gate, so
 * independently constructed stores still share one coherent boundary. A
 * store can be constructed with an explicit gate to form an isolated
 * cluster; the bookkeeper and the convergence REFUSE (fail closed) a store
 * set whose gates do not all agree.
 *
 * ─── THE GATE-COHERENCE INVARIANT (MB-00B-R7) ────────────────────────────
 *
 * The isolation guarantee of every cross-store in-memory accounting
 * operation depends on ALL of its participating stores sharing ONE gate
 * instance. A store constructed with a custom gate silently leaves the
 * shared domain; mixing domains breaks the transaction boundary. Therefore
 * EVERY such operation verifies the gate identity of every participating
 * store BEFORE it snapshots or mutates state, and refuses fail closed with
 * a typed `BOOKING_GATE_MISCONFIGURED` error when a participant lacks a
 * gate or participates in a different gate:
 *
 *   • the booking envelope (`InMemoryFillBookkeeper.requireSharedGate`) —
 *     the four stores it snapshots and mutates (positions, PnL, executions,
 *     proposals);
 *   • the convergence envelope (`InMemoryExecutionStore.convergeReconcili-
 *     ation`) — the execution store itself and the synchronous promotion
 *     target, which must share the SAME gate (a target without a gate is
 *     refused too — fail closed, never a duck-typed crash);
 *   • the failed-fee record+mirror (`InMemoryFailedTxExpenseStore.record-
 *     FailedTxExpense`) — the expense ledger and the PnL mirror target are
 *     ONE cross-store transaction: a foreign-gate target is refused BEFORE
 *     the immutable ledger write (the ledger is never recorded without its
 *     day mirror's isolation domain);
 *   • the day-completeness probe wiring (`InMemoryPnlStore.wireObligations`)
 *     — a gate-participating probe store on a foreign gate is refused (the
 *     synchronous obligation read runs inside the PnL store's gated day
 *     checks and must observe only committed boundaries);
 *   • the composition roots (`buildPaperApp`, `buildProductionApp`) —
 *     `assertCoherentAccountingCluster` verifies the WHOLE constructed
 *     cluster at startup, so a misconfigured construction fails before the
 *     first financial operation, not only at the first refused operation.
 *
 * The verification is deliberately NOT limited to the default constructor
 * behavior: custom and misconfigured construction is made SAFE by the
 * operation-boundary refusals above (they never rely on how the stores
 * happened to be wired).
 */
export interface AccountingGate {
  /** Diagnostic name (logs / typed refusals). */
  readonly name: string;
  /** true when the CURRENT async context is inside this gate's transaction. */
  isInsideTransaction(): boolean;
  /**
   * Run inside a transaction: reentrant (inline) when the current context
   * already holds the gate; otherwise acquires it.
   */
  runInTransaction<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * Run as a TRANSACTION BOUNDARY (an accounting envelope: the booking, the
   * convergence). Nested calls inside an existing transaction run inline —
   * the outermost envelope is the transaction.
   */
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
}

interface TransactionToken {
  readonly token: symbol;
}

class Gate implements AccountingGate {
  private readonly als = new AsyncLocalStorage<TransactionToken>();
  /** The serialization chain: every acquired transaction appends to it. */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(readonly name: string) {}

  isInsideTransaction(): boolean {
    return this.als.getStore() !== undefined;
  }

  runInTransaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.als.getStore() !== undefined) return fn();
    return this.acquire(fn);
  }

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    // A nested boundary is part of the transaction that is already holding
    // the gate (the outermost envelope is the transaction).
    if (this.als.getStore() !== undefined) return fn();
    return this.acquire(fn);
  }

  private acquire<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(() =>
      this.als.run({ token: Symbol(this.name) }, fn),
    );
    // Keep the chain alive regardless of the transaction's outcome — a
    // failed transaction never poisons the gate (R4-06 parity).
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    // Detach the transaction's async context from the promise the CALLER
    // awaits: the caller's continuation must not inherit the gate context
    // once the boundary has closed (otherwise an unrelated follow-up store
    // call could bypass the queue it must wait behind).
    return result.then(
      (value) => value,
      (err) => {
        throw err;
      },
    );
  }
}

export function createAccountingGate(name: string): AccountingGate {
  return new Gate(name);
}

/**
 * The default in-memory accounting cluster gate. Every in-memory financial
 * store (positions, PnL, executions, proposals, failed-fee expenses)
 * constructed without an explicit gate participates in THIS gate — one
 * coherent transaction boundary for the whole in-memory backend, matching
 * the production composition roots (bootstrap.ts / productionBootstrap.ts)
 * where all stores are constructed independently and must still serialize.
 */
export const sharedInMemoryAccountingGate: AccountingGate = createAccountingGate(
  'shared-in-memory-accounting',
);

/**
 * Capability probe: the gate a store participates in, or null when the
 * object is not a gate-participating store (a capability-less mock — the
 * bookkeeper refuses it, fail closed, exactly like the R5 rollback
 * capability refusal).
 */
export function accountingGateOf(store: unknown): AccountingGate | null {
  const candidate = store as { accountingGate?: AccountingGate } | null;
  return candidate &&
    typeof candidate === 'object' &&
    candidate.accountingGate &&
    typeof candidate.accountingGate.runExclusive === 'function'
    ? candidate.accountingGate
    : null;
}

/**
 * Synchronous methods must NOT be wrapped (they must keep their synchronous
 * contract). Every name in this list is only ever invoked from within an
 * already-gated context in production code paths:
 *   • captureRollbackState/restoreRollbackState — the booking envelope and
 *     the convergence (both gated) capture/restore inside their transaction.
 *   • the in-memory proposal store's synchronous promotion pair — invoked
 *     only by convergeReconciliation (a gated method).
 *   • the internal helpers (clone / buildCanonicalMergedRow /
 *     applyDisplayDerivation / assertNoDuplicateRequest / recordExactFill /
 *     findFillByTradeRequestId / wireObligations) — invoked by gated methods
 *     of the same store or by in-context callers (the witness, the booking).
 */
const SYNC_METHOD_SKIP = new Set<string>([
  'captureRollbackState',
  'restoreRollbackState',
  'promoteToExecutedSync',
  'getProposalStatusSync',
  'buildCanonicalMergedRow',
  'clone',
  'applyDisplayDerivation',
  'assertNoDuplicateRequest',
  'recordExactFill',
  'findFillByTradeRequestId',
  'wireObligations',
  'countDayObligations',
]);

export interface GateParticipatingStore {
  readonly accountingGate: AccountingGate;
}

/**
 * The typed configuration error for an incoherent accounting cluster
 * (MB-00B-R7). Refused BEFORE any snapshot or financial mutation — the
 * operation never runs under partial protection.
 */
export const BOOKING_GATE_MISCONFIGURED = 'BOOKING_GATE_MISCONFIGURED';

/** One participant of a cross-store accounting operation, with a diagnostic label. */
export interface GateCoherenceParticipant {
  readonly label: string;
  readonly store: unknown;
}

export type GateCoherenceReport =
  | { coherent: true; gate: AccountingGate }
  | {
      coherent: false;
      kind: 'PARTICIPANT_WITHOUT_GATE' | 'MIXED_GATES';
      detail: string;
    };

/**
 * THE canonical gate-coherence resolver (MB-00B-R7): one traversal, one
 * semantics, used by every operation boundary so the refusal semantics can
 * never diverge. Resolves the ONE common gate of all participants, or
 * reports exactly why the participant set is incoherent (a participant
 * without a gate, or two participants in different gates).
 */
export function gateCoherence(
  participants: readonly GateCoherenceParticipant[],
): GateCoherenceReport {
  const gates = participants.map((p) => ({
    label: p.label,
    gate: accountingGateOf(p.store),
  }));
  const missing = gates.filter((g) => g.gate === null).map((g) => g.label);
  if (missing.length > 0) {
    return {
      coherent: false,
      kind: 'PARTICIPANT_WITHOUT_GATE',
      detail: `participant(s) without an accounting gate: ${missing.join(', ')}`,
    };
  }
  const first = gates[0]!.gate!;
  const mixed = gates.filter((g) => g.gate !== first);
  if (mixed.length > 0) {
    return {
      coherent: false,
      kind: 'MIXED_GATES',
      detail: `the participating stores must share ONE accounting gate (got ${gates
        .map((g) => `${g.label}=${g.gate!.name}`)
        .join(', ')})`,
    };
  }
  return { coherent: true, gate: first };
}

/**
 * The canonical typed refusal message for an incoherent participant set.
 * One formatter, used by every boundary — the refusal semantics stay
 * identical everywhere.
 */
export function gateCoherenceRefusal(
  scope: string,
  report: Extract<GateCoherenceReport, { coherent: false }>,
): string {
  return `${BOOKING_GATE_MISCONFIGURED} — ${scope}: ${report.detail} (MB-00B-R7 gate coherence; refusing to mutate financial state under partial protection)`;
}

/**
 * THE composition-root cluster assertion (MB-00B-R7): verifies that every
 * financial store of a constructed in-memory cluster participates in ONE
 * gate. Throws the typed `BOOKING_GATE_MISCONFIGURED` error at startup —
 * a misconfigured construction fails before the FIRST financial operation.
 * Returns the common gate on success.
 */
export function assertCoherentAccountingCluster(
  scope: string,
  participants: readonly GateCoherenceParticipant[],
): AccountingGate {
  const report = gateCoherence(participants);
  if (!report.coherent) {
    throw new Error(gateCoherenceRefusal(scope, report));
  }
  return report.gate;
}

/**
 * Wrap every ASYNC method of the store's prototype with the gate (instance
 * own-properties; the prototype functions stay untouched so several
 * instances can participate in different gates). Idempotent per instance.
 */
export function applyAccountingGate(
  instance: object,
  gate: AccountingGate,
): void {
  const proto = Object.getPrototypeOf(instance) as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key === 'constructor' || SYNC_METHOD_SKIP.has(key)) continue;
    const desc = Object.getOwnPropertyDescriptor(proto, key);
    const value = desc?.value;
    if (typeof value !== 'function') continue;
    // ONLY async methods are gated: they are the awaitable suspension
    // points between which an unrelated writer could interleave. A
    // synchronous method is event-loop atomic by construction and keeps its
    // synchronous contract (the name-based skip list documents the ones
    // production always calls from an already-gated context).
    if (value.constructor?.name !== 'AsyncFunction') continue;
    if (Object.prototype.hasOwnProperty.call(instance, key)) continue;
    const gated = function (this: unknown, ...args: unknown[]): unknown {
      // Run the original through the gate; synchronous exceptions (fail-
      // closed validation before any await) must keep propagating verbatim.
      return gate.runInTransaction(() =>
        value.apply(this, args),
      ) as unknown;
    };
    Object.defineProperty(instance, key, {
      ...desc,
      value: gated,
    });
  }
  Object.defineProperty(instance, 'accountingGate', {
    value: gate,
    writable: false,
    enumerable: false,
    configurable: false,
  });
}
