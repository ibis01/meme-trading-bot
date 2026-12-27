# MB-00D next fixture boundary — not a trial runner

Exact base: main `0c4647b0a2f89837543cc4dc5a81b919203e4d53` after the
accepted fictional account model and smoke load baseline. The separate
bounded evidence draft #6 is evidence only and is not merged or rerun.

## Read-only readiness audit

- Existing `src/app/paperRun.ts:21–23` constructs a fresh in-memory app on
  every call. It does not persist simulated holdings across calls.
- `src/app/productionBootstrap.ts:316` selects `StaticPriceOracle({})` for
  paper mode. `src/execution/paper.ts:31–38` falls back to 0.001 and SOL 100
  rather than refusing missing prices; fees/slippage configuration is not
  reflected in the simulated fills. Its in-memory holding map is lost on
  restart even though PG positions persist (paper.ts:196–224).
- `src/app/runLoop.ts:138–153,212–222` can select external exit pricing with
  fixture input. Existing strategy/authorization config is not a substitute
  for an explicitly isolated fixture-only readiness entrypoint.

None of those production paths is changed by this PR. No account creation,
keys, real wallet, actual orders, provider requests, network market data,
deployment, automatic reconciliation, or elapsed seven-day trial.

## Small engineering slice

`src/simulation/fictionalPaperStep.ts` adapts a **fictional** scenario step
into a pure deterministic plan and two commands for the accepted exact
ledger. Inputs must have `fixture-` IDs, synthetic fixture source, matching
symbol, positive exact integer rational price and explicit observed/simulation
ticks. Missing, stale, future, mismatched, zero, fractional or excessive
inputs fail closed before any append. Terms are not real market quotes.

Acquisition cost rounds up; disposal proceeds round down. Explicit slippage
basis points increase acquisition or reduce disposal gross on the rational
before rounding. Explicit fictional fees round up; unusable gross or
nonpositive disposal proceeds refuse. Existing ledger enforces all account
cash, held units, cumulative position and active-symbol caps. Returned plan
retains the exact input quote, assumed costs and adjusted/unadjusted totals.
Example fixture starts with 10,000 fictional cash: gross acquisition 1,005,
fee 3; gross disposal 1,194, fee 3; final fictional cash 10,183; no real
profit or strategy result is inferred.

A stable SHA-256 **data digest** of canonical explicit fixture inputs and
the scenario identity creates deterministic reserve/settle command IDs.
Reservation ID depends on step ID alone: an incompatible revised assumption
cannot create a second reservation or settle the original. The exact model
supplies immutable original receipts for duplicate commands. The adapter
makes no automatic retry or cancellation. An exception after reservation
commits leaves visible pending state; the same fixture may be replayed
explicitly. The supplied tick/quote must remain identical on replay; wall
clock does not advance or authorize new work. This does not confer any
production signing/execution authority.

Tests cover exact pricing/rounding, missing/stale/invalid inputs, refusal
before append, cost/quantity caps, matching replay and competing same-step
calls, changed quote after interruption, injected after-write rollback and
pool reopen with exact PostgreSQL scratch/memory receipt parity. Test-only
PG namespace `mb00d_fixture_step_*`, loopback URLs validated; no production
migration or runtime adapter.

## Next review gate

This PR does not expose a long-running CLI/service, strategy engine, market
feed, queue, Redis orchestration, or elapsed clock. A separate offline
harness must bind a fixed manifest of fictional scenarios and exact source
SHA to a fresh scratch account, persist the full canonical plans alongside
receipts, and expose explicit unresolved-state reporting and bounded
status/stop policy. The model tests compare fixture plans and data digests;
the journal itself does not store the entire quote manifest. Direct access
to a fixture store is not an authorization boundary, so only the reviewed
fixture adapter should produce its scenario commands.

Before any real-duration soak: verify no external runtime imports/transport,
restart with pending/unsettled and open state, fail-closed unavailable data,
scratch DB/cache outage, bounded queue and exact accounting evidence, and
review separately. Run the planned 168-hour fictional soak only with explicit
subsequent approval. Synthetic prices/costs cannot establish predictive,
profitability, production throughput or live safety claims.
