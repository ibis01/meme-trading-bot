# MB-00D — durable one-way fictional stop control

Scope: v2 immutable provenance fixture only. Production runner, strategy,
wallet, providers, v1 fixtures and scheduler remain unchanged. No external
requests, real market data, trading, deployment or 168-hour trial.

## Contract

A new manifest and its control row are inserted together within the same
scratch PostgreSQL journal lock transaction. State starts NOT_STARTED, and
neither bind, read, initialize nor runner invocation can activate it. Explicit
fixture-only start with exact manifest digest and empty journal is a one-time
NOT_STARTED → ACTIVE transition. Stop from NOT_STARTED or ACTIVE is terminal.
Repeated stop returns the identical STOPPED record. Restart/rebind cannot start
again. An absent, malformed, contradictory or unavailable control never
defaults active; a preexisting historical manifest without a control is not
silently upgraded. Its verified history is still readable.

The same journal account row lock is used for start, stop, manifest binding,
control read and each append. Once stop commits, a queued append must refuse,
including a duplicate command or pending settlement. An append that committed
before stop is historical evidence, not retroactively canceled. Existing
pending reservations remain pending with their exact receipts; no implicit
release or compensating mutation occurs. The runner returns BLOCKED with the
known journal prefix when stopped/not started; uncertainty yields UNKNOWN
and no retry. An already completed step can only be recorded once.

The scratch control table is created in tests only, references the bound
manifest, checks allowed state values, and rejects direct UPDATE of identity
or illegal transition and DELETE. The table/trigger are not a production
security boundary or migration. An authorized scratch DB operator can still
cause outage or corrupt state; the adapter verifies manifest digest and
refuses subsequent writes rather than fabricate control. The memory store
shares the same transition guards.

Acceptance includes real PostgreSQL row-lock wait barriers in both orderings
(stop first and append first), rollback after stop write, restart with no
reactivation, missing preexisting control, wrong digest, immutable terminal
state, exact historical reads and synthetic runner parity. Prior v2 tests
explicitly activate their isolated fixture once, preserving original
preflight, concurrency, rollback, duplicate and restart assertions.

Remaining blockers: actual child/scheduler integration and recovery,
production-grade durable controls and authorized honest source/quota evidence,
plus separately approved bounded paper-only acceptance. No real trial claim.
