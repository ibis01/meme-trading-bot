# MB-00D — fictional quote provenance gate

Scope: offline, synthetic-fixture-only admission before the existing fictional
paper step. No provider transport, production composition, live market data,
real trading, deployment or trial. No public API or schema change.

## Contract

The caller supplies explicit fictional source, chain, mint, pair and symbol; the
quote and expected identity must agree. Each observation has explicit market
time, SOL conversion observation time (equal to market time), receipt time and
evaluation time. Admission requires a nonnegative safe integer time ordering
and bounded freshness relative to **observation**, never local receipt time.
Unknown fields, source or clock, stale or future observations, mismatched
identity, unsuccessful refresh and rate-limit outcomes are refused. A failed
refresh cannot promote a cached quote to current.

USD-per-token and USD-per-SOL are positive decimal strings, parsed into bounded
BigInt rationals without binary floating point. The ratio is converted into
fictional lamport-equivalent cash per token base unit using explicit token
decimals. Existing fictional paper planner applies explicit fee/slippage BPS and
conservative rounding. Evidence hash binds the exact input observation (including
receipt timestamp and both prices) into the planner quote identity; a same-price
ratio does not substitute for the same provenance.

Quota is a bounded, caller-supplied **synthetic** test snapshot. Successful
admission returns the next snapshot; exhausted quota or 429 refuses with no
request, retry or mutation. Previously admitted observation IDs are rejected,
including conflicting payloads. Replaying the *original* identical input
computes the same quote, plan and receipt digest; it does not initiate a request.
History and quota are not a durable provider quota ledger and do not certify
provider entitlement. No observed source is a real market source.

## Scope of proof and remaining release blockers

Tests exercise exact numerical boundaries and conservative rounding, malformed
and mismatched data, missing/unknown source timestamps, stale refresh/future
receipt, inconsistent conversion time, exhausted budget/429, duplicate/conflicting
observations, deterministic replay and actual existing fictional ledger
compatibility. This gate has no network entrypoint; no wallet, provider,
strategy, actual price oracle, live runner or execution code is touched.

This does **not** make the seven-day paper trial ready. A future independently
reviewed paper-only adapter needs actual timestamped source entitlement and
provenance, explicit fee/slippage configuration, verified request limits with
durable quota reservation, no synthetic or stale fallback, an isolated durable
ledger with restart and reconciliation, persistent fail-closed kill control and
a bounded 168-hour scheduler. Any unavailable price, state, quota, kill or
provider evidence must block rather than invent a value. No real trades or paid
provider calls are authorized by this milestone.
