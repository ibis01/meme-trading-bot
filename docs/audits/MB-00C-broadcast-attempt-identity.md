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

---

# MB-00C-R1 — Broadcast Integrity and Recovery Corrections (Audit)

Milestone: **MB-00C-R1** (correction round on the independently identified MB-00C defects)
Repository: `ibis01/meme-trading-bot`
Branch: `feat/mb-00c-broadcast-attempt-identity` — pull request #3 (open, NOT merged — automatic merging remains prohibited).
Base for this round: PR #3 head `8878c52c5c637f8c4334ddd043b68367c82fcc04` (CI run 50581522286, both jobs green).
Live trading: **NOT AUTHORIZED** (every gate asserted intact, see §R1.9). Production automatic reconciliation: **NOT AUTHORIZED** (A-03 untouched; `bookingAuthorized` unchanged; the runner remains unscheduled). No real funds, no real broadcasts — everything runs on fetch-mocked providers and real PostgreSQL 16 + Redis.

## R1.1 Method

Every finding below was independently CONFIRMED or REFUTED at source level BEFORE any correction (preflight ⑤): the full attempt-lifecycle validator, both store backends, the live provider's submit path, the RPC client's send path, the recovery pass, the reconciliation runner, the executor's Stage 5.5/7, and migration 025's triggers. Each confirmed finding then received a DETERMINISTIC FAILING-FIRST reproduction written and run against the uncorrected tree (the R1 suite failed with the corrected API missing — TypeScript refuses `claimBroadcast`/`releaseAttemptIfPhase`/`RpcSendOutcome`/the structured release evidence, 0 tests ran) before the correction was implemented. No sleeps anywhere — sequencing is proven with real SQL serialization (Promise.all over one CAS statement), explicit await ordering and the store's existing `faultAt` injection points.

## R1.2 The findings (all independently confirmed)

- **C-01 — broadcast authorization was generic idempotent progression.** `ExecutionRequest` carried no attempt id; the live provider resolved "the attempt" via `getByRequestId` (the LATEST row of the request — a stale worker would progress a REPLACEMENT attempt's row); `recordProgression('BROADCAST_STARTED')` returned SUCCESS on a duplicate (rank ≤ current = idempotent no-op), so two competing workers both treated the call as authorization to send; and the recovery pass released pre-broadcast attempts from a SCAN SNAPSHOT — `releaseAttempt` validated only "non-terminal + non-empty proof", so a release whose snapshot predated the sender's `BROADCAST_STARTED` commit succeeded FROM `BROADCAST_STARTED`, releasing an in-flight obligation.
- **C-02 — nullable send results fabricated definitive FAILED outcomes.** `sendTransaction` returned `string | null`: any HTTP failure (408/429/500/502/503/504 gateway failures) and any JSON-RPC error collapsed to `null`, which the provider mapped to `FAILED 'SEND_REJECTED_BY_RPC'` — a fabricated definitive failure for a submission that may have landed upstream, with zero-fee accounting implied.
- **C-03 — arbitrary non-empty text authorized a release.** BOTH layers (the shared validator and migration 025's trigger) required only a non-empty `release_proof`: any caller could release a `BROADCAST_STARTED`/`SIGNATURE_RETURNED`/`AMBIGUOUS` attempt with descriptive text, and direct SQL could do the same with a one-line UPDATE.
- **C-04 — the local signature was never durable.** The SIGNED progression persisted no evidence; the locally derivable transaction signature and the recent blockhash were discarded; the RPC-returned signature was accepted without an equality check; a crash between send-start and the RPC reply left recovery without any chain identifier (the "signature-less broadcast window").
- **C-05 — the extended financial recovery audit (all ten risks investigated):**
  1. CONFIRMED — crash window: the executor persisted the FAILED execution and THEN the expense; no sweep revisited FAILED rows (`listUnresolved` excludes them; the repair queue is CONFIRMED-only; no expense completeness probe existed). The fee obligation vanished from view.
  2. CONFIRMED — recovery's convergence path for an EXISTING FAILED execution bound the attempt but never back-filled the missing expense.
  3. CONFIRMED — the attempt went terminal (FAILED/CONFIRMED) while the expense obligation had NO visibility mechanism at all (the booking half has the repair queue; the expense half had nothing).
  4. CONFIRMED — recovery could process an ACTIVELY EXECUTING attempt (no active-execution probe): recovery created the execution row first, the live worker's duplicate-signature guard then fired and a genuinely landed transaction was misadventured as `DUPLICATE_TX_SIGNATURE` with the attempt QUARANTINED.
  5. CONFIRMED — attempt identity mismatch across retries (the C-01 `getByRequestId` lookup).
  6. CONFIRMED — a live-mode attempt without its PUBLIC wallet identity was silently accepted by the ledger.
  7. CONFIRMED — retries after RELEASED / pre-submit FAILED were UNBOUNDED (no cap on attempt numbers).
  8. CONFIRMED — two defects: (a) STARVATION — the recovery scan was `created_at ASC LIMIT n`, so permanently unresolvable signature-less rows could occupy the whole batch forever; (b) PARITY — the in-memory scan included QUARANTINED (terminal) rows while the durable scan excluded them.
  9. CONFIRMED — the immediate path stamped `executedAt = Date.now()` at Stage-7 persist time (AFTER confirm polling) while the recovery path used `attempt.createdAt` (the submission basis) — the same landed transaction could carry different accounting dates depending on crash timing.
  10. CONFIRMED — nothing required the wired attempt ledger to BE durable: `assertEnabled` accepted any `TransactionAttemptStore`, and the in-memory store would satisfy it in a live composition while evaporating on restart.

## R1.3 The corrections

- **C-01 — `claimBroadcast`, the exclusive atomic authorization.** New store operation bound to the EXACT immutable attempt id AND the exact expected predecessor state: a SINGLE-statement CAS (`UPDATE … WHERE id = $1 AND phase = 'SIGNED' AND signature = $2 AND message_hash IS NOT NULL AND recent_blockhash IS NOT NULL`) — only the worker whose statement matches is granted; every loser, duplicate, terminal, released, quarantined, stale and mismatched claim refuses with a typed reason (`ATTEMPT_NOT_FOUND` / `ATTEMPT_TERMINAL` / `ATTEMPT_SIGNATURE_MISMATCH` / `BROADCAST_CLAIM_UNAVAILABLE`) BEFORE any RPC. `ExecutionRequest.attemptId` (set by the executor from the Stage-5.5 identity) replaces every `getByRequestId` authority lookup in the provider — a stale worker holding a replaced attempt can never authorize a broadcast on the new one, and the claim is additionally bound to the exact local signature, so two identities can never share one grant. The in-memory backend implements IDENTICAL semantics (a synchronous read→validate→write block — atomic under the event loop; exactly one grant under `Promise.all`, proven by tests). Recovery's release is now a CAS too: `releaseAttemptIfPhase(id, allowedPhases, evidence, now)` re-verifies the predecessor phase UNDER THE ROW LOCK — the two interleavings are proven deterministically: recovery-snapshot → claim-committed → release REFUSES (`RELEASE_PREDECESSOR_MISMATCH`, obligation preserved, gate still blocked); release-committed → claim REFUSES (`ATTEMPT_TERMINAL`, no send).
- **C-02 — the discriminated send outcome.** `SolanaRpcClient.sendTransactionOutcome` returns `ACCEPTED | DEFINITIVELY_REJECTED | AMBIGUOUS`. AMBIGUOUS covers timeouts, disconnects, every HTTP gateway failure (408/429/500/502/503/504 and any non-OK status — a gateway says NOTHING about the node's decision), malformed response bodies, missing signatures and every uncertain provider error; the provider maps it to `UNKNOWN` (`SEND_OUTCOME_AMBIGUOUS:…`) — never a fabricated FAILED, never assumed zero fees, automatic replacement prohibited, exposure protection retained. DEFINITIVELY_REJECTED is restricted to a documented, authoritative allowlist (`SEND_DEFINITIVE_RPC_ERROR_CODES`): ONLY `-32002` ("Blockhash not found" — blockhash validity is a CHAIN property, so the transaction provably cannot land anywhere; no fee was or will be paid), with the exact code+message evidence carried on the outcome. The residual risk of the -32002 classification (an extremely lagged node) is disclosed in §R1.8.
- **C-03 — structured safe release at BOTH layers.** `releaseAttempt` now requires `ReleaseEvidence { reason, evidenceSource, observedAtMs, chainEvidence }`; the shared validator and migration 026's replaced lifecycle trigger both refuse a release without the structured fields, and both refuse a release from `BROADCAST_STARTED`/`SIGNATURE_RETURNED`/`AMBIGUOUS` without authoritative non-landing CHAIN evidence (`method` non-empty + the `signatures` actually queried non-empty) — expiration alone is never proof. The structured fields are persisted (`release_reason`, `release_evidence_source`, `release_observed_at`, `release_chain_evidence` JSONB) and set-once; `release_proof` keeps the assembled human-readable form for compatibility. Direct SQL cannot bypass the policy (proven by the integration attack matrix: text-only UPDATE → P0001, structured-but-no-chain-evidence → P0001; the WITH-chain-evidence UPDATE succeeds and persists the structured fields).
- **C-04 — the durable LOCAL transaction signature.** The provider now derives the fee-payer signature from the signed transaction (validating the expected signer against the wallet identity and refusing placeholders) and persists it — set-once — at SIGNED together with the message hash and the recent blockhash BEFORE the broadcast grant (`claimBroadcast` requires all three, at both layers and in the 026 trigger: a `BROADCAST_STARTED` row without the signature evidence is refused P0001). The RPC-returned signature must EQUAL the locally derived one — a mismatch quarantines the attempt and returns UNKNOWN (never a fabricated FAILED). The signature-less broadcast window is CLOSED: a crash before the RPC reply leaves the durable local signature, and recovery resolves the transaction through it (getBySignature → reconciler). A locally signed transaction is still NOT proof of a broadcast — signing, broadcast authorization (the claim) and chain confirmation remain distinct facts, recorded as distinct phases.
- **C-05 — the focused fixes.** (1–3) The runner gains PASS 3, the failed-fee EXPENSE COMPLETENESS sweep: `listFailedWithSignature` (both backends) + `hasFailedTxExpense` (both expense stores) → for every FAILED row carrying a signature without an expense record, the verified fee is re-derived through THE existing reconciler and recorded through THE existing immutable expense store (identity-bound, idempotent; never estimated; rows that cannot (yet) be established stay visible and counted; a CONFIRMED-on-chain anomaly is left untouched for the canonical passes — the sweep never books). (4) The recovery pass skips attempts whose idempotency key is still LOCKED (`IdempotencyService.isLocked` — a non-mutating Redis EXISTS / in-memory probe; probe failure fails CLOSED) — recovery never races the live worker. (5) Solved by C-01's explicit `attemptId`. (6) `ATTEMPT_WALLET_IDENTITY_REQUIRED` at both layers (store + 026 trigger: a live-mode INSERT without the wallet identity is refused P0001). (7) `MAX_ATTEMPTS_PER_REQUEST = 5` — `ATTEMPT_LIMIT_EXCEEDED` beyond the cap. (8) The recovery scan excludes terminal QUARANTINED rows on BOTH backends (parity) and orders SIGNATURE-BEARING rows FIRST (oldest-first within each group) — an aged signature-less obligation can no longer starve resolvable ones. (9) The executor stamps `executedAt = attempt.createdAt` (the durable submission basis — the SAME basis the recovery path uses) whenever the attempt ledger is wired, so submission, preparation and verified chain execution agree across crash/no-crash paths. (10) `TransactionAttemptStore.durable` — the live provider's `assertEnabled` refuses a non-durable ledger (`LIVE_BROADCAST_ATTEMPT_LEDGER_NOT_DURABLE`), and the executor refuses to prepare a live attempt on one (`ATTEMPT_STORE_NOT_DURABLE`).

## R1.4 What was deliberately NOT changed

- The idempotency lock semantics (Rule 24) are untouched: post-submit locks stay held; the sweep and recovery add no retry loops.
- The MB-00A A-03 booking authorization boundary is byte-identical (`isReconciliationBookingAuthorized` unchanged; production refuses even an explicit flag; the runner remains unscheduled — recovery/expense recording is identity bookkeeping and pre-existing B-14 behavior, not booking).
- Migrations 001–025 are byte-unchanged; the 025 trigger rules are preserved VERBATIM inside 026's replaced function (only ADDED rules); historical rows are never rewritten (the upgrade suite asserts the pre-upgrade row byte-identical after 026, legacy `release_proof` intact, structured columns NULL).
- The in-memory accounting-gate cluster is untouched (the attempt ledger's deliberate non-participation stands).

## R1.5 Verification evidence (exact counts, on the exact delivered tree)

- typecheck exit 0; full ESLint exit 0.
- **Unit: 107 suites / 1011 tests — all green** (the new R1 suite adds 35 failing-first tests: the C-01 claim matrix + both interleavings, the C-02 HTTP 408/429/500/502/503/504 + disconnect + malformed + uncertain-error + -32002-definitive matrix, the C-03 structured-release matrix, the C-04 local-signature/equality/crash tests, and the C-05 cap/wallet/durable/scan-parity/starvation/skip-active fixes).
- **Integration: 10 suites / 349 tests — all green on real PostgreSQL 16 + Redis** (the MB-00C/R1 integration suite — 22 tests — updated to the R1 contract: the fresh 001→026 path, the direct-SQL release-policy attack matrix with exact SQLSTATEs, the exclusive-claim CAS races on the real pool (exactly one winner), claim-vs-release in BOTH orders, fault-injected claim/release rollbacks leaving the row byte-identical, the upgrade 001→025→026 with the historical row byte-identical, the full-replay ×2 byte-inertness, and the durable sweep input).
- **Concurrency suites ×10 consecutive runs — all green** (the three MB-00C/R1 unit suites — 72 tests per run — and the MB-00C/R1 integration suite — 22 tests per run — deterministic, no sleeps).
- **The REAL `migrate.ts` runner** (not the test helper): FRESH 001→026 + FULL REPLAY ×2 — after EVERY run: the NINE historical `mb00a_migration_ledger` markers exactly one row each, NO 025/026 marker (both are pure idempotent schema), the THREE boundary triggers, the TWO partial-unique indexes, and the 24 columns (19 from 025 + 5 from 026).
- The MB-00A and MB-00B regression suites pass unchanged inside the totals above (their marker-count assertions, R5 pinned `toHaveLength(9)` and every historical financial snapshot stand byte-identical).
- Production authorization boundaries re-asserted: `PRODUCTION_STARTUP_REFUSED_NO_DURABLE_DB`, `LIVE_PROVIDER_REQUIRES_TRADING_MODE_LIVE`, `LIVE_BROADCAST_ATTEMPT_LEDGER_REQUIRED` (now additionally `…_NOT_DURABLE`), `ATTEMPT_GATE_UNAVAILABLE` fail-closed, A-03 refusal unchanged.
- **CORRECTION — see §R1.10:** an earlier draft of this section carried the destroyed pre-recycle tree's counts (1012 unit tests; an 11th integration suite / 371 integration tests); those counts could not be re-verified after the sandbox recycle and are superseded by the DELIVERED tree's independently re-verified numbers above (107/1011 unit, 10/349 integration).

## R1.6 Invariants added this round (enforced at BOTH layers — the shared validator and migration 026)

- A broadcast grant requires the COMPLETE durable signing evidence (local signature set-once + message hash set-once + recent blockhash set-once) at the exact predecessor phase SIGNED — one atomic CAS, one winner, no re-grants.
- A release requires STRUCTURED evidence; a release from a may-have-landed phase requires the queried-signatures chain evidence; expiration alone is never accepted; the structured fields are set-once on the terminal row.
- A live-mode attempt carries its PUBLIC wallet identity.
- Retries per trade request are bounded (`MAX_ATTEMPTS_PER_REQUEST`).
- A FAILED execution carrying a chain signature always has its failed-fee expense either present, healed by the sweep, or explicitly visible-unresolved — never silently absent.

## R1.7 Remaining limitations

- The -32002 definitive classification carries the disclosed residual risk of an extremely lagged private node (§R1.3 C-02); the exact code+message evidence is persisted on the outcome for independent verification.
- The active-execution skip depends on the idempotency lock's TTL: a crashed worker's lock survives until expiry, during which recovery deliberately leaves the attempt untouched (bounded delay, no correctness loss — the attempt stays an unresolved, gate-blocking obligation).
- `MAX_ATTEMPTS_PER_REQUEST` is enforced at the application layer only (both backends); the database layer enforces the rest of the release/identity policy.
- The signature-less BROADCAST_STARTED shape remains possible only from HISTORICAL rows or a corrupted writer (the API cannot produce it); recovery still treats it as an aged unresolved obligation with the documented manual binding procedure.
- Rollback limits: reverting the application code does NOT reverse migration 026 (the repo's standing rule); 026 is additive columns + a replaced trigger function with the 025 rules preserved — an empty-column table constrains nothing historical.

## R1.8 Disclosed residual risks

- The -32002 allowlist is intentionally minimal; any future code addition requires a documented, authoritative basis and MUST go through this audit file first.
- The expense sweep re-queries the chain through the reconciler for rows whose fee was never recorded — an RPC outage leaves them visible-unresolved (counted), never estimated.
- The claim CAS runs outside an explicit advisory-lock protocol by design: PostgreSQL row-level atomicity IS the serialization point; the two-worker race is proven by test on the real pool.

## R1.9 Boundary compliance (re-asserted on the final tree)

No PR was merged, nothing deployed, live trading NOT authorized, production reconciliation NOT authorized and unscheduled, no production defaults changed, migrations 001–025 byte-unchanged, no secrets/keys/seed phrases anywhere in the diff (signatures and blockhashes are PUBLIC chain identifiers; signed material is never persisted — Rule 12), no weakened assertions, no skipped suites, no hidden retries, no sleeps.

## R1.10 Delivery integrity and transport disclosures

- **Sandbox-recycle reconstruction (disclosed).** The locally verified R1 tree (`401bca6`) was destroyed by a sandbox recycle mid-delivery; every R1 file was re-delivered through the automation's file-transport channel and each final blob was verified byte-exact against its locally verified target by git blob SHA (`tests/financial/mb00cR1BroadcastIntegrity.test.ts` → `98b6cf655d2109a1e5b4691fa7e28c5141a5fce8`; `tests/liveExecution.test.ts` → `7f318277b9152ecc3eeccece234fdc613fdfa47a`; `src/state/executions.ts` → `be8a3aa1435ad4d756d43de1c447f66bc5864cf1`). The part-13 R1 unit suite was rebuilt from the authoring source and is semantically identical (the same 35 test names and assertions) with the disclosed caveat that byte-identity to the destroyed original was not re-achievable — CI compiles and runs it green against the byte-verified sources. Counts attributed to the destroyed tree that could not be re-verified (this section's earlier 1012 / 11-suite / 371 figures) are superseded by the delivered tree's measured numbers (§R1.5).
- **The CI-red chain and its root causes (all fixed, disclosed).** CI run 50607648037 failed on the re-delivered tree exactly where the disclosures predicted: (1) TS2339/TS2551 — part 4's runner sweep calls `listFailedWithSignature`/`hasFailedTxExpense`, whose store implementations were lost with the recycle and absent from the re-delivered parts — fixed by the part-19 store-contract delivery on BOTH backends; (2) ESLint no-unused-vars — one stale import in the re-delivered R1 suite — fixed (part 17); (3) `tests/liveExecution.test.ts` had been missed by the parts 9–16 suite-update sweep: its pre-R1 assertions (a gateway failure mapped to a definitive FAILED; an unrelated constant RPC signature) contradicted the corrected C-02/C-04 contract (17 of its 44 tests fail against the corrected provider) and its SELL-path test left a `JupiterClient.prototype` spy unrestored on failure, poisoning every later test in the file in full-suite order — fixed by the part-18 update (every assertion intent preserved; the RPC mock now answers with the signature OF the submitted transaction exactly as a real node does; the spy restored in a finally block). **CI run 50643723446 on the delivered code head `063727b3` — both jobs green** (this audit-record commit is docs-only; CI re-runs on it).
- **Transport hardening (the repo's established convention, applied).** Decorative dash-run lines were re-delivered byte-exact after transports inflated them (the same defect documented for parts 6/7); every backslash-bearing whitespace-escape SQL literal and the fee-validation regex in `src/state/executions.ts` were rewritten BACKSLASH-FREE with identical semantics — each prior E-string whitespace-escape form (the characters every prior transport doubled) became `btrim(x, chr(32) || chr(9) || chr(10) || chr(13))` (the IDENTICAL whitespace set: space, tab, LF, CR), and the digit-shorthand regex became the explicit `/^[0-9]+$/` form (the identical character class) — so the delivered file contains ZERO backslash characters and byte-exact transport is provable; the rewritten legacy-identity predicate was re-verified green on real PostgreSQL 16 (the full integration matrix, including every `markLegacyBooked`/`convergeReconciliation` path the rewritten predicate serves).
- **Leftover smoke branch.** The delivery channel's one-time write-check created the branch `tmp/mb00c-plugin-write-check` (one marker commit, no code, no delivery content); the channel has no branch-deletion capability, so it awaits manual deletion by the maintainer. Nothing on it belongs to this delivery.

```text
MB-00C-R1 BROADCAST INTEGRITY AND RECOVERY CORRECTIONS: IMPLEMENTATION COMPLETE — AWAITING INDEPENDENT ACCEPTANCE
PRODUCTION AUTOMATIC RECONCILIATION: NOT AUTHORIZED
LIVE TRADING: NOT AUTHORIZED
```

## R2 — coherent continuation of the staged batch 1/3 (c813c6c)

Independent audit of the exact green partial head reproduced seven failing
mocked regressions before correction. That head was not acceptance-ready.

- Node-local -32002 is generic preflight failure, not proof of global
  non-landing. All provider errors after send initiation remain ambiguous;
  local signed identity survives even an absent RPC response. No confirmation
  result below the configured commitment is terminal.
- Valid SIGNED pre-broadcast evidence is not a landed transaction. The
  persisted phase and CAS release preserve the broadcast claim race.
- The already-bound NULL-signature UNKNOWN execution acquires only the
  exact immutable attempt signature in place. PostgreSQL checks the actual
  bound attempt and forbids unrelated signature grafts. A conflicting binding
  retains the unresolved obligation, never creates a replacement to evade it.
- **Post-broadcast release is disabled.** No trusted issuer of authoritative
  historical absence and finalized expiry exists in the repository. Nonempty
  caller-provided strings, an unrelated signature, or even the original
  signature with a purported method are not chain evidence. Migration 027
  applies the same guard as the app. No manual SQL override, retry/resubmission
  or expiry-only release is authorized. A missing outcome remains unresolved
  and blocks new BUYs; investigate with a separately approved read-only
  incident procedure and existing reconciler. A future verified non-landing
  mechanism is a separate review/approval milestone, not implemented here.
- Recovery looks beyond active rows with explicit bounded lookahead; it
  rechecks activity and the CAS before mutation. Fee sweep advances a
  deterministic keyset cursor within its bounded runner passes, revisiting
  the oldest after reaching the end; failed writes count unresolved/errors,
  not recorded. Permanent unavailability remains visible, never guessed.
- Migration 027 is idempotent, adds no data marker or data rewrite; earlier
  migrations preserved. Production reconciliation authorization is unchanged
  and unscheduled. Live trading, deployment and merge remain unauthorized.

The older R1 audit remains historical; its positive release and -32002
classification claims are superseded by the stricter R2 contracts.

## R3 — terminal record integrity (follow-up to 6b0a642)

The earlier R2 database constraint required the reported terminal status but
not a matching execution. Four fictional, deterministic in-memory/validator
regressions reproduced the false completion and missing-attempt binding.

Migration 028 and the live-scoped attempt model now require a definitive
recorded execution matching the existing local signature, execution ID,
proposal and request. The wallet is the immutable attempt identity, never a
new caller-supplied value; execution rows do not themselves contain a wallet
column. This verifies the existing execution/accounting record, not a new
independent chain-proof issuer. A legacy null-signature broadcast remains
unresolved; an attempted terminal write or signature graft cannot clear it.
Post-broadcast release stays prohibited. In-memory signature recovery checks
the actual paired attempt store, as the durable SQL join already did.
Fictional tests exercise mismatched IDs, statuses and historical upgrades;
paper simulation semantics are preserved.

Availability limitation: an active prefix larger than the bounded recovery
lookahead can delay processing of later rows until that prefix clears. It
does not clear the uncertainty gate. Durable cross-pass fairness is a future
availability improvement, not implemented in this narrow integrity repair.
No deployment, live provider call, real wallet, or authorization change.
