# MB-00D isolated scenario manifest and bounded fixture runner

Exact base: main 701b9b74d50a57fc53baf4a0b2e1ab1a5ea9e758 includes the
fictional step adapter. This review-only slice binds explicit synthetic
input provenance to the exact fictional ledger. It does **not** touch the
live-capable runLoop, paper production bootstrap, strategy, provider, wallet,
database migrations, deployment or existing tests. No external calls, actual
accounts/transactions, network market data, scheduler, VPS or trial launch.

## Engineering contract

- Manifest v1: fictional scenario ID, source label, account's exact initial
  cash/caps and ordered step list. Max 32 steps, 128 KiB canonical bytes;
  strictly increasing nonnegative synthetic ticks, unique step IDs. Entire
  manifest (including later price/fee/slippage inputs) validated before binding
  or mutation. Canonical JSON includes actual normalized quote/cost fields;
  SHA-256 data digest identifies it. Not a real market-data proof or signature.
- New in-memory fixture store binds exactly one canonical manifest per fresh
  account. Test-only PG adapter persists canonical manifest and digest in
  scratch table keyed by account; guard namespace mb00d_fixture_scenario_*,
  loopback service only. Bind locks the existing journal row, refuses different
  manifest or an already nonempty unbound journal; no retroactive attribution.
  Scratch-only database trigger refuses manifest UPDATE and DELETE.
- Runner derives progress from exact ordered receipt prefix, verifies both
  command identity/sequence and all snapshots via canonical replay. A stale,
  extra, reordered or corrupt receipt refuses; missing state is UNKNOWN,
  not zero progress. A terminal partial reserve is the sole tolerated incomplete
  prefix, carrying exact next step identity.
- Max eight attempted steps per **explicit call**, no time loop. Result
  COMPLETE, PAUSED_BOUND, BLOCKED or UNKNOWN; consumed synthetic tick/next
  step is derived from persisted receipts, never mutable cursor or wall clock.
  Null completedSteps and pendingStepId on unavailable state mean unknown,
  not no outstanding work. An explicit ledger cap refusal blocks
  without skipping steps. An interrupted or ambiguous write stops with UNKNOWN;
  optional exact read reports only proven prefix without promoting the call to
  success. No automatic retry/release. Explicit subsequent identical-manifest
  call may resume pending work. Completion requires an exact re-read.
- Fixture store is not a production authorization boundary. Only adapter
  callers are reviewed; direct store writes are test-only and unknown prefix
  rejection is tested. No production persistence schema or real accounts.
  Concurrent workers, full process crash, DB-service/cache outage and scheduler
  semantics remain separate future harness gates; this bounded runner makes
  no availability or throughput promise.

## Acceptance scope

Memory tests: deterministic sequence and budget pause, changed manifest
refusal, future invalid step before bind, duplicate/clock/size caps, interruption
before/after fixture commit, exact replay, missing read, unrelated receipt,
ledger cap stop and hash binding. Real scratch PostgreSQL CI: manifest bytes
persist, injected settlement transaction rollback, pending reserve after pool
reopen, changed later step refused, same manifest resumes, second reopen
completes exact four receipts which match the memory oracle. Existing journal
without manifest is refused. Pool reopen is not full service crash proof.

## Next separate authorization

A timed offline harness still needs a preregistered scenario stream and
fixture checksums, bounded scheduler/queue with measured skipped work,
health/startup/stop conditions, no external transport, exact durable report,
isolated cache/DB outage and process death tests, risk/clock/cost coverage
review. Only after those explicit gates could an actual elapsed 168-hour
fictional soak be considered; simulated step ticks here are not elapsed
hours, and no throughput/market/predictive/profitability/live safety claim
is authorized.
