# MB-00D — fictional-account model (offline acceptance scope)

Base: main `b2b16da607916f6da99310a8a73f9ef6c8446b65`; MB-00A/B/C
merged. The MB-00B audit (§B-09-R, lines 499–500) defers atomic capital
reservation. This PR is a deliberately separate **fictional model only**.
No existing production source, config, migration, execution, wallet, provider,
strategy, or deployment path is changed. No calls to data providers, no
actual orders, no signing or broadcast, no actual accounts, no VPS operation,
and no seven-day run. Synthetic amount units are integers; any economic
interpretation is illustrative only.

## Contract

`src/simulation/fictionalLedger.ts`: account ID, command ID, reservation ID
and symbol must be fictional namespace IDs (`fixture-…`). The account has
immutable initial cash, maximum cumulative position cost and maximum number
of active symbols (open holdings **plus** pending acquisition reservations).
Journal is the single source of truth, replayed deterministically. No clock,
floating-point financial amount, network, market price, API, wallet or signing
dependency. Each acquisition reserves fictional cash (including possible cost);
each disposal reserves existing fictional units. Reservations may be settled
once using explicit fixture quantities and fees, or canceled. A settlement
closes its reservation, releasing unused reserve; further partial steps use
new reservation IDs. Missing/contradictory evidence refuses, never derives a
price or invents an amount. Fixtures specify gross cash and units; no pricing
or strategy is provided.

- Exact canonical unsigned decimal integer inputs, 36-digit bound. No negative,
  decimal, unsafe numeric or exponent amount. Signed result validated separately.
- Cash >= 0; reserve <= actual cash; free cash = cash − pending reserve.
  Aggregate unit reservations <= held units. Cumulative basis plus pending cash
  per symbol <= cap; unique active symbols <= count cap. Acquisitions include
  fictional fees in basis, disposals subtract fictional fees from proceeds.
- Cash + remaining basis = initial cash + realized net result. Cost allocation
  floors the sold proportional basis; residue stays in remaining basis and
  a full disposal removes all basis. Fee totals are recorded independently
  for reporting, **not deducted a second time**. No market marking or forecast.
- Original event ID replay returns its original receipt and sequence; different
  payload with same ID refuses. Reservation ID is also single-use; duplicate
  terminal transition refuses. Refused commands leave stored journal unchanged.
- Memory adapter executes synchronous validate→append atomically in one JS
  isolate. Test-only PostgreSQL adapter locks a single account journal row,
  validates and writes in one transaction, checks exactly one row persisted,
  and rolls back before/after-write injected defects. Reopen pool to prove
  restart replay. All scratch tables exist only in ephemeral
  `mb00d_fixture_*` databases created by integration tests. No production schema
  registration or runtime adapter. This deliberately bounded replay model is not
  a scalable append-only database engine or authorization mechanism.

## Why the existing paper loop is not a valid soak yet

- `src/app/productionBootstrap.ts:316` always constructs the static paper
  oracle, even with market feed selected. `src/execution/paper.ts:31–38`
  defaults unknown prices to 0.001 and SOL to 100. Fees are zero at the
  simulation boundary even though config declares fee/slippage assumptions.
- Simulated wallet balances are in memory (`paper.ts:67,196–224`), while
  PostgreSQL positions survive a process restart. Existing restart test
  (`tests/integration/e2e.test.ts:151–168`) checks row visibility only, not
  disposal of the same pre-restart simulated position.
- `src/app/runLoop.ts:138–153,212–222` defaults exits to external market
  queries even with fixture entry feed. Do not use it for an offline soak.
  `REQUIRE_PERSISTENT_STATE` is parsed but does not establish readiness by
  itself. Existing strategy gate is disabled by default in paper; do not
  fabricate an approved strategy verdict or disable safeguards to force volume.

## Next separate review gate (not implemented)

A dedicated offline fixture-only harness, local PG/Redis, explicit startup
guards forbidding all external transports, durable fictional account, pinned
timestamped fixture prices, exact explicit simulated cost assumptions, missing
price refusal, deterministic clock, and per-tick receipts. No production
connection or live-capable entrypoint changes here. Validate harness and
review separately before scheduling any elapsed soak.

Seven-day **fictional** evidence plan: freeze source SHA, fixture checksum,
scenario settings, cost assumptions and report format. No tuning during
the 168-hour soak; record expected/actual/skipped intervals and downtime.
Day 1 baseline/unknown price; day 2 cap refusals and identity replay; day 3
restart with open fictional holdings then partial/full close; day 4 isolated
DB/cache interruption and recovery without false receipts; day 5 concurrent
reservations; day 6 date-boundary cost/loss-accounting checks; day 7 replay and
reconcile final cash, held/reserved units, costs, receipts, cap evidence and
unexplained discrepancies. Stop if any external request, invalid amount,
negative balance, oversell, unexpected receipt or unaccounted discrepancy.
Target zero such failures and 100% scripted scenario pass; report actual
uptime/coverage without inventing a trading-performance metric. Simulated
elapsed time is not an actual 168-hour service soak. No return/profitability,
predictive, safety-for-live, or deployment claim follows from this milestone.
