# MB-00D bounded timed fictional harness — review-only

Base main: 40ccf6fdc690584303070b326f168b0dee424ad9 (merged scenario manifest).
The existing production loop still uses non-fixture paths and is not started.
The prior explicit scenario runner had no monotonic scheduling, process-exit
or scratch-DB unavailability evidence; this addition closes only those small
fixture boundaries. It is not an elapsed seven-day trial or a market/strategy
validation. Existing production paths, migrations, providers, wallets,
strategies, execution, deployment and tests are untouched.

## Finite scheduling and health semantics

New fixture-only queue consumes the exact manifest runner via an injected
callback. Scheduler time uses monotonic performance.now (unit tests use an
injected deterministic clock); synthetic scenario price ticks are obtained
only from fixed manifest receipts, never derived from wall time. Limits:
1–16 planned slots, 1–1000ms interval, at most 4 pending slots, one worker,
1–30,000ms scheduling budget. Invalid bounds and regressing or nonprogressing clocks refuse. A slightly
early monotonic timer wake re-waits with positive sleep, strict progress, the
existing scheduling deadline and at most eight wakes per slot; a persistently
early timer refuses without dispatching the early slot. Queue admission or backpressure drop is explicit; terminal or
UNKNOWN status stops new scheduling and discards pending slots. Started
work drains; scheduler deadline is a deadline for **new dispatch**, not a
claim of hard interruption of an arbitrary callback. The fixture callback
below is independently time-bounded and waits for its own child exit.

Receipts count planned, offered, started, finished, dropped by backpressure,
discarded at stop, and skipped after stop. End accounting checks planned =
started + dropped + discarded + skipped and started = finished. Queue age
measures dequeued slots only; it is not a production queue-latency metric.
Report status COMPLETE/BLOCKED/UNKNOWN/DEADLINE/SLOTS_EXHAUSTED and each
invocation's outcome, verified completed steps, next synthetic tick, elapsed
monotonic duration and queue age. UNKNOWN is not retried or represented as
success; a later explicit fixture call is necessary. A thrown worker error
is UNKNOWN; no silent fallback to another provider or runtime.

## Bounded process and scratch availability evidence

Standard integration CI only creates a freshly named local database
mb00d_fixture_scenario_timed_* and uses the previously accepted
manifest/journal fixtures. Own Node child process entrypoint accepts only
that validated loopback test URL and fixture manifest. No inherited app
configuration, provider imports, actual keys or actual transactions. Each
child runs at most one scenario step, capped at 5 seconds or remaining
scheduling deadline. Parent waits for child exit; timeout kills only that
child and returns UNKNOWN. There is no production executable or deployment.

1. Run a finite 4-slot schedule at 250ms interval, queue max 2, deadline 20s.
   Child intentionally exits with code 77 after the durable fictional reserve
   and before its settlement call. Parent observes UNKNOWN, exactly one
   attempted invocation, and persisted pending receipt.
2. Close the parent pool; deny connections to this **one disposable scratch
   database** using ALTER DATABASE ALLOW_CONNECTIONS false. A new child
   observes unavailable manifest binding, returns UNKNOWN, and no later
   invocation proceeds. Restore connections, reopen, verify exact original
   pending journal. This is real scratch-database admission denial, not a
   PostgreSQL service-wide outage or Redis-failure simulation.
3. Explicitly start a new finite fixture schedule with the same manifest.
   New child resumes the original pending step; another completes the next
   scenario step. Verify four receipts and exact cash, fee, basis, reservations
   and snapshot parity against the memory fixture. No scenario mutation or
   actual orders.
4. Sanitize and emit aggregate timing/accounting/process-exit evidence in CI
   logs. Scratch DB is restored if needed and dropped in cleanup.

Unit tests use deterministic simulated clock to establish backpressure and
stop accounting independent of runner speed; actual integration uses real
monotonic clock and reports observed counts, not fabricated timings. No
production capacity/SLO, strategy, profitability, predictive, uptime or
live-safety claim. No 16/64 worker expansion or rerun of the extended load
evidence; this is a distinct small fixture harness.

## Remaining gates

Actual timed harness here is a finite CI demonstration (seconds/minutes only).
No production process, real market-data stream or real 168-hour service soak
is authorized. Redis outage, service-wide DB/host death, multi-worker queue
persistence, kill-switch/financial gates and full fixture report durability
need separate review; the scheduler queue is intentionally ephemeral with
exact ledger/manifest recovery after a child exit. A later explicit owner
decision, frozen fixture manifest and safety readiness review are required
before any real-duration fictional soak.
