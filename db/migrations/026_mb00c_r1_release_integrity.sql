-- MB-00C-R1 — Broadcast integrity and recovery corrections (migration 026).
--
-- Closes the independently identified MB-00C-R1 defects at the database
-- boundary (the application stores enforce the SAME rules — the two layers
-- must agree, exactly as in migration 025):
--
--   C-03 — STRUCTURED SAFE RELEASE. Arbitrary non-empty text is no longer
--          sufficient release authorization. A RELEASED row carries a
--          structured reason, an evidence source, an observation time and —
--          when released from a may-have-landed phase (BROADCAST_STARTED /
--          SIGNATURE_RETURNED / AMBIGUOUS) — authoritative non-landing
--          CHAIN evidence (the queried signatures). Expiration alone (no
--          signature queries performed) is NEVER proof that a transaction
--          did not previously land. Direct SQL cannot bypass the policy.
--   C-04 — THE DURABLE LOCAL TRANSACTION SIGNATURE. The locally derived
--          signature is bound (set-once) at SIGNED and the recent blockhash
--          validity metadata is persisted BEFORE the broadcast grant; a
--          BROADCAST_STARTED row therefore ALWAYS carries its chain
--          identifier — the signature-less broadcast window is closed at
--          the boundary too.
--   C-05 item 6 — a LIVE-mode attempt requires its PUBLIC wallet identity.
--
-- Lifecycle additions (on top of migration 025's rules, which stand
-- unchanged):
--   PREPARED(0) → MESSAGE_BUILT(1) → SIGNED(2, +local signature & blockhash)
--              → BROADCAST_STARTED(3, requires the signature evidence)
--              → SIGNATURE_RETURNED(4, set-once equality) → AMBIGUOUS(5)
--   terminal: CONFIRMED | FAILED | RELEASED(structured evidence) | QUARANTINED
--
-- migrate.ts re-runs every migration file on every invocation: every
-- statement below is idempotent (IF NOT EXISTS / OR REPLACE). No down-
-- migration is deliberately provided. The migration is PURE idempotent
-- schema — NO data row is written or rewritten (historical evidence in
-- release_proof stands verbatim; terminal rows are frozen and can never be
-- revisited by the trigger), so it records NO mb00a_migration_ledger marker
-- and a full migrate.ts replay is byte-inert (the nine historical markers
-- remain exactly one row each — the R4/R5 marker assertions stand
-- byte-identical).

-- ── New columns (all nullable — no historical row is rewritten) ────────────
ALTER TABLE transaction_attempts
  ADD COLUMN IF NOT EXISTS recent_blockhash TEXT;
ALTER TABLE transaction_attempts
  ADD COLUMN IF NOT EXISTS release_reason TEXT;
ALTER TABLE transaction_attempts
  ADD COLUMN IF NOT EXISTS release_evidence_source TEXT;
ALTER TABLE transaction_attempts
  ADD COLUMN IF NOT EXISTS release_observed_at TIMESTAMPTZ;
ALTER TABLE transaction_attempts
  ADD COLUMN IF NOT EXISTS release_chain_evidence JSONB;

-- ── Lifecycle enforcement (R1) ─────────────────────────────────────────
-- Replaces migration 025's function IN FULL, with every 025 rule preserved
-- verbatim plus the R1 rules. (CREATE OR REPLACE keeps the 025 trigger
-- binding intact; the trigger itself does not need re-creation.)
CREATE OR REPLACE FUNCTION enforce_transaction_attempts_lifecycle() RETURNS TRIGGER AS $fn$
DECLARE
  old_rank INT;
  new_rank INT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.phase <> 'PREPARED' THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: an attempt is born PREPARED (got % — terminal states cannot be forged at the boundary)', NEW.phase;
    END IF;
    IF NEW.signature IS NOT NULL OR NEW.execution_id IS NOT NULL OR NEW.message_hash IS NOT NULL
       OR NEW.outcome_status IS NOT NULL OR NEW.release_proof IS NOT NULL OR NEW.quarantine_reason IS NOT NULL
       OR NEW.recent_blockhash IS NOT NULL
       OR NEW.release_reason IS NOT NULL OR NEW.release_evidence_source IS NOT NULL
       OR NEW.release_observed_at IS NOT NULL OR NEW.release_chain_evidence IS NOT NULL THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: a PREPARED attempt carries no evidence (signature/execution/hash/outcome/blockhash/release fields must be NULL)';
    END IF;
    -- MB-00C-R1 (C-05 item 6): a LIVE broadcast attempt without its PUBLIC
    -- wallet identity is an unattributable obligation — refused at the
    -- boundary (the identity is the recovery/attribution anchor).
    IF NEW.trading_mode = 'live' AND (NEW.wallet_pubkey IS NULL OR btrim(NEW.wallet_pubkey, E' \t\n\r') = '') THEN
      RAISE EXCEPTION 'transaction_attempts_identity_wallet_required: a live-mode attempt requires its PUBLIC wallet identity (attempt %)', NEW.id;
    END IF;
    RETURN NEW;
  END IF;

  -- Terminal rows are frozen: a definitive lifecycle record can never be
  -- rewritten (silently replaced / cancelled / resubmitted is impossible).
  IF OLD.phase IN ('CONFIRMED','FAILED','RELEASED','QUARANTINED') THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: attempt % is TERMINAL (%) and frozen — no update is legal', OLD.id, OLD.phase;
  END IF;

  -- Set-once evidence: message hash, signature, execution binding,
  -- recent blockhash (MB-00C-R1 C-04).
  IF OLD.message_hash IS NOT NULL AND NEW.message_hash IS DISTINCT FROM OLD.message_hash THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: message_hash is set-once (attempt %)', OLD.id;
  END IF;
  IF OLD.signature IS NOT NULL AND NEW.signature IS DISTINCT FROM OLD.signature THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: signature is set-once — two identities cannot claim one attempt (%)', OLD.id;
  END IF;
  IF OLD.execution_id IS NOT NULL AND NEW.execution_id IS DISTINCT FROM OLD.execution_id THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: execution binding is set-once (attempt %)', OLD.id;
  END IF;
  IF OLD.recent_blockhash IS NOT NULL AND NEW.recent_blockhash IS DISTINCT FROM OLD.recent_blockhash THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: recent_blockhash is set-once (MB-00C-R1 C-04, attempt %)', OLD.id;
  END IF;

  -- Outcome: SUBMITTED/UNKNOWN observations may be superseded; CONFIRMED/FAILED
  -- are definitive set-once.
  IF OLD.outcome_status IN ('CONFIRMED','FAILED') AND NEW.outcome_status IS DISTINCT FROM OLD.outcome_status THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: definitive outcome % of attempt % is set-once', OLD.outcome_status, OLD.id;
  END IF;

  -- Monotonic phase (rank: PREPARED 0 < MESSAGE_BUILT 1 < SIGNED 2 <
  -- BROADCAST_STARTED 3 < SIGNATURE_RETURNED 4 < AMBIGUOUS 5; terminal = 100).
  old_rank := CASE OLD.phase WHEN 'PREPARED' THEN 0 WHEN 'MESSAGE_BUILT' THEN 1 WHEN 'SIGNED' THEN 2
                             WHEN 'BROADCAST_STARTED' THEN 3 WHEN 'SIGNATURE_RETURNED' THEN 4
                             WHEN 'AMBIGUOUS' THEN 5 ELSE 100 END;
  new_rank := CASE NEW.phase WHEN 'PREPARED' THEN 0 WHEN 'MESSAGE_BUILT' THEN 1 WHEN 'SIGNED' THEN 2
                             WHEN 'BROADCAST_STARTED' THEN 3 WHEN 'SIGNATURE_RETURNED' THEN 4
                             WHEN 'AMBIGUOUS' THEN 5 ELSE 100 END;
  IF NEW.phase <> OLD.phase THEN
    IF old_rank > new_rank THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: the phase never regresses (% → % on attempt %)', OLD.phase, NEW.phase, OLD.id;
    END IF;
    IF NEW.phase = 'CONFIRMED' AND (
         NEW.outcome_status IS DISTINCT FROM 'CONFIRMED'
         OR NEW.signature IS NULL
         OR NEW.execution_id IS NULL) THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: CONFIRMED requires outcomeStatus CONFIRMED, a signature and a bound execution (attempt %)', OLD.id;
    END IF;
    IF NEW.phase = 'FAILED' AND NEW.outcome_status IS DISTINCT FROM 'FAILED' THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: FAILED requires outcomeStatus FAILED (attempt %)', OLD.id;
    END IF;
    IF NEW.phase = 'BROADCAST_STARTED' AND OLD.phase = 'PREPARED' THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: the build/sign progression (MESSAGE_BUILT/SIGNED) must precede BROADCAST_STARTED (attempt %)', OLD.id;
    END IF;
    -- MB-00C-R1 (C-04): the broadcast grant REQUIRES the durable local
    -- signature evidence (bound at SIGNED) — a broadcast without its chain
    -- identifier is the MB-00C gap re-opened at the boundary.
    IF NEW.phase = 'BROADCAST_STARTED' AND (NEW.signature IS NULL OR btrim(NEW.signature, E' \t\n\r') = '') THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: BROADCAST_STARTED requires the durable local signature evidence (MB-00C-R1 C-04, attempt %)', OLD.id;
    END IF;
    -- MB-00C-R1 (C-03): the release authorization is STRUCTURED evidence.
    IF NEW.phase = 'RELEASED' THEN
      IF NEW.release_proof IS NULL OR btrim(NEW.release_proof, E' \t\n\r') = ''
         OR NEW.release_reason IS NULL OR btrim(NEW.release_reason, E' \t\n\r') = ''
         OR NEW.release_evidence_source IS NULL OR btrim(NEW.release_evidence_source, E' \t\n\r') = ''
         OR NEW.release_observed_at IS NULL THEN
        RAISE EXCEPTION 'transaction_attempts_lifecycle: RELEASED requires the structured release evidence (release_proof + release_reason + release_evidence_source + release_observed_at — MB-00C-R1 C-03, attempt %)', OLD.id;
      END IF;
      IF OLD.phase IN ('BROADCAST_STARTED','SIGNATURE_RETURNED','AMBIGUOUS') THEN
        IF NEW.release_chain_evidence IS NULL
           OR NOT jsonb_typeof(NEW.release_chain_evidence->'method') = 'string'
           OR btrim(COALESCE(NEW.release_chain_evidence->>'method', ''), E' \t\n\r') = ''
           OR NOT (NEW.release_chain_evidence ? 'signatures')
           OR jsonb_typeof(NEW.release_chain_evidence->'signatures') <> 'array'
           OR jsonb_array_length(NEW.release_chain_evidence->'signatures') = 0 THEN
          RAISE EXCEPTION 'transaction_attempts_lifecycle: releasing % requires authoritative non-landing chain evidence (the queried signatures) — expiration alone is never proof (MB-00C-R1 C-03, attempt %)', OLD.phase, OLD.id;
        END IF;
      END IF;
    END IF;
    IF NEW.phase = 'QUARANTINED' AND (NEW.quarantine_reason IS NULL OR btrim(NEW.quarantine_reason, E' \t\n\r') = '') THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: QUARANTINED requires a reason (attempt %)', OLD.id;
    END IF;
  END IF;

  -- outcomeStatus CONFIRMED always requires a signature (a network outcome
  -- without a chain identifier is not evidence).
  IF NEW.outcome_status = 'CONFIRMED' AND NEW.signature IS NULL THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: outcomeStatus CONFIRMED requires a signature (attempt %)', NEW.id;
  END IF;

  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

-- ── Ledger marker: deliberately NONE ────────────────────────────────
-- mb00a_migration_ledger is "narrowly scoped to one-time data classification —
-- NOT a general schema-version tracker" (migration 016). Migration 026 is PURE
-- idempotent schema (ADD COLUMN IF NOT EXISTS / CREATE OR REPLACE) with NO
-- data write — historical release_proof evidence stands verbatim and frozen
-- terminal rows can never be revisited by this trigger — so it records no
-- marker and a full migrate.ts replay is byte-inert (the NINE historical
-- markers remain exactly one row each).
