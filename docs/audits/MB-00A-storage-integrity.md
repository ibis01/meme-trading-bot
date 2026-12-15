# MB-00A — Compilation and Database Integrity (Audit)

Milestone: **MB-00A**
Repository: `ibis01/meme-trading-bot`
Baseline commit: `a50b1b1d` ("Stage 0 foundations: SELL amount model + canonical booking schema (audit C3/C4)")
Baseline failing CI run: `46130176552` (Typecheck · Lint · Unit tests — 2 TypeScript compile errors)
Delivery branch: `fix/mb-00a-storage-integrity`
Pull request: <https://github.com/ibis01/meme-trading-bot/pull/1> (**open, not merged**)
CI-green head: `dcc13d5c` — run [`49597342605`](https://github.com/ibis01/meme-trading-bot/actions/runs/49597342605):
unit job [`152730799555`](https://github.com/ibis01/meme-trading-bot/actions/runs/49597342605/job/152730799555) ✅,
integration job [`152731530351`](https://github.com/ibis01/meme-trading-bot/actions/runs/49597342605/job/152731530351) ✅

---

## 1. Scope (authorized)

1. Fix the two baseline compile errors and implement the storage contract end-to-end (no placeholder implementations).
2. SELL persistence model: BUY rows store a positive SOL amount; SELL rows store `amount_sol = NULL` plus an integer `sell_percent_bps ∈ [1, 10000]`; silent defaults (e.g. `?? 10_000`) are forbidden.
3. Corrective forward migration **016** (014/015 not rewritten), compatible with both fresh initialization and upgrade of an existing environment.
4. Regression suite including real-PostgreSQL integration tests (local green does not substitute for remote CI evidence).
5. Deliver this audit document.
6. Only MB-00A. No live trading. No automatic reconciliation booking (no fabricated accounting evidence).

## 2. Root causes fixed

### 2.1 Compile errors (the baseline CI failure)

`ReconciliationRunner` referenced `ExecutionStore.listPendingBookings()` and
`ProposalStore.getById()`; neither existed. Both were implemented on **both**
backends (in-memory and Postgres) with identical semantics:

- `listPendingBookings(limit)` — the persistent repair queue: `CONFIRMED` +
  never canonically booked (`booked_at IS NULL`) + not yet classified
  (`booking_state IS NULL`), deterministic `executed_at ASC`, bounded.
- `getById(id)` — explicit hit/miss (null) on both stores.

### 2.2 SELL sizing contract (audit C4)

The old model forced `amount_sol > 0` on every proposal, so a SELL could only
be stored with a fabricated SOL amount. MB-00A makes the contract
side-discriminated at every layer:

| Layer | Mechanism |
|---|---|
| Types | `TradeProposal` / `Signal` / `ExecutionRequest`: `amountSol` BUY-only; `sellPercentBps` SELL-only, integer 1..10000 |
| Pure validation | `src/risk/sizing.ts` `validateTradeSizing()` — zero SOL is never a sizing instruction; contradictory sizing rejected with `INVALID_AMOUNT_SOL` / `INVALID_SELL_PERCENT_BPS` / `CONTRADICTORY_SIZING` |
| Admission | risk engine (final authority, Rule 6) and orchestrator reject before any store write; rejection evidence persisted, the violating proposal row is NOT |
| Persistence | both proposal stores throw `PROPOSAL_SIZING_INVALID:*` before any INSERT; Postgres deserialization trusts the constraint-guarded **columns**, never the JSON blob |
| Database | `trade_proposals_side_amount_check` (migration 016, tightened over 014) rejects contradictory rows at the SQL level (SQLSTATE 23514, proven by integration tests) |
| Execution | executor Stage 4.5 fail-closed re-check; live provider re-checks BUY sizing; SELL requests carry no SOL amount at all |

Every SELL producer (exit monitor, manual SELL) now emits explicit
`sellPercentBps` (full close = `10_000`) as sizing evidence. No `?? 10_000`
fallback exists anywhere in the SELL path; the only 10000 default is the
documented migration normalization of historical rows (see §3).

### 2.3 Booking-evidence classification (Gate 1a §6)

Migration 015 added `booked_at`, which makes every pre-015 `CONFIRMED` row
read as "unbooked" and therefore re-bookable by the repair queue — a silent
double-booking hazard. Migration **016** (new, forward-only, idempotent;
014/015 untouched) classifies each execution from **verifiable evidence
only**:

- `BOOKED` — canonical evidence exists (`booked_at` set by the bookkeeper
  transaction). The real timestamp is never rewritten.
- `BOOKED_LEGACY` — a `position_fills` row exists for the execution's
  `trade_request_id` and the signature columns agree whenever both are
  present. Classification only — **no booking timestamp is fabricated**.
- `UNKNOWN` — unverifiable or contradictory (e.g. mismatched signatures)
  historical rows are **quarantined**: surfaced only via
  `listBookingQuarantine()`, never in the repair queue, never auto-rebooked,
  never given a timestamp or fill amounts.
- Unclassified (`booking_state IS NULL`) + `CONFIRMED` + `booked_at IS NULL`
  is exactly the post-migration repair queue — `listPendingBookings()`.
- `markBooked()` writes evidence with COALESCE semantics (an idempotent
  re-run never overwrites real evidence); quarantined rows are immutable to
  both `markBooked` and `markLegacyBooked` on both backends.

## 3. Migration compatibility (dual path, proven by tests)

Migration 016 re-runs on every `migrate.ts` invocation (no schema-version
table exists), so it is written forward-only and idempotent:

- **Fresh init** — 001 → 016 on an empty database applies cleanly and yields
  the full side-discriminated schema (columns + CHECK constraints +
  classification columns + partial indexes).
- **Upgrade** — a 013-era schema with historical rows (legacy SELL with
  `amount_sol`, CONFIRMED rows with/without evidence, a
  contradictory-signature fill) migrates through 014/015/016: the historical
  SELL row is normalized to `amount_sol = NULL` + `sell_percent_bps = 10000`
  (014's documented full-close default, reused verbatim — never invented),
  evidence classes land in BOOKED / BOOKED_LEGACY / UNKNOWN, the repair queue
  is empty afterwards (no historical row is rebookable), and **re-applying
  016 changes nothing** (idempotency test).
- Historical rows are normalized or quarantined — never deleted, never
  back-dated, never given fabricated financial data.

## 4. Verification and evidence grading

Grades: `SOURCE_VERIFIED` < `UNIT_TEST_VERIFIED` < `INTEGRATION_TEST_VERIFIED` < `CI_VERIFIED` (highest). `NOT_VERIFIED` / `BLOCKED` where applicable.

| # | Item | Evidence | Grade |
|---|---|---|---|
| 1 | Baseline compile errors fixed; `tsc` clean | remote CI unit job green | CI_VERIFIED |
| 2 | ESLint clean | remote CI unit job green | CI_VERIFIED |
| 3 | Unit suites: 86 suites / 619 tests incl. MB-00A regression + sizing-contract suite | remote CI unit job green | CI_VERIFIED |
| 4 | Storage-contract parity (identical suite on in-memory and Postgres backends) | `tests/helpers/storageContract.ts` run by both backends; green in CI | CI_VERIFIED |
| 5 | Real-PostgreSQL integration: 45 tests — contract parity, DB-level CHECK (23514), fresh-init path, upgrade path, classification/quarantine, canonical booking E2E (BUY/SELL/PnL/repair queue), quarantine immunity | `tests/integration/storageIntegrity.test.ts`; local PostgreSQL 16.4 + remote CI integration job green | CI_VERIFIED |
| 6 | E2E: full paper tick persists every stage; state survives restart | `tests/integration/e2e.test.ts`; remote CI integration job green | CI_VERIFIED |
| 7 | Repair-queue isolation: verified/quarantined rows never rebooked | integration tests #5 + unit suite | CI_VERIFIED |
| 8 | No fabricated booking evidence anywhere (timestamps/amounts/signatures) | code review + `markLegacyBooked`/`UNKNOWN` tests | UNIT_TEST_VERIFIED |
| 9 | MB-00B blocker (raw vs display unit mixing in `PostgresFillBookkeeper`) | recorded in code (`⚠ MB-00B BLOCKER`) and pinned by integration assertions | BLOCKED (out of MB-00A scope) |
| 10 | Automatic reconciliation booking | runner implemented but deliberately **not wired** to any schedule | NOT AUTHORIZED (MB-00B/00C gate) |
| 11 | Live trading | no enablement; provider guards intact | NOT AUTHORIZED |

### 4.1 CI history (diagnosability work)

The integration CI job had never completed before this milestone (its
`needs: unit` dependency kept it skipped through every earlier failing run).
Bringing it up surfaced one genuine harness defect, now fixed and
CI-proven:

- **Root cause**: the `db:create:test` step only runs `CREATE DATABASE
  meme_bot_test` — it never migrates — and the storageIntegrity suite
  assumed a pre-migrated database (true locally only because a long-lived
  dev database carried the tables). On a fresh runner every contract query
  hit `relation "executions" does not exist`.
- **Fix** (`dcc13d5c`): both describe blocks apply the full migration set in
  `beforeAll` (every migration file is `IF NOT EXISTS`-based; idempotency
  re-verified). Reproduced against a freshly created empty database: 45/45.
- Also landed: IPv4 loopback normalization for service URLs, `::error::`
  setup annotations, and a jest failure-annotation reporter — so a red
  integration job is diagnosable from the checks page alone (this is how the
  root cause was found).

## 5. Remaining defects (recorded, not fixed — scope discipline)

1. **MB-00B blocker — raw/display unit mixing** in `PostgresFillBookkeeper`:
   BUY writes the RAW base-unit string into `positions.quantity` while SELL
   math uses DISPLAY units. MB-00A deliberately freezes the financial math;
   the integration suite pins current behavior verbatim so MB-00B's fix
   changes it visibly and deliberately, never silently. Until fixed, PG-side
   position quantities must not be trusted across a BUY→SELL sequence.
2. `migrate.ts` has no schema-version tracking — migrations re-run every
   invocation. 016 is idempotent by construction; the tracking table itself
   is deferred (follow-up housekeeping, not a financial-integrity defect).
3. The reconciliation runner is intentionally not scheduled anywhere;
   automatic booking remains unauthorized until MB-00B/00C define and test
   the policy gates.

## 6. Rollback plan

- Migration 016 is additive only (columns, CHECK constraints, partial
  indexes, classification UPDATEs). It performs no destructive DDL and never
  mutates financial values (normalization only zeroes-out contradictory
  sizing per the documented 014 default). Reverting the branch restores the
  baseline schema exactly; classification columns may remain (harmless, NULL
  by default for new rows) or be dropped with three `ALTER TABLE` statements.
- Scratch-database tests create and drop their own databases
  (`mb00a_fresh_*`, `mb00a_upg_*`); the test suite truncates only the test
  database, never production data.
- The repair queue semantics revert cleanly: with the branch reverted, the
  pre-015 behavior (blanket `booked_at IS NULL` scan) resumes.

## 7. Deliverables

- Code: `src/risk/sizing.ts` (new), `src/state/executions.ts`,
  `src/state/proposals.ts`, `src/execution/reconciliationRunner.ts`,
  `src/execution/fillBookkeeper.ts`, `src/execution/executor.ts`,
  `src/execution/live.ts`, `src/execution/paper.ts`,
  `src/orchestrator/orchestrator.ts`, `src/app/exitMonitor.ts`,
  `src/telegram/tradeHandlers.ts`, `src/telegram/commands.ts`,
  backtest entry-sizing guards, `src/scripts/createTestDb.ts` (CI hardening).
- Migration: `db/migrations/016_mb00a_booking_classification.sql`.
- Tests: `tests/helpers/storageContract.ts` (shared contract suite),
  `tests/storageContracts.test.ts`, `tests/proposalSizing.test.ts`,
  `tests/integration/storageIntegrity.test.ts`,
  `tests/integration/annotationReporter.js`, updated fixtures in 6 unit
  suites.
- CI: `jest.integration.config.js` failure-annotation reporting.

---

## 8. Four-line conclusion

```text
MB-00A: PASS
FINANCIAL ACCOUNTING: NOT YET ACCEPTED
AUTOMATIC RECONCILIATION: NOT AUTHORIZED
LIVE TRADING: NOT AUTHORIZED
```
