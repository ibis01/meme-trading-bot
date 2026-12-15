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

**Revision 2 (2026-12-16) — independent acceptance corrections.** PR #1 was
independently reviewed at commit `daccebeb` (remote CI run
[`49599115435`](https://github.com/ibis01/meme-trading-bot/actions/runs/49599115435)
independently verified green). Four targeted corrections were applied to the
same PR branch — MB-00A was NOT restarted; see **§8 Acceptance corrections**
for the per-item evidence. Final head: see §8.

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
- `markBooked()` writes evidence with COALESCE semantics (an identical
  replay is idempotent and never overwrites real evidence). Acceptance
  correction **A-02** hardened this further: a replay carrying
  CONTRADICTORY immutable evidence (different SOL amount, token amount,
  raw base-unit quantity or side) now rejects with a typed
  `BookingEvidenceConflictError` on **both** backends, before any write —
  the original evidence is preserved verbatim. The conflict rules live in
  one shared function (`detectBookingEvidenceConflicts`) used verbatim by
  the in-memory and Postgres implementations; the Postgres path additionally
  takes a `SELECT ... FOR UPDATE` row lock so concurrent replays serialize
  (identical replays no-op, contradictory replays fail closed). Quarantined
  rows remain silently immutable to `markBooked` and `markLegacyBooked` —
  the quarantine check precedes conflict detection.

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

### 3.1 Why the historical upgrade fixture uses POSITIVE-SOL SELL rows (A-04)

The original schema (migration 001) declared
`amount_sol NUMERIC NOT NULL CHECK (amount_sol > 0)`. Under that constraint
a zero-SOL row — and a NULL row — could **never be persisted at all**: SELL
writes under 001 crashed on insert (audit C4; 014's remark about "SELL rows
carrying amount_sol = 0" describes the shape the application code *attempted*,
not a shape that exists in storage). Positive `amount_sol` is therefore the
only shape a historical SELL row can have, which is what the upgrade fixture
inserts and what the 016 normalization rewrites to the side-discriminated
contract (`amount_sol = NULL` + integer bps).

### 3.2 Replay safety: durable one-time classification (A-01)

Acceptance review identified that the original 016 classification re-ran on
every replay and would quarantine CONFIRMED executions legitimately created
AFTER the upgrade (still unbooked, still unclassified). Correction A-01
replaced the wall-clock-free-but-unbounded classification with a **durable
one-time mechanism**:

- A new table `mb00a_migration_ledger` holds a marker row
  (`id = '016_mb00a_booking_classification'`) whose existence means "the
  historical classification has already been applied to this database".
- The BOOKED / BOOKED_LEGACY / UNKNOWN classification statements now run
  inside a guarded `DO` block: they execute **only while the marker is
  absent**, and the marker `INSERT` commits in the same transaction.
- **No wall-clock cutoff is used** — the guard is the marker row, so replays
  can never re-classify anything, regardless of when rows were created.
- **Transactional protection against partial application**: `migrate.ts`
  sends the entire file as one parameterless multi-statement query (simple
  query protocol), which PostgreSQL executes in a single implicit
  transaction. Any failing statement aborts the whole file, including the
  marker insert — a half-applied classification is impossible.
- Regression test (real PostgreSQL): apply through 016 → insert a new
  legitimate CONFIRMED unbooked execution → reapply the full migration
  runner (twice) → the new row stays unclassified and in
  `listPendingBookings()`, historical quarantined rows stay exactly as
  classified, and the marker exists exactly once.

### 3.3 Supported upgrade assumptions (A-04)

1. The environment is at schema ≤ 013, or already carries 014/015/016 —
   every statement is `IF NOT EXISTS` / `IF EXISTS` based and re-runs
   harmlessly; the classification itself runs exactly once (§3.2).
2. Migrations are applied at deploy time, **before** the bot process resumes
   creating CONFIRMED executions: the one-time classification is correct for
   the rows that existed when the marker was first stamped.
3. No wall-clock cutoff, no row deletion, no fabricated evidence — the
   classification set is defined by verifiable evidence only.
4. `mb00a_migration_ledger` is narrowly scoped to the MB-00A classification;
   it is NOT a general schema-version tracker (that remains deferred
   housekeeping, §5).

## 4. Verification and evidence grading

Grades: `SOURCE_VERIFIED` < `UNIT_TEST_VERIFIED` < `INTEGRATION_TEST_VERIFIED` < `CI_VERIFIED` (highest). `NOT_VERIFIED` / `BLOCKED` where applicable.

| # | Item | Evidence | Grade |
|---|---|---|---|
| 1 | Baseline compile errors fixed; `tsc` clean | remote CI unit job green | CI_VERIFIED |
| 2 | ESLint clean | remote CI unit job green | CI_VERIFIED |
| 3 | Unit suites: 86 suites / 628 tests incl. MB-00A regression + sizing-contract suite + A-01/A-02/A-03 additions | remote CI unit job green | CI_VERIFIED |
| 4 | Storage-contract parity (identical suite on in-memory and Postgres backends, incl. A-02 replay/conflict rules) | `tests/helpers/storageContract.ts` run by both backends; green in CI | CI_VERIFIED |
| 5 | Real-PostgreSQL integration: 58 tests — contract parity, DB-level CHECK (23514), fresh-init path, upgrade path, classification/quarantine, **A-01 replay-safety regression**, canonical booking E2E (BUY/SELL/PnL/repair queue), quarantine immunity, **A-02 identical/contradictory/concurrent replay semantics**, **A-03 default fail-closed booking** | `tests/integration/storageIntegrity.test.ts`; local PostgreSQL 16.4 + remote CI integration job green | CI_VERIFIED |
| 6 | E2E: full paper tick persists every stage; state survives restart | `tests/integration/e2e.test.ts`; remote CI integration job green | CI_VERIFIED |
| 7 | Repair-queue isolation: verified/quarantined rows never rebooked | integration tests #5 + unit suite | CI_VERIFIED |
| 8 | No fabricated booking evidence anywhere (timestamps/amounts/signatures); contradictory evidence rejected, never overwritten | code review + A-02 conflict tests on both backends | CI_VERIFIED |
| 9 | MB-00B blocker (raw vs display unit mixing in `PostgresFillBookkeeper`) | recorded in code (`⚠ MB-00B BLOCKER`) and pinned by integration assertions | BLOCKED (out of MB-00A scope) |
| 10 | Automatic reconciliation booking | **A-03**: fail-closed authorization boundary — runner defaults to refuse booking; production refuses even an explicit flag; not wired to any schedule | NOT AUTHORIZED (MB-00B/00C gate) |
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
2. `migrate.ts` has no general schema-version tracking — migrations re-run
   every invocation. 016's classification is now guarded by the durable
   `mb00a_migration_ledger` marker (A-01), which makes the integrity-relevant
   part replay-safe; a general version-tracking table remains deferred
   housekeeping, not a financial-integrity defect.
3. The reconciliation runner remains intentionally not scheduled anywhere;
   since **A-03** it additionally carries an explicit fail-closed booking
   authorization boundary (default refuse; production refuses even an
   explicit flag). Automatic booking stays unauthorized until MB-00B/00C
   define and test the policy gates AND are independently accepted.

## 6. Rollback plan

**Reverting application code does NOT reverse database migrations.** Migrations
are forward-only and `migrate.ts` re-runs every file on every invocation, so
after any deploy of this branch (or any later revert of it) the following
database changes PERSIST until someone explicitly reverses them in SQL:

- migration 016's DDL (`booking_state` column + CHECK, tightened
  `trade_proposals` constraint, `mb00a_migration_ledger`, partial index),
- the one-time historical classification data (BOOKED / BOOKED_LEGACY /
  UNKNOWN stamps and the SELL sizing normalization),
- the ledger marker row.

A code revert therefore restores the OLD application binaries, but NOT the
old schema or the old row classifications. What a revert does NOT do:

- it does not un-quarantine UNKNOWN rows, un-classify BOOKED/BOOKED_LEGACY
  rows, or restore normalized `trade_proposals` sizing values (the original
  contradictory shapes are unrecoverable — they were rewritten, not backed up,
  by design: keeping them would have violated the tightened CHECK);
- it does not re-enable the old blanket `booked_at IS NULL` repair-queue scan
  against already-classified rows (old code re-reading the new schema will
  see classified/quarantined rows and simply never re-book them — fail-closed
  in the safe direction).

Manual database reversal (a deliberate DBA operation, never automatic):
`DROP TABLE mb00a_migration_ledger;` then three `ALTER TABLE` statements to
drop the classification columns/constraints/index. Quarantined rows must be
resolved by a human either way.

Migration 016 performs no destructive DDL and never mutates financial values
(normalization only zeroes-out contradictory sizing per the documented 014
default). Scratch-database tests create and drop their own databases
(`mb00a_fresh_*`, `mb00a_upg_*`, `mb00a_replay_*`); the test suite truncates
only the test database, never production data.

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

## 8. Acceptance corrections (Revision 2, 2026-12-16)

PR #1 was independently reviewed at commit `daccebeb`; review items A-01
through A-04 were applied as targeted corrections on the SAME branch. MB-00A
was not restarted, financial accounting mathematics were not touched, no
financial booking evidence was fabricated, and the PR remains unmerged.

### A-01 — Migration replay safety — `IMPLEMENTED`

- `db/migrations/016_mb00a_booking_classification.sql`: the historical
  classification (BOOKED / BOOKED_LEGACY / UNKNOWN) is now guarded by a
  durable one-time marker row in the new `mb00a_migration_ledger` table.
  Replays (which `migrate.ts` performs on every invocation) never
  re-classify: post-upgrade legitimate CONFIRMED unbooked executions stay
  unclassified and in `listPendingBookings()`.
- No wall-clock cutoff — the marker is the only guard.
- Transactional protection: the file is applied as one multi-statement
  simple-query string → single implicit transaction; any failure rolls back
  classification AND marker together.
- Regression test (real PostgreSQL, scratch database `mb00a_replay_*`):
  apply through 016 → insert new legitimate CONFIRMED unbooked execution →
  reapply the full migration runner → new row remains in the pending-booking
  queue, historical quarantined rows unchanged (verified across TWO further
  full replays; marker exists exactly once).

### A-02 — Conflicting booking evidence — `IMPLEMENTED`

- `markBooked` on BOTH backends now: identical replay → idempotent no-op;
  contradictory amounts / raw quantities / side → typed
  `BookingEvidenceConflictError` (message prefixed `BOOKING_` so the runner
  routes it into the booking-failure lane); original evidence preserved
  verbatim; absence of a field is not a contradiction; missing row → no-op.
- One shared rule function (`detectBookingEvidenceConflicts`) is used
  verbatim by both backends (contract parity).
- Postgres path is race-safe: `BEGIN` → `SELECT ... FOR UPDATE` → conflict
  check → COALESCE-only `UPDATE` → `COMMIT`, so concurrent replays
  serialize (identical replays all succeed as no-ops; contradictory
  concurrent replays yield exactly one winner + one typed rejection).
- Quarantine immutability preserved: the UNKNOWN check precedes conflict
  detection — attempts to book a quarantined row remain silent no-ops.
- Tests: shared contract suite (both backends) covers identical replay,
  contradictory replay (typed error, field-level recorded-vs-replay detail,
  original evidence preserved), raw-absence tolerance, missing-row no-op,
  quarantine immutability under contradictory evidence; the real-PostgreSQL
  suite additionally proves concurrent identical replay (5 racing calls) and
  concurrent contradictory replay (exactly one winner), plus the runner-level
  conflict routing (`bookingFailures`) with evidence preserved.

### A-03 — Enforced reconciliation authorization — `IMPLEMENTED`

- `ReconciliationRunnerOptions.bookingAuthorized` (default **false**) is the
  explicit fail-closed boundary: without it the runner may reconcile statuses
  but can never write canonical accounting evidence (no
  `applyConfirmedFill`, no `markBooked`/`markLegacyBooked`, no proposal
  EXECUTED promotion). Every refusal is counted (`RunnerResult.bookingUnauthorized`)
  and logged (`RECONCILE_BOOKING_UNAUTHORIZED`), and the row stays untouched
  in the repair/unresolved queue.
- `isReconciliationBookingAuthorized()`: authorized only when the flag is
  explicitly `true` AND `NODE_ENV !== 'production'` — production refuses
  even an explicit flag until MB-00B and MB-00C are independently accepted.
- Tests explicitly enable isolated fixture execution with
  `{ bookingAuthorized: true }` (jest runs with NODE_ENV=test); the default
  refusal is proven end-to-end on real PostgreSQL (repair-queue row + usable
  fill → refused, no position_fills/daily_pnl rows, then the same fixture
  books once authorized).
- Production automatic booking remains NOT enabled.

### A-04 — Migration documentation — `IMPLEMENTED`

- Migration 016 header and audit §3.1 document why the historical upgrade
  fixture uses POSITIVE-SOL SELL rows: 001's
  `amount_sol NUMERIC NOT NULL CHECK (amount_sol > 0)` made zero-SOL (and
  NULL) rows unpersistable — SELL writes crashed on insert, so positive-SOL
  is the only historical shape that can exist.
- Audit §3.3 lists the supported upgrade assumptions (schema ≤ 013 or
  already-migrated; migrations applied at deploy time before the bot resumes;
  evidence-only classification; ledger table is not a version tracker).
- Audit §6 corrected the rollback claim: reverting application code does
  NOT automatically reverse database migrations — 016's DDL, classification
  data and marker persist; manual reversal is an explicit DBA operation and
  quarantined rows need human resolution either way.

### Revision-2 verification

- `tsc --noEmit` clean, `eslint` clean (local).
- Unit: **86 suites / 628 tests passing** (was 86/619 at `daccebeb`).
- Integration against a real server (PostgreSQL 16.4 + Redis 7, local):
  **2 suites / 58 tests passing** — `tests/integration/storageIntegrity.test.ts`
  56 tests (was 43 at `daccebeb`: +4 A-01 replay-safety regression,
  +5 A-02 replay/concurrency semantics, +1 A-03 default fail-closed
  end-to-end, +3 shared-contract A-02 additions) and
  `tests/integration/e2e.test.ts` 2 tests.
- Remote CI is required green on every push of the PR branch; the final-head
  SHA, the CI run URL and the per-item A-01…A-04 evidence are recorded in
  the acceptance comment on PR #1 (kept out of this file to avoid a
  self-referential annotation — every doc change re-triggers CI, so the
  "final" annotation would otherwise never be CI-covered).

---

## 9. Four-line conclusion

```text
MB-00A: PASS
FINANCIAL ACCOUNTING: NOT YET ACCEPTED
AUTOMATIC RECONCILIATION: NOT AUTHORIZED
LIVE TRADING: NOT AUTHORIZED
```
