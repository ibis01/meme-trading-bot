# MB-00C — Durable Pre-Broadcast Identity and Safe Reconciliation (Audit)

Milestone: **MB-00C**
Repository: `ibis01/meme-trading-bot`
Baseline commit: `b969dd7` ("Merge pull request #2: MB-00B exact financial accounting" — MB-00B accepted head `9812cc1e` merged by the maintainer; post-merge push CI run 50533217211 green on the exact merge commit).
Delivery branch: `feat/mb-00c-broadcast-attempt-identity` — pull request #3 (opened, NOT merged — automatic merging remains prohibited).
Audit-series note: this file is the per-milestone audit record for MB-00C, following the repo convention (`MB-00A-storage-integrity.md`, `MB-00B-exact-financial-accounting.md`). The same chapter, appended to the MB-00B audit document as §14, exists as commit `2178ef8` on the delivery branch local clone (push pending credential restoration; see the closing note).

Live trading: **NOT AUTHORIZED** (`TRADING_MODE=live` gate, `assertEnabled`, `PRODUCTION_STARTUP_REFUSED_NO_DURABLE_DB`, `LIVE_PROVIDER_REQUIRES_TRADING_MODE_LIVE` all intact; the new attempt-ledger requirement only ADDS a fence — `LIVE_BROADCAST_ATTEMPT_LEDGER_REQUIRED`).
Production automatic reconciliation: **NOT AUTHORIZED** (MB-00A A-03 boundary preserved verbatim: `bookingAuthorized` unchanged, production refuses even an explicit flag, the runner remains unscheduled).

---

## 1. The gap (the documented MB-00B dependency, now closed)

MB-00B left one dependency explicitly open (recorded in the executor source and in the MB-00B audit §12-R5): the `executions` row was persisted only AFTER the provider returned, so a crash between submit-start and the provider response left NO durable identity at all — only an expiring Redis idempotency lock. A timeout, a lost response or a process crash could therefore leave an invisible in-flight obligation: no signature persisted, nothing to reconcile, nothing to quarantine, and no way to prove what happened.

## 2. The state machine (one row per broadcast attempt)

New durable ledger `transaction_attempts` (migration 025, forward-only, idempotent, replay-inert; migrations 001–024 untouched):

```text
PREPARED(0) → MESSAGE_BUILT(1) → SIGNED(2) → BROADCAST_STARTED(3)
            → SIGNATURE_RETURNED(4) → AMBIGUOUS(5)
terminal:   CONFIRMED | FAILED | RELEASED | QUARANTINED   (frozen rows)
```

Facts known at each point: PREPARED binds the proposal, trade request, attempt number, provider, trading mode, PUBLIC wallet identity and idempotency key BEFORE `provider.execute()` is invoked; MESSAGE_BUILT binds the sha256 of the UNSIGNED message (set-once); SIGNED records the fact of signing (the signed material itself is NEVER logged, serialized or persisted — Rule 12); BROADCAST_STARTED is persisted BEFORE the send call; SIGNATURE_RETURNED binds the chain signature (set-once) immediately after the RPC returns. AMBIGUOUS records observed but unresolved outcomes (SUBMITTED/UNKNOWN) — **a timeout, a process crash, a missing provider response or an absent signature is NEVER treated as proof that a transaction did not land**.

Terminal semantics: CONFIRMED = authoritative chain evidence (outcome + signature + bound execution; accounting flows exclusively through the canonical MB-00B booking path); FAILED = definitive, either provably pre-submit (phase below BROADCAST_STARTED, no signature) or landed-and-failed with exact fee evidence via the MB-00B expense path; RELEASED = safe-released under a documented proof (automated release ONLY for provable pre-broadcast phases — the provider records BROADCAST_STARTED BEFORE calling `sendTransaction` and refuses to send when that write fails, so a lower phase PROVES no send was issued); QUARANTINED = evidence incomplete, contradictory or unattributable, blocking the risk gate until manual resolution.

## 3. Invariants enforced (application layer AND database boundary)

One shared transition validator (`validateAttemptTransition`, `src/state/txAttempts.ts`) is called by BOTH backends before any write, and migration 025's triggers enforce the same rules in SQL:

- **One live attempt per trade request** — a second economically equivalent attempt can never be created while an earlier attempt may have landed (partial UNIQUE index `transaction_attempts_live_unique` + store refusal `ATTEMPT_ALREADY_LIVE`). A new attempt is allowed only after a provable terminal state (FAILED-without-signature, RELEASED); CONFIRMED, FAILED-with-signature and QUARANTINED requests refuse new attempts.
- **One attempt per signature** (`transaction_attempts_signature_unique`); the executions `tx_signature` UNIQUE remains the accounting backstop.
- **Set-once identity evidence** — message hash, signature, execution binding, wallet identity; a contradiction refuses typed (`ATTEMPT_*_CONFLICT`) before any write. NULL never overwrites.
- **Monotonic lifecycle** — the phase never regresses; a broadcast implies a built message (the PREPARED→BROADCAST_STARTED jump is refused by BOTH layers — this rule was first found at the SQL layer and then mirrored into the application validator so the two agree exactly); definitive outcomes (CONFIRMED/FAILED) are set-once; terminal rows are frozen; DELETE refused; identity columns immutable.
- **Terminal requirements** — CONFIRMED requires outcome+signature+bound execution; FAILED requires the FAILED outcome; RELEASED requires the documented release proof; QUARANTINED requires a reason.
- **Concurrency** — per-request row locks + the partial unique index back the prepare path; per-attempt `SELECT … FOR UPDATE` serializes transitions; two concurrent workers processing one attempt converge exactly once (the loser re-reads terminal state and no-ops).

## 4. Write map (who writes what)

- **Executor Stage 5.5** (new, before the point of no return): `prepareAttempt` persists the PREPARED identity; a refusal here is pre-broadcast (lock released, rejection safe). At Stage 7 the executor binds the attempt to the persisted execution row and records the observed outcome (CONFIRMED/FAILED terminal; SUBMITTED/UNKNOWN → AMBIGUOUS). The duplicate-signature guard QUARANTINES the attempt (two identities claim one transaction). The post-submit UNKNOWN path binds too — the identity survives the crash.
- **Live provider** (fail-closed sequencing): MESSAGE_BUILT (+message hash) before signing; SIGNED after; BROADCAST_STARTED BEFORE `sendTransaction` — a failed persistence REFUSES the send (so a persisted phase below BROADCAST_STARTED PROVES no send was issued); SIGNATURE_RETURNED immediately after the RPC response (best-effort: a failure here cannot be refused — it is logged and healed by the execution binding + recovery). `assertEnabled` additionally refuses a live provider without the attempt ledger (`LIVE_BROADCAST_ATTEMPT_LEDGER_REQUIRED`) — live broadcast can never run without durable identity.
- **Recovery pass** (ReconciliationRunner pass 0, idempotent, NOT gated by `bookingAuthorized` — it is identity bookkeeping, never accounting): PREPARED/MESSAGE_BUILT/SIGNED → RELEASED with the proof `PROVABLY_NOT_BROADCAST:<phase>` (a signature on a pre-broadcast phase is a contract violation → QUARANTINED, never released); may-have-landed attempts converge to their execution identity — an existing execution is bound/advanced by its status, a missing one is created FROM the durable attempt identity through THE existing `Reconciler` (submission-time basis `executedAt = attempt.createdAt`), and canonical booking stays exclusively with the gated passes (`listPendingBookings` + `bookingAuthorized` + `FillBookkeeper` + `convergeReconciliation`) — no second accounting implementation exists anywhere. Contradictions (signature owned by another request/proposal) and missing proposal context QUARANTINE. `BROADCAST_STARTED` without a signature stays an aged unresolved obligation — never released, never replaced; the documented manual procedure binds a signature (set-once) and the next pass takes over.
- **Risk gate** (fail-closed, BUY-only, exits exempt — B-09 policy parity): `countUnresolvedAttempts()` counts exactly the may-have-landed phases (BROADCAST_STARTED / SIGNATURE_RETURNED / AMBIGUOUS / QUARANTINED); pre-broadcast phases are release-eligible diagnostics, not exposure. New snapshot gates: `UNRESOLVED_BROADCAST_ATTEMPT_BLOCKED` (count > 0) and `ATTEMPT_GATE_UNAVAILABLE` (probe failure or unwired gate — fails CLOSED). Both composition roots wire the store into the executor, the live provider, the runner and the risk engine; both backends implement the identical contract via the shared validator.
- **Metrics / structured diagnostics** — every transition and refusal emits a structured event (`ATTEMPT_PREPARED`, `ATTEMPT_BOUND`, `ATTEMPT_RECOVERY_*`, `ATTEMPT_QUARANTINED`, `ATTEMPT_RELEASED`, `ATTEMPT_GATE_*`, aged-obligation logs with age); `attemptRecoveryDiagnostics` reports counts by phase and the oldest unresolved age. No secrets, no signed material — signatures are public chain identifiers.

## 5. Parity and deliberate non-participation (R7 statement)

The attempt ledger deliberately does NOT join the in-memory accounting-gate cluster: it is not part of any booking envelope's snapshot/mutate/restore window, every transition is one validated mutation (one SQL transaction durable; one synchronous validation block in memory), and the crash windows between attempt writes and execution writes are healed by the idempotent recovery pass (binding is re-derived from the PERSISTED rows, never from in-flight memory). The durable backend's isolation is the SQL transaction itself. This mirrors the R7 parity statement and is asserted by tests.

## 6. Evidence (exact counts, independently re-verified on the delivered head)

- typecheck exit 0 + full ESLint exit 0 (re-run on the exact branch head).
- **Unit 106 suites / 974 tests** green (103+3 suites, 905+69 tests): the attempt-lifecycle contract (32), the executor identity chain (12), the recovery + risk-gate + production-defaults matrix (25, incl. `it.each` expansions).
- **Integration 10 suites / 349 tests** green on real PostgreSQL 16 + Redis (9+1 suites, 327+22): fresh 001→025 with the NINE historical `mb00a_migration_ledger` markers exactly one row (025 records none — the ledger is scoped to one-time DATA writes per migration 016, and 025 is pure idempotent schema; replay is byte-inert without one); the direct-SQL attack matrix (forged terminal INSERTs, evidence-carrying PREPARED inserts, identity rewrites, backwards phases, the broadcast jump, signature overwrites, execution re-binds, terminal freeze, DELETE, second live attempt, duplicate signature, duplicate (request, number)) — each refusal asserts the exact SQLSTATE (P0001 trigger / 23505 unique / 23514 CHECK) and the unchanged row; fault injection at `before-write` / `after-write` / `commit` rolls every mutation back with the row byte-identical; two-worker prepare and bind races converge exactly once; the FULL durable recovery chain (attempt → reconciler → execution row → `PostgresFillBookkeeper` booking → terminal attempt, position EXACT) on real PG; upgrade from the merged MB-00B state (001→024, historical rows preserved verbatim) and FULL-migration replay ×2 byte-inert with the boundary objects re-verified.
- The real `migrate.ts` runner (not the test helper) applied 001→025 fresh and replayed ×2 — verified again independently on this delivery: THREE runner invocations (fresh + replay ×2), the NINE historical markers remain exactly one row after each run (ids `016_mb00a_booking_classification` … `024_mb00b_r4_financial_integrity_closure`, NO `025_...` marker), the three boundary triggers and the two partial-unique indexes verified installed, 19 columns as designed.
- Determinism (prior-session record): the three MB-00C unit suites ran 3 consecutive times green and the MB-00C integration suite 2 consecutive times green (no sleeps; a latent LAYER-AGREEMENT defect — the app validator initially allowed the PREPARED→BROADCAST_STARTED jump the SQL trigger refused — was found by these tests and fixed in the APPLICATION layer so the two layers agree exactly; the DB was never weakened to pass).
- NO historical marker assertion was touched: migration 025 records NO `mb00a_migration_ledger` marker (the ledger is scoped to one-time DATA classification per migration 016 and 025 is pure idempotent schema), so the NINE historical markers (016..024) remain exactly one row each and the R4/R5 marker-count assertions stand byte-identical (R5's pinned `toHaveLength(9)` unchanged); the MB-00C integration suite additionally asserts the exact-nine marker set and that NO `025_...` marker row exists. No historical test assertion was weakened.

## 7. Remaining risks, limitations and rollback limits

- **The signature-less broadcast window** — a crash between BROADCAST_STARTED and SIGNATURE_RETURNED loses the chain identifier; the attempt stays an aged unresolved obligation that BLOCKS new exposure until an operator binds the signature by other means (wallet/provider scan — deliberately not automated). This is conservative: the obligation is visible, blocking and resolvable, never guessed.
- **Automated release is deliberately narrow** — only provable pre-broadcast phases release automatically. A signature-bearing AMBIGUOUS attempt is released only with an explicit proof payload (multi-query chain evidence such as getTransaction/getSignatureStatuses/getSignaturesForAddress after blockhash expiry is the documented procedure); the runner never invents that proof in MB-00C.
- **QUARANTINED attempts block until manual resolution** — there is no automated un-quarantine (parity with the MB-00A UNKNOWN quarantine).
- **Rollback limits** — reverting the application code does NOT reverse migration 025 (the repo's standing rule): the table and its triggers remain, which is safe (an empty new table constrains nothing historical; no historical row was rewritten; 025 records no ledger marker, so the nine historical markers stay exactly one row each). The attempt ledger is additive: removing the application module leaves the durable identities readable for manual reconciliation.
- The executor keeps the idempotency lock for SUBMITTED/UNKNOWN/FAILED attempts (Rule 24 unchanged); a retry after a RELEASED provably-never-broadcast attempt is possible only after the Redis TTL expires and creates attempt #2 under the durable uniqueness constraints.

## 8. Boundary compliance

Production automatic reconciliation remains unauthorized by default and unscheduled (A-03 untouched; the runner is still constructed only in tests; `isReconciliationBookingAuthorized` unchanged). Live trading remains NOT authorized (`TRADING_MODE=live` gate, `assertEnabled`, `PRODUCTION_STARTUP_REFUSED_NO_DURABLE_DB`, `LIVE_PROVIDER_REQUIRES_TRADING_MODE_LIVE` all intact and re-asserted; the new attempt-ledger requirement only ADDS a fence). No credentials, no secrets, no signed material in the diff. Migrations 001–024 untouched.

## 9. Delivery note (transport incident, disclosed)

The MB-00C chapter was also drafted as §14 appended to the MB-00B audit document (`docs/audits/MB-00B-exact-financial-accounting.md`), committed locally as `2178ef8` on this branch with the §14.6 marker-claim corrections described in §6. The sandbox push credential had been rotated/revoked after the prior session (HTTP 401 Bad credentials), so that commit could not be pushed by the automation; this standalone per-milestone audit file (this document) carries the identical chapter content and follows the established per-milestone audit-file convention of this repository. When a fresh credential is provisioned, `git push origin feat/mb-00c-broadcast-attempt-identity` from the delivery clone publishes the §14 append commit byte-exact (blob `5a5a739abe4f834ee68115ec863398565931ea45`). Nothing in this note weakens any control; it is a disclosure of delivery mechanics only.

---

```text
MB-00C DURABLE PRE-BROADCAST IDENTITY: IMPLEMENTATION COMPLETE — AWAITING INDEPENDENT ACCEPTANCE
PRODUCTION AUTOMATIC RECONCILIATION: NOT AUTHORIZED
LIVE TRADING: NOT AUTHORIZED
```
