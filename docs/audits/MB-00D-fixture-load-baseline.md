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
  bounds, not measured service promises. The reported elapsed duration
  includes setup and measured work but stops before final scratch database
  cleanup; it is not total workflow wall time. In-flight work is drained
  before cleanup on failure.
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

## Verified initial smoke measurement

Exact harness head `7f3bd5ec710c2b5d5e03951b1b0e58d6f15192d7`;
[dedicated CI run 52150453403](https://github.com/ibis01/meme-trading-bot/actions/runs/52150453403)
and [JSON evidence artifact 17993035101](https://github.com/ibis01/meme-trading-bot/actions/runs/52150453403/artifacts/17993035101).
Archive SHA-256: `151933b3bc83deb1d1f68e5e16b49421c8a652a6eec507c266572a36a4ee7f4e`.

GitHub-hosted Linux x64, Intel Xeon 6975P-C, 4 available logical CPUs,
16,463,368,192 bytes reported host memory, Node 20.20.2. The smoke exercised
95 fictional commands: 42 accepted commits, 20 duplicate replays, 32
expected refusals, one deliberate after-write rollback, zero unexpected
errors. All 19 account snapshots reloaded exactly after pool reopening,
including the pending reservation. Journal pre-append maximum: 4 entries.

| Measured milliseconds | Samples | p50 | p95 | p99 |
| --- | ---: | ---: | ---: | ---: |
| Accepted commit | 42 | 1.456 | 4.393 | 4.709 |
| All append attempts | 95 | 1.255 | 4.478 | 10.170 |
| Pre-dispatch queue age | 95 | 1.412 | 8.824 | 12.014 |
| Pool checkout | 95 | 0.022 | 0.094 | 7.423 |
| Row-lock SQL round trip | 95 | 0.313 | 1.375 | 3.490 |

Pool reopening and reading the 19 snapshots took 11.438 ms. Pure replay
samples at 32 and 128 entries took 0.253 ms and 2.938 ms respectively.
Elapsed measured scenario (including setup, **excluding final cleanup**):
189.161 ms. This is a single small smoke sample, not a latency or throughput
guarantee. The 16/64-worker and 1,000/10,000-entry profiles were not executed.
Ordinary CI on that harness head passed 1,049 unit and 359 integration tests.
No production capacity, trading, profitability, external provider use, or
seven-day elapsed-soak claim follows from these measurements.
