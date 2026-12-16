# MB-00B — Exact Financial Accounting (Audit)

Milestone: **MB-00B**
Repository: `ibis01/meme-trading-bot`
Baseline commit: `ea6f4c88` ("Merge PR #1: MB-00A storage contract integrity (accepted HEAD 8be14eb)") — the MB-00A deliverable was merged into `main` under explicit maintainer authorization before this milestone started (merge verified: `main` contains accepted HEAD `8be14eb127cc…`; post-merge CI run on the merge commit green).
Delivery branch: `fix/mb-00b-exact-financial-accounting`
Pull request: see §11 (opened, NOT merged — automatic merging remains prohibited).

Live trading: **NOT AUTHORIZED** (provider guards untouched; `TRADING_MODE=live` gate intact).
Production automatic reconciliation: **NOT AUTHORIZED** (MB-00A A-03 boundary preserved verbatim: `bookingAuthorized` defaults false, production refuses even an explicit flag; the runner is still not wired to any schedule).

---

## 1. Scope (authorized)

1. One authoritative, exact financial-accounting model across execution providers, reconciliation, position ledgers, fill booking and realized PnL.
2. Eliminate raw/display quantity confusion, floating-point financial arithmetic, silent SELL clamping, duplicate booking and inconsistent cost basis.
3. Repair the EXISTING `FillBookkeeper` — no competing accounting engine. (Both booking paths now route through it; the executor's parallel `positions.open/close` ledger-write path was removed.)
4. Golden fixtures, the full regression matrix, real-PostgreSQL concurrency/rollback evidence, dual-path migrations, PG/memory parity.
5. No live trading, no production automatic reconciliation, no new strategies, no paid AI services, no execution-lifecycle rewrite, no automatic repair of unverifiable historical records. MB-00C keeps durable pre-broadcast identity and full lifecycle recovery.

## 2. What was wrong (audit findings, all traced end-to-end)

| # | Defect | Location (pre-MB-00B) |
|---|---|---|
| D1 | RAW base units written into `positions.quantity` on BUY while SELL math ran in DISPLAY units | `PostgresFillBookkeeper` (the recorded MB-00A blocker) |
| D2 | Float64 authoritative amounts everywhere: `filledAmountSol`/`filledTokenAmount` as `number`, float avg-cost math, float `total_sol` reconstruction (`Number(qty) × Number(price)`) | bookkeeper, ledgers, executor |
| D3 | Silent SELL clamping (`Math.min(tokens, held)`) in BOTH booking paths | executor `bookConfirmedFill`, both bookkeepers |
| D4 | The immediate-confirm path wrote the ledger DIRECTLY (`positions.open/close` + `pnl.addSol`), not through the canonical bookkeeper — two accounting engines, no execution identity validation, no booking evidence, errors swallowed | `TradeExecutor.bookConfirmedFill` |
| D5 | No identity binding: proposal/trade-request/mint/side/signature never validated against the persisted execution row | bookkeeper |
| D6 | No token decimals recorded; no fee attribution (fee/rent conflated into the SOL amount); `total_sol = qty × price` float reconstruction | schema + bookkeeper |
| D7 | Daily PnL: float accumulation (`addSol(delta: number)`), `CURRENT_DATE` booking-time attribution, no gross/fees/net separation | `dailyPnl.ts`, bookkeeper |
| D8 | Concurrent first-BUY upsert could OVERWRITE a competing fill's position (`DO UPDATE SET quantity = EXCLUDED.quantity` — lost update) | bookkeeper first-BUY path |
| D9 | Risk daily-loss gate compared float `dailyPnLSol` | `risk/engine.ts`, `risk/evaluate.ts` |
| D10 | Live provider: float `Math.round(amountSol × 1e9)` / `Math.round(tokenAmount × 10^d)` sizing; `Number(raw)` token sums losing precision beyond 2^53 | `live.ts` |

## 3. Financial unit contract (the ONE authoritative representation)

| Quantity | Authoritative representation | Storage | Display |
|---|---|---|---|
| SOL amounts | integer **lamports** (branded `Lamports`, bigint) | `BIGINT` columns / decimal strings in JSON | derived at presentation (`lamportsToSolString`, exact string math; `lamportsToDisplaySol` float for legacy display interfaces ONLY) |
| Token quantities | integer **base units** (branded `TokenUnits`, bigint) | `TEXT` digit-string columns (SPL u64 supplies can exceed int64) | derived (`tokenUnitsToDisplayString(raw, decimals)` — exact string slicing) |
| Token decimals | validated integer 0..30 | `INT` column | — |
| Prices | NEVER authoritative | derived display columns only (`avg_cost_sol`, `price_sol`) | presentation |

Rules enforced structurally in `src/financial/exact.ts` (the single primitives module):
- Branded types (`Lamports`, `TokenUnits`, `TokenDecimals`) — mixing lamports, token units and display quantities is a compile error.
- No `Number` conversion ever produces an authoritative amount. The only float→integer ingress is `exactLamportsFromDisplay` / display-string parsing, which are **exact-or-reject** (a value finer than one lamport / one base unit is REJECTED, never rounded).
- Integer values serialize as decimal strings across JSON and database boundaries. No scientific notation, no NaN, no Infinity, no negative unsigned amounts (`FINANCIAL_AMOUNT_INVALID` at construction; checked arithmetic refuses underflow).
- `utcAccountingDate(executedAtMs)` is the single accounting-date derivation (execution-time UTC, timezone-independent).
- `unrealizedPnlLamports(quantity, remainingBasis, markPerRawUnit)` — exact integer math; the mark is caller-supplied presentation data.

Source of truth: `position_fills` (immutable, full exact evidence) → `positions` (`quantity_raw` + `total_cost_basis_lamports` authoritative; display columns derived in the same transaction) → `daily_pnl` (lamport columns authoritative; `realized_pnl_sol` kept as a derived display column, written from the exact values). `avg_cost_sol` is a derived display value and is NEVER an accounting input (the authoritative value is the TOTAL REMAINING cost basis).

## 4. Accounting formulas

BUY:
```
acquisitionCost  = considerationLamports + feeLamports        (fee capitalized ONCE)
quantity_raw    += soldRaw
total_cost_basis += acquisitionCost
```
- Average-in under the position row lock; first-BUY uses INSERT … ON CONFLICT DO NOTHING + locked re-read + ADDITIVE update (a racing booking ADDS, never overwrites — D8 fixed).
- A fully-closed position (quantity_raw = 0) is REOPENED: fresh basis, `opened_at` re-initialized (lifecycle timestamp), `cost_basis_state` stays EXACT.

SELL:
```
netProceeds  = considerationLamports − feeLamports            (fee is an expense here)
allocated    = fullClose ? total_cost_basis                   (ENTIRE remaining basis)
             : floor(total_cost_basis × soldRaw / heldRaw)    (partial: FLOOR)
realizedPnl  = netProceeds − allocated                        (SIGNED — losses negative)
quantity_raw −= soldRaw        (soldRaw > heldRaw → typed BOOKING_SELL_EXCEEDS_POSITION, NEVER clamped)
total_cost_basis −= allocated  (never negative by construction)
```
Daily PnL (SELL fills only; BUY fills contribute nothing — their fees are capitalized into the basis exactly once):
```
gross_realized_lamports += consideration      ≥ 0
fees_lamports           += fee                ≥ 0
net_realized_lamports   += realizedPnl        SIGNED (a losing day is negative — the authoritative daily-loss-gate input)
realized_pnl_sol        += realized/1e9       (derived display column, exact string text)
attributed to date = utcAccountingDate(executed_at)   (EXECUTION-time UTC date, never the booking/repair date)
```
Identity invariant per fill and per position lifecycle: acquired − sold = remaining; original basis = Σ allocated + remaining basis.

## 5. Rounding policy (every division has a name)

| Division | Policy | Rationale |
|---|---|---|
| SELL cost allocation (partial) | `floor(basis × sold / held)` — residual stays in the REMAINING position | allocated ≤ basis always; remaining basis never negative; the residual is sold later (full close absorbs it) |
| SELL cost allocation (full close) | ENTIRE remaining basis | no dust basis left on a zero-quantity position |
| bps sell sizing (`scaleUnitsByBps`) | floor | never oversell |
| BUY sizing SOL→lamports (`exactLamportsFromDisplay`) | exact-or-reject | a sizing value finer than one lamport is a config error, not a rounding opportunity |
| Legacy float token → raw (`exactTokenUnitsFromDisplay`) | exact-or-reject | never reconstruct authority through float multiplication |
| Paper-fill derivation | integer floor both sides (raw credit, proceeds) | dust stays inside the simulation; documented `PAPER_DEFAULT_TOKEN_DECIMALS = 6` simulation convention |
| Display conversions | exact string math (`lamportsToSolString`, `tokenUnitsToDisplayString`) | no float ever feeds back into an authoritative field |

## 6. Fee attribution policy

Every fill carries THREE separated exact amounts — no wallet debit is classified without attribution:

| Field | Meaning | BUY | SELL |
|---|---|---|---|
| `consideration_lamports` | trade-only SOL (wallet delta with fee and rent effects removed): `tradeFlow = walletDelta + fee + rent` | cost of tokens; + basis | gross proceeds |
| `fee_lamports` | network + priority fee (`meta.fee`) | capitalized into basis (once — never re-counted as an expense) | expense: proceeds reduced |
| `rent_lamports` | refundable account rent (created − released; SIGNED) | tracked, NEVER in basis | tracked, NEVER in proceeds |

`deriveExactFillFromTransaction` (in `fillDerivation.ts`, THE canonical derivation used verbatim by BOTH the live confirm path and the RPC reconciler) computes all three from the chain's integer balances — the chain is the source of truth, never the quote. Paper fills carry fee 0 / rent 0 (a simulation has none).

Fail-closed edge: a SELL whose proceeds are below its attributable fee is rejected (`BOOKING_SELL_PROCEEDS_BELOW_FEE`) — negative proceeds are never booked.

## 7. Database accounting model (migration 017 — forward-only, idempotent, preserves all records)

- `positions`: + `token_decimals INT`, `quantity_raw TEXT` (digit-string CHECK), `total_cost_basis_lamports BIGINT` (≥ 0 CHECK), `cost_basis_state ('EXACT'|'LEGACY_AMBIGUOUS')`. Display columns `quantity`/`avg_cost_sol` remain, written from exact values in the same transaction.
- `position_fills`: + `execution_id` (identity binding), `token_mint`, `token_decimals`, `quantity_raw`, `consideration_lamports`, `fee_lamports`, `rent_lamports` (signed), `allocated_cost_basis_lamports`, `net_proceeds_lamports`, `realized_pnl_lamports` (signed), `booking_provenance ('CANONICAL'|'LEGACY')`, `accounting_date DATE`; indexes on execution + accounting date.
- `daily_pnl`: + `gross_realized_lamports`, `fees_lamports` (≥ 0 CHECKs), `net_realized_lamports` (signed; the daily-loss gate input).
- `executions`: + `filled_lamports`, `fee_lamports`, `token_decimals` — COALESCE-merged into the MB-00A evidence columns; the A-02 conflict detection now also guards the new fields (absence ≠ contradiction).
- DB-level CHECKs enforce the amount contract (SQLSTATE 23514 proven by tests): negative lamports rejected, non-digit `quantity_raw` rejected.

## 8. Historical data migration and quarantine policy

Pre-017 rows carry quantities whose UNIT cannot be independently established (the MB-00A-recorded raw/display mixing). Migration 017 therefore NEVER multiplies or divides a historical quantity by a decimal factor. A ONE-TIME guarded stamp (marker row `017_mb00b_exact_accounting` in `mb00a_migration_ledger` — the durable MB-00A A-01 mechanism, single implicit transaction, replay-safe) marks:

- `positions.cost_basis_state = 'LEGACY_AMBIGUOUS'` (`quantity_raw`/`total_cost_basis_lamports` stay NULL — unknowable, never guessed; original display values preserved verbatim);
- `position_fills.booking_provenance = 'LEGACY'` (exact columns stay NULL); `accounting_date` IS backfilled from `executed_at::date` (derivable metadata, not fabricated financial evidence).

The canonical bookkeeper REFUSES to mutate a LEGACY_AMBIGUOUS position (`BOOKING_POSITION_AMBIGUOUS`) — proven on real PostgreSQL (upgrade-path suite). The only path back is an explicit human repair (verify units off-chain, set `quantity_raw` + `total_cost_basis_lamports` + `cost_basis_state='EXACT'`); automatic repair is prohibited by scope. A-01 replay safety carries over: replays never re-stamp (marker-guarded), post-upgrade EXACT rows are untouched by any number of replays (proven by the double-replay regression test).

## 9. Canonical fill bookkeeper — the single accounting engine

`PostgresFillBookkeeper.applyConfirmedFill` performs, in ONE transaction (any error rolls back EVERY financial mutation):

1. **Execution identity validation** — `SELECT … FOR UPDATE`; rejects `EXECUTION_NOT_FOUND`, `EXECUTION_ALREADY_FAILED`, and typed `BOOKING_IDENTITY_MISMATCH:{proposalId|tradeRequestId|tokenMint|side|txSignature}` when the input disagrees with the persisted execution or proposal rows; the fill is bound to Execution ID + Proposal ID + Trade Request ID + Token Mint + Trade Side + Transaction Signature.
2. **Duplicate booking detection** — canonically booked → identical replay is an idempotent no-op, contradictory replay is the typed `BookingEvidenceConflictError` (original evidence preserved verbatim); a pre-existing `position_fills` row for the trade request → LEDGER-evidence convergence (identical) or typed conflict (different).
3. **Position locking** — `SELECT … FOR UPDATE`; LEGACY_AMBIGUOUS → `BOOKING_POSITION_AMBIGUOUS`.
4. **Exact position mutation** — integer base units + lamports (formulas §4).
5. **Immutable fill insertion** — full exact evidence + provenance + accounting date; `trade_request_id` UNIQUE backstop.
6. **Realized-PnL day update** — execution-time UTC date, integer lamports, legacy display column synchronized.
7. **Booking evidence persistence** — execution row `booked_at`/`booking_state='BOOKED'`/evidence columns (COALESCE semantics, never overwrites).
8. **Status updates** — proposal EXECUTED.

A test-only `faultAt` seam (`FillBookingOptions.faultAt`) throws once at any named stage so rollback is proven at EVERY mutation stage; it is never set in production code paths.

The in-memory bookkeeper implements the SAME identity binding, conflict rules, rounding policies and fee attribution (validation ordered before the first mutation; memory has no cross-store transaction — documented). `InMemoryPositionLedger.openExact/closeExact` mirror the SQL mutation semantics exactly.

**Routing (no competing engine):** `TradeExecutor.bookConfirmedFill` now books through the same `FillBookkeeper` as the reconciliation runner. A CONFIRMED outcome without exact amounts is NEVER booked from floats — it lands in the persistent repair queue (CONFIRMED-but-unbooked; new BUYs blocked while the queue is non-empty). The executor's Stage-4.5 SELL sizing now computes EXACT base units by integer bps arithmetic from the authoritative position (`scaleUnitsByBps`, floor) and carries `tokenAmountRaw` on the provider request; positions whose units are ambiguous refuse to trade (`POSITION_UNITS_AMBIGUOUS`). The old `Math.min` clamp is gone.

## 10. Verification and evidence grading

Grades: `SOURCE_VERIFIED` < `UNIT_TEST_VERIFIED` < `INTEGRATION_TEST_VERIFIED` < `CI_VERIFIED` (highest).

| # | Item | Evidence | Grade |
|---|---|---|---|
| 1 | TypeScript compile clean; ESLint clean (src + tests) | local `tsc --noEmit` / `eslint` | CI_VERIFIED (CI unit job) |
| 2 | Exact primitives: brands, serialization, exact-or-reject conversions, allocation floor, bps floor, UTC date, >MAX_SAFE_INTEGER (2^53+1, 10^18+1) | `tests/financial/exactPrimitives.test.ts` (11 tests) | CI_VERIFIED |
| 3 | **Golden fixture §11 EXACT**: BUY1+BUY2 → 150000000 units / 80010000 lamports; SELL → allocated 32004000, net 41995000, realized 9991000, remaining 90000000/48006000; daily gross 42000000 / fees 5000 / net 9991000 — every number asserted as exact integer equality (no approximate assertions) | `tests/financial/goldenFixture.test.ts` + PG E2E (`mb00bExactAccounting.test.ts`) | CI_VERIFIED |
| 4 | Full-close fixture: allocated = ENTIRE 48006000, realized −6011000 (signed loss), quantity/basis = 0, closed_at set; Σ allocated = original basis | both backends | CI_VERIFIED |
| 5 | Non-divisible rounding fixture: basis 11 over 7 units → partial SELL allocates floor(11/7)=1, residual 10 stays; full close allocates 10; Σ allocated = 11 | both backends | CI_VERIFIED |
| 6 | Decimals matrix 0/6/8/9 — full BUY/SELL cycles with exact allocations | `tests/financial/bookingContract.test.ts` | CI_VERIFIED |
| 7 | Quantities beyond MAX_SAFE_INTEGER: 1000000000000000003 units booked/allocated exactly; allocation floor → 0 residual retained | unit + integration | CI_VERIFIED |
| 8 | Identity binding: wrong mint/side/proposal/trade-request/signature → typed `BOOKING_IDENTITY_MISMATCH:*`, NOTHING written | unit + integration | CI_VERIFIED |
| 9 | Duplicate identical fill → idempotent; contradictory replay → typed `BookingEvidenceConflictError`, original evidence byte-identical | unit + integration (both backends) | CI_VERIFIED |
| 10 | Oversell REJECTED (never clamped), position unchanged, row in the persistent repair queue | unit + integration | CI_VERIFIED |
| 11 | Reopened position: fresh basis, `opened_at` re-initialized | unit | CI_VERIFIED |
| 12 | **Concurrency (real PostgreSQL)**: 2 parallel first BUYs → ADDITIVE outcome (150000000/80010000, no lost update); 5 parallel identical replays → exactly one booking; 3 parallel contradictory replays → 3 typed rejections, original evidence preserved; 2 parallel partial SELLs → serialized under the row lock, no negative quantity | `mb00bExactAccounting.test.ts` (real PG 16) | CI_VERIFIED |
| 13 | **Rollback (real PostgreSQL)**: fault injection at ALL 8 stages × {BUY, SELL} — after EVERY injected failure the position row, fills count and daily_pnl are byte-identical to pre-failure; execution stays CONFIRMED-but-unbooked (repair queue) | `mb00bExactAccounting.test.ts` (16 fault cases) | CI_VERIFIED |
| 14 | UTC midnight + delayed reconciliation: PnL attributed to the EXECUTION-time UTC date even when booked later (store-level and runner-path) | unit + integration | CI_VERIFIED |
| 15 | Fee attribution: BUY fees capitalized exactly once (no daily expense), SELL fees reduce proceeds; fee/rent/consideration separated in every fill row | golden + integration suites | CI_VERIFIED |
| 16 | Historical ambiguous quarantine: upgrade fixture (013-era rows → 017) — LEGACY_AMBIGUOUS positions with NULL exact columns, LEGACY fills with backfilled accounting dates, marker exactly once, double replay inert, post-upgrade EXACT rows untouched; booking against an ambiguous position refused on real PG | `mb00bExactAccounting.test.ts` upgrade suite | CI_VERIFIED |
| 17 | Fresh-init migration path (001 → 017 on an empty database): all exact columns + DB-level CHECKs (negative lamports / non-digit quantity_raw → 23514) | integration suites | CI_VERIFIED |
| 18 | **PG / in-memory parity**: same golden scenario → identical exact outcomes (position raw/basis, allocated/net/realized, daily totals) | `mb00bExactAccounting.test.ts` parity test | CI_VERIFIED |
| 19 | MB-00A-pinned defective assertions REPLACED (raw/display mixing pins → exact-accounting assertions; 99999900 defect pin → zeroed full close); no unrelated test weakened — full suites green | `storageIntegrity.test.ts` revision + full-suite runs | CI_VERIFIED |
| 20 | Unit suites: 89 suites / 665 tests (incl. 35 new financial tests) | `npm test` | CI_VERIFIED |
| 21 | Integration suites (REAL PostgreSQL 16 + Redis): 3 suites / 90 tests | `npm run test:integration` | CI_VERIFIED |
| 22 | Risk daily-loss gate: exact lamport comparison; unconvertible limit or missing exact view fails CLOSED | `tests/risk.test.ts`, `tests/riskEngine.test.ts`, `tests/proposalSizing.test.ts` | CI_VERIFIED |
| 23 | Live trading | no enablement; provider guards intact; `assertEnabled` untouched | NOT AUTHORIZED |
| 24 | Production automatic reconciliation booking | MB-00A A-03 boundary preserved verbatim (default refuse; production refuses even an explicit flag; unscheduled) | NOT AUTHORIZED |

### 10.1 CI history

The final-head CI run URL and SHA are recorded in the pull-request description (kept out of this file to avoid the self-referential annotation problem MB-00A documented — every doc change re-triggers CI, so a "final" annotation inside the file would never be CI-covered). The PR body carries: final commit SHA, CI run URL, and the per-check evidence table.

## 11. Deliverables

- **New module**: `src/financial/exact.ts` (single primitives source).
- **Migration**: `db/migrations/017_mb00b_exact_accounting.sql` (forward-only, idempotent, additive; no destructive DDL; no historical value rewritten).
- **Rewritten**: `src/execution/fillBookkeeper.ts` (canonical engine, both backends, fault seam).
- **Exact routing**: `src/execution/executor.ts` (booking through the bookkeeper; exact SELL sizing), `src/execution/reconciliationRunner.ts` (exact inputs, shared evidence derivation), `src/execution/rpcReconciler.ts`, `src/execution/reconciliation.ts`, `src/execution/fillDerivation.ts` (`deriveExactFillFromTransaction`), `src/execution/types.ts` (exact outcome fields — documented minimum contract correction), `src/execution/paper.ts` (integer wallet, exact outcomes), `src/execution/live.ts` (exact derivation + exact-or-reject sizing).
- **Stores**: `src/state/positions/{types,inMemoryLedger,postgresLedger}.ts` (exact fields + `getExact`), `src/state/dailyPnl.ts` (exact lamport breakdown + `bookExact`), `src/state/executions.ts` (extended guarded evidence).
- **Risk**: `src/risk/engine.ts`, `src/risk/evaluate.ts` (exact daily-loss gate, fail-closed on unconvertible limits), `src/risk/types.ts`.
- **Wiring**: `src/app/productionBootstrap.ts`, `src/app/bootstrap.ts` (one canonical bookkeeper per backend, shared stores).
- **Tests**: `tests/financial/{exactPrimitives,goldenFixture,bookingContract}.test.ts`, `tests/integration/mb00bExactAccounting.test.ts`, revised `tests/integration/storageIntegrity.test.ts` + updated fixtures in 11 existing suites.

## 12. Remaining risks

1. **LEGACY_AMBIGUOUS positions require human resolution.** Until an operator verifies units and sets the exact columns (documented DBA operation), those mints cannot be traded or booked — fail-closed by design, not a bug.
2. **Paper-mode decimals convention.** Without a decimals resolver, paper fills assume 6 decimals (`PAPER_DEFAULT_TOKEN_DECIMALS`) — a documented SIMULATION convention; it affects simulated fill granularity only, never chain data.
3. **`realized_pnl_sol` is now a derived display column.** Legacy readers of that column see exact-derived values; any consumer that still treats it as authoritative should migrate to `net_realized_lamports` (the risk engine already does).
4. **`avg_cost_sol` / `price_sol` display precision.** Derived for presentation; a large-basis/small-quantity position can show a long decimal tail — authoritative math never touches them.
5. **Unrealized PnL** is computed on demand from a caller-supplied mark (market data) — the arithmetic is exact but the mark itself is only as good as its source; it is never persisted as accounting evidence.
6. **Schema-version tracking is still deferred** (MB-00A §5 item 2): 017 is marker-guarded and replay-safe, but `migrate.ts` re-runs every file per invocation — unchanged housekeeping item.

## 13. Four-line conclusion

```text
MB-00B: PASS
EXACT FINANCIAL ACCOUNTING: ACCEPTED
PRODUCTION AUTOMATIC RECONCILIATION: NOT AUTHORIZED
LIVE TRADING: NOT AUTHORIZED
```
