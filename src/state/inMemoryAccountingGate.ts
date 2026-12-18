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
