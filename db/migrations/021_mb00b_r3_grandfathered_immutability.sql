-- MB-00B-R3 FINAL BLOCKER (2026-12-18): grandfathered-evidence bypass closure — forward migration.
--
-- WHY a NEW file (021) instead of editing 020 (Rule 31 / MB-00A §5):
-- migrate.ts re-runs every migration file on every invocation and migration
-- 020 may already be applied to persistent environments. Its history is NOT
-- rewritten; every change below is forward-only, additive and idempotent.
--
-- ── The bypass being closed ──────────────────────────────────────────────
-- Migration 020's forward-binding trigger (enforce_canonical_booking_evidence)
-- enforces COMPLETE canonical fill evidence only when
-- executions.canonical_evidence_grandfathered = FALSE. The flag itself was
-- writable by ANY new INSERT or UPDATE: a new row could self-declare
-- canonical_evidence_grandfathered = TRUE and thereby escape the canonical
-- booking-evidence gate entirely — a database-boundary bypass of the MB-00B
-- accounting contract.
--
-- The intended rule (restored here at the DATABASE boundary, never in
-- application code):
--   • TRUE is reserved EXCLUSIVELY for historical rows classified by the
--     one-time migration-020 backfill (which ran BEFORE this file on every
--     legitimate path: fresh databases and 001→019 upgrades apply 020 first,
--     so the controlled historical classification window closes permanently
--     the moment this migration exists).
--   • New executions can NEVER self-declare as grandfathered: an INSERT
--     carrying TRUE is refused, a FALSE→TRUE transition is refused, and a
--     TRUE→FALSE transition (un-classifying historical evidence) is refused.
--   • A new NON-grandfathered BOOKED execution must additionally carry a
--     NON-EMPTY transaction signature, its proposal identity, its execution
--     identity and a CONSISTENT booked_at (a BOOKED stamp without its
--     booking timestamp is refused). Incomplete or identity-free canonical
--     BOOKED rows are unwritable at the database boundary.
--
-- ── Historical upgrade path preserved ────────────────────────────────────
-- Migration 020's guarded backfill (marker '020_mb00b_r3_financial_integrity'
-- in mb00a_migration_ledger) is untouched and still stamps ONLY pre-existing
-- historical BOOKED/BOOKED_LEGACY rows without canonical fill evidence;
-- complete canonical rows stay non-grandfathered; replays never re-scan or
-- rewrite historical rows. On every legitimate upgrade the backfill executes
-- while 020 runs — before this file creates its triggers — so the one-time
-- classification path is preserved verbatim while every post-021 write path
-- is locked. The MB-00A ledger marker contract is extended with this
-- migration's own guarded marker row (exactly one row, replay-safe).
--
-- ── Replay safety (accepted MB-00A A-01 contract) ────────────────────────
-- migrate.ts re-runs this file on EVERY invocation: the functions are
-- CREATE OR REPLACE, the triggers are DROP IF EXISTS + CREATE, and the
-- marker INSERT is guarded by the ledger. The triggers bind EVERY new
-- INSERT/UPDATE from the moment they exist; no row is ever re-scanned.
-- migrate.ts sends this entire file as ONE multi-statement simple query —
-- a single implicit transaction: partial application is impossible.
--
-- ── rollback documentation (accurate) ────────────────────────────────────
-- Application rollback does NOT reverse database migrations automatically:
-- reverting application code leaves this migration's triggers in place.
-- There is no automated down-migration; a manual reverse script would have
-- to drop the objects below and would DESTROY the immutability guarantee
-- for any rows written meanwhile — it is deliberately not provided
-- (MB-00A audit §6 convention).

-- ── (1) The grandfathered flag is IMMUTABLE after migration classification ──
-- Refused at the database boundary (never in application code):
--   • INSERT of a NEW execution with canonical_evidence_grandfathered = TRUE;
--   • UPDATE changing FALSE → TRUE (the bypass this migration closes);
--   • UPDATE changing TRUE → FALSE (un-classifying historical evidence).
-- Any attempt to assign grandfathered status outside the controlled
-- historical migration path (migration 020's one-time backfill, which
-- always precedes this trigger's existence) is refused with 23514.
CREATE OR REPLACE FUNCTION prohibit_grandfathered_flag_assignment() RETURNS trigger AS $mb00b_r3_grandfathered_immutable$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.canonical_evidence_grandfathered IS TRUE THEN
      RAISE EXCEPTION USING
        ERRCODE = 'check_violation',
        MESSAGE = 'executions canonical_evidence_grandfathered = TRUE is reserved for the one-time historical migration backfill (MB-00B-R3 migration 021): a new execution can never self-declare as grandfathered',
        DETAIL = 'execution_id=' || NEW.id || ' proposal_id=' || COALESCE(NEW.proposal_id::text, 'NULL') || ' booking_state=' || COALESCE(NEW.booking_state, 'NULL');
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.canonical_evidence_grandfathered IS DISTINCT FROM OLD.canonical_evidence_grandfathered THEN
      RAISE EXCEPTION USING
        ERRCODE = 'check_violation',
        MESSAGE = 'executions canonical_evidence_grandfathered is IMMUTABLE after migration classification (MB-00B-R3 migration 021): the grandfathered flag can never be toggled by any write outside the controlled historical migration backfill',
        DETAIL = 'execution_id=' || OLD.id || ' attempted ' || OLD.canonical_evidence_grandfathered::text || ' -> ' || NEW.canonical_evidence_grandfathered::text;
    END IF;
  END IF;
  RETURN NEW;
END;
$mb00b_r3_grandfathered_immutable$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS executions_grandfathered_immutable ON executions;
CREATE TRIGGER executions_grandfathered_immutable
  BEFORE INSERT OR UPDATE ON executions
  FOR EACH ROW EXECUTE FUNCTION prohibit_grandfathered_flag_assignment();

-- ── (2) Canonical BOOKED identity: signature, proposal, execution, booked_at ──
-- A new NON-grandfathered BOOKED execution must carry — IN ADDITION to the
-- complete canonical fill evidence migration 020 already enforces — a
-- NON-EMPTY transaction signature, its proposal identity, its execution
-- identity and a CONSISTENT booked_at timestamp. Historical rows are exempt
-- through their grandfathered stamp (the trigger only binds the canonical
-- class; pre-existing rows are never re-scanned and replays stay inert).
CREATE OR REPLACE FUNCTION enforce_canonical_booked_identity() RETURNS trigger AS $mb00b_r3_booked_identity$
BEGIN
  IF NEW.booking_state = 'BOOKED'
     AND NEW.canonical_evidence_grandfathered = FALSE
     AND (
       NEW.tx_signature IS NULL
       OR NEW.tx_signature = ''
       OR NEW.proposal_id IS NULL
       OR NEW.id IS NULL
       OR NEW.booked_at IS NULL
     ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'executions canonical BOOKED identity is incomplete (MB-00B-R3 migration 021): a non-grandfathered BOOKED execution requires a non-empty transaction signature, its proposal identity, its execution identity and a consistent booked_at',
      DETAIL = 'execution_id=' || COALESCE(NEW.id::text, 'NULL')
        || ' tx_signature=' || COALESCE(NEW.tx_signature, 'NULL')
        || ' proposal_id=' || COALESCE(NEW.proposal_id::text, 'NULL')
        || ' booked_at=' || COALESCE(NEW.booked_at::text, 'NULL');
  END IF;
  RETURN NEW;
END;
$mb00b_r3_booked_identity$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS executions_canonical_booked_identity ON executions;
CREATE TRIGGER executions_canonical_booked_identity
  BEFORE INSERT OR UPDATE ON executions
  FOR EACH ROW EXECUTE FUNCTION enforce_canonical_booked_identity();

-- ── (3) ONE-TIME ledger marker (guarded, replay-safe) ────────────────────
-- Extends the MB-00A durable ledger contract: this migration's activation is
-- recorded exactly once; replays never insert a second row.
DO $mb00b_r3_021_marker$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM mb00a_migration_ledger
     WHERE id = '021_mb00b_r3_grandfathered_immutability'
  ) THEN
    INSERT INTO mb00a_migration_ledger (id, note)
      VALUES ('021_mb00b_r3_grandfathered_immutability',
              'MB-00B-R3 FINAL BLOCKER: canonical_evidence_grandfathered is immutable after migration classification (INSERT TRUE refused, FALSE→TRUE and TRUE→FALSE refused — the flag is reserved exclusively for migration 020''s one-time historical backfill) and a non-grandfathered BOOKED execution additionally requires a non-empty transaction signature, proposal/execution identity and a consistent booked_at');
  END IF;
END
$mb00b_r3_021_marker$;
