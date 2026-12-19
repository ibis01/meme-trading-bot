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


## 12-R1. MB-00B-R1 — independent-acceptance corrections (evidence matrix)

Revision R1 implements the ten findings of the independent NO-GO acceptance review of PR #2
(HEAD `874c6472e7372882207900d302ec1a0f01a3dd8f`), as targeted corrections on top of the
accepted exact-arithmetic architecture. The authoritative signed balance equation enforced
BEFORE any financial mutation:

```text
BUY : walletDelta = −consideration − fee − signedRent + otherAttributedNetFlow
SELL: walletDelta = +consideration − fee − signedRent + otherAttributedNetFlow
```

**B-01 — Correct gross realized PnL** (`SOURCE` `src/execution/fillBookkeeper.ts` Stage 4/6 +
in-memory mirror; `src/state/dailyPnl.ts`; `db/migrations/018_mb00b_r1_evidence_integrity.sql`)
- Definitions enforced as SIGNED integer lamports: gross realized PnL = consideration −
  allocated cost basis; net realized PnL = gross realized PnL − selling fees; acquisition fees
  stay capitalized in cost basis exactly once (never double-counted).
- `daily_pnl.gross_realized_lamports` was MISLABELED (it stored Σ consideration). Migration 018
  RENAMES it to `gross_proceeds_lamports` (values preserved verbatim — a rename never
  reinterprets a record) and ADDS `gross_realized_pnl_lamports` (SIGNED BIGINT) with a
  one-time, marker-guarded, purely-arithmetic backfill (gross = net + fees, the definitional
  identity). `position_fills` gains `gross_realized_pnl_lamports` with DB CHECKs binding
  gross = consideration − allocated and net = gross − fee wherever the operands exist (NULL
  legacy operands unbound — no silent reinterpretation).
- Corrected golden §11 numbers (exact integer equality): proceeds 42000000, allocated
  32004000, GROSS 9996000, fees 5000, NET 9991000. Profitable, losing and break-even SELL
  fixtures added (net 4996500 > 0; net −18003000 < 0; net exactly 0).
- Evidence: `tests/financial/goldenFixture.test.ts` (9 tests, corrected numbers + B-01 matrix),
  `tests/financial/bookingContract.test.ts`, PG golden E2E + parity
  (`tests/integration/mb00bExactAccounting.test.ts`), storage CHECK round-trips
  (`tests/integration/storageIntegrity.test.ts`). Grade: CI_VERIFIED.

**B-02 — Authoritative signed wallet-delta evidence** (`src/execution/executor.ts`,
`src/execution/{types,reconciliation,live,paper,rpcReconciler}.ts`, `fillBookkeeper.validateBookingInput`)
- The executor's consideration-plus-fee reconstruction fallback is REMOVED. Providers must
  supply `walletDeltaLamports` (SIGNED) and `otherAttributedNetFlowLamports` (SIGNED);
  the paper provider states its simulation delta exactly; live/rpcReconciler derive it from
  chain pre/post balances.
- The signed balance equation is validated EXACTLY (integer lamports) in
  `validateBookingInput` BEFORE any mutation; contradictions are typed
  `BOOKING_WALLET_DELTA_CONFLICT`. A ZERO or NEGATIVE wallet delta books when the equation
  verifies (unit tests cover both); sign is preserved end-to-end.
- Evidence: `tests/financial/evidenceDerivation.test.ts` (B-02 block),
  `tests/financial/bookingContract.test.ts` (equation conflict + zero/negative delta),
  runner-path integration. Grade: CI_VERIFIED.

**B-03 — Complete immutable evidence contract** (`src/state/executions.ts`,
`src/execution/fillBookkeeper.ts`, migration 018)
- The execution-row evidence now persists EVERY authoritative field: execution identity,
  proposal ID, trade request ID, mint, side, signature, token decimals, SIGNED token delta,
  booked quantity, consideration, fees, SIGNED rent, SIGNED wallet delta, attributed
  additional flows, chain-verified execution time; the immutable fill row additionally
  carries accounting date + executed timestamp. Migration 018 adds the columns (historical
  rows stay NULL — never silently derived; replay COALESCE fills them; both-present
  difference = typed conflict).
- Canonical replay: identical → idempotent `alreadyBooked`; ANY contradicted immutable field
  → typed `BookingEvidenceConflictError` BEFORE mutation (original evidence byte-identical,
  proven by store snapshot equality). Legacy convergence path validates its applicable
  evidence independently (field-by-field ledger comparison — side, quantity, consideration,
  fee, rent, wallet delta, other flow, token delta, decimals, execution binding).
- A booking without a transaction signature is rejected (`BOOKING_SIGNATURE_REQUIRED`) —
  identity validation is never bypassed.
- Evidence: field-by-field conflict matrix on the in-memory backend
  (`bookingContract.test.ts`), same matrix + concurrent N-conflicting-replay tests on real
  PostgreSQL (`mb00bExactAccounting.test.ts` — exactly one booking, N−1 typed rejections,
  evidence preserved). Grade: CI_VERIFIED.

**B-04 — Token movement direction** (`src/execution/fillDerivation.ts`)
- The raw token delta is preserved SIGNED (`tokenDeltaRaw`); BUY requires delta > 0, SELL
  delta < 0; the absolute booked quantity is derived only AFTER direction validation.
  Contradictory movement with otherwise-valid SOL-side evidence → typed
  `TOKEN_DIRECTION_CONFLICT` (derivation) / `BOOKING_TOKEN_DIRECTION_CONFLICT` (booking);
  zero movement → distinct `TOKEN_DELTA_ZERO`. `|tokenDelta| = tokenQuantityRaw` is enforced.
- Evidence: `tests/financial/evidenceDerivation.test.ts` (B-04 block),
  `tests/financial/bookingContract.test.ts`, liveExecution zero-delta regression updated to
  the typed refusal. Grade: CI_VERIFIED.

**B-05 — Rent attribution** (`src/execution/fillDerivation.ts`)
- The "newly funded or emptied account = wallet-funded refundable rent" assumption is
  REMOVED. Per-account attribution uses verified instruction + balance evidence: account
  lifecycle (created/closed/modified/unchanged), funding source (createAccount source /
  ATA payer / unique-deficit heuristic), rent recipient (closeAccount destination /
  unique-surplus heuristic), wallet attribution, the rent-vs-trade-vs-transfer distinction,
  and attributed additional System transfers (`otherAttributedNetFlowLamports`, signed;
  trade-plumbing transfers to swap-program accounts excluded).
- Incomplete attribution → typed unresolved result (`RENT_ATTRIBUTION_UNRESOLVED:…`) — no
  amount is ever inferred; external-funded rent never enters the wallet equation.
- Evidence: tests for unrelated account creation (third-party funded), unrelated closure
  (third-party recipient), wallet-funded token account creation, wallet-directed rent release,
  temporary wrapped-SOL accounts (net-zero, excluded), additional transfers (separated from
  consideration), unverified-transfer refusal, ambiguous-funder refusal
  (`evidenceDerivation.test.ts` B-05 block). Grade: CI_VERIFIED.

**B-06 — Missing balances are not zero** (`src/execution/fillDerivation.ts`)
- Distinct representations: wholly absent pre/post token-balance arrays →
  `VERIFY_TOKEN_BALANCES_MISSING`; malformed raw quantity → `VERIFY_TOKEN_BALANCE_MALFORMED`;
  per-account absence inside a PRESENT array = verified account absence at that boundary
  (lifecycle evidence) — the ONLY case where zero substitution is used. SOL balance arrays,
  fee and every element are validated separately.
- Evidence: `evidenceDerivation.test.ts` B-06 block (missing arrays, malformed quantities,
  valid creation, valid closure). Grade: CI_VERIFIED.

**B-07 — Canonical quarantine enforcement** (`src/execution/fillBookkeeper.ts`)
- The locked execution query now retrieves `booking_state`; a historical UNKNOWN
  classification is refused (`BOOKING_EXECUTION_QUARANTINED`) on DIRECT bookkeeper
  invocation before ANY mutation — both backends. Booking requires a valid execution-state
  transition (FAILED refused; quarantined refused; SUBMITTED/UNKNOWN/CONFIRMED are the
  bookable states — the runner's resolve path books and then promotes).
- `listPendingBookings` (bookkeeper-owned query) now EXCLUDES quarantined and
  already-classified historical rows (identical to the store's query semantics).
- Evidence: direct-invocation quarantine tests (unit: `bookingContract.test.ts`; real PG:
  `mb00bExactAccounting.test.ts` upgrade suite), pending-queue exclusions. Grade: CI_VERIFIED.

**B-08 — Accounting timestamps bound** (`src/execution/fillBookkeeper.ts`, migration 018,
providers)
- The bookkeeper retrieves the PERSISTED execution time during identity validation; a caller
  timestamp that differs is a typed `BOOKING_TIMESTAMP_CONFLICT` — realized PnL can never be
  shifted to another accounting day. The accounting date derives from the authoritative
  policy: chain-VERIFIED execution time (`verified_executed_at`, new column, supplied by the
  provider from RPC blockTime when available) else the persisted submission time. A provider
  contradicting a recorded verified time is a typed conflict; absence of verified chain time
  stays NULL — explicit uncertainty, never fabricated.
- Evidence: timestamp-shift refusal (+1-day caller), delayed-reconciliation attribution,
  UTC-midnight attribution (unit + real-PG), verified-time conflict, direct-booking binding
  in the quarantine test. Grade: CI_VERIFIED.

**B-09 — Unresolved-accounting entry protection** (`src/risk/{engine,evaluate,types}.ts`,
`src/state/executions.ts`, bootstraps)
- The audit confirmed NO gate existed (the executor only logged "new BUYs blocked").
  Implemented: `AccountingUnresolvedGate.countUnresolvedAccounting()` — ONE authoritative SQL
  count over persistent state (SUBMITTED/UNKNOWN outcomes + CONFIRMED-unbooked-unclassified
  repair rows; verified and quarantined rows excluded) — wired into the RiskEngine; the
  entry gate fails CLOSED on missing gate state or gate-store failure
  (`ACCOUNTING_GATE_UNAVAILABLE`) and blocks BUYs while the count is > 0
  (`UNRESOLVED_ACCOUNTING_BLOCKED`). Risk-reducing EXITS are never blocked (flatten-mode
  parity with the kill switch and daily-loss gate).
- Evidence: missing-state, unresolved-outcome, pending-booking and DB-failure tests at both
  the engine level (`riskEngine.test.ts`) and the pure evaluator (`risk.test.ts`). Grade:
  CI_VERIFIED.

**B-10 — Numeric input boundaries** (`src/execution/fillDerivation.ts`)
- Every RPC numeric balance is validated as a finite, non-negative SAFE integer BEFORE
  BigInt conversion (`VERIFY_BALANCES_MALFORMED` on violation); array lengths, wallet index
  and fee metadata are validated (`VERIFY_BALANCES_MISSING`); parsed transfer lamports are
  validated the same way; token raw quantities remain strict digit strings
  (`VERIFY_TOKEN_BALANCE_MALFORMED`). Boundary fixtures at `Number.MAX_SAFE_INTEGER`
  (accepted exactly) and 2^53, fractional, negative, NaN, Infinity (all rejected).
- Evidence: `evidenceDerivation.test.ts` B-10 block. Grade: CI_VERIFIED.

**Regression verification (B-04 of the acceptance instructions)** — all run locally on the
final revision: TypeScript compilation clean; ESLint clean; full unit suite 90 suites /
727 tests green (incl. the new 32-test derivation-evidence suite and the corrected golden
fixtures); REAL PostgreSQL 16 + Redis integration suite 3 suites / 90 tests green (fresh +
upgrade migrations 001→018, quarantine bypass, concurrent replays, fault-injection rollback
at all 8 stages × {BUY, SELL}); no previously accepted MB-00A/MB-00B protection weakened —
the A-03 booking-authorization boundary, kill switch side-awareness, daily-loss exact gate,
LEGACY_AMBIGUOUS quarantine and oversell refusal all still asserted.

**Delivery** — corrections pushed as changed-file-only commits to the existing PR #2 branch
through the authenticated GitHub MCP channel; per-file blob SHAs verified against the local
tree; final remote content re-verified; CI green recorded in the PR description (§10.1 rule).
MB-00A boundaries preserved verbatim: no live trading, no production automatic
reconciliation booking, no MB-00C work.

## 12-R2. MB-00B-R2 — independent financial acceptance closure (evidence matrix)

The R1 revision was independently reviewed at HEAD `61140e7` (tree `dbbdafad`): B-01, B-04,
B-07 and B-10 were CONFIRMED (left untouched in this revision); B-02, B-03, B-08 and B-09
were PARTIAL; B-05 and B-06 had FAILED; and five new findings (B-11..B-15) were raised.
This section is the finding-by-finding evidence matrix of the R2 corrections. Source
anchors refer to the reviewed revision; all tests named below run green on the final
revision (94 suites / 777 unit tests; real-PG/Redis suites run in the integration job —
CI evidence is recorded in the PR description per §10.1).

### Work package 1 — financial evidence attribution (`src/execution/fillDerivation.ts`)

**B-05-R — unsupported rent heuristics removed** (R2 anchor: lines 419–501)
- The unique-deficit and unique-surplus balance heuristics are REMOVED as authoritative
  attribution: a created/closed account without verified instruction evidence (parsed
  System `createAccount`/ATA create / parsed token `closeAccount`, outer or inner) is now
  a typed refusal (`RENT_ATTRIBUTION_UNRESOLVED:created:<addr>` /
  `…:closed:<addr>`) — even when the wallet is the unique deficit/surplus.
- The ACTUAL rent component is established independently: the verified `createAccount`
  `lamports` field for System-created accounts, the balance residual (post − net parsed
  transfer flow) for ATA-created accounts, and `pre − net flow` for releases. Wrapped-SOL
  principal (parsed transfers) is explicitly distinguished from refundable rent: a temp
  wSOL account created, funded, drained and closed in one transaction contributes net
  zero rent and its principal never enters `rentLamports`.
- Unexplained SOL movement on ANY modified account — including swap-program-referenced
  accounts — is a typed refusal (`RENT_ATTRIBUTION_UNRESOLVED:unexplained:<addr>`): a
  swap reference is NOT proof that a movement is trade consideration. Every account's
  delta must equal its evidence-derived expectation (parsed transfers ± create funding ±
  close releases).
- Versioned transactions are supported: `meta.loadedAddresses` merges in RPC order
  (static keys, writable, readonly) and binds balance indexes and token indexes.
- Tests: `evidenceDerivation.test.ts` B-05-R block (wallet-funded creation, wallet-directed
  release, actual rent component from create lamports with wSOL principal separation,
  third-party creation/closure, heuristic-removal refusals ×2, unexplained swap-account
  movement, unverified transfer, attributed other flow, ALT-loaded addresses).
  Grade: CI_VERIFIED.

**B-06-R — token account absence proven, not assumed** (R2 anchor: lines 524–552)
- Token balance entries are bound to ACCOUNT INDEXES (resolved against the effective key
  list), mint, owner and decimals. Malformed indexes, missing ownership, malformed raw
  quantities, out-of-range decimals and DUPLICATE entries for one index are distinct
  typed refusals (`VERIFY_TOKEN_BALANCE_MALFORMED`, `VERIFY_TOKEN_BALANCE_DUPLICATE`).
- A present array with no matching entry is NOT a verified zero: zero substitution
  requires affirmative lifecycle evidence — pre-side absence needs a verified creation
  instruction for the entry's account; post-side absence needs a verified parsed
  `closeAccount`. Neither boundary observing the (wallet, mint) pair is refused
  (`VERIFY_TOKEN_ACCOUNT_UNEVIDENCED`).
- Regression fixture for the false-acquisition defect: a present pre-array with the
  wallet's token entry missing (incomplete pre-transaction metadata) and no creation
  evidence refuses — the previous policy would have substituted zero and "acquired" the
  full post balance.
- Tests: `evidenceDerivation.test.ts` B-06-R block (missing arrays, malformed raw,
  lifecycle-evidenced substitution ×2, false-acquisition regression, both-absent refusal,
  post-absence-without-closure refusal, duplicates, missing owner, bad index, decimal
  mismatch). Grade: CI_VERIFIED.

**B-02-R — independent economic verification** (R2 anchor: lines 586–596)
- Trade consideration is established from INDEPENDENT transaction evidence: parsed System
  transfers (outer or inner CPI) between wallet-side accounts (the wallet plus wallet-
  funded accounts created in this transaction) and swap-program accounts. The signed
  wallet equation is now a SEPARATE consistency check over independently attributed
  components; a mismatch is `ATTRIBUTION_INCONSISTENT` and nothing is written.
- No transfer corroboration of a wallet trade leg → `CONSIDERATION_EVIDENCE_UNRESOLVED`
  (typed unresolved, no mutation); transfer evidence contradicting the trade direction →
  `CONSIDERATION_DIRECTION_CONFLICT`.
- The removed global balance-conservation check was INVESTIGATED AND RESTORED:
  Σpost − Σpre = −fee is enforced as a structural integrity check
  (`VERIFY_BALANCES_INCONSISTENT`) — it is derivable from the balance arrays alone and
  rejects arrays that "lose" SOL from thin air (the unrealistic fixtures the R1
  policy had to accommodate no longer exist).
- Supported transaction structures are documented in the derivation header (jsonParsed
  getTransaction; the three evidence channels; the wallet-side temp wSOL pattern; ALT
  merging). Fixtures are realistic sanitized structures: trade legs evidenced by parsed
  inner transfers, conservation exact, swap programs identifying their accounts.
- Callers: `LiveExecutionProvider.verifyFill` and `RpcReconciler.reconcile` unchanged —
  typed unresolved results keep executions unresolved (never booked from unverifiable
  evidence).
- Tests: `evidenceDerivation.test.ts` B-02-R block (transfer-evidenced consideration,
  zero/negative wallet delta validity, conservation refusal, no-transfer-evidence
  refusal, direction conflict, equation agreement both sides) and the upgraded realistic
  fixtures in `liveExecution.test.ts` (BUY/SELL/rent/zero-delta paths all CONFIRMED with
  transfer evidence; balance-conservation honored). Grade: CI_VERIFIED.

### Work package 2 — immutable accounting identity (`src/execution/fillBookkeeper.ts`)

**B-03-R — complete replay validation** (R2 anchor: lines 479–538)
- The ledger convergence branch previously retrieved `token_mint`, `accounting_date` and
  `executed_at` without comparing them. ALL authoritative ledger fields are now compared
  before `alreadyBooked` is returned: tokenMint, accountingDate (exact text), executedAt
  (exact ms), executionId and the R1 financial fields — on BOTH backends (Postgres +
  in-memory, contract parity).
- Incomplete historical evidence is distinguished from complete canonical evidence: the
  nullable both-present policy applies ONLY to non-canonical rows; a CANONICAL-provenance
  ledger row missing ANY authoritative field is `canonicalCompleteness` corrupt evidence,
  never a weaker historical record. (The Postgres boundary additionally makes such rows
  UNWRITABLE — see B-13.)
- Canonical replays remain protected by the persisted-timestamp binding (B-08) and
  identity checks before the idempotency gate.
- Tests: `bookingLedgerFields.test.ts` (in-memory: identical LEDGER replay, tokenMint
  conflict, accountingDate conflict, executedAt conflict, canonicalCompleteness conflict,
  LEGACY convergence, verified-time policy) and `tests/integration/mb00bR2Acceptance.test.ts`
  (PG: shifted-date conflict, tampered-mint conflict, identical replay, DB-refused
  tampering). Grade: CI_VERIFIED.

**B-08-R — accounting time completeness** (R2 anchor: lines 395–426)
- The persisted timestamp binding is RETAINED (input.executedAt must equal the persisted
  execution row; verified-time contradictions are typed refusals). Submission time is
  never treated as verified execution time.
- NEW: explicit accounting-date uncertainty is RECORDED —
  `executions.accounting_date_uncertain` (migration 019, one-time guarded backfill for
  booked rows without verified chain time) is written by the bookkeeper at booking time
  (`verifiedMs === undefined`). The in-memory bookkeeper applies the same verified-time
  accounting-date policy (parity).
- NEW: unresolved timing cannot conceal losses in the applicable risk period —
  `AccountingUnresolvedGate.countUncertainTiming(fromUtcDate)` counts booked SELLs whose
  accounting date is not chain-verified and falls inside the window [yesterday, today];
  the entry gate blocks new BUYs while the count is > 0
  (`ACCOUNTING_TIMING_UNCERTAIN`) or unavailable (`ACCOUNTING_GATE_UNAVAILABLE`).
  UTC-midnight-crossing submissions/executions are covered by tests (submission
  23:59:59.999 books into the submission date absent verified time; a verified chain
  time across midnight re-dates the accounting correctly and removes the uncertainty).
- Tests: `accountingGates.test.ts` (uncertainty count semantics ×3), `bookingLedgerFields.test.ts`
  (UTC midnight), `tests/integration/mb00bR2Acceptance.test.ts` (PG flag semantics,
  countUncertainTiming, migration backfill). Grade: CI_VERIFIED.

**B-09-R — entry gate boundaries** (`src/risk/engine.ts`, `src/risk/evaluate.ts`, `src/state/executions.ts`)
- The implemented unresolved-accounting gate is RETAINED unchanged
  (`UNRESOLVED_ACCOUNTING_BLOCKED`, fail-closed `ACCOUNTING_GATE_UNAVAILABLE`).
- An empty automatic repair queue is NOT complete financial state: two additional
  fail-closed gates protect what the repair queue cannot see — day-accounting
  completeness (B-11) and uncertain accounting timing (B-08-R), wired through the
  authoritative persistent state (`getDayAccountingStatus`, `countUncertainTiming`).
- The remaining concurrent-entry race is DOCUMENTED (two concurrent evaluations can both
  pass the gate before either books); atomic capital reservation is deferred to MB-00D
  (risk/evaluate.ts header + this section).
- Corrected claim: policy gates never BLOCK an exit by decision, but exits still depend
  on authoritative state reads and the provider — infrastructure failures can still FAIL
  an exit (documented in `evaluate.ts`; the side-aware gates remain entry-only).
- Tests: `accountingGates.test.ts` (INCOMPLETE/UNKNOWN/unavailable-probe/uncertain-timing/
  failed-count blocks; exits exempt under all conditions). Grade: CI_VERIFIED.

### Work package 3 — outstanding R2 findings

**B-11 — historical PnL completeness** (`src/state/dailyPnl.ts`, risk engine)
- Verified zero is distinguished from unknown: `DailyPnlExact.provenance`
  (`RECORDED` / `NO_RECORD`) — an absent day is explicitly UNPROVEN, never silently
  reported as zero.
- Explicit completeness and provenance: `getDayAccountingStatus(date)` reconciles the day
  record against the Σ of its canonical SELL fills and failed-tx expenses:
  `VERIFIED_ZERO` (no fills, no expenses, no record), `RECORDED_COMPLETE` (row equals its
  inputs), `INCOMPLETE` (row disagrees with its fills — lost update/corruption),
  `UNKNOWN` (LEGACY fills make the day unverifiable). Probe failure throws → callers fail
  closed.
- New exposure is blocked when applicable accounting state is incomplete or unavailable:
  `ACCOUNTING_INCOMPLETE` / `ACCOUNTING_STATE_UNAVAILABLE` entry gates (B-09-R wiring).
- Tests: `accountingGates.test.ts` B-11 block, `referenceModel.test.ts` (historical
  completeness across randomized sequences), `tests/integration/mb00bR2Acceptance.test.ts`
  (PG probe semantics). Grade: CI_VERIFIED.

**B-12 — in-memory concurrency** (`src/state/dailyPnl.ts`)
- The asynchronous read-modify-write race is ELIMINATED: `InMemoryPnlStore.bookExact` no
  longer awaits between the read and the write — the read-modify-write is synchronous
  (event-loop atomic). Failure atomicity: a booking that throws leaves the day exactly
  unchanged (mutation happens only after validation).
- Tests: `accountingGates.test.ts` — 200 concurrent bookings across different mints on
  the SAME UTC date (no lost update; exact sums) and failure atomicity. The unsupported
  in-memory execution-mode restriction is documented: in-memory has no cross-store
  transaction, mutation-stage faults cannot roll back (Postgres is the durable mode; the
  integration suite proves fault-rollback there). Grade: CI_VERIFIED.

**B-13 — database constraints** (`db/migrations/019_mb00b_r2_acceptance_closure.sql`)
- Complete canonical records are enforced at the DATABASE boundary: canonical fills must
  carry authoritative quantities, decimals, consideration, fee, signed rent, signed
  wallet delta, signed other flow, signed token delta, execution reference, accounting
  date and signature; canonical SELLs must carry allocated basis/net proceeds/gross and
  realized PnL; canonical BUYs must NOT (fee capitalized exactly once).
- The signed balance equation, token direction (BUY positive/SELL negative, quantity =
  |delta|) and the daily net definition (net = gross realized − fees) are enforced
  wherever their operands exist; LEGACY rows keep their explicit nullable historical
  classification (constraints are written upgrade-safe).
- Canonically booked executions (booked_at + BOOKED) must carry complete fill evidence.
- Invalid direct SQL writes are TESTED: `tests/integration/mb00bR2Acceptance.test.ts`
  B-13 block — incomplete canonical fill, SELL without derived quantities, BUY with
  SELL-only fields, equation-breaking UPDATE, direction-breaking UPDATE, net-definition
  violation, append-only expense ledger (UPDATE/DELETE/negative fee), booked-execution
  without evidence, invalid proposal status. Grade: CI_VERIFIED.

**B-14 — failed transaction expenses** (`src/execution/executor.ts`, `src/execution/types.ts`,
`src/execution/live.ts`, `db/migrations/019…sql`)
- Immutable exact expense accounting for VERIFIED failed-transaction fees: a landed-but-
  FAILED transaction's `meta.fee` (fetched from the chain) is recorded into
  `failed_transaction_expenses` (append-only at the DB boundary; UPDATE/DELETE raise) with
  execution reference, exact lamports, chain-verified failure time and accounting date —
  written in ONE transaction with the day's `daily_pnl.failed_tx_fees_lamports` aggregate.
  Idempotent by signature.
- NO position is ever created for a failed trade (booking runs exclusively on CONFIRMED
  outcomes; asserted in tests). Pre-submit failures (never broadcast) and unavailable fee
  evidence record NOTHING — the expense is never estimated.
- The MB-00C dependency is preserved and documented: durable pre-broadcast identity is
  required before unattributable burn can be accounted; only VERIFIED failed fees are
  recorded.
- Tests: `failedTxExpenses.test.ts` (expense recorded with verified day; NO position;
  proposal FAILED; pre-submit failure records nothing; idempotency + day aggregate),
  `tests/integration/mb00bR2Acceptance.test.ts` (PG append-only trigger, atomic
  day aggregate, idempotency, probe reconciliation). Grade: CI_VERIFIED.

**B-15 — accounting status** (`src/execution/executor.ts`, `src/state/proposals.ts`,
`db/migrations/019…sql`)
- The executor no longer marks proposals EXECUTED before booking: on network confirmation
  the proposal is marked CONFIRMED (a new distinct status, migration 019); EXECUTED is
  applied by the canonical bookkeeper INSIDE the booking transaction — final accounting
  status is atomic with the financial mutation (Postgres). The in-memory bookkeeper
  applies the same guarded promotion in its ordered mutation sequence; the reconciliation
  runner mirrors it after a successful booking.
- Exceptions and crashes between confirmation and booking are TESTED: a bookkeeper
  exception leaves the proposal CONFIRMED (never EXECUTED), no position, the execution in
  the persistent repair queue; a stage-8 fault on Postgres rolls the WHOLE transaction
  back (position, fill, PnL, evidence, status) — a proposal can never be EXECUTED with
  unbooked money. A non-bookable proposal (FAILED) refuses before any mutation
  (`BOOKING_INVALID_PROPOSAL_STATE`), while replays of already-booked fills still
  converge (the bookability check sits AFTER the idempotency gates).
- Tests: `failedTxExpenses.test.ts` B-15 block, `bookingLedgerFields.test.ts` B-15 block,
  `tests/integration/mb00bR2Acceptance.test.ts` B-15 block (atomic promotion, pre-mutation
  refusal, full rollback at the status stage). Grade: CI_VERIFIED.

### Work package 4 — independent financial verification (`tests/financial/referenceModel.test.ts`)

A reference accounting model written in the test file imports NO production accounting
formulas (plain independent bigint arithmetic: average-cost capitalization, independent
floor-division allocation, full-close residual policy, per-day aggregation). FOUR
deterministic randomized sequences (fixed seeds, 40 steps each, two mints, UTC-midnight
crossings) are pushed through the production canonical bookkeeper and compared against
the reference model after EVERY fill. Asserted, per fill and per day:

- Token quantity conservation (acquired − sold = remaining, exact strings).
- Cost-basis conservation (Σ allocated + remaining = Σ capitalized, exact lamports).
- Exact signed realized PnL (gross = consideration − allocated; net = gross − fee —
  independently derived, compared per fill and per day).
- Fee attribution without double counting (day fees = Σ SELL fees only; BUY fees appear
  exactly once in the basis).
- Duplicate-booking prevention (every fill replayed through a fresh unbooked execution
  row → `alreadyBooked`; positions, fill count and day PnL byte-identical afterwards).
- Financial state consistency after faults: pre-mutation stage faults leave every store
  untouched (unit); mutation-stage fault rollback is proven against REAL PostgreSQL at
  all 8 stages × {BUY, SELL} in the integration suite (faultAt injection, single-
  transaction atomicity — carried over from R1, still green).
- Historical accounting completeness (every SELL day RECORDED + RECORDED_COMPLETE;
  empty days VERIFIED_ZERO).

For every failed or partial finding the defect was reproduced before correction where
practical: B-05/B-06/B-02 defects are pinned by the refusal-path tests above (the
heuristic inference, the missing-entry zero substitution and the equation-only
consideration are each exercised as the rejected behavior); B-03's uncompared fields and
B-12's lost update are reproduced by the tampering/concurrency tests; B-15's premature
EXECUTED is reproduced by the crash-window test. No test was modified merely to accept
unsafe behavior — the fixture upgrades replace UNREALISTIC structures (SOL appearing from
thin air) with realistic sanitized evidence while the assertions tighten.

**Regression verification (final revision)** — TypeScript compilation clean; ESLint clean
(--max-warnings 0); full unit suite 94 suites / 777 tests green; REAL PostgreSQL/Redis
integration suites carried + extended (`tests/integration/mb00bR2Acceptance.test.ts`) and
executed in the integration job. No previously accepted protection weakened: B-01 signed
PnL definitions and golden fixtures, B-04 signed token deltas, B-07 quarantine
enforcement and B-10 numeric boundaries are asserted unchanged; MB-00A A-03 booking-
authorization boundary, kill-switch side-awareness, exact daily-loss gate,
LEGACY_AMBIGUOUS quarantine and oversell refusal all still asserted.

**Boundary compliance** — PR #2 not merged; MB-00C not started; production automatic
reconciliation booking remains prohibited (the A-03 fail-closed boundary is untouched and
the runner remains unscheduled); live trading remains unauthorized (provider guards
untouched); no production automatic reconciliation or live trading enabled.

## 12-R3. MB-00B-R3 — financial-integrity corrections (evidence matrix)

Revision R3 restores the complete accepted-R2 behavior verbatim and implements the R3
financial-integrity corrections on top of it. Nothing from R2 was weakened; the
truncate-only integration fixture change at the end of this section is reset plumbing,
not an assertion change. Source anchors refer to the final revision.

**Finding 1 — token-account evidence validated PER ACCOUNT across BOTH boundaries**
(`src/execution/fillDerivation.ts`, `extractSignedTokenDelta`)
- Token deltas are computed per token account keyed by the RESOLVED account address
  (index → effective key list), never as Σpost − Σpre over the two boundary lists.
- Cross-boundary consistency: the same account must carry the same index, mint, owner
  and (both-defined) decimals on both sides; a moved index, mint/owner flip or decimal
  disagreement is `VERIFY_TOKEN_BALANCE_MALFORMED`. Duplicate entries for one index —
  or the same resolved address under two indexes — are `VERIFY_TOKEN_BALANCE_DUPLICATE`.
- One-sided observations are lifecycle-gated: post-side-only needs a VERIFIED creation
  instruction (System createAccount/ATA create) for THAT account; pre-side-only needs a
  VERIFIED parsed closeAccount. Absence is never a verified zero
  (`VERIFY_TOKEN_ACCOUNT_UNEVIDENCED`).
- PINNED REGRESSION: the pre list showing one wallet account and the post list another
  (incomplete metadata) derives a false acquisition under the old Σ-per-boundary policy
  (10 units vs 1,010 units). The pinned fixture refuses with
  `VERIFY_TOKEN_ACCOUNT_UNEVIDENCED`; the correct 10-unit result is asserted for the
  account-paired variant.
- Tests: `tests/financial/derivationR3.test.ts` (pinned regression, multiple accounts
  per (mint, wallet) pair, cross-boundary conflicts, index moves, disappearing accounts
  without closure evidence). Grade: CI_VERIFIED.

**Finding 2 — route-bound economic consideration + wrapped-SOL lifecycle**
(`src/execution/fillDerivation.ts`, `establishConsideration`)
- Trade consideration is established ONLY from parsed System transfers bound to
  swap-route evidence; a zero route-bound flow is `CONSIDERATION_EVIDENCE_UNRESOLVED`
  (the wallet-delta equation is never self-validating), a contradicting flow is
  `CONSIDERATION_DIRECTION_CONFLICT`.
- Pre-wrapped SOL principal committed to the trade (drawn from a pre-existing wrapped
  account) is attributed through `preWrappedCommitted` into the other flow so the cost
  basis carries it; wSOL principal is distinguished from refundable rent across the
  full lifecycle (create → top-up → SyncNative → SPL trade → closeAccount).
- Unexplained SOL movement on ANY modified account remains a typed refusal
  (`RENT_ATTRIBUTION_UNRESOLVED:*`); principal never enters `rentLamports`.
- Tests: `derivationR3.test.ts` finding-2 blocks (route-bound consideration, Jupiter-
  style sanitized wSOL lifecycle fixture) plus the R2 refusal matrix carried over.
  Grade: CI_VERIFIED.

**Finding 3 — chain-verified time from the TOP-LEVEL blockTime only**
(`src/execution/live.ts` ×3 sites, `src/execution/rpcReconciler.ts` ×2 branches)
- `blockTime` is read from the TOP LEVEL of the getTransaction response — never
  `meta.blockTime` (a field that does not exist; the R2 shape silently discarded the
  chain's verified time). Seconds are converted to epoch ms once, at the boundary.
- Absent stays absent: `verifiedExecutedAtMs` / `verifiedFailedAtMs` are omitted, the
  expense row persists `verified_at IS NULL` with `accounting_date_uncertain = TRUE`,
  and the accounting date follows the B-08 policy (verified time, else the persisted
  submission time). `Date.now()` is NEVER labeled chain-verified.
- Tests: `tests/financial/bookingLedgerFields.test.ts` finding-8 uncertainty block,
  `tests/integration/mb00bR2Acceptance.test.ts` (PG persisted uncertainty invariant:
  `verified_at IS NULL ⇔ accounting_date_uncertain`), live-provider fixtures.
  Grade: CI_VERIFIED.

**Finding 5 — failed fees bind to the GENUINE FAILED execution identity**
(`src/state/executions.ts`, `src/execution/executor.ts`, `src/execution/reconciliationRunner.ts`)
- `assertFailedExecutionBinding` refuses any expense whose execution row does not exist,
  is not FAILED, or carries a different signature — binding happens AFTER the FAILED
  status is durably written.
- `buildFailedTxExpenseRecord` is the single authoritative construction: fail-closed on
  a malformed fee, B-08 accounting-date policy, uncertainty explicit through the absent
  `verifiedAtMs`.
- `FailedTxExpenseConflictError`: a replay of the same signature with DIFFERENT evidence
  (fee, execution/proposal/request identity, accounting date, verified-time presence)
  is a typed refusal on BOTH backends; an identical replay is an idempotent no-op.
- The Postgres store writes the immutable expense row AND the day's
  `daily_pnl.failed_tx_fees_lamports` aggregate in ONE transaction (row inserted ⇒
  aggregate moved; contradictory replay ⇒ nothing moved). The day-loss gate input is
  `netRealizedLamports − failedTxFeesLamports` (`src/risk/engine.ts`).
- Tests: `tests/financial/failedTxExpenses.test.ts`, `referenceModel.test.ts`,
  `tests/integration/mb00bR2Acceptance.test.ts` (23503 FK refusals, append-only ledger,
  atomic day aggregate, contradictory-replay refusal). Grade: CI_VERIFIED.

**Finding 6 — accounting obligations make "empty tables" ≠ VERIFIED_ZERO**
(`src/state/dailyPnl.ts`, `src/state/executions.ts`, `src/risk/engine.ts`)
- `DayObligationCounts { open, quarantined, missingExpenses }`, submission-date-scoped
  (`submission date ≤ probed day`), identical semantics on both backends: SUBMITTED/
  UNKNOWN outcomes, CONFIRMED-unbooked repair rows, quarantined events, and landed-
  FAILED non-simulation signatures without an expense record all count.
- `getDayAccountingStatus` returns VERIFIED_ZERO only when no fills, no expenses, no
  record AND no open obligation/missing expense/quarantined event is in scope; anything
  else is RECORDED_COMPLETE, INCOMPLETE or UNKNOWN. Probe failure throws → entry gates
  fail closed; exits stay available (side-aware gates unchanged).
- Tests: `tests/financial/obligationProbe.test.ts` (in-memory counts, wired
  completeness, fail-closed BUY gate with exits available), `mb00bR2Acceptance.test.ts`
  finding-6 block (Postgres parity). Grade: CI_VERIFIED.

**Finding 7 — durable accounting enforced at STARTUP**
(`src/app/productionBootstrap.ts`)
- `DATABASE_URL` is required for live AND persistent paper operation: without it,
  startup throws `PRODUCTION_STARTUP_REFUSED_NO_DURABLE_DB`. In-memory stores are only
  authorized by an explicit test-only env flag (`MB00B_IN_MEMORY_ACCOUNTING_AUTHORIZED`
  verbatim), never for `TRADING_MODE=live`, never a default.
- Tests: `tests/app/productionBootstrap.test.ts` (refusal without DATABASE_URL, flag-
  gated memory mode, live mode never authorized in memory). Grade: CI_VERIFIED.

**Finding 8 — one canonical ledger row per trade request; signature-bound convergence**
(`src/execution/fillBookkeeper.ts`, migration 020 §(3))
- The canonical bookkeeper compares `txSignature` on ledger convergence (both backends)
  and reports `duplicateLedgerRows` as corrupt evidence; a partial UNIQUE index
  (`idx_position_fills_canonical_trade_request` WHERE booking_provenance = 'CANONICAL')
  makes double-booked canonical evidence UNWRITABLE at the database boundary. LEGACY
  rows are out of scope and preserved verbatim.
- Tests: `tests/financial/bookingLedgerFields.test.ts` finding-8 blocks (signature
  conflict, production-faithful LEDGER shape), PG suite (direct-SQL refusal). Grade:
  CI_VERIFIED.

**Finding 9 — grandfathered vs canonical executions, forward binding + migration 020**
(`db/migrations/020_mb00b_r3_financial_integrity.sql`)
- `executions.canonical_evidence_grandfathered` distinguishes historical rows (one-time
  ledger-guarded backfill, never re-scanned) from every new canonical row. A forward-
  binding trigger refuses a non-grandfathered BOOKED stamp without COMPLETE canonical
  fill evidence.
- Expense identity FKs (`failed_transaction_expenses → executions / trade_proposals`)
  are NOT VALID: they bind every new write (23503 on non-existent identities) without
  scanning history — upgrade-safe and replay-safe.
- Migration verified in THREE states: fresh full-migration, upgrade 001→019 → 020
  (grandfathered stamped exactly once), and ≥2 full replays staying inert (ledger
  marker row count stays 1). Tests: `mb00bR2Acceptance.test.ts` migration-020 blocks;
  direct `migrate.ts` fresh + double-replay runs against PostgreSQL 16.
  Grade: CI_VERIFIED.

**Finding 10 — MB-00B-R3 FINAL BLOCKER: the grandfathered-evidence bypass is closed at
the database boundary** (`db/migrations/021_mb00b_r3_grandfathered_immutability.sql`,
`src/state/executions.ts`)
- THE BYPASS: migration 020's forward-binding trigger enforced the canonical
  booking-evidence gate only when `canonical_evidence_grandfathered = FALSE` — but the
  flag itself was writable by ANY new INSERT or UPDATE, so a new row could self-declare
  grandfathered = TRUE and escape the gate entirely (a database-boundary bypass of the
  MB-00B accounting contract).
- THE FIX (forward-only migration 021; migrations 001–020 untouched; fully idempotent
  under migrate.ts's re-run-everything semantics): `prohibit_grandfathered_flag_assignment()`
  refuses, at the database boundary (23514), every INSERT of a new row carrying TRUE,
  every FALSE→TRUE transition and every TRUE→FALSE transition. TRUE is reserved
  EXCLUSIVELY for migration 020's one-time ledger-guarded backfill, which always
  precedes 021 on every legitimate path (fresh and 001→019 upgrade) — the controlled
  historical classification window closes permanently the moment 021 exists, and no
  application code is involved.
- CANONICAL BOOKED IDENTITY: `enforce_canonical_booked_identity()` additionally requires
  a new NON-grandfathered BOOKED execution to carry a NON-EMPTY transaction signature,
  its proposal identity, its execution identity and a consistent booked_at — incomplete
  or identity-free canonical BOOKED rows are unwritable even where the 020 evidence gate
  alone would not catch them. Historical rows stay exempt through their grandfathered
  stamp (never re-scanned; replays inert).
- CONTROLLED PATH PRESERVED (verified against real PostgreSQL 16 with the real
  migrate.ts runner): fresh, upgrade-from-R2 (001→019 + historical rows → 020 → 021:
  ONLY evidence-less historical BOOKED/BOOKED_LEGACY rows grandfathered, exactly once;
  complete canonical rows stay FALSE) and ≥2 full replays byte-identical; all five
  `mb00a_migration_ledger` markers (016/017/019/020/021) remain exactly one row each.
- APPLICATION WRITE AUDIT: `canonical_evidence_grandfathered` has ZERO references in
  `src/` — the only writers of the flag are migration 020's guarded backfill (historical
  TRUE stamps) and nothing else. `save`/`updateStatus`/`markBooked`/`markLegacyBooked`
  and the bookkeeper's booking UPDATE never touch it; markBooked cannot create
  grandfathered rows (the INSERT path does not carry the flag column at all); the
  reconciliation runner books exclusively through the bookkeeper/store, which cannot
  bypass the triggers. The in-memory backend has NO grandfathered rows (every row is
  canonical) and gains the migration-021 identity parity guard: a canonical BOOKED
  stamp without a non-empty signature or finite booked_at is a typed
  `BookingEvidenceConflictError` BEFORE any mutation (`missingCanonicalBookingEvidenceFields`
  keeps the migration-020 completeness contract unchanged).
- DIRECT-SQL BYPASS TESTS (all refused with 23514, row state verifiably unchanged):
  new BOOKED row with grandfathered = TRUE — refused even WITH complete canonical
  evidence; new unbooked row with TRUE — refused; FALSE→TRUE — refused; TRUE→FALSE —
  refused (on the evidence-less BOOKED historical row by two independent layers —
  migration 020's evidence gate AND the immutability trigger; on the BOOKED_LEGACY
  historical row by the immutability trigger ALONE, proving the trigger itself enforces
  the contract); the toggle-then-strip bypass chain — refused at the toggle. Complete
  canonical BOOKED rows are ACCEPTED and stay non-grandfathered; grandfathered rows
  still receive converging evidence (TRUE → TRUE unchanged).
- Tests: `tests/integration/mb00bR3GrandfatheredImmutability.test.ts` (19 adversarial
  cases on real PostgreSQL 16: refusals, acceptance, production-path flag audit,
  in-memory parity, upgrade + double-replay scratch databases); the B-08-R upgrade
  fixture in `mb00bR2Acceptance.test.ts` replaced its now-forbidden grandfathered
  self-declaration with a complete canonical BOOKED write (test intent — migration
  019's uncertainty backfill stamps unverified rows on upgrade replay — unchanged);
  migration-021 parity unit coverage in `tests/executions.test.ts`.
  Grade: LOCAL_VERIFIED on real PostgreSQL 16.4 + Redis 7.2.5 (counts as of the
  migration-021 delivery; the exact final-commit counts are in §12-R3-AB); remote CI
  asserted on the exact final
  commit — see the MB-00B-R3 final-blocker delivery report.

**WP4 — independent reference model extends to failed expenses (finding 9 evidence)**
`tests/financial/referenceModel.test.ts` imports NO production accounting formulas and
now also tracks each day's failed-expense column independently: out-of-order booking,
contradictory expense replays, and the operational day-loss identity
(net realized − failed fees) are compared against the production stores.

**Integration fixture plumbing (no assertion change)** — migration 020's identity FKs
mean any TRUNCATE of `executions`/`trade_proposals` must include
`failed_transaction_expenses` in the same statement. The MB-00A and MB-00B golden-fixture
integration suites' reset helpers were extended accordingly (the same FK-safe pattern
the R3 suites and e2e already used). Every assertion in those suites is byte-identical.

**Regression verification (superseded — see §12-R3-AB for the exact final-commit counts)**
— TypeScript compilation clean; ESLint clean; unit suite green locally; real PostgreSQL 16
+ Redis integration suites green. The truncated `.mb00b-r3-delivery.b64` checkpoint
artifact was removed from the tree (it is dead weight and forbidden as a recovery
mechanism).

**Boundary compliance** — PR #2 not merged; MB-00C not started; production automatic
reconciliation booking remains prohibited (A-03 boundary untouched, runner unscheduled);
live trading remains unauthorized (provider guards untouched); no production automatic
reconciliation or live trading enabled.

## 12-R3-AB. MB-00B-R3 ACCEPTANCE BLOCKER — closing the remaining database bypasses (migration 022)

The independent acceptance audit confirmed that migration 021 fixed the grandfathered-flag
forgery but identified FOUR further direct-SQL bypasses that kept MB-00B NO-GO. All four
are closed by a single forward-only migration (`db/migrations/022_mb00b_r3_acceptance_blockers.sql`)
at the DATABASE boundary — never in application code — with migrations 001–021 untouched
(Rule 31 / MB-00A §5; migrate.ts re-runs every file, so earlier migrations may already be
applied to persistent environments). Every change is forward-only, additive, idempotent
and replay-inert; migrate.ts sends each file as ONE multi-statement simple query (a single
implicit transaction — partial application is impossible).

**Finding AB-1 — the BOOKED_LEGACY bypass (direct SQL could self-declare the legacy class)**
- The bypass: `booking_state = 'BOOKED_LEGACY'` was writable by ANY new row without
  canonical evidence, without `booked_at` and without a corresponding ledger fill. Such a
  row evades `listPendingBookings()` (which surfaces only `booking_state IS NULL` rows),
  the unresolved-accounting counts (B-09) and the canonical-evidence gates (migration
  020's evidence trigger deliberately binds ONLY `booking_state = 'BOOKED'`).
- The accepted classification paths (preserved verbatim): (a) the ONE-TIME historical
  classification — migration 016's guarded backfill + migration 020's grandfathered stamp
  (those rows carry `canonical_evidence_grandfathered = TRUE`, itself immutable since 021);
  (b) the ledger-evidence convergence — the canonical bookkeeper verifies a pre-existing
  `position_fills` row for the execution's `trade_request_id` field-by-field (its LEDGER
  verdict) and ONLY THEN do the executor / reconciliation runner call `markLegacyBooked`.
- The database-observable authorization token of path (b) is a `position_fills` row with
  `booking_provenance = 'LEGACY'` for the same trade request — migration 017 stamped every
  pre-classification fill exactly once, so LEGACY provenance is the durable marker of the
  historical legacy class. The trigger `enforce_booked_legacy_classification` refuses every
  other BOOKED_LEGACY write with 23514; identical re-stamps, grandfathered rows and
  LEGACY-fill-backed convergences stay allowed. New direct-SQL rows CANNOT self-declare
  BOOKED_LEGACY; historical grandfathered BOOKED_LEGACY rows remain readable, replay-safe
  and byte-stable.
- Store hardening (defense in depth, same precondition): `PostgresExecutionStore.markLegacyBooked`
  writes zero rows unless the LEGACY fill exists (the migration-022 trigger is the
  authoritative boundary). In-memory parity: `InMemoryExecutionStore` consults an optional
  injected legacy-ledger witness (`{ hasLegacyFill }`) — with a witness it refuses
  unauthorized classifications exactly like the durable boundary; without one it keeps the
  trusted-caller contract because the in-memory execution store has NO ledger visibility of
  its own. This is the explicitly justified exception: every production call site (executor,
  reconciliation runner) invokes markLegacyBooked exclusively after the bookkeeper's LEDGER
  verdict, and the durable PostgreSQL boundary is the financial-integrity enforcement surface.
- Tests: `tests/integration/mb00bR3AcceptanceBlockers.test.ts` FIX 1 block (new BOOKED_LEGACY
  with no evidence → refused; with complete evidence but no historical classification →
  refused; with grandfathered TRUE → refused (021); accepted through the LEGACY-fill
  convergence path with no fabricated timestamp/evidence; CANONICAL-provenance fills do NOT
  authorize the classification).

**Finding AB-2 — booking state / execution status state machine (invalid states were writable)**
- NOT VALID CHECK constraints (bind every INSERT/UPDATE from the moment they exist; never
  re-scan pre-existing rows — upgrade-safe, replay-inert, the 019/020 pattern):
  `executions_booking_state_machine_check` — a financially-booked class (BOOKED /
  BOOKED_LEGACY) requires the verified CONFIRMED execution status (FAILED, SUBMITTED and
  outcome-unclear UNKNOWN rows are never financially booked); `executions_booked_timestamp_check`
  — BOOKED requires `booked_at IS NOT NULL`.
- Historical compatibility: the accepted migration-016 classification produced BOOKED (from
  `booked_at IS NOT NULL`), BOOKED_LEGACY and UNKNOWN rows exclusively on CONFIRMED rows, and
  the bookkeeper writes status CONFIRMED atomically with the booking stamp — every legitimate
  path satisfies the binding; NOT VALID keeps pre-existing rows writable-safe and replays inert.
- Quarantine immutability (trigger `prohibit_quarantine_escape`): a `booking_state = 'UNKNOWN'`
  quarantine can never be left by ANY automated write — the store methods (markBooked /
  markLegacyBooked) and the canonical bookkeeper already refuse quarantined rows in code; the
  trigger closes the direct-SQL lane. Manual human resolution remains an explicit DBA
  operation outside every automated path (MB-00A §6 convention), explicitly justified here as
  the only exception.
- Tests: FIX 2 block — BOOKED×{FAILED,SUBMITTED,UNKNOWN} refused; BOOKED without booked_at
  refused; BOOKED_LEGACY×{FAILED,SUBMITTED} refused; UNKNOWN→{NULL,BOOKED,BOOKED_LEGACY}
  refused with the row verifiably untouched; non-classification writes on quarantined rows
  stay allowed (compatibility); the valid canonical combination accepted; a financially
  booked row can never be demoted to FAILED.

**Finding AB-3 — canonical evidence could be REPLACED by another complete contradictory set**
- Migration 019 made canonical evidence ALL-OR-NOTHING and migration 021 made the
  grandfathered flag immutable, but a complete evidence set could still be swapped for
  another complete (contradictory) set through direct SQL.
- The trigger `prohibit_canonical_evidence_replacement` refuses any change to the immutable
  canonical evidence fields on a NON-grandfathered row that ALREADY carries evidence (per
  migration 019's all-or-nothing binding, `fill_side IS NOT NULL` is the class marker):
  signature, side, raw + display token quantity, token delta, fees, consideration, rent,
  wallet delta, other flows, decimals, proposal identity and trade-request identity.
- Preserved behaviors: identical rewrites stay idempotent (the store's COALESCE replays write
  byte-identical values — `IS DISTINCT FROM` comparison); the initial unbooked → booked write
  is the INITIAL write (OLD carries no evidence) and stays governed by the 020/021
  completeness/identity gates; grandfathered rows are exempt — their documented
  converging-evidence path (the reconciliation runner's canonical-verdict COALESCE fill) is
  preserved verbatim; a refused update leaves the original row untouched (BEFORE-trigger
  exception aborts the statement). Consequence (deliberate): if a row carries canonical
  evidence but no booking stamp (a shape production never writes — the bookkeeper commits
  stamp + evidence atomically), a bookkeeper booking with CONTRADICTORY amounts is now
  refused at the boundary instead of silently overwriting; an identical booking proceeds.
- Tests: FIX 3 block — complete evidence accepted once; identical replay idempotent (full-row
  equality); contradictory complete evidence refused with row preserved; signature / side /
  token quantity+delta / fee+wallet+rent+consideration+other+decimals / execution identity
  replacements each refused; field-by-field stripping refused.

**Finding AB-4 — signature validation (NULL / empty / whitespace-only signatures)**
- `executions_signature_identity_check` (NOT VALID): a row with a verified network outcome
  (status CONFIRMED or SUBMITTED) requires `tx_signature` non-NULL and
  `btrim(tx_signature, E' \t\n\r') <> ''` — a submission that reached the network always
  carries its signature, and whitespace-only values are refused. Grandfathered historical
  rows are EXEMPT (the accepted migration-016 classification explicitly tolerated NULL/empty
  signatures on historical rows — justified exception). Status UNKNOWN is exempt BY CONTRACT:
  the live provider legitimately returns an empty signature for post-submit network errors
  (`SEND_NETWORK_ERROR` / `VERIFY_TX_UNAVAILABLE`) and the executor persists those rows as
  UNKNOWN with a NULL signature for manual reconciliation. Status FAILED is exempt: a
  pre-broadcast failure never produced a signature (no signature exists to record).
- `position_fills_canonical_signature_check` (NOT VALID): migration 019's NOT NULL binding
  extends to empty/whitespace-only values on CANONICAL fills; LEGACY fills keep their
  historical nullable/empty shape (016's classification explicitly accepted them).
- `failed_expenses_signature_check` (NOT VALID): the expense ledger's signature is the
  identity of the paid fee — NULL/empty/whitespace refused (the column was already NOT NULL).
- Tests: FIX 4 block — CONFIRMED/SUBMITTED × NULL/empty/whitespace refused; UNKNOWN+NULL and
  FAILED+NULL accepted (documented exemptions); whitespace demotion via UPDATE refused;
  canonical fill whitespace signature refused; LEGACY fill empty signature accepted; expense
  whitespace signature refused. btrim is bound with the full whitespace set (space, tab,
  newline, carriage return) — the default `btrim(x)` strips only spaces, which the
  adversarial tab-only fixture caught during verification.

**Finding AB-5 — write-path audit (all production writes re-verified under the tightened boundary)**
- `markBooked` remains valid: sets status CONFIRMED + booked_at + BOOKED + evidence with
  COALESCE semantics — satisfies the state machine, the timestamp binding, the identity gates
  and the immutability trigger (identical values are never `IS DISTINCT FROM`).
- `markLegacyBooked` cannot create an unauthorized legacy classification: the Postgres store
  carries the EXISTS guard (zero rows without a LEGACY fill) and the migration-022 trigger is
  the authoritative boundary; the in-memory twin enforces the same contract through the
  injected witness (see AB-1's documented exception).
- `PostgresFillBookkeeper.applyConfirmedFill` (the only canonical evidence writer) books
  exclusively through its idempotency-gated transaction — the Stage-7 UPDATE is the INITIAL
  write on `booked_at IS NULL` rows, so the immutability trigger never blocks it; quarantined
  rows are refused in code (B-07) and now also at the boundary.
- Reconciliation cannot bypass the gates: the runner books exclusively through the bookkeeper
  and converges LEDGER evidence through `markLegacyBooked` (which now carries the same
  precondition the bookkeeper verified).
- In-memory/durable contract parity: `InMemoryExecutionStore.save()` refuses a
  financially-booked classification on a non-CONFIRMED row and a BOOKED stamp without its
  timestamp; `updateStatus` refuses to demote a financially-booked row out of CONFIRMED;
  `markLegacyBooked` consults the injected witness — typed
  `BookingStateMachineViolationError` (message prefixed `BOOKING_` for the runner's failure
  classifier). The migration-021 parity guards are unchanged.
- No production write path requires a forbidden workaround: live-provider UNKNOWN/FAILED
  rows, paper rows, executor saves, reconciliation resolution, expense recording and every
  fixture were audited (grep over all `INSERT INTO executions` / `UPDATE executions` /
  `position_fills` / `failed_transaction_expenses` writes in `src/`).

**Fixture adjustments (test-intent unchanged; justified per the mandate's exception rule)**
1. Shared storage-contract suite (`tests/helpers/storageContract.ts`): the two
   markLegacyBooked contract tests now seed the LEGACY ledger evidence through a new
   backend-specific fixture hook (`seedLegacyLedgerEvidence` — SQL position+fill insert on
   the Postgres backend, witness registration in-memory), because migration 022 tightens the
   production contract they exercise: the bare self-declaration they previously asserted is
   precisely the bypass the mandate orders closed. The classification assertions themselves
   (BOOKED_LEGACY, no fabricated timestamp, no fabricated evidence) are byte-identical, and a
   NEW adversarial contract test asserts the refusal without evidence on BOTH backends.
2. `tests/integration/storageIntegrity.test.ts`: the LEDGER-convergence fixture fill is
   stamped `booking_provenance = 'LEGACY'` — post-017, every legacy fill IS stamped LEGACY;
   the fixture now models the real upgraded shape. Assertions unchanged.
3. `tests/integration/mb00bR2Acceptance.test.ts`: the B-15 crash-window fixture
   (`clearBookingStamp`) forged the crash pre-state by NULLING a stamped row's evidence via
   direct SQL — forging evidence erasure on a non-grandfathered row is now forbidden BY
   DESIGN (AB-3's purpose). The fixture seeds the pre-state directly instead: the SAME
   execution identity re-materialized WITHOUT its booking stamp (the row as it would exist
   had the stamp never been committed), fill untouched. LEDGER-convergence assertions
   unchanged. Signature-less CONFIRMED fixture rows were given their production signature.
4. `tests/integration/mb00bExactAccounting.test.ts`: the direct-SQL CHECK fixture's CONFIRMED
   execution row carries its transaction signature (production shape). Assertions unchanged.
5. No test was weakened, removed or had an assertion relaxed: every change is fixture
   precondition fidelity for the tightened durable contract, plus newly added adversarial
   coverage.

**Migration-path verification (real PostgreSQL 16.4, port-bound local server)**
- FRESH: `migrate.ts` over an empty database, 001→022 complete; all three 022 trigger
  functions + all five 022 constraints present; every marker row exactly once.
- UPGRADE from the accepted R2/R3 state (scratch database): 001→015 applied, historical
  rows seeded in their pre-classification shape, 016→019 (migration 016's one-time
  classification runs exactly once; 017 stamps the historical fill LEGACY), canonical row
  seeded, 020+021 (the accepted R3 state), then 022 — the grandfathered classification is
  byte-identical to the accepted state, historical BOOKED/BOOKED_LEGACY/UNKNOWN rows remain
  readable, grandfathered convergence stays permitted, and the live legacy convergence path
  still works on the upgraded database.
- REPLAY: full `migrate.ts` run TWICE on the upgraded database — executions and
  position_fills rows are BYTE-FOR-BYTE identical (full-row `SELECT *` snapshots compared
  with strict equality); every `mb00a_migration_ledger` marker remains exactly one row
  (016…022 inclusive).
- Post-022 adversarial shape on the upgraded database: self-declared BOOKED_LEGACY refused,
  grandfathered forgery refused, quarantine escape refused, canonical evidence replacement
  refused, signature-less CONFIRMED refused.

**Regression verification (final-commit counts of the R3-AB revision)** — TypeScript compilation clean;
ESLint clean; unit suite 97 suites / 818 tests green; real PostgreSQL 16.4 + Redis
integration suites 6/6 green (storageIntegrity 57, mb00bR3GrandfatheredImmutability 19,
mb00bExactAccounting 32, mb00bR2Acceptance 33, mb00bR3AcceptanceBlockers 52 [new],
e2e 2) = 195 integration tests. Remote CI asserted on the exact final commit — the PR body
carries the run URL and per-check evidence table (the self-referential annotation
convention documented in §10.1).

> **SUPERSEDED (migration 023)**: these R3-AB counts and the 001→022 migration-path
> claims describe the R3-AB revision and are retained for history. The authoritative
> final evidence set for MB-00B acceptance is §12-R3-FAR below (migration 023), whose
> counts supersede every earlier count in this document.

**Boundary compliance** — PR #2 not merged; MB-00C not started; production automatic
reconciliation booking remains prohibited (A-03 boundary untouched, runner unscheduled);
live trading remains unauthorized (provider guards untouched); no production automatic
reconciliation or live trading enabled.

## 12-R3-FAR. MB-00B-R3 FINAL ACCEPTANCE REMEDIATION — identity and time integrity (migration 023)

The independent acceptance audit of the migration-022 state confirmed that the R3-AB
bypasses were closed, but identified FOUR further database-boundary weaknesses that kept
MB-00B NO-GO. All four are closed by a single forward-only migration
(`db/migrations/023_mb00b_r3_final_identity_and_time_integrity.sql`) at the DATABASE
boundary — never in application code — with migrations 001–022 untouched (Rule 31 /
MB-00A §5). Every change is forward-only, additive, idempotent and replay-inert;
migrate.ts sends each file as ONE multi-statement simple query (a single implicit
transaction — partial application is impossible). The authoritative final evidence set
for MB-00B acceptance is THIS section; it supersedes every earlier count, SHA and
migration-path claim above.

### Finding FAR-1 — the legacy authorization was not identity-bound (cross-execution reuse)

- **Before**: migration 022's `enforce_booked_legacy_classification` authorized a
  non-grandfathered BOOKED_LEGACY classification from ANY `position_fills` row with
  `booking_provenance = 'LEGACY'` for the same `trade_request_id`. A DIFFERENT execution
  reusing that trade request could obtain the classification.
- **After**: a NEW trigger `executions_booked_legacy_identity`
  (`authorize_booked_legacy_identity()`, firing after the 022 trigger — PostgreSQL fires
  same-event BEFORE ROW triggers in trigger-name order, so the effective boundary is the
  CONJUNCTION of both) requires, for every non-grandfathered row BECOMING BOOKED_LEGACY:
  - a POSITIVE identity bind (at least one): `position_fills.execution_id = executions.id`,
    OR an exact signature match `position_fills.signature = executions.tx_signature` with
    BOTH non-empty over the full whitespace set (`btrim(x, E' \t\n\r')`) — the same
    both-present rule the canonical bookkeeper applies before its LEDGER verdict, so every
    production convergence path already satisfies it;
  - ZERO contradictions: a fill bound to a DIFFERENT `execution_id`, a fill whose usable
    signature differs, a fill whose `token_mint` (when present) differs from the
    proposal's `token_mint` (the proposal is the mint source of truth — executions
    carries no mint column), a fill whose `side` differs from the proposal's `side`, or a
    fill whose `side` differs from `executions.fill_side` (when the row carries one) is
    never evidence;
  - `booking_provenance = 'LEGACY'` exactly (a CANONICAL fill authorizes nothing — the
    022 rule preserved).
- **Identity-binding policy (documented exception)**: anonymous historical fills
  (`execution_id IS NULL` AND `signature` NULL/empty — the pre-classification shape the
  legacy confirm path could leave behind) authorize ONLY the one-time migration-classified
  (grandfathered) rows, which are exempt through their `canonical_evidence_grandfathered`
  stamp (immutable since 021). A non-grandfathered execution requires a positive identity
  bind — an anonymous fill is not evidence of anything. This is upgrade-compatible: every
  migration-016-classified row is grandfathered and needs no authorization, and the
  accepted convergence paths (executor LEDGER verdict, reconciliation runner) pass a
  signature the legacy fill carries.
- **Store hardening (defense in depth, same predicate)**:
  `PostgresExecutionStore.markLegacyBooked`'s EXISTS guard is upgraded to the identical
  identity-bound predicate — an unauthorized classification writes zero rows; the trigger
  remains the authoritative boundary.
- **Direct-SQL attack cases proven refused (SQLSTATE 23514, original row byte-identical,
  no position/PnL/expense side effect)**: fill for another execution with the same trade
  request; fill with mismatched `execution_id`; fill with mismatched signature; fill for a
  different trade request; fill with side contradicting the proposal; fill with
  `token_mint` contradicting the proposal mint; anonymous fill (no identity) for a
  non-grandfathered row; CANONICAL fill as authorization. Accepted controls: execution_id
  bind, signature bind (no execution reference), token-mint-matching fill.

### Finding FAR-2 — non-grandfathered BOOKED_LEGACY identity was mutable after classification

- **Before**: migration 022's trigger returned early for rows ALREADY BOOKED_LEGACY —
  every subsequent UPDATE (identity reassignment, signature replacement, status demotion,
  booking-state removal) was unguarded.
- **After**: a NEW trigger `executions_booked_legacy_identity_immutable`
  (`prohibit_booked_legacy_identity_mutation()`) freezes, on every non-grandfathered
  BOOKED_LEGACY row: `booking_state` (including removal — a classified row can never
  become unclassified or quarantined), `id`, `proposal_id`, `trade_request_id`,
  `tx_signature`, `fill_side` (side identity — with migration 019's all-or-nothing
  evidence constraint this transitively locks the WHOLE evidence set: partial evidence is
  unwritable and adding evidence requires setting fill_side), `token_decimals`,
  `executed_at`, `status` (a financially booked row stays CONFIRMED), `booked_at` (a
  legacy classification never gains a booking timestamp — booking timestamps are never
  fabricated), `verified_executed_at` and `accounting_date_uncertain`. Identical rewrites
  stay idempotent; `error` stays writable (non-financial diagnostic metadata, written by
  updateStatus). Grandfathered rows keep the documented historical policy (the
  converging-evidence path) — the exemption is NOT broadened to newly classified rows.
- **Direct-SQL attack cases proven refused**: trade-request reassignment, proposal
  reassignment, signature replacement, status demotion (FAILED/SUBMITTED),
  booking-state removal (→NULL), re-quarantine (→UNKNOWN), re-classification (→BOOKED),
  executed_at shift, fill_side addition (the evidence-set window), booked_at fabrication.
  Identical replay proven accepted and byte-identical.

### Finding FAR-3 — canonical TIME and accounting identity were mutable after the evidence

- **Before**: migration 022's evidence trigger protected the amount and identity fields
  but not the time fields that determine accounting-day attribution: `executed_at` could
  be shifted to another UTC day, `verified_executed_at` could be added, removed or
  replaced, `booked_at` could be re-dated, `booking_state` could be replaced, and
  `accounting_date_uncertain` could be flipped to hide uncertainty.
- **After**: a NEW trigger `executions_canonical_time_immutable`
  (`prohibit_canonical_time_replacement()`) freezes, on every non-grandfathered
  evidence-bearing row (`fill_side IS NOT NULL` — migration 019's all-or-nothing class
  marker): `executed_at`, `verified_executed_at` (never added/removed/replaced after the
  evidence), `booked_at`, `booking_state` (FINDING 4 invariant 6 — a canonical BOOKED row
  can never become an unbooked or incomplete accounting state) and
  `accounting_date_uncertain`. The INITIAL unbooked → canonical booking transition stays
  allowed: the trigger keys on OLD carrying no evidence, and the bookkeeper's stage-7
  write and markBooked write the evidence and the time fields in the SAME first
  statement. Identical writes stay idempotent (`IS DISTINCT FROM`). Grandfathered rows
  are exempt (the documented converging-evidence path).
- **Time immutability policy**: the verified chain time arrives only with the initial
  booking transition; afterwards it is frozen including its NULL (uncertainty preserved,
  never fabricated). The accounting-date attribution can never move after the evidence.
- **Direct-SQL attack cases proven refused**: executed_at replacement (accounting date
  verified unchanged after every refusal), verified-time replacement / removal / addition,
  booked_at re-dating and removal, uncertainty fabrication, booking-state replacement
  (BOOKED → NULL/UNKNOWN/BOOKED_LEGACY), full evidence strip. Identical direct-SQL
  rewrite of the whole evidence+time set proven accepted and byte-identical.

### Finding FAR-4 — the state-machine invariant completed

Combined with migrations 016/019/020/021/022 the database now enforces the full machine
(every invariant verified by direct-SQL tests):

1. BOOKED requires `status = 'CONFIRMED'` (022 CHECK), `booked_at IS NOT NULL` (022
   CHECK), complete canonical fill evidence (020 trigger), a non-empty signature,
   proposal and execution identity (021 trigger) — and, NEW: a booking timestamp REQUIRES
   the BOOKED classification on non-grandfathered rows via the NOT VALID CHECK
   `executions_booked_at_classification_check` (`canonical_evidence_grandfathered OR
   booked_at IS NULL OR booking_state IS NOT DISTINCT FROM 'BOOKED'`). The three-valued
   form is deliberate (`booking_state = 'BOOKED'` alone evaluates NULL when
   booking_state IS NULL and would let a phantom booked_at-without-classification row
   pass): such a row would evade the repair queue, the unresolved-accounting count and
   the evidence gates simultaneously. BOOKED_LEGACY deliberately does NOT satisfy it — a
   legacy classification never carries a booking timestamp.
2. BOOKED_LEGACY requires `status = 'CONFIRMED'` (022) and the identity-bound
   legacy-ledger authorization (FAR-1).
3. FAILED is never financially booked (022, regression-tested).
4. SUBMITTED is never financially booked (022, regression-tested).
5. The UNKNOWN quarantine is immutable (022, regression-tested — no automated
   un-quarantine; resolution remains an explicit human/DBA operation).
6. A canonical BOOKED row can never become an unbooked or incomplete accounting state
   (FAR-3 booking_state freeze + 022 evidence immutability + 019 all-or-nothing).
7. Historical grandfathered rows remain compatible with the documented migration policy
   (every new trigger exempts them; converging evidence and historical identity updates
   stay allowed).

### Finding FAR-5 — write-path audit (all production writes verified against the new boundary)

All application writes to `booking_state`, `booked_at`,
`canonical_evidence_grandfathered`, `executed_at`, `verified_executed_at`,
`accounting_date_uncertain`, `status` and the canonical financial evidence were re-audited
against migration 023:

- `PostgresExecutionStore.save` — INSERT only (`ON CONFLICT (tx_signature) DO NOTHING`;
  the PRIMARY KEY makes an id-overwrite impossible); never writes
  `verified_executed_at`/`accounting_date_uncertain`/the grandfathered flag.
- `PostgresExecutionStore.updateStatus` — `status`/`error` only; the 022 CHECK binds
  booked rows to CONFIRMED; the 023 triggers freeze classified rows' identity.
- `PostgresExecutionStore.markBooked` — SELECT FOR UPDATE + COALESCE UPDATE: the initial
  transition (OLD carries no evidence) writes evidence + `booked_at` + `booking_state` +
  `verified_executed_at` in ONE statement (allowed); replays write byte-identical values
  (idempotent under `IS DISTINCT FROM`). Bookkeeper LEDGER verdicts route to
  markLegacyBooked instead — markBooked never runs on a BOOKED_LEGACY row.
- `PostgresExecutionStore.markLegacyBooked` — EXISTS guard upgraded to the identity-bound
  predicate (FAR-1); classification only, no timestamp.
- `PostgresFillBookkeeper.applyConfirmedFill` — stages 1–8 re-verified: the stage-7
  evidence write is the INITIAL transition (the row is locked, `booked_at IS NULL`, no
  pre-existing fill); LEDGER convergence compares every authoritative field BEFORE the
  classification; the executor and reconciliation runner call markLegacyBooked ONLY on
  the LEDGER verdict.
- `InMemoryExecutionStore` — migration-023 parity guards added: save() refuses to
  overwrite a classified row's financial identity (booking state, proposal, trade
  request, signature, executed_at, booked_at — the durable backend cannot even express
  this shape: save() is an INSERT whose PK conflicts); markBooked refuses a BOOKED_LEGACY
  row (the durable trigger refuses the booking-timestamp fabrication); the legacy-ledger
  witness contract is identity-aware (`hasLegacyFill(tradeRequestId, txSignature)` — an
  exact signature match, the in-memory twin of the 023 trigger). Production injects NO
  witness (the documented trusted-caller exception, unchanged); the contract suite now
  exercises the identity-bound witness on BOTH backends (mismatched-signature and
  anonymous-fill refusals are asserted in the shared contract).
- `PostgresFailedTxExpenseStore` — append-only ledger untouched (019 immutability
  trigger + 022 signature binding still hold).
- Reconciliation runner — booking remains gated by the A-03 authorization boundary;
  convergence only through the bookkeeper; the mirror markBooked stays byte-identical.
- Migration backfills (016/017/019/020) — one-time, marker-guarded, always run BEFORE
  023's objects exist on every legitimate path; replays stay inert.

No production write path requires a trigger bypass. The in-memory backend keeps contract
parity wherever the same operation exists; the one structural difference (save() is an
INSERT-on-PK on Postgres, an upsert-by-id in memory) is now guarded to the same effective
contract for classified rows.

### Migration-path verification (real PostgreSQL 16.4, port-bound local server; real `migrate.ts`)

- FRESH: `migrate.ts` over an empty database, 001→023 complete (23 files, one implicit
  transaction each); all three 023 trigger functions, all three 023 triggers and the
  023 NOT VALID CHECK present; all eight `mb00a_migration_ledger` markers exactly one row.
- UPGRADE from the accepted R3-AB (migration-022) state (scratch database): 001→015
  applied, historical rows seeded in their pre-classification shape, 016→019 (016's
  one-time classification runs exactly once; 017 stamps the historical fill LEGACY),
  canonical row seeded, 020+021+022 (the accepted R3-AB state), then 023 — every
  historical row preserved verbatim (BOOKED / BOOKED_LEGACY / UNKNOWN grandfathered
  states byte-identical), identity-bound convergence works on the upgraded database
  (new execution + identity-matched LEGACY fill → classified), anonymous fills refuse,
  the classified row's identity is immediately immutable, and the grandfathered policy
  is preserved.
- REPLAY: full `migrate.ts` run THREE times on the scratch database (initial + two
  replays) — executions, position_fills and positions rows are BYTE-FOR-BYTE identical
  (full-row `SELECT *` snapshots compared with strict equality); every
  `mb00a_migration_ledger` marker remains exactly one row (016…023 inclusive, 8 markers);
  no stray markers.
- Post-023 adversarial shape on the upgraded database: self-declared BOOKED_LEGACY
  refused, grandfathered forgery refused, quarantine escape refused, canonical evidence
  replacement refused, canonical time shift refused, signature-less CONFIRMED refused.

### Regression verification (FINAL acceptance counts — supersede all earlier counts)

- TypeScript typecheck clean; ESLint clean.
- Unit suite: **97 suites / 820 tests** green (`npm test`).
- Integration suites (REAL PostgreSQL 16.4 + Redis): **7 suites / 247 tests** green
  (`npm run test:integration`): storageIntegrity 59, mb00bR3GrandfatheredImmutability 19,
  mb00bExactAccounting 32, mb00bR2Acceptance 33, mb00bR3AcceptanceBlockers 52,
  **mb00bR3FinalIdentityIntegrity 50 (new — the A–T adversarial matrix)**, e2e 2.
- The new suite covers: (A) cross-execution legacy authorization, (B) legacy identity
  mutation, (C) signature mismatch, (D) proposal/trade-request mismatch, (E) token/side
  mismatch, (F) executed-time mutation (+ pre-booking control), (G) verified-time
  mutation (add/remove/replace), (H) booking-time mutation, (I) accounting-uncertainty
  mutation, (J) invalid state transitions, (K) FAILED/SUBMITTED booking attempts,
  (L) UNKNOWN quarantine escape, (M) canonical evidence replacement, (N) identical
  replay idempotency (bookkeeper + mirror + direct SQL), (O) historical grandfathered
  convergence, (P) fresh migration, (Q) upgrade migration, (R) full replay twice,
  (S) marker count exactly once, (T) row state unchanged after every rejected operation
  (full-row snapshots; positions/fills/daily_pnl/expenses side-effect snapshots on the
  world-level assertions). Every rejection asserts the expected SQLSTATE (23514), no
  partial mutation and no hidden ledger side effect.
- Remote CI is asserted on the exact final commit — the PR body carries the run URL and
  the per-check evidence table (the self-referential annotation convention documented in
  §10.1).

### Boundary compliance

PR #2 remains OPEN and UNMERGED; MB-00C has not started; production automatic
reconciliation booking remains prohibited (A-03 boundary untouched, runner unscheduled);
live trading remains unauthorized (provider guards untouched); no credentials or secrets
introduced (the diff was scanned for token/key material — zero matches); the CI workflow
contains no skipped or continue-on-error paths.

## 12-R4 — Consolidated Financial Integrity Closure

Status: **IMPLEMENTATION COMPLETE — AWAITING INDEPENDENT ACCEPTANCE** (not
self-certified; the acceptance verdict belongs to the independent re-audit).

The independent review of the migration-023 state identified remaining
integrity defects DESPITE a green CI run (97 unit suites / 820 tests, 7
integration suites / 247 tests, run 50302530942). This revision addresses
their root causes, investigates adjacent failure modes and proves the
complete accounting contract with forward-only migration 024 plus the
matching application-layer convergence contract.

### Findings → root causes → fixes

| # | Finding | Root cause | Fix |
|---|---|---|---|
| R4-01 | The uncertainty truth table was enforced only for the EXPENSE ledger; `PostgresExecutionStore.markBooked` never wrote `accounting_date_uncertain`, `save()` dropped `verified_executed_at`, and the contradictory `verified-NULL + uncertain-FALSE` shape was writable | the executions-side binding did not exist | `executions_accounting_time_binding_check` (024, NOT VALID) binds `accounting_date_uncertain = (verified_executed_at IS NULL)` for canonical BOOKED rows; markBooked computes the flag from the resulting verified time; save()/row() round-trip both fields; the in-memory store enforces the same table in save() and markBooked (migration 024 parity) |
| R4-02 | `executions.trade_request_id` was not bound to `trade_proposals.trade_request_id`; `position_fills.execution_id` had no FK; a canonical ledger fill could reference an unrelated execution/proposal; a canonical BOOKED stamp needed no ledger fill; expenses were not bound to the execution's ACTUAL proposal/request/signature | identity binding was partial | declarative composite FK `executions_proposal_request_fk` (over `trade_proposals_id_request_unique`), `position_fills_execution_fk`, the `position_fills_canonical_identity` trigger (trade request, submission time, signature, proposal mint/side, `accounting_date = (COALESCE(verified, executed) AT TIME ZONE 'UTC')::date`), the mirror `executions_canonical_fill_agreement` trigger (a canonical BOOKED stamp REQUIRES an agreeing CANONICAL fill bound to the exact execution id — every authoritative amount equal), and `failed_expenses_binding` (execution FAILED + proposal/request/signature agreement) |
| R4-03 | The runner promoted the proposal to EXECUTED and incremented `resolved` BEFORE `markLegacyBooked` (void; zero rows silently "succeeded"); a pre-existing CANONICAL ledger fill was mis-classifiable BOOKED_LEGACY | no explicit convergence result; ordering | the typed `BookingConvergenceResult` (BOOKED / ALREADY_BOOKED / LEGACY_VERIFIED / REJECTED / UNRESOLVED); `markBooked`/`markLegacyBooked` (both backends) lock, verify rowCount, re-read the persisted post-state; the runner converges FIRST, promotes ONLY after verified convergence through `promoteProposalAfterVerifiedConvergence` (guarded, resolved counted only there); `FillBookingResult.ledgerProvenance` distinguishes LEGACY → markLegacyBooked, CANONICAL → the canonical ledger recovery (markBooked), NULL → explicit unresolved; the executor path implements the same contract |
| R4-04 | position_fills was documented immutable but UPDATE/DELETE were permitted; new rows could self-declare LEGACY provenance and (via the 022/023 authorization) convert a fabricated fill into a financial classification | no immutability trigger; provenance uncontrolled | `position_fills_append_only` (DELETE refused; UPDATE refused on ANY field change — identical rewrites idempotent; INSERT requires CANONICAL — the historical LEGACY class is CLOSED); the one-time `mb00b_r4_legacy_fill_registry` backfill attests the LEGACY fills that existed at 024-time (closed, immutable); the re-defined `authorize_booked_legacy_identity` (CREATE OR REPLACE in 024 — the final authoritative enforcement after 023's replay) requires a REGISTERED, identity-bound fill with zero contradictions; the store-level guard is registry-bound with a documented schema-version adaptation (to_regclass probe → two SQL variants: registry-bound on 024, the exact 023 predicate on pre-024 schemas — a missing registry NEVER widens the contract) |
| R4-05 | FAILED was not terminal; a signature could not be prevented from both failing and succeeding | no terminality guard | `executions_failed_terminal` (FAILED → any other status refused, including single-statement composite defeats); `prohibit_booked_failed_signature` (a canonical BOOKED classification is refused when the signature carries an expense — defense in depth behind the FAILED-terminality + tx_signature UNIQUE layers, which make its firing shape unreachable through legitimate SQL, proven layered in the R4 suite) |
| R4-06 | The in-memory backend kept trusted-caller exceptions and incomplete initial persistence validation; interleaved in-memory bookings could double-mutate | backend drift | the identity-aware `LegacyLedgerWitness` (FULL 023/024 predicate: positive bind + zero contradictions; witness REQUIRED — `markLegacyBooked` without one returns an explicit REJECTED, the trusted-caller exception is REMOVED; production wiring derives the witness from the position ledger + proposal store in BOTH composition roots); save() enforces the shared contract for NEW rows (truth table, 020 completeness, 021 identity, FAILED terminality, the signature⇒expense contradiction via the optional witness hook); the `InMemoryFillBookkeeper` booking chain serializes applyConfirmedFill (no interleaved double mutation) and refuses BOOKED_LEGACY rows BEFORE any mutation (parity with the Postgres bookkeeper); the authoritative accounting date is passed into the ledger fills (verified-time basis parity) |
| R4-07 | Incomplete accounting could not always be distinguished from complete; uncertain failed-fee timing had no consumer | probe gaps | the day probe counts uncertain-timing expenses (`accounting_date_uncertain` on the immutable expense ledger) and returns UNKNOWN while one is in scope; the InMemoryPnlStore journal tracks expense uncertainty (the store's recordFailedTxExpense passes `accountingDateUncertain = (verifiedAtMs === undefined)`); missing fee / missing day record / canonical fill without execution / EXECUTED-proposal-with-unresolved-execution all remain INCOMPLETE/UNKNOWN via the existing probe (verified by tests); unavailable probes/counts fail closed unchanged (ACCOUNTING_GATE_UNAVAILABLE) |
| R4-08 | Conservation formulas re-verified, not rewritten | — | BUY/SELL/daily-operational identities hold exactly (integer lamports / base units); the WP4 reference-model randomized sequences (seeds 1337/424242/9001/271828, conservation after every fill) pass with the corrected day-state semantics (uncertain-timing expense days are UNKNOWN — the sums still reconcile exactly) |

### Final accounting state machine (database-enforced, composite 001→024)

1. BOOKED requires status CONFIRMED (022), booked_at (022), complete canonical
   evidence (020), non-empty signature + identity (021), booked_at ⇒ BOOKED
   (023), an agreeing REGISTERED-bound CANONICAL ledger fill (024), and the
   truth table uncertain = (verified IS NULL) (024).
2. BOOKED_LEGACY requires status CONFIRMED (022) and an identity-bound,
   REGISTERED legacy fill (023+024); its financial identity is frozen (023).
3. FAILED is terminal (024); FAILED is never financially booked (022).
4. SUBMITTED is never financially booked (022).
5. The UNKNOWN quarantine is immutable (022).
6. A canonical BOOKED row can never become unbooked/incomplete (023) and its
   evidence, identity, time and provenance are frozen (022/023/024).
7. position_fills is append-only (024) — every ledger event immutable.
8. Expenses bind to their ACTUAL FAILED execution identity (024) and are
   append-only (019).
9. A transaction signature can never both fail (expense) and succeed
   (booking) — layered: UNIQUE(tx_signature) + FAILED terminality + the
   expense ledger + `prohibit_booked_failed_signature`.

### Financial convergence transaction boundary

The canonical bookkeeper owns completion: one transaction per booking —
lock execution (FOR UPDATE) → validate identities/timestamps → duplicate
detection → lock position → exact position mutation → verified-time
persistence (4.5) → immutable fill insert → day-PnL update → evidence +
booked_at + uncertainty → guarded proposal EXECUTED → COMMIT. Any failure
rolls back the whole financial completion. The delayed path (runner) and
the immediate path (executor) both converge through the bookkeeper and
verify the typed convergence result before any proposal promotion or
counter increment.

### Backend parity and documented intentional differences

Every contract test (tests/helpers/storageContract.ts) runs on both
backends. Intentional, documented differences: (a) the durable legacy
authorization additionally requires the one-time registry attestation —
the in-memory ledger IS the attested historical set for its backend;
(b) the durable save() is an INSERT-on-PK (a re-save of a classified row
cannot exist), guarded in memory by the identity-immutability checks;
(c) the in-memory expense-visibility hook (witness.hasFailedTxExpense) is
optional — when unwired, the one cross-check it enables is skipped.

### Historical compatibility

Grandfathered rows (020 stamp) keep the documented converging-evidence
path; every 024 trigger and constraint exempts them (or is NOT VALID /
fires only on new writes). Fresh 001→024, upgrade 001→016→…→023→024, and
full-migration replay ×2 are byte-inert with all NINE
mb00a_migration_ledger markers exactly one row. The LEGACY-classification
POSITIVE path is exercised only through the real migration sequence
(017 stamps, 024 registers) — the upgrade-context suite seeds pre-017
shapes and proves the classification converges.

### Threat model (accurate)

The ordinary application role cannot disable the boundary. A privileged
DBA can deliberately disable triggers/constraints/the registry — no
database-enforced integrity stops a deliberate administrator, and no claim
is made that it does. Automated tests reset fixtures with TRUNCATE
(authorized test cleanup, bypasses row triggers by definition) and own
isolated scratch databases; the production mutation permissions refuse
every financial mutation this migration forbids.

### Failure injection, concurrency, and migration verification

- Failure injection: faultAt stages (identity/duplicate/position-lock/
  position-mutation/fill-insert/pnl/evidence/status) roll the Postgres
  booking back atomically (existing suites, still green); the convergence
  suite proves a REJECTED convergence never promotes, never counts, keeps
  the repair queue and the unresolved-accounting gate closed.
- Concurrency: concurrent identical Postgres markBooked replays serialize
  (FOR UPDATE); concurrent contradictory replays — exactly one wins, the
  loser gets the typed conflict; concurrent identical in-memory bookings
  serialize through the booking chain (exactly one mutation).
- Migration verification: fresh 001→024 via the real migrate.ts; upgrade
  from the accepted R3 (001→023) state preserving every historical row
  verbatim; full-migration replay ×2 byte-inert; 9 ledger markers exactly
  one row each; 17 boundary triggers + the composite FKs + the inspection
  view installed; the mb00b_r4_integrity_inspection view surfaces nothing
  on a clean database and defines every documented inspection class.

### Fixture and flakiness investigation (§15)

One transient teardown failure was reproduced and root-caused:
`DROP DATABASE … WITH (FORCE)` racing pg pool teardown emitted an
unhandled 57P01 (idle-client terminated) that failed the NEXT test. Fix:
the shared scratch helper drops plainly first (FORCE only as a leaked-
connection fallback) and attaches an error logger to its pools (a
discarded pool's teardown termination is logged, never a crash surface —
no retry, no hidden failure path). Three consecutive full integration
runs are green after the fix.

### Regression verification (FINAL counts — supersede all earlier counts)

- TypeScript typecheck clean; ESLint clean.
- Unit suite: **99 suites / 840 tests** green.
- Integration suites (REAL PostgreSQL 16.16 + Redis 8.0.2): **8 suites /
  283 tests** green, three consecutive full runs: storageIntegrity 59,
  mb00bR2Acceptance 33, mb00bExactAccounting 32,
  mb00bR3GrandfatheredImmutability 19, mb00bR3AcceptanceBlockers 52,
  mb00bR3FinalIdentityIntegrity 51, e2e 2,
  **mb00bR4FinancialIntegrity 36 (new — the composite adversarial matrix
  + migration paths + the registered legacy classification sequence)**.
- New unit suites: **mb00bR4AccountingContract 11** (the truth table on
  both persistence paths, verified-time immutability, day-probe
  uncertainty semantics, gate behavior), **mb00bR4Convergence 8** (the
  convergence contract: REJECTED never promotes/counts, witness-less
  explicit refusal, identity-bound authorization, idempotent repeat,
  in-memory serialization, explicit kinds).
- The five pre-R4 integration suites run against their own migration
  context (001→023) in isolated scratch databases: their historical
  fixtures (LEGACY fills, evidence-less canonical BOOKED rows, pre-binding
  expense shapes) are exactly the shapes 024 forbids BY DESIGN for new
  writes; the COMPOSITE 001→024 boundary is verified by the R4 suite.
- CI is asserted on the exact final commit; the PR body carries the run
  URL and per-check evidence.

### Boundary compliance

PR #2 remains OPEN and UNMERGED; MB-00C has not started; production
automatic reconciliation remains prohibited (the A-03 boundary untouched,
the runner unscheduled); live trading remains unauthorized; migrations
001–023 are UNCHANGED (git-verified); no financial protections were
weakened (every refusal above ADDS a boundary); no credentials or secrets
introduced (the diff was scanned for token/key material — zero matches);
the CI workflow contains no skipped or continue-on-error paths.

## 12-R5 — Targeted Transactional Completion and Final Acceptance

Status: **IMPLEMENTATION COMPLETE — AWAITING INDEPENDENT ACCEPTANCE** (not
self-certified; the acceptance verdict belongs to the independent re-audit).

The independent review of the migration-024 state identified five remaining
weaknesses in the RECONCILIATION CONVERGENCE PATH and the daily accounting
probe — the layers the previous revisions verified only per-operation, not
per-transaction. This revision closes them with NO new migration: the fix is
transactional structure in the application layer (one authoritative
convergence transaction on both backends) plus one probe window. Every
existing boundary (migrations 001–024, the A-03 authorization gate, the
canonical bookkeeper's own transaction) is preserved verbatim.

### Findings → root causes → fixes

**R5-01 — financial convergence was NOT atomic (classification and proposal
promotion in separate operations).**
Root cause: the runner's convergence branches called
`markLegacyBooked`/`markBooked` (one transaction) and then promoted the
proposal with separate store calls (`updateStatus`, `proposals.updateStatus`)
— a crash between them left a CLASSIFIED execution with an UNPROMOTED
proposal (and, in the immediate executor path, a converged classification
with no promotion at all). Fix: a NEW authoritative store operation
`ExecutionStore.convergeReconciliation(input, promotion?)` — ONE transaction
(Postgres: BEGIN; `SELECT … FOR UPDATE` on the execution row AND the proposal
row; quarantine/proposal-state/A-02 validation; the identity-bound
registry-guarded LEGACY classification UPDATE (byte-identical to
`markLegacyBooked`, plus the network-confirmation finalization
`status='CONFIRMED'` in the SAME statement — migration 022's state machine
validates the NEW row, so classification + CONFIRMED land atomically) or the
byte-identical markBooked COALESCE update; the GUARDED proposal promotion
(`UPDATE … WHERE status IN ('APPROVED','SUBMITTED','UNKNOWN','CONFIRMED')`)
only after the financial convergence is established; affected-row
verification (execution AND proposal re-read before COMMIT); COMMIT — any
failure, refusal or fault ROLLS THE WHOLE CONVERGENCE BACK. The in-memory
backend reproduces the contract with full validation, one synchronous
event-loop-atomic write section and pre-state snapshot restore (see R5-04's
capture/restore capability). The runner and the immediate executor path both
converge ONLY through this operation now (`promoteProposalAfterVerified-
Convergence` is REMOVED — the promotion is inside the transaction); the
`faultAt` fault seam (`lock|validate|classification|promotion|verify|commit`)
proves rollback at every stage on both backends. The
bookkeeper's fresh booking (its own transaction: positions, ledger fill, PnL,
evidence, status, promotion) is unchanged — the convergence then VERIFIES the
persisted completion idempotently (never duplicating accounting, never
applying a fill twice).

**R5-02 — a refused proposal promotion was reported as RESOLVED.**
Root cause: `promoteProposalAfterVerifiedConvergence` fell through to
`result.resolved += 1` when the proposal was missing or in a non-bookable
state. Fix: the convergence validates the proposal BEFORE any write and
returns explicit typed refusals (`PROPOSAL_NOT_FOUND`,
`PROPOSAL_NOT_BOOKABLE(status=…)`, `NO_PROMOTION_TARGET`,
`NO_LEGACY_LEDGER_WITNESS`, `NO_IDENTITY_BOUND_REGISTERED_LEGACY_EVIDENCE`,
`BOOKING_EXECUTION_QUARANTINED`); a zero-row promotion is re-read under the
held row lock — EXECUTED is the idempotent no-op, anything else is a refusal
that rolls the whole convergence back. The runner counts `resolved` (and
`booked`) ONLY after a committed `CONVERGED` result; every refusal increments
`bookingFailures`/`errors` and logs the typed reason, leaving the unresolved
obligation visible (`countUnresolvedAccounting`, the repair queue and the
day-completeness probe all still see it).

**R5-03 — uncertain failed-fee timing was scoped to ONE accounting date.**
Root cause: both day-completeness probes counted `accounting_date_uncertain`
expenses only on the probed date, while a fee with no chain-verified failure
time (B-08 submission-date policy) can belong to the recorded day OR the
adjacent UTC day (submitted just before midnight, landed just after). Fix:
ONE explicit uncertainty window, consistent with the existing uncertain-SELL
policy (`countUncertainTiming(yesterday)` — the same one-day look-back): an
uncertain failed fee recorded on date D is in scope for the probes of D and
D+1 (window `[X−1, X]` for a probe of X; a fee can never precede its
submission, so earlier days are never affected). Daily SUMS stay assigned to
the RECORDED date (never moved); an uncertain fee in the window keeps the day
UNKNOWN — missing or uncertain fees are never silently treated as zero.
Implemented in BOTH probes (`PostgresPnlStore.getDayAccountingStatus` SQL
window, `InMemoryPnlStore.getDayAccountingStatus` journal window) with the
shared `shiftUtcDate` helper (pure UTC arithmetic, strictly validated).
Both potentially affected day checks BLOCK NEW EXPOSURE: the midnight-straddle
probes return UNKNOWN and the entry gate refuses with ACCOUNTING_INCOMPLETE
(proven through `evaluateRisk` on both backends).

**R5-04 — the in-memory accounting operation was not failure-safe.**
Root cause: serialization (the R4-06 booking chain) ordered the mutations but
could not UNDO them — a failure at the PnL, evidence or proposal stage left
position/PnL/execution/proposal mutations half-applied (the code itself
documented "memory cannot roll back"). Fix: the `RollbackCapableStore`
capability (`captureRollbackState()` / `restoreRollbackState()`) implemented
by ALL four in-memory stores (position ledger incl. the fill list, exact PnL
store incl. both journals, execution store, proposal store — deep,
per-entry copies). `InMemoryFillBookkeeper.applyConfirmedFillLocked` captures
every store before the FIRST mutation and restores ALL of them (plus the
booked-set marker) on ANY failure — the observable end state after a failure
is byte-identical to the pre-booking state, matching the Postgres rollback
semantics. A store that cannot offer the capability is a fail-closed refusal
(`BOOKING_ROLLBACK_UNSUPPORTED`) BEFORE any mutation. Fault injection at
EVERY mutation boundary (position-lock, position-mutation, pnl, evidence,
status) proves the FULL snapshot unchanged for BUY and SELL.

**R5-05 — prior acceptance suites ran only against the pre-024 schema.**
Fix: the COMPLETE shared storage acceptance contract
(`defineProposalStoreContract` + `defineExecutionStoreContract`, every
assertion unchanged) now ALSO runs against a fresh 001→024 scratch database
(`postgres-001-024` fixtures in
`tests/integration/mb00bR5TransactionalAcceptance.test.ts`) — the historical
pinned suites (001→023 scratch DBs) are preserved unchanged. Replay
verification: THREE consecutive full migration replays over a COMPLETE
financial snapshot (executions, position_fills, positions, daily_pnl,
failed_transaction_expenses, trade_proposals, the legacy-fill registry,
migration markers) seeded THROUGH THE REAL STORES (booked BUY, booked SELL
with daily PnL, a CONFIRMED-unbooked repair row, a verified failed-fee
expense) — each replay compared byte-for-byte against the pre-replay
snapshot, and every one of the NINE `mb00a_migration_ledger` markers exactly
one row after each replay. The repair queue survives the replays unchanged.

### Concurrency verification (real PostgreSQL 16.4)

Five concurrent IDENTICAL convergences serialize — exactly one stamp write
and one promotion, the rest ALREADY_BOOKED, one fill, one proposal EXECUTED.
Concurrent CONTRADICTORY convergences — exactly one stamp commits and the
loser is ALWAYS refused, in one of two legitimate shapes: the typed A-02
conflict (when the agreeing claim committed first) or migration 024's mirror
trigger refusal (when the contradictory claim went first — the durable
boundary enforces the fill agreement directly); the persisted stamp agrees
with the ledger fill in EVERY case (the contradictory claim can never
persist). Two concurrent reconciliation passes never double-book (one fill,
one stamp, one promotion, no day-PnL row for a BUY). The pre-existing
storageIntegrity concurrent-markBooked race test had a latent ordering
assumption (it assumed the typed conflict for BOTH lock orders); its loser
assertion now accepts both refusal shapes with the reasoning documented —
the intent (exactly one winner, the loser refused, exactly one claim owns
the row) is unchanged and the durable outcome is stronger than assumed.

### Regression verification (FINAL counts — supersede all earlier counts)

- typecheck + ESLint clean; unit **102 suites / 864 tests** green (new:
  `mb00bR5Regression` 8 — the failing-first regressions for R5-01/02/03/04;
  `mb00bR5ConvergenceAtomicity` 16 — the store-level convergence contract
  with fault stages, typed refusals and rollback on the in-memory backend).
- Integration **9 suites / 327 tests** green on real PostgreSQL 16.4 + Redis
  8.0.2, THREE consecutive full runs (run 1 on a FRESH database, runs 2–3 on
  the reused database): storageIntegrity 59, mb00bExactAccounting 32,
  mb00bR2Acceptance 33, mb00bR3AcceptanceBlockers 52,
  mb00bR3FinalIdentityIntegrity 50, mb00bR3GrandfatheredImmutability 19,
  mb00bR4FinancialIntegrity 36, e2e 2, **mb00bR5TransactionalAcceptance 44
  (new: fault-injected atomic convergence on both convergence modes incl.
  the registered-LEGACY path through the real migration sequence, typed
  refusals, runner counters, the uncertainty-window probes with controls,
  the shared acceptance contracts on 001→024, three snapshot-compared
  full replays, and the concurrency matrix)**.
- Historical upgrade paths: the R2/R3/R4 upgrade suites (grandfathered and
  legacy rows preserved verbatim) plus the R5 registered-legacy migration
  sequence (001→016 → seed → 017→024 — the only way registered legacy fills
  can exist) all green.
- No credentials or secrets introduced; migrations 001–024 untouched (no new
  migration was needed — the closure is transactional structure).

### Boundary compliance

PR #2 remains OPEN and UNMERGED; MB-00C has not started; production
automatic reconciliation remains prohibited (the A-03 boundary untouched —
the runner still refuses booking without the explicit non-production flag
and stays unscheduled); live trading remains unauthorized; migrations
001–024 are UNCHANGED; no financial protections were weakened (the
convergence transaction ADDS a boundary — classification and promotion are
now atomic; the probe window ADDS a boundary — uncertain fees can no longer
conceal on the adjacent day); no credentials or secrets introduced; the CI
workflow contains no skipped or continue-on-error paths.

## 13-R6. MB-00B-R6 — Transaction Isolation and Final Financial Acceptance

Status: **IMPLEMENTATION COMPLETE — AWAITING INDEPENDENT ACCEPTANCE** (not
self-certified; the acceptance verdict belongs to the independent re-audit).

The independent review of the R5 in-memory rollback implementation identified
one suspected transaction-isolation defect (R6-01): a failed booking's
whole-store snapshot restore could erase an unrelated concurrent operation's
committed changes, because the R4-06 `bookingChain` serializes only ONE
bookkeeper instance's OWN bookings. The finding was treated as a suspected
defect, REPRODUCED deterministically (nine red tests, controlled promises,
explicit execution ordering — no sleeps, no probabilistic stress), and closed
with the smallest architectural correction that enforces the required
guarantees: ONE shared accounting transaction gate across the participating
in-memory stores. NO migration was needed; migrations 001–024 are UNCHANGED;
the PostgreSQL backend is UNCHANGED (its transaction contract was
independently re-verified, §13-R6 Phase D below).

### Baseline

- Authoritative audited HEAD: `4776e5b151bda793ad6aeb480e6045c867f5057c`
  (verified live against PR #2 on GitHub — HEAD matched exactly; PR open,
  unmerged, mergeable_state clean).
- Verified GitHub CI run for that HEAD:
  https://github.com/ibis01/meme-trading-bot/actions/runs/50368691327
- Baseline suites reproduced locally on PostgreSQL 16.4 + Redis 8.12.2:
  typecheck + ESLint clean; unit **101 suites / 864 tests** green;
  integration **9 suites / 327 tests** green. (Suite-count reconciliation:
  see "Unit-suite count reconciliation" below.)

### Phase A — concurrency ownership matrix (in-memory backend)

| Operation (source) | Stores mutated | Synchronization | Suspension points inside the mutation sequence |
| --- | --- | --- | --- |
| Booking envelope — `InMemoryFillBookkeeper.applyConfirmedFillLocked` (src/execution/fillBookkeeper.ts) | positions (`openExact`/`closeExact`), pnl (`bookExact`, SELL), executions (`markBooked`), proposals (`updateStatus`) | R4-06 `bookingChain` — PER-INSTANCE only | YES — awaits between position → PnL → evidence → status stages; whole-store snapshots captured before the first mutation and restored on ANY failure (R5-04) |
| Immediate confirm — `TradeExecutor` (src/execution/executor.ts:291-347) | executions (`save`), proposals (`updateStatus` CONFIRMED/SUBMITTED/UNKNOWN/FAILED), failed-fee expenses → pnl mirror, then the booking envelope | idempotency lock per tradeRequestId only | YES |
| Reconciliation runner — `ReconciliationRunner.resolveOne` (src/execution/reconciliationRunner.ts:159-171) | executions (`updateStatus` FAILED), proposals (`updateStatus` FAILED), failed-fee expenses → pnl mirror, then booking + `convergeReconciliation` | none beyond the shared bookkeeper's chain | YES |
| Convergence — `InMemoryExecutionStore.convergeReconciliation` (src/state/executions.ts) | executions (classification), proposals (promotion) | one synchronous event-loop-atomic write section (no awaits INSIDE the write block); snapshot+restore | YES — the legacy-witness await runs BEFORE the write section |
| Failed-fee recording — `InMemoryFailedTxExpenseStore.recordFailedTxExpense` (src/state/executions.ts) | expense ledger + pnl (`bookFailedTxFee` mirror) | none | YES — the mirror await |
| Risk engine / day-completeness probe / exit monitor (src/risk/, src/app/exitMonitor.ts:89) | READ positions, pnl, executions | none | n/a |

Production overlap that makes the suspected defect REAL (not synthetic): the
exit monitor runs `executor.execute` on its own `setInterval`
(src/app/exitMonitor.ts:254, guarded only against ITS OWN overlap) while the
signal loop runs `executor.execute` on the same shared stores
(src/app/signalLoop.ts:65) — one bookkeeper instance, four shared stores
(src/app/bootstrap.ts; src/app/productionBootstrap.ts wires the same for the
memory backend). The R4-06 bookingChain cannot serialize the executor's
independent status/expense writes against another execution's booking
envelope; the runner (the MB-00C component, exercised by 27 test suites)
overlaps the same way.

Phase A answers (required by the work package):

1. Shared store instances: the executor, the runner, the bookkeeper(s), the
   witness and the probes all share the SAME four store instances per
   backend cluster (composition roots above).
2. Independent synchronization mechanisms: the executor's idempotency lock
   (per trade request), the bookkeeper's per-instance `bookingChain` — neither
   covers another component's store writes.
3. Async suspension points: EVERY mutation sequence listed above contains at
   least one `await` between its first and last mutation (matrix column 4).
4. Readers observing partial state: YES (reproduced — B6 baseline showed a
   position mutated with no booking evidence).
5. A failed transaction overwriting a successful concurrent operation: YES
   (reproduced — B4 baseline erased a SUCCESSFULLY booked concurrent
   booking's fill, stamp and promotion).
6. Multiple bookkeepers against shared state: possible (two instances share
   the same stores in the test matrix; nothing in the architecture prevents
   it) — the per-instance chain does not protect it (reproduced).
7. Reconciliation overlapping ordinary execution: YES (both run on timers /
   passes over the same stores; no mutual exclusion existed).

### Phase B — deterministic reproduction (written BEFORE the fix)

New suite `tests/financial/mb00bR6Isolation.test.ts` — 11 tests, controlled
promises and a first-call-only barrier inside the booking envelope pin the
exact interleaving: booking A is paused AFTER its rollback snapshots are
captured, an unrelated legitimate operation B commits through the REAL
production pathway, A resumes and fails, A's rollback runs.

Baseline results on the audited HEAD `4776e5b1` (RED = defect reproduced):

| Test | Invariant | Baseline result | Reproduced? |
| --- | --- | --- | --- |
| B1 unrelated execution-store mutation survives | the executor-style CONFIRMED write keeps its `error` evidence | ERASED by the restore (`Expected "executor-write", Received undefined`) | REPRODUCED |
| B2 independent proposal transition survives | the restore never resurrects an obsolete status | RESTORED to the obsolete `CONFIRMED` (`Expected "SUBMITTED"`) | REPRODUCED |
| B3 failed-fee accounting survives | the immutable expense record AND its day mirror stay | record kept, day mirror ERASED (`Expected 5000n, Received 0n`) — ledger/aggregate divergence | REPRODUCED |
| B4 identical replays, two bookkeepers | exactly one fill; the replay is a no-op | the SUCCESSFUL concurrent booking ERASED wholesale (`position: null`) — a phantom success returned to its caller | REPRODUCED |
| B4 contradictory evidence, two bookkeepers | exactly one claim wins, the loser refused | same whole-store erasure (`position: null`) | REPRODUCED |
| B4 one success + one failure | the failure erases nothing of the success | B's committed position/fill/stamp erased | REPRODUCED |
| B5 convergence under a failing booking | the committed convergence (classification + promotion) survives | convergence effects erased; convergence result was already returned CONVERGED to its caller | REPRODUCED |
| B5 CONTROL (no injected failure) | both operations persist | (control — passes on baseline) | not applicable |
| B6 reader isolation | readers observe only a committed boundary state (fully pre or fully post) | PARTIAL state observed (position mutated, execution unstamped) | REPRODUCED |
| B6 CONTROL (entry gate fail-closed) | the unresolved gate refuses on the observed state | (control — passes on baseline) | not applicable |
| B7 rollback failure behavior | best-effort complete restore, ORIGINAL error surfaces, further bookings refused | the restore failure REPLACED the original error (`RESTORE_MECHANISM_FAILURE` instead of `FAULT_INJECTED:evidence`) and no refusal latch existed | REPRODUCED |

RED run summary: **9 of 11 failed on the audited baseline** (the 2 passing
tests are the controls, which prove the fail-closed directions that already
held). R6-01 is CONFIRMED as a structural defect of the R5 implementation —
not disproved.

### Phase C — the architectural correction

**One shared accounting transaction gate** (new module
`src/state/inMemoryAccountingGate.ts`, ~210 lines, no dependencies — Node's
built-in `async_hooks.AsyncLocalStorage` only):

- `createAccountingGate(name)` — an AsyncLocalStorage-based REENTRANT async
  mutex. `runExclusive` is the TRANSACTION BOUNDARY (the outermost envelope:
  the booking, the convergence); `runInTransaction` is what every store
  method runs through (inline when already inside the transaction's async
  context, enqueued otherwise). The gate's promise-chain keeps advancing
  after a failed transaction (R4-06 parity: a failure never poisons the
  gate), and the returned promise is deliberately detached from the
  transaction's async context so a caller's continuation cannot bypass the
  queue after the boundary has closed.
- `sharedInMemoryAccountingGate` — the module-level DEFAULT cluster gate.
  Every in-memory store constructed WITHOUT an explicit gate participates in
  it, so the production composition roots (which construct the stores
  independently) get ONE coherent boundary with ZERO wiring changes. A store
  CAN be constructed with an explicit gate to form an isolated cluster.
- `applyAccountingGate(instance, gate)` — wraps every ASYNC method of the
  store's prototype (instance own-properties; the AsyncFunction check keeps
  synchronous methods' synchronous contract; a documented skip list covers
  the sync methods production always calls from an already-gated context —
  capture/restore, the synchronous promotion pair, the internal helpers).
  Reads AND writes are gated: a reader (risk engine, probes, exit monitor)
  queues behind an active transaction and observes only a committed boundary
  state — the in-memory analogue of the PostgreSQL transaction snapshot.
- The booking envelope (`applyConfirmedFill`) runs
  `snapshot → mutations → commit/restore` inside ONE `gate.runExclusive`
  section. Because NO unrelated writer can commit inside that section
  anymore, the R5 whole-store restore can never erase an independently
  committed operation, no duplicate booking can interleave (the R4-06
  read-mutate-verify guarantee now holds ACROSS instances sharing stores),
  and no reader can observe a partially applied transaction.
- Gate coherence is ENFORCED, not assumed: the bookkeeper refuses (typed,
  fail closed, BEFORE any mutation) with `BOOKING_GATE_MISCONFIGURED` unless
  all four stores participate in the SAME gate; the in-memory convergence
  refuses with `GATE_MISCONFIGURED` when the promotion target's gate differs
  from the execution store's.
- B7 hardening: each rollback restore is best-effort and INDEPENDENT (a
  failing restore never aborts the remaining restores), the ORIGINAL booking
  error always surfaces (the restore failure is logged with the
  `BOOKING_ROLLBACK_COMPROMISED` event), and a compromised rollback LATCHES
  the bookkeeper fail-closed: every further booking is refused with a typed
  `BOOKING_ROLLBACK_COMPROMISED` refusal — the system refuses unsafe
  operations whose rollback integrity cannot be guaranteed.

Why NOT another per-instance mutex: the work package explicitly forbids it
and the reproduction proves why — the defect is a property of the STORE
CLUSTER (who else can write between capture and restore), not of the
bookkeeper instance. Alternatives considered: transaction-local staged
mutations with atomic publication (would require restructuring every store
mutation into synchronous intent lists — a far larger change to the same
effect, given the gate already prevents ALL interleaving), and write-set
conflict detection (cannot produce a SAFE rollback once a foreign write has
overwritten a key in the failed transaction's write set — it would have to
fail closed AFTER mutating, which is exactly the window the gate removes).
The shared gate is the smallest correction that enforces every required
guarantee: atomic financial completion, isolation from unrelated concurrent
mutations, no lost updates, no rollback of independently committed
operations, no duplicate booking, no partial proposal promotion, no
partially committed PnL, exact integer accounting (untouched — the same
lamports/base-units arithmetic), reliable failure reporting (original error
+ typed latch), and no unsafe risk authorization from intermediate state.

Phase C results: **all 11 R6 tests GREEN** on the corrected implementation;
full unit suite **102 suites / 875 tests** green; full integration suite
**9 suites / 327 tests** green (three consecutive full runs, run 1 on a
FRESH database — see Phase F); typecheck + ESLint clean; 10 consecutive
stress runs of the three concurrency suites (35 tests each) — zero flakes,
zero ordering retries.

### Before-and-after financial state comparisons (failure boundaries)

Every B test compares the FULL financial snapshot at the failure boundary
(execution record + booking classification, proposal states, position
quantities, remaining inventory cost basis via `quantityRaw`/`totalCostBasisLamports`,
fills, day PnL incl. the exact `failedTxFeesLamports` aggregate, wallet
delta fields, accounting-date attribution via the provenance fields, and the
repair-queue visibility via `countUnresolvedAccounting`):

| Observable | Baseline (R5 code) | After R6 |
| --- | --- | --- |
| Concurrent executor status write (B1) | `error` evidence ERASED | preserved verbatim |
| Concurrent proposal transition (B2) | obsolete status RESURRECTED | committed status stands |
| Failed-fee expense (B3) | record kept, day aggregate erased (divergence) | record AND aggregate intact |
| Successful concurrent booking (B4) | fill + stamp + promotion ERASED (phantom success) | intact; the replay observes `alreadyBooked` |
| Committed convergence (B5) | classification + promotion erased AFTER the caller was told CONVERGED | intact; convergence is queued behind the booking envelope |
| Mid-window reader (B6) | partial transaction visible as committed state | only fully-pre or fully-post boundary state observable |
| Rollback failure (B7) | original error swallowed, partial restore, next booking allowed | complete best-effort restore, original error surfaced, typed fail-closed refusal for all further bookings |

The R5 guarantees are preserved verbatim: a failed booking STILL rolls its
OWN mutations back to the byte-identical pre-booking state (the B tests
assert exactly that on both sides), the fault seam still proves rollback at
every stage, and the typed refusal semantics are unchanged.

### Phase D — PostgreSQL transactional reassessment (independent verification)

The R5 PostgreSQL convergence contract was re-verified by direct source
review and by the unchanged integration battery on real PostgreSQL 16.4 —
NO code change was needed or made to the PostgreSQL backend:

- Lock ordering: the canonical booking transaction locks
  executions → trade_proposals → positions (`SELECT … FOR UPDATE`,
  src/execution/fillBookkeeper.ts:397/485/689); the convergence locks
  executions → trade_proposals (src/state/executions.ts:1823/1843). BOTH
  operations use the SAME execution-first ordering — no lock-order
  inversion exists between canonical booking and reconciliation, so the
  documented concurrency matrix (five identical convergences serialize;
  contradictory convergences always lose exactly one; two reconciliation
  passes never double-book) has no deadlock window by construction.
- Rollback: every non-committed path ends in the `finally` block's ROLLBACK
  (typed refusals are decided BEFORE any write and end their no-op
  transaction with COMMIT); affected-row verification re-reads execution
  AND proposal before COMMIT.
- Typed refusals: unchanged (`PROPOSAL_NOT_FOUND`, `PROPOSAL_NOT_BOOKABLE`,
  `NO_PROMOTION_TARGET`, witness/registry refusals, quarantine); zero-row
  promotion re-reads under the held lock; EXECUTED is the idempotent no-op.
- Deadlock handling: PostgreSQL's deadlock error propagates as an error
  (counted, logged), the transaction's finally-ROLLBACK releases every lock,
  and the row stays in the repair queue — the next pass retries and
  converges idempotently (the A-02 conflict detection + COALESCE stamp make
  the retry a verified no-op, never a second application).
- Commit failures and ambiguous outcomes: a COMMIT-time connection loss
  surfaces as an error and the durable state is authoritative — any retry
  reconciles against the PERSISTED financial identity
  (`position_fills.trade_request_id` UNIQUE backstop + A-02 field-by-field
  evidence comparison + the COALESCE convergence), so an ambiguous
  completion can NEVER result in the fill being applied twice: the replay
  path re-derives, finds the ledger evidence, and converges the already-
  persisted stamp idempotently (exactly the `alreadyBooked` LEDGER/CANONICAL
  paths the runner and executor implement).
- Migration-level integrity guarantees: UNTOUCHED (migrations 001–024 have
  zero diff in this revision); no material database-level defect was
  established, so no migration correction was justified or made.

### Phase E — financial invariant verification

At every failure/concurrency boundary the full financial snapshot is
compared independently (see the table above). The standing acceptance
contracts all remain green: the R5 fault-injected atomic convergence on
both backends, the R5 uncertainty-window probes with their controls, the
shared storage acceptance contracts on the fresh 001→024 schema, the THREE
snapshot-compared full migration replays over a COMPLETE financial snapshot
(all NINE `mb00a_migration_ledger` markers exactly one row after each
replay), the concurrency matrix on real PostgreSQL, and the historical
upgrade paths (grandfathered/legacy rows preserved verbatim). Unknown
accounting evidence still cannot authorize new entries (the B6 CONTROL and
the R5-03 window probes block through `evaluateRisk`), historical records
remain immutable, and reconciliation still never invents missing financial
evidence.

### Phase F — regression and acceptance results (FINAL counts — supersede all earlier counts)

- TypeScript typecheck + ESLint: clean.
- Unit: **102 suites / 875 tests** green (new: `mb00bR6Isolation` 11 — the
  failing-first reproductions B1–B7 plus the two controls).
- Integration: **9 suites / 327 tests** green on real PostgreSQL 16.4 +
  Redis, THREE consecutive full runs (run 1 on a FRESH database — dropped,
  recreated and migrated 001→024 before the run; runs 2–3 on the reused
  database).
- Fresh-database migration sequence: `meme_bot_test` dropped/recreated and
  migrated 001→024 (all nine markers exactly one row) before integration
  run 1.
- Deterministic concurrency tests: the 11 R6 isolation tests + the 16 R5
  store-level convergence-atomicity tests + the 8 R5 failing-first
  regressions — 35 tests, run TEN consecutive times (stress): 35/35 green
  on every run, zero flakes.
- Both backends: the unit battery runs the in-memory backend; the
  integration battery runs the real PostgreSQL backend (production store
  implementations, no mocks) — unchanged from R5 and re-verified.
- No assertion weakened, no silent skip, no continue-on-error path was
  introduced (the CI workflow is untouched by this revision).

**Unit-suite count reconciliation.** The R5 audit recorded "102 suites"
locally; remote CI reported 101. At the authoritative published HEAD
`4776e5b1` the repository contains EXACTLY 101 unit suites
(`jest --listTests` = 101; `git ls-tree` shows 101 unit test files + 9
integration files = 110 total), and both the local baseline reproduction
and remote CI ran 101. The 102nd suite in the R5 record was therefore a
non-published working-tree artifact of the R5 session (a scratch file that
was never committed), not a hidden or skipped suite — the published HEAD
and CI agree exactly, and after this revision BOTH count 102 (101 + the new
R6 suite) with 875 tests, verified locally and expected identically in CI
on the final SHA.

### Phase G — security and protected boundaries

PR #2 remains OPEN and UNMERGED; MB-00C has not started; production
automatic reconciliation remains prohibited (the A-03 boundary untouched);
live trading remains unauthorized; migrations 001–024 are UNCHANGED; no
risk control, transaction-identity requirement or financial methodology was
relaxed (the gate ADDS a boundary; the B7 latch ADDS a boundary); no
credentials or secrets were introduced or committed. The credential that
was exposed in a previous session's conversation transcript remains flagged
for rotation through the owner's secure channel (GitHub PAT settings); all
publication used the configured sandbox-local token file (never committed,
never printed).

### Remaining limitations

- The in-memory backend's transaction isolation is SERIALIZATION (one
  transaction at a time through the shared gate), not multi-version
  concurrency — the same model the backend already used for bookings under
  R4-06; the PostgreSQL backend keeps its native transaction semantics.
- Synchronous store methods (the event-loop-atomic pure reads and the
  capture/restore + synchronous-promotion pair) are deliberately NOT gated:
  they are event-loop atomic by construction, and every production caller
  already runs inside a gated context (documented in the gate module's skip
  list). A hypothetical future production caller of these sync methods from
  outside a gated context would not get read isolation for them — the
  convergence and booking envelopes cover every financial write path.
- The `booked` Set marker inside the bookkeeper remains per-instance (the
  DURABLE duplicate-detection authority is the execution stamp + ledger
  fill, which the shared gate now serializes across instances).
- The exit-monitor/signal-loop overlap exists by design (two timers); the
  gate makes their shared-store operations safe, it does not serialize the
  BUSINESS flows themselves.

## 13-R7. MB-00B-R7 — Verify and Close In-Memory Gate Coherence

Status: **IMPLEMENTATION COMPLETE — AWAITING INDEPENDENT ACCEPTANCE** (not
self-certified; the acceptance verdict belongs to the independent re-audit).

The independent review of the R6 delivery established that the shared
accounting-gate guarantee depends on ALL FIVE in-memory financial stores
(positions, daily PnL, executions, proposals, failed-fee expenses)
participating in ONE accounting transaction gate — while every store
constructor accepts a CUSTOM gate. This revision audits every construction
path, proves the coherence invariant with deterministic adversarial tests,
and closes every path that could combine stores across different gates or
accept a gate-less participant. NO migration was needed; migrations 001–024
are UNCHANGED; the PostgreSQL backend is UNCHANGED (its transaction
isolation is the SQL transaction itself — see the parity statement below).

### Baseline

- Authoritative audited HEAD: `0f50a79997a65cafe690a230feecb4bc85e5e53d`
  (the R6 delivery — verified live against PR #2 on GitHub: head ref
  `fix/mb-00b-exact-financial-accounting`, PR open, UNMERGED,
  mergeable_state clean).
- Verified GitHub CI run for that exact baseline SHA:
  https://github.com/ibis01/meme-trading-bot/actions/runs/50402894840 —
  both jobs GREEN (`Typecheck · Lint · Unit tests`,
  `Integration tests (Postgres + Redis)`).
- Baseline behavior reproduced locally before the fix: typecheck + ESLint
  clean; the R5/R6 concurrency suites (35 tests) green; the NEW R7
  adversarial suite ran FAILING-FIRST — exactly the six tests that pin the
  missing enforcement were RED (24 of 30 green) before any implementation
  change, then GREEN after it, with nothing else weakened.

### Phase A — the audited gate-coherence surface (every construction path)

Every call site that constructs or configures a gate, and every store
constructor, was traced (`grep` over `src/`, `scripts/`, `tests/`):

| Path | Location | Gate |
| --- | --- | --- |
| `createAccountingGate` in production code | `src/state/inMemoryAccountingGate.ts:109` (factory) and the ONE module-level call for `sharedInMemoryAccountingGate` | the shared cluster gate |
| `InMemoryPositionLedger` constructor | `src/state/positions/inMemoryLedger.ts` | custom gate allowed; default shared |
| `InMemoryPnlStore` constructor | `src/state/dailyPnl.ts` | custom gate allowed; default shared |
| `InMemoryProposalStore` constructor | `src/state/proposals.ts` | custom gate allowed; default shared |
| `InMemoryExecutionStore` constructor | `src/state/executions.ts` | custom gate allowed; default shared |
| `InMemoryFailedTxExpenseStore` constructor | `src/state/executions.ts` | custom gate allowed; default shared |
| Paper composition root (`buildPaperApp`) | `src/app/bootstrap.ts` | four financial stores, ALL default shared (no expense store: simulation failures carry no on-chain fee obligation) |
| Production composition root, memory mode (`buildProductionApp`) | `src/app/productionBootstrap.ts` | five financial stores, ALL default shared; the day-completeness probe closure reads expenses + obligations |
| Production composition root, durable mode | `src/app/productionBootstrap.ts` | PostgreSQL stores — no gate concept (parity statement below) |
| Tests and helpers (35 files constructing stores) | `tests/` | ALL default shared (no test constructed an explicit gate before R7) |

**Confirmed gaps before the fix (all fail-open):**

1. **Convergence null-gate hole** (`InMemoryExecutionStore.convergeReconciliation`):
   the R6 check refused only a promotion target whose gate DIFFERED
   (`promoGate !== null && promoGate !== this.accountingGate`) — a target
   WITHOUT a gate was accepted and then crashed with an untyped TypeError
   on the duck-typed promotion capability, mid-envelope.
2. **The failed-fee record+mirror was unchecked** (`InMemoryFailedTxExpenseStore.
   recordFailedTxExpense`): the immutable ledger write and the PnL day
   aggregate are ONE cross-store transaction, but the wired PnL store's
   gate was never verified — a custom-gate construction split the record
   and its mirror across two isolation domains (the ledger write visible
   while the mirror is still pending: partial transaction state observable
   by read paths).
3. **The day-completeness probe wiring was unchecked** (`InMemoryPnlStore.
   wireObligations`): the probe reads the execution obligations (synchronous)
   and the expense ledger from INSIDE the PnL store's gated day checks — a
   foreign-gate executions store as the probe store would let the
   synchronous read observe a mid-booking state.
4. **No composition-root verification**: cluster coherence relied entirely
   on every constructor defaulting to the shared gate — exactly the
   "default constructor behavior only" the R7 review flagged.

### The fix — one invariant, one canonical resolver, five enforcement points

The invariant is documented at the shared gate boundary
(`src/state/inMemoryAccountingGate.ts`): EVERY cross-store in-memory
accounting operation verifies the gate identity of every participating
store BEFORE it snapshots or mutates state, and refuses fail closed with a
typed `BOOKING_GATE_MISCONFIGURED` error when a participant lacks a gate or
participates in a different gate. ONE canonical resolver
(`gateCoherence` + `gateCoherenceRefusal`) traverses the participants once
— the refusal semantics cannot diverge between boundaries. Enforcement:

1. **Booking envelope** (`InMemoryFillBookkeeper.requireSharedGate`): the
   four stores it snapshots and mutates (positions, PnL, executions,
   proposals) — refuse missing gate AND mixed gates before the envelope
   (R6 behavior, now through the canonical resolver). The FIFTH store is
   not a booking participant (never snapshotted, mutated or restored by a
   booking); its coherence is enforced at the operation that actually
   participates it (below) — a mixed-cluster booking cannot run unsoundly
   because every operation that would touch the foreign store refuses.
2. **Convergence envelope** (`convergeReconciliation`): the execution store
   and the synchronous promotion target must share the SAME gate — a
   target WITHOUT a gate is now refused too
   (`{ kind: 'REJECTED', reason: 'GATE_MISCONFIGURED' }`) BEFORE the
   snapshot/write block (fail closed, never a duck-typed crash).
3. **The failed-fee record+mirror** (`recordFailedTxExpense`): the wired
   PnL mirror target must participate in the SAME gate as the expense
   ledger — refused BEFORE the immutable ledger write, so the expense is
   never recorded without its mirror's isolation domain.
4. **The day-completeness probe wiring** (`wireObligations`): a
   gate-participating probe store on a foreign gate is refused (typed
   configuration error). A probe that participates in NO gate (the
   production closure / test stubs) cannot be verified at this boundary —
   its coherence is enforced at the composition root (below).
5. **The composition roots** (`assertCoherentAccountingCluster`): BOTH
   bootstraps verify the whole constructed cluster at startup — paper
   (four stores) and production memory mode (five stores) — so a
   misconfigured construction fails BEFORE the first financial operation.
   `buildProductionApp` now also exposes `failedTxExpenses` on
   `ProductionApp` (observability of the verified cluster member).

PostgreSQL parity statement: the durable backend has NO gate concept — its
transaction isolation is the SQL transaction (`BEGIN … COMMIT`, `SELECT …
FOR UPDATE`), so a mixed-isolation cluster cannot even be constructed
there and the `BOOKING_GATE_MISCONFIGURED` refusal is in-memory-specific BY
DESIGN. The parity contract is asserted in the R7 suite: the durable
bookkeeper, execution store and expense store expose NO gate capability
(`accountingGateOf` → null); the durable convergence IGNORES the promotion
capability parameter (R5 contract, unchanged) and is immune to the
misconfiguration class by construction.

### Adversarial tests (deterministic — no sleeps; `tests/financial/mb00bR7GateCoherence.test.ts`, 30 tests)

Every refusal case compares COMPLETE cluster snapshots (positions + fills,
PnL days, executions, proposals via the four rollback-capture capabilities,
plus the expense ledger) before and after, asserting zero partial writes.

| # | Adversarial scenario | Result after the fix |
| --- | --- | --- |
| R7-1 | All five stores share ONE explicit gate | BUY and full-position SELL bookings succeed; every store's `accountingGate` is the same instance |
| R7-2 | ONE participating store (each of positions/PnL/executions/proposals) on a foreign gate | `BOOKING_GATE_MISCONFIGURED` BEFORE any mutation: no `captureRollbackState` call, five-store snapshot byte-identical, a repeat attempt refuses identically (a configuration refusal is never a compromised-state latch) |
| R7-3 | A required participant WITHOUT a gate (each of the four) | `BOOKING_GATE_MISCONFIGURED` BEFORE any mutation; snapshot byte-identical |
| R7-4 | A mismatched-gate store during a booking snapshot/rollback window | There IS no window: the booking refuses before capturing any snapshot or restoring; the foreign-gate execution write is intact and un-erased; capture/restore spies prove zero envelope activity |
| R7-5 | A failed booking with coherent gates | Fault injection at every in-memory mutation stage (BUY: position-lock/position-mutation/evidence/status; SELL: pnl/evidence/status) restores the COMPLETE five-store state byte-identically; a retry on a fresh bookkeeper then succeeds |
| R7-6 | A rollback failure | The ORIGINAL booking fault surfaces; the latch (`BOOKING_ROLLBACK_COMPROMISED`) stays active and every further booking is refused BEFORE any snapshot or mutation |
| R7-7 | Reconciliation with mismatched gates | The convergence returns `{ kind: 'REJECTED', reason: 'GATE_MISCONFIGURED' }` (both CANONICAL and LEGACY modes, and for a gate-LESS promotion target); a full `ReconciliationRunner` pass over a mixed cluster reports `resolved=0, booked=0` with `bookingFailures=1` and the execution/proposal state unchanged |
| R7-8 | Both composition roots | `buildPaperApp` (four stores) and `buildProductionApp` memory mode (five stores incl. the now-exposed `failedTxExpenses`) construct a one-gate cluster — enforced by the startup assertion, which also refuses a mixed cluster and a gate-less participant directly |
| R7-9 | The fifth store's cross-store operation + durable parity | A foreign-gate PnL mirror target (either side) refuses the record BEFORE the ledger write (ledger AND day aggregate empty); the coherent control writes both; the PostgreSQL stores expose NO gate capability; the probe wiring refuses a foreign-gate probe store |

### Verification (exact counts)

- TypeScript typecheck + full ESLint: clean.
- Unit: **103 suites / 905 tests** green (102 + the new R7 suite;
  875 + 30).
- Integration on a FRESH database (dropped/recreated `meme_bot_test`,
  real PostgreSQL 16.4 + Redis 8.0.2, CI-shaped env):
  **9 suites / 327 tests** green.
- Determinism: the R7 suite ran **10 consecutive times** — 30/30 green on
  every run; the R5/R6 concurrency suites (35 tests) ran 5 consecutive
  times — green on every run. No sleeps, no probabilistic stress: explicit
  ordering, deferred promises and jest spies only.
- Migrations 001–024: UNTOUCHED by this revision (the durable backend is
  unchanged; the R5 integration battery still covers fresh/upgrade/replay
  on the same schema).

### Security and protected boundaries

PR #2 remains OPEN and UNMERGED; MB-00C has not started; production
automatic reconciliation remains prohibited (the A-03 boundary untouched);
live trading remains unauthorized; migrations 001–024 are UNCHANGED; no
risk control was relaxed (every coherence refusal ADDS a fail-closed
boundary); no credentials or secrets were introduced or committed; the
previously exposed credential remains flagged for rotation through the
owner's secure channel; all publication uses the configured authentication.

### Remaining limitations

- The coherence enforcement is BY OPERATION (each cross-store operation
  verifies its own participants) plus BY COMPOSITION ROOT (the bootstraps
  verify the whole cluster). Stores constructed with explicit gates into
  coherent ISOLATED clusters remain supported (the documented R6 design);
  any cross-store operation that would bridge two clusters refuses.
- A probe that participates in NO gate (a plain closure) cannot be
  gate-verified at `wireObligations`; the production composition roots
  assert the full cluster coherence at startup, and the production probe
  closure reads ONLY gate-participating stores through gated (or
  event-loop-atomic) methods.
- The durable backend intentionally has no gate-identity refusal (parity
  statement above); if a future durable-side construction gained gate-like
  isolation domains, that backend would need its own coherence contract.

## 13. Four-line conclusion

```text
MB-00B: PASS
EXACT FINANCIAL ACCOUNTING: ACCEPTED
PRODUCTION AUTOMATIC RECONCILIATION: NOT AUTHORIZED
LIVE TRADING: NOT AUTHORIZED
```
