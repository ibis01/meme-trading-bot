-- MB-00C — Durable pre-broadcast transaction-attempt identity (migration 025).
--
-- Closes the documented MB-00B dependency: the executions row was persisted
-- only AFTER the provider returned, so a crash between submit-start and the
-- provider response left NO durable identity. Every broadcast attempt now
-- gets an immutable identity row BEFORE the broadcast call, and the
-- signing/broadcast progression is persisted so a restart resumes
-- investigation with the SAME identity.
--
-- Lifecycle (monotonic; terminal rows are frozen):
--   PREPARED(0) → MESSAGE_BUILT(1) → SIGNED(2) → BROADCAST_STARTED(3)
--              → SIGNATURE_RETURNED(4) → AMBIGUOUS(5)
--   terminal: CONFIRMED | FAILED | RELEASED | QUARANTINED
--
-- A phase below BROADCAST_STARTED proves the send call was never started
-- (the provider persists BROADCAST_STARTED BEFORE calling sendTransaction and
-- refuses to send when that write fails) — the documented safe-release class.
-- AMBIGUOUS/BROADCAST_STARTED/SIGNATURE_RETURNED attempts are unresolved
-- obligations: a timeout, a crash, a lost response or an absent signature is
-- NEVER treated as proof that a transaction did not land.
--
-- migrate.ts re-runs every migration file on every invocation and there is no
-- schema-version tracking, so earlier migrations may already be applied to
-- persistent environments: every statement below is idempotent (IF NOT
-- EXISTS / OR REPLACE / constraint probes) and the one-time ledger marker is
-- guarded by mb00a_migration_ledger. No down-migration is deliberately
-- provided (reverting application code does not reverse database migrations).
-- The table is NEW — no historical row is rewritten or reclassified, and the
-- migration replay is byte-inert.

CREATE TABLE IF NOT EXISTS transaction_attempts (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_id       UUID NOT NULL,
  trade_request_id  TEXT NOT NULL,
  attempt_number    INT  NOT NULL,
  provider_name     TEXT NOT NULL,
  trading_mode      TEXT NOT NULL,
  -- The PUBLIC wallet/provider identity — never a secret, never signed material.
  wallet_pubkey     TEXT,
  idempotency_key   TEXT NOT NULL,
  -- sha256 hex of the UNSIGNED transaction message (identity binding only —
  -- signed material is never persisted anywhere).
  message_hash      TEXT CHECK (message_hash IS NULL OR message_hash ~ '^[0-9a-f]{64}$'),
  signature         TEXT CHECK (signature IS NULL OR btrim(signature, E' \\t\\n\\r') <> ''),
  phase             TEXT NOT NULL CHECK (phase IN (
                      'PREPARED','MESSAGE_BUILT','SIGNED','BROADCAST_STARTED',
                      'SIGNATURE_RETURNED','AMBIGUOUS',
                      'CONFIRMED','FAILED','RELEASED','QUARANTINED')),
  outcome_status    TEXT CHECK (outcome_status IS NULL OR outcome_status IN
                      ('SUBMITTED','UNKNOWN','CONFIRMED','FAILED')),
  outcome_error     TEXT,
  execution_id      UUID,
  release_proof     TEXT,
  quarantine_reason TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at       TIMESTAMPTZ,
  CONSTRAINT transaction_attempts_attempt_number_check CHECK (attempt_number >= 1),
  CONSTRAINT transaction_attempts_request_number_unique UNIQUE (trade_request_id, attempt_number)
);

-- ONE live (non-terminal) attempt per trade request: a second economically
-- equivalent attempt can never be created while an earlier attempt may have
-- landed (MB-00C). Terminal rows release the slot; the request-level lock in
-- the store plus this partial index make the invariant durable.
CREATE UNIQUE INDEX IF NOT EXISTS transaction_attempts_live_unique
  ON transaction_attempts (trade_request_id)
  WHERE phase IN ('PREPARED','MESSAGE_BUILT','SIGNED','BROADCAST_STARTED','SIGNATURE_RETURNED','AMBIGUOUS');

-- One attempt per signature: a chain signature belongs to exactly ONE
-- broadcast attempt (the executions.tx_signature UNIQUE remains the
-- accounting-side backstop).
CREATE UNIQUE INDEX IF NOT EXISTS transaction_attempts_signature_unique
  ON transaction_attempts (signature)
  WHERE signature IS NOT NULL AND btrim(signature, E' \\t\\n\\r') <> '';

-- Lifecycle scans: unresolved (may-have-landed) attempts oldest-first.
CREATE INDEX IF NOT EXISTS idx_transaction_attempts_phase
  ON transaction_attempts (phase, created_at);

-- ── Identity immutability ───────────────────────────────────────────────────
-- The identity a broadcast attempt is born with can never be rewritten —
-- otherwise the durable identity could be silently re-pointed at another
-- proposal / trade request / wallet after the fact.
CREATE OR REPLACE FUNCTION enforce_transaction_attempts_identity() RETURNS TRIGGER AS $fn$
BEGIN
  IF NEW.proposal_id       IS DISTINCT FROM OLD.proposal_id
     OR NEW.trade_request_id IS DISTINCT FROM OLD.trade_request_id
     OR NEW.attempt_number   IS DISTINCT FROM OLD.attempt_number
     OR NEW.provider_name    IS DISTINCT FROM OLD.provider_name
     OR NEW.trading_mode     IS DISTINCT FROM OLD.trading_mode
     OR NEW.idempotency_key  IS DISTINCT FROM OLD.idempotency_key
     OR NEW.created_at       IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'transaction_attempts_identity_immutable: the identity of a broadcast attempt is immutable (attempt %, trade_request %)', OLD.id, OLD.trade_request_id;
  END IF;
  -- wallet_pubkey is bound at prepare time (set-once).
  IF OLD.wallet_pubkey IS NOT NULL AND NEW.wallet_pubkey IS DISTINCT FROM OLD.wallet_pubkey THEN
    RAISE EXCEPTION 'transaction_attempts_identity_immutable: wallet identity is set-once (attempt %)', OLD.id;
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS transaction_attempts_identity_immutable ON transaction_attempts;
CREATE TRIGGER transaction_attempts_identity_immutable
  BEFORE UPDATE ON transaction_attempts
  FOR EACH ROW EXECUTE FUNCTION enforce_transaction_attempts_identity();

-- ── Lifecycle enforcement ───────────────────────────────────────────────────
-- INSERTs may only create PREPARED rows (a terminal/ambiguous state can never
-- be forged past the transition machine). UPDATEs enforce: set-once evidence,
-- monotonic phase, definitive set-once outcomes, terminal freeze, and the
-- per-phase semantic requirements — the same rules the application-layer
-- validator (src/state/txAttempts.ts validateAttemptTransition) enforces.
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
       OR NEW.outcome_status IS NOT NULL OR NEW.release_proof IS NOT NULL OR NEW.quarantine_reason IS NOT NULL THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: a PREPARED attempt carries no evidence (signature/execution/hash/outcome must be NULL)';
    END IF;
    RETURN NEW;
  END IF;

  -- Terminal rows are frozen: a definitive lifecycle record can never be
  -- rewritten (silently replaced / cancelled / resubmitted is impossible).
  IF OLD.phase IN ('CONFIRMED','FAILED','RELEASED','QUARANTINED') THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: attempt % is TERMINAL (%) and frozen — no update is legal', OLD.id, OLD.phase;
  END IF;

  -- Set-once evidence: message hash, signature, execution binding.
  IF OLD.message_hash IS NOT NULL AND NEW.message_hash IS DISTINCT FROM OLD.message_hash THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: message_hash is set-once (attempt %)', OLD.id;
  END IF;
  IF OLD.signature IS NOT NULL AND NEW.signature IS DISTINCT FROM OLD.signature THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: signature is set-once — two identities cannot claim one attempt (%)', OLD.id;
  END IF;
  IF OLD.execution_id IS NOT NULL AND NEW.execution_id IS DISTINCT FROM OLD.execution_id THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: execution binding is set-once (attempt %)', OLD.id;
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
    IF NEW.phase = 'RELEASED' AND (NEW.release_proof IS NULL OR btrim(NEW.release_proof, E' \\t\\n\\r') = '') THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: RELEASED requires the documented authoritative release proof (attempt %)', OLD.id;
    END IF;
    IF NEW.phase = 'QUARANTINED' AND (NEW.quarantine_reason IS NULL OR btrim(NEW.quarantine_reason, E' \\t\\n\\r') = '') THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: QUARANTINED requires a reason (attempt %)', OLD.id;
    END IF;
    IF NEW.phase = 'BROADCAST_STARTED' AND OLD.phase = 'PREPARED' THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: the build/sign progression (MESSAGE_BUILT/SIGNED) must precede BROADCAST_STARTED (attempt %)', OLD.id;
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

DROP TRIGGER IF EXISTS transaction_attempts_lifecycle ON transaction_attempts;
CREATE TRIGGER transaction_attempts_lifecycle
  BEFORE INSERT OR UPDATE ON transaction_attempts
  FOR EACH ROW EXECUTE FUNCTION enforce_transaction_attempts_lifecycle();

-- ── Append-only (no DELETE) ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION prohibit_transaction_attempt_delete() RETURNS TRIGGER AS $fn$
BEGIN
  RAISE EXCEPTION 'transaction_attempts_no_delete: broadcast-attempt identity is append-only — DELETE is prohibited (MB-00C)';
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS transaction_attempts_no_delete ON transaction_attempts;
CREATE TRIGGER transaction_attempts_no_delete
  BEFORE DELETE ON transaction_attempts
  FOR EACH ROW EXECUTE FUNCTION prohibit_transaction_attempt_delete();

-- ── Ledger marker (the TENTH mb00a_migration_ledger row) ────────────────────
DO $mb00c_broadcast_attempt_identity$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM mb00a_migration_ledger WHERE id = '025_mb00c_broadcast_attempt_identity') THEN
    INSERT INTO mb00a_migration_ledger (id, note)
    VALUES ('025_mb00c_broadcast_attempt_identity',
            'MB-00C: durable pre-broadcast transaction-attempt identity — immutable attempt lifecycle (PREPARED→…→AMBIGUOUS + terminal CONFIRMED/FAILED/RELEASED/QUARANTINED), one live attempt per trade request, one attempt per signature, set-once evidence, terminal freeze, DELETE refused. Forward-only; replay-inert; no historical row rewritten.');
  END IF;
END
$mb00c_broadcast_attempt_identity$;
