-- MB-00B-R3 ACCEPTANCE BLOCKER (2026-12-18): closing the remaining database
-- bypasses — forward migration.
--
-- WHY a NEW file (022) instead of editing 001–021 (Rule 31 / MB-00A §5):
-- migrate.ts re-runs every migration file on every invocation and earlier
-- migrations may already be applied to persistent environments. Their history
-- is NOT rewritten; every change below is forward-only, additive and
-- idempotent. Migration 021 closed the grandfathered-flag forgery; the
-- independent acceptance audit then identified FOUR remaining direct-SQL
-- bypasses, each closed here at the DATABASE boundary (never in application
-- code):
--
--   FIX 1 — BOOKED_LEGACY bypass. booking_state = 'BOOKED_LEGACY' was
--     writable by ANY new row: a direct-SQL execution could self-declare
--     BOOKED_LEGACY without canonical evidence, without booked_at and
--     without a corresponding ledger fill, evading listPendingBookings()
--     (which only surfaces booking_state IS NULL rows), the
--     unresolved-accounting counts and the canonical-evidence gates
--     (migration 020's evidence trigger deliberately binds ONLY
--     booking_state = 'BOOKED'). The legitimate BOOKED_LEGACY paths are
--     EXACTLY two, both preserved verbatim:
--       (a) the one-time historical classification (migration 016's guarded
--           backfill + migration 020's grandfathered stamp — those rows
--           carry canonical_evidence_grandfathered = TRUE, itself immutable
--           since migration 021);
--       (b) the ledger-evidence convergence: the canonical bookkeeper
--           verifies a pre-existing position_fills row for the execution's
--           trade_request_id (its LEDGER verdict, field-by-field compared)
--           and ONLY THEN do the executor / reconciliation runner call
--           markLegacyBooked. The database-observable authorization token of
--           that path is a position_fills row with booking_provenance =
--           'LEGACY' for the same trade_request_id — migration 017 stamped
--           every pre-classification fill exactly once, so LEGACY provenance
--           is the durable marker of the historical legacy class.
--     Every other BOOKED_LEGACY write is refused with 23514.
--
--   FIX 2 — booking state / execution status consistency. The state machine
--     is now bound at the database boundary (NOT VALID CHECK — binds every
--     INSERT/UPDATE from the moment it exists, never re-scans pre-existing
--     rows, so historical UNKNOWN / BOOKED / BOOKED_LEGACY rows stay
--     compatible and full-migration replays stay inert):
--       • a financially-booked class (BOOKED / BOOKED_LEGACY) requires the
--         verified CONFIRMED execution status — a FAILED or SUBMITTED (or
--         outcome-unclear UNKNOWN) execution is never financially booked;
--       • BOOKED requires booked_at IS NOT NULL (a booking stamp without
--         its booking timestamp is unwritable);
--       • a booking_state = 'UNKNOWN' quarantine is IMMUTABLE — no write may
--         move a quarantined row out of quarantine (the store methods and
--         the canonical bookkeeper already refuse; the trigger closes the
--         direct-SQL lane; manual human resolution remains a documented DBA
--         operation outside every automated path).
--
--   FIX 3 — canonical evidence immutability. Migration 019 made canonical
--     evidence ALL-OR-NOTHING and migration 021 made the grandfathered flag
--     immutable, but a complete canonical evidence set could still be
--     REPLACED by another complete (contradictory) set through direct SQL.
--     A trigger now refuses any change to the immutable canonical evidence
--     fields (signature, side, token quantity raw + display, token delta,
--     fees, consideration, rent, wallet delta, other flows, decimals,
--     proposal identity, trade-request identity) on a NON-grandfathered row
--     that ALREADY carries canonical evidence (per migration 019's
--     all-or-nothing binding, fill_side IS NOT NULL is the class marker).
--     Identical rewrites stay idempotent (the store's COALESCE replays write
--     byte-identical values); the initial unbooked → booked transition is
--     the initial write (OLD carries no evidence); grandfathered rows remain
--     exempt — their documented converging-evidence path is preserved
--     verbatim. A refused update leaves the original row untouched (BEFORE
--     trigger exception aborts the statement).
--
--   FIX 4 — signature validation. The transaction signature is the
--     immutable identity of a financial event: NULL / empty / whitespace-
--     only signatures are refused (btrim <> '') for
--       • executions with a verified network outcome (status CONFIRMED or
--         SUBMITTED — a submission that reached the network always carries
--         its signature). Grandfathered historical rows are exempt (the
--         accepted migration-016 classification explicitly tolerated
--         NULL/empty signatures on historical rows). Status UNKNOWN is
--         exempt BY CONTRACT: the live provider legitimately returns an
--         empty signature for post-submit network errors
--         (SEND_NETWORK_ERROR / VERIFY_TX_UNAVAILABLE) and the executor
--         persists the row as UNKNOWN with a NULL signature for manual
--         reconciliation. Status FAILED is exempt: a pre-broadcast failure
--         never produced a signature (no signature exists to record).
--       • position_fills CANONICAL rows (migration 019 already required
--         NOT NULL; the btrim binding adds empty/whitespace). LEGACY fills
--         keep their historical nullable shape.
--       • failed_transaction_expenses (the expense ledger's signature is
--         the identity of the paid fee).
--
-- ── Replay safety (accepted MB-00A A-01 contract) ────────────────────────
-- migrate.ts re-runs this file on EVERY invocation: the constraints are
-- added only when absent (pg_constraint probes), the functions are CREATE
-- OR REPLACE, the triggers are DROP IF EXISTS + CREATE, and the marker
-- INSERT is guarded by the durable ledger. NOT VALID constraints bind every
-- new write without scanning pre-existing rows. No migration-triggered
-- execution write happens after 022 exists in the numeric order (016/020's
-- one-time writes are marker-guarded), so full replays are byte-inert.
-- migrate.ts sends this entire file as ONE multi-statement simple query —
-- a single implicit transaction: partial application is impossible.
--
-- ── rollback documentation (accurate) ────────────────────────────────────
-- Application rollback does NOT reverse database migrations automatically:
-- reverting application code leaves this migration's constraints and
-- triggers in place. There is no automated down-migration; a manual reverse
-- script would have to drop the objects below and would DESTROY the
-- integrity guarantees for any rows written meanwhile — it is deliberately
-- not provided (MB-00A audit §6 convention).

-- ════════════════════════════════════════════════════════════════════════
-- FIX 2 — booking state / execution status state machine (NOT VALID CHECK)
-- ════════════════════════════════════════════════════════════════════════
-- A financially-booked classification requires the verified CONFIRMED
-- outcome; BOOKED additionally requires its booking timestamp. NOT VALID:
-- binds every INSERT/UPDATE from the moment it exists while pre-existing
-- rows are never re-scanned (upgrade-safe, replay-inert).
ALTER TABLE executions DROP CONSTRAINT IF EXISTS executions_booking_state_machine_check;
DO $mb00b_r3_022_state_machine$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'executions_booking_state_machine_check'
  ) THEN
    ALTER TABLE executions
      ADD CONSTRAINT executions_booking_state_machine_check CHECK (
        -- financially booked ⇒ verified outcome (covers FAILED and
        -- SUBMITTED; outcome-unclear UNKNOWN status is likewise never
        -- financially booked):
        booking_state NOT IN ('BOOKED', 'BOOKED_LEGACY')
        OR status = 'CONFIRMED'
      ) NOT VALID;
  END IF;
END
$mb00b_r3_022_state_machine$;

ALTER TABLE executions DROP CONSTRAINT IF EXISTS executions_booked_timestamp_check;
DO $mb00b_r3_022_booked_at$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'executions_booked_timestamp_check'
  ) THEN
    ALTER TABLE executions
      ADD CONSTRAINT executions_booked_timestamp_check CHECK (
        booking_state IS DISTINCT FROM 'BOOKED'
        OR booked_at IS NOT NULL
      ) NOT VALID;
  END IF;
END
$mb00b_r3_022_booked_at$;

-- ════════════════════════════════════════════════════════════════════════
-- FIX 4 — signature validation (NOT VALID CHECKs; btrim-based)
-- ════════════════════════════════════════════════════════════════════════
-- A verified network outcome (CONFIRMED / SUBMITTED) always carries its
-- transaction signature; NULL / empty / whitespace-only is refused.
-- Grandfathered historical rows are exempt (see header); UNKNOWN/FAILED
-- statuses are exempt by contract (post-submit network errors and
-- pre-broadcast failures legitimately carry no signature).
ALTER TABLE executions DROP CONSTRAINT IF EXISTS executions_signature_identity_check;
DO $mb00b_r3_022_signature$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'executions_signature_identity_check'
  ) THEN
    ALTER TABLE executions
      ADD CONSTRAINT executions_signature_identity_check CHECK (
        canonical_evidence_grandfathered
        OR status NOT IN ('CONFIRMED', 'SUBMITTED')
        OR (tx_signature IS NOT NULL AND btrim(tx_signature, E' \t\n\r') <> '')
      ) NOT VALID;
  END IF;
END
$mb00b_r3_022_signature$;

-- Canonical ledger fills: the signature identity binding of migration 019
-- (NOT NULL) extends to empty/whitespace-only values. LEGACY fills keep
-- their historical nullable/empty shape (the accepted 016 classification
-- explicitly tolerated them).
ALTER TABLE position_fills DROP CONSTRAINT IF EXISTS position_fills_canonical_signature_check;
DO $mb00b_r3_022_fill_signature$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'position_fills_canonical_signature_check'
  ) THEN
    ALTER TABLE position_fills
      ADD CONSTRAINT position_fills_canonical_signature_check CHECK (
        booking_provenance IS DISTINCT FROM 'CANONICAL'
        OR (signature IS NOT NULL AND btrim(signature, E' \t\n\r') <> '')
      ) NOT VALID;
  END IF;
END
$mb00b_r3_022_fill_signature$;

-- The failed-expense ledger's signature is the identity of the paid fee.
ALTER TABLE failed_transaction_expenses DROP CONSTRAINT IF EXISTS failed_expenses_signature_check;
DO $mb00b_r3_022_expense_signature$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'failed_expenses_signature_check'
  ) THEN
    ALTER TABLE failed_transaction_expenses
      ADD CONSTRAINT failed_expenses_signature_check CHECK (
        tx_signature IS NOT NULL AND btrim(tx_signature, E' \t\n\r') <> ''
      ) NOT VALID;
  END IF;
END
$mb00b_r3_022_expense_signature$;

-- ════════════════════════════════════════════════════════════════════════
-- FIX 1 — BOOKED_LEGACY is reserved for the accepted classification paths
-- ════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION enforce_booked_legacy_classification() RETURNS trigger AS $mb00b_r3_022_booked_legacy$
BEGIN
  IF NEW.booking_state = 'BOOKED_LEGACY' THEN
    -- (a) idempotent re-stamp: the row is already classified — identical
    --     application rewrites (COALESCE semantics) stay no-ops.
    IF TG_OP = 'UPDATE' AND OLD.booking_state = 'BOOKED_LEGACY' THEN
      RETURN NEW;
    END IF;
    -- (b) the one-time historical classification (migration 016 + the 020
    --     grandfathered stamp — the flag itself is immutable since 021).
    IF NEW.canonical_evidence_grandfathered = TRUE THEN
      RETURN NEW;
    END IF;
    -- (c) ledger-evidence convergence: a LEGACY-provenance fill exists for
    --     this execution's trade request — the same precondition the
    --     canonical bookkeeper verifies before its LEDGER verdict, which is
    --     the ONLY condition under which the executor / reconciliation
    --     runner call markLegacyBooked.
    IF EXISTS (
      SELECT 1 FROM position_fills f
       WHERE f.trade_request_id = NEW.trade_request_id
         AND f.booking_provenance = 'LEGACY'
    ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'executions booking_state = BOOKED_LEGACY is reserved for the accepted historical/legacy classification paths (MB-00B-R3 migration 022): a new non-grandfathered execution cannot self-declare BOOKED_LEGACY without its one-time migration classification (grandfathered) or a corresponding LEGACY-provenance ledger fill',
      DETAIL = 'execution_id=' || COALESCE(NEW.id::text, 'NULL')
        || ' trade_request_id=' || COALESCE(NEW.trade_request_id, 'NULL')
        || ' status=' || COALESCE(NEW.status, 'NULL')
        || ' grandfathered=' || NEW.canonical_evidence_grandfathered::text;
  END IF;
  RETURN NEW;
END;
$mb00b_r3_022_booked_legacy$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS executions_booked_legacy_classification ON executions;
CREATE TRIGGER executions_booked_legacy_classification
  BEFORE INSERT OR UPDATE ON executions
  FOR EACH ROW EXECUTE FUNCTION enforce_booked_legacy_classification();

-- ════════════════════════════════════════════════════════════════════════
-- FIX 2 — the UNKNOWN quarantine is immutable (no automated un-quarantine)
-- ════════════════════════════════════════════════════════════════════════
-- The store methods (markBooked / markLegacyBooked) and the canonical
-- bookkeeper already refuse quarantined rows before any mutation; the
-- trigger closes the direct-SQL lane. Manual human resolution remains an
-- explicit DBA operation outside every automated path (MB-00A §6).
CREATE OR REPLACE FUNCTION prohibit_quarantine_escape() RETURNS trigger AS $mb00b_r3_022_quarantine$
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.booking_state = 'UNKNOWN'
     AND NEW.booking_state IS DISTINCT FROM 'UNKNOWN' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'executions booking_state = UNKNOWN is a quarantine classification and is immutable (MB-00B-R3 migration 022): no automated write may move a quarantined row out of quarantine — resolution is an explicit human/DBA operation',
      DETAIL = 'execution_id=' || COALESCE(OLD.id::text, 'NULL')
        || ' attempted ' || COALESCE(OLD.booking_state, 'NULL')
        || ' -> ' || COALESCE(NEW.booking_state, 'NULL');
  END IF;
  RETURN NEW;
END;
$mb00b_r3_022_quarantine$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS executions_quarantine_immutable ON executions;
CREATE TRIGGER executions_quarantine_immutable
  BEFORE UPDATE ON executions
  FOR EACH ROW EXECUTE FUNCTION prohibit_quarantine_escape();

-- ════════════════════════════════════════════════════════════════════════
-- FIX 3 — canonical evidence is IMMUTABLE once written (non-grandfathered)
-- ════════════════════════════════════════════════════════════════════════
-- On a non-grandfathered row that ALREADY carries canonical evidence
-- (migration 019's all-or-nothing binding makes fill_side IS NOT NULL the
-- class marker — evidence is either absent or complete), NO field of the
-- evidence set may change afterwards: identical rewrites stay idempotent,
-- contradictory replacements are refused, and the original row state is
-- untouched after a refusal. Grandfathered rows are exempt: their documented
-- converging-evidence path (the reconciliation runner's canonical-verdict
-- COALESCE fill) is preserved verbatim.
CREATE OR REPLACE FUNCTION prohibit_canonical_evidence_replacement() RETURNS trigger AS $mb00b_r3_022_evidence_immutable$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.canonical_evidence_grandfathered = FALSE
     AND OLD.fill_side IS NOT NULL
     AND (
       NEW.tx_signature            IS DISTINCT FROM OLD.tx_signature
       OR NEW.fill_side            IS DISTINCT FROM OLD.fill_side
       OR NEW.filled_token_amount_raw IS DISTINCT FROM OLD.filled_token_amount_raw
       OR NEW.filled_token_amount  IS DISTINCT FROM OLD.filled_token_amount
       OR NEW.filled_amount_sol    IS DISTINCT FROM OLD.filled_amount_sol
       OR NEW.filled_lamports      IS DISTINCT FROM OLD.filled_lamports
       OR NEW.fee_lamports         IS DISTINCT FROM OLD.fee_lamports
       OR NEW.token_decimals       IS DISTINCT FROM OLD.token_decimals
       OR NEW.consideration_lamports IS DISTINCT FROM OLD.consideration_lamports
       OR NEW.rent_lamports        IS DISTINCT FROM OLD.rent_lamports
       OR NEW.wallet_delta_lamports IS DISTINCT FROM OLD.wallet_delta_lamports
       OR NEW.other_flow_lamports  IS DISTINCT FROM OLD.other_flow_lamports
       OR NEW.token_delta_raw      IS DISTINCT FROM OLD.token_delta_raw
       OR NEW.proposal_id          IS DISTINCT FROM OLD.proposal_id
       OR NEW.trade_request_id     IS DISTINCT FROM OLD.trade_request_id
     ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'executions canonical fill evidence is IMMUTABLE once written (MB-00B-R3 migration 022): the signature, side, token quantity/delta, fees, consideration, rent, wallet delta, other flows, decimals and execution identity of a non-grandfathered evidence-bearing row can never be replaced — contradictory evidence is a typed refusal, the original evidence is preserved',
      DETAIL = 'execution_id=' || COALESCE(OLD.id::text, 'NULL')
        || ' booking_state=' || COALESCE(OLD.booking_state, 'NULL');
  END IF;
  RETURN NEW;
END;
$mb00b_r3_022_evidence_immutable$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS executions_canonical_evidence_immutable ON executions;
CREATE TRIGGER executions_canonical_evidence_immutable
  BEFORE UPDATE ON executions
  FOR EACH ROW EXECUTE FUNCTION prohibit_canonical_evidence_replacement();

-- ════════════════════════════════════════════════════════════════════════
-- ONE-TIME ledger marker (guarded, replay-safe)
-- ════════════════════════════════════════════════════════════════════════
DO $mb00b_r3_022_marker$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM mb00a_migration_ledger
     WHERE id = '022_mb00b_r3_acceptance_blockers'
  ) THEN
    INSERT INTO mb00a_migration_ledger (id, note)
      VALUES ('022_mb00b_r3_acceptance_blockers',
              'MB-00B-R3 ACCEPTANCE BLOCKER: BOOKED_LEGACY reserved for the historical classification + LEGACY-ledger convergence paths; booking state machine bound at the database boundary (booked ⇒ CONFIRMED, BOOKED ⇒ booked_at, quarantine immutable); canonical fill evidence immutable once written on non-grandfathered rows; NULL/empty/whitespace signatures refused for verified network outcomes, canonical fills and the expense ledger');
  END IF;
END
$mb00b_r3_022_marker$;
