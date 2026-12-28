# MB-00D — immutable fictional provenance manifest v2

This is an isolated synthetic fixture gate, not an executable seven-day trial.
The original v1 fixture manifest, production providers, scheduler, wallet,
strategy and order execution are unchanged.

A v2 manifest selects 1–32 synthetic observation-backed steps and a bounded
synthetic quota limit. The caller supplies neither prior receipts nor quota
usage. The whole manifest is validated before binding or append; each admitted
observation is evaluated serially against the validated prefix. Explicit
market/receipt/evaluation times, immutable identity, exact decimal prices,
USD/SOL conversion, explicit assumptions and evidence-bound planner commands
are retained. Conflicting step/observation IDs, clock order, identity alias,
rate-limit or failed refresh and exhaustion refuse before any journal mutation.
Admission uses no transport and requires no actual provider entitlement.

The canonical document contains the normalized input, full deterministic
evidence receipts, and final synthetic quota. Its SHA-256 is recorded; re-open
re-derives the entire document and exact digest. Quota represents preflight
fixture admissions, not consumed live provider resources, and is never
incremented during journal replay. Each persisted command must be the exact
next prefix item or byte-equivalent existing command; an unexpected command,
extra field, unbound history or contradictory account cannot be admitted.
The scratch PostgreSQL fixture locks the account journal row across bind/read/
append; a manifest UPDATE/DELETE trigger refuses rewrites. This is test-only
database isolation, not a production database security boundary. No production
migration is added. The memory fixture shares the same pure guards.

One explicit bounded invocation may perform up to eight steps. Failure or
unknown append/read outcome stops, leaving exact pending reserve evidence for
an explicitly invoked identical manifest later. No automatic retries, releases,
timers or child workers are added. Tests include complete preflight refusal,
identity and quota conflicts, unchanged source, concurrent binding and duplicate
appends, after-write rollback, reconnect/replay and immutable evidence parity.

Remaining requirements: durable stop/control authority with atomic append/stop
and restart persistence, actual child-process recovery and scheduler integration,
authorized read-only price provider and proven real quota/fee assumptions,
separate bounded 168-hour paper-only acceptance. This milestone does not
authorize or execute a real trial, real trades, provider calls or deployment.
