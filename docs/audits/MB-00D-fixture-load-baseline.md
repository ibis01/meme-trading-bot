# MB-00D fictional fixture load baseline

This is a review-only **offline synthetic** fixture, separate from the
production loop and any paper/real trading trial. The only connection is a
validated loopback PostgreSQL test service; ephemeral database names begin
`mb00d_fixture_load_`. No providers, accounts, keys, actual transactions,
external prices, deployment, automatic reconciliation or live path. No
production file/model/migration is changed. The dedicated workflow checks
out the exact PR head, uses read-only repo permission, and publishes a
sanitized JSON artifact without connection details.

## Profiles and methodology

- Standard integration CI and dedicated PR evidence: smoke, one and four
  concurrent workers, 8 reservation tasks per stage, one contested account
  vs 8 isolated fictional accounts. Maximum 180 commands, 30s scheduling
  budget, pool max 4, local query/lock timeouts. These are safety/resource
  bounds, not measured service promises. Actual duration includes setup and
  cleanup; in-flight work is drained before cleanup on failure.
- Optional manually selected bounded profile: 1/4 and 16 only if available
  CPU count >=4 and total machine memory >=4 GiB; 16 reservation tasks/stage,
  pool max 8, 500 commands, 90s scheduling budget. Actual available cgroup
  memory is not inferred from machine memory; the full replay/command caps
  continue to apply. 64 workers and 10,000-entry replay intentionally deferred.
- Contested account can admit exactly two of the same-symbol fictional cash
  reservations (cumulative 8 cost cap); all remaining admissions must refuse
  for that exact cap. In isolated accounts all eight/sixteen admit. Every
  winner exercises original-ID replay, cancellation, then conflicting ID.
  Exact final cash/free/reserved amount, receipt count and uniqueness must
  match. Fault injected after tentative journal write must roll back exactly.
  A pending reservation survives closing/reopening the database pool; every
  account's exact replayed receipts/snapshot must match and recovered pending
  reservation cancels exactly. This is connection/pool restart, not proof
  of process kill or service restart.
- Pure replay-only snapshots at 32/128 entries smoke, 32/128/256/1,000 manual
  bounded. The current model stores prefix snapshots and replays the entire
  journal on each append, so repeated 1k/10k appends are deliberately not
  benchmarked. Single sample per replay size; no scaling conclusion.
- Bounded dispatch stops scheduling after a failure/deadline; already started
  work is drained and scratch DB dropped. Actual unexpected errors fail the
  test, not counted as business refusals.

## Evidence

JSON records exact head when supplied by workflow, host CPU/memory/Node
metadata, actual counts by outcome, concurrency and initial backlog depth,
nearest-rank p50/p95/p99/max durations (with sample counts), queue age before
dispatch, PG connection-pool acquisition, and SELECT FOR UPDATE row-lock
round trip. The latter includes SQL execution and is **not** pure database
server lock wait. Accepted end-to-end append includes commit; overall
attempt latency includes refusals/duplicates/faults. Restart/read time,
per-size replay timings, caps, all verified invariants, and elapsed time are
reported. No thresholds invented; measurements characterize only this
small synthetic fixture/hardware. No profitability, predictive, production
capacity/uptime, seven-day elapsed soak or live safety claim. No Redis
benchmark: this isolated model has no Redis dependency; queue/cache and
service outage workload belongs to a separately reviewed offline harness.
