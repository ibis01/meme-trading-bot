-- MB-00B-R3 (2026-12-17): financial-accounting integrity closure — forward migration.
--
-- WHY a NEW file (020) instead of editing 001/007/015/019 (Rule 31 /
-- MB-00A §5): migrate.ts re-runs every migration file on every invocation
-- and earlier migrations may already be applied to persistent environments.
-- Their history is NOT rewritten; every change below is forward-only,
-- additive and idempotent.
--
-- ── R3 finding 5: the expense ledger binds to its financial identities ──
-- failed_transaction_expenses gains the explicit accounting-date uncertainty
-- flag (the R3 expense record persists verified_at = NULL when the chain
-- supplied no TOP-LEVEL blockTime — uncertainty is stored, the observation
-- time is never labeled chain-verified) and FOREIGN KEYS binding every
-- expense row to its genuine execution and proposal identities. The FKs are
-- added NOT VALID: they bind EVERY new INSERT/UPDATE from the moment they
-- exist (an expense for a non-existent execution/proposal is refused with
-- 23503) while pre-existing rows are never re-scanned — historical databases
-- upgrade cleanly and full-migration replays stay inert (the accepted
-- MB-00A A-01 replay-safety contract).
--
-- ── R3 finding 9 / mandate 9: grandfathered vs canonical rows ───────────
-- executions.canonical_evidence_grandfathered (BOOLEAN, default FALSE) is
-- the EXPLICIT distinction between historical rows and new canonical rows:
--   • GRANDFATHERED (TRUE): rows whose BOOKED/BOOKED_LEGACY stamp predates
--     canonical fill evidence (the rows migration 016 legitimately classified
--     from booked_at / legacy ledger evidence alone). One-time guarded
--     backfill below — never re-scanned on replay.
--   • CANONICAL (FALSE, default): every row written from now on.
-- A forward-binding trigger enforces: a NEW (non-grandfathered) execution
-- can be stamped BOOKED only with COMPLETE canonical fill evidence — an
-- invalid DIRECT SQL write (a booked row without its immutable evidence) is
-- refused at the database boundary. Historical rows are exempt by their
-- grandfathered stamp, so the upgrade never re-scans or rewrites them.
--
-- ── R3 finding 8: one canonical ledger row per trade request ────────────
-- A partial UNIQUE index binds canonical position_fills to ONE row per
-- trade_request_id (ambiguous double-booked evidence is unwritable). LEGACY
-- rows are deliberately out of scope — their historical shape is preserved
-- verbatim, never re-scanned.
--
-- ── rollback documentation (accurate) ────────────────────────────────────
-- Application rollback does NOT reverse database migrations automatically:
-- reverting application code leaves this migration's columns, constraints
-- and triggers in place. There is no automated down-migration; a manual
-- reverse script would have to drop the objects below and would DESTROY the
-- integrity guarantees for any rows written meanwhile — it is deliberately
-- not provided (MB-00A audit §6 convention).

-- ── (1) failed_transaction_expenses: uncertainty flag + identity FKs ──
ALTER TABLE failed_transaction_expenses
  ADD COLUMN IF NOT EXISTS accounting_date_uncertain BOOLEAN NOT NULL DEFAULT FALSE;

-- Invariant: the uncertainty flag is EXACTLY "no chain-verified failure
-- time". NOT VALID: binds every new write (the R3 store persists
-- verified_at = NULL ⇔ accounting_date_uncertain = TRUE) without scanning
-- pre-existing rows (historical rows all carry verified_at, so the flag is
-- definitionally FALSE for them).
ALTER TABLE failed_transaction_expenses
  DROP CONSTRAINT IF EXISTS failed_expenses_uncertainty_binding_check;
ALTER TABLE failed_transaction_expenses
  ADD CONSTRAINT failed_expenses_uncertainty_binding_check
  CHECK (accounting_date_uncertain = (verified_at IS NULL)) NOT VALID;

-- Every expense binds to a GENUINE execution (the FAILED identity the
-- executor/reconciler asserted before writing). NOT VALID: binds new
-- writes, never re-scans history (upgrade-safe, replay-safe).
ALTER TABLE failed_transaction_expenses
  DROP CONSTRAINT IF EXISTS failed_expenses_execution_fk;
DO $mb00b_r3_expense_fk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'failed_expenses_execution_fk'
  ) THEN
    ALTER TABLE failed_transaction_expenses
      ADD CONSTRAINT failed_expenses_execution_fk
      FOREIGN KEY (execution_id) REFERENCES executions(id) NOT VALID;
  END IF;
END
$mb00b_r3_expense_fk$;

-- Every expense binds to its proposal identity when carried.
ALTER TABLE failed_transaction_expenses
  DROP CONSTRAINT IF EXISTS failed_expenses_proposal_fk;
DO $mb00b_r3_expense_proposal_fk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'failed_expenses_proposal_fk'
  ) THEN
    ALTER TABLE failed_transaction_expenses
      ADD CONSTRAINT failed_expenses_proposal_fk
      FOREIGN KEY (proposal_id) REFERENCES trade_proposals(id) NOT VALID;
  END IF;
END
$mb00b_r3_expense_proposal_fk$;

-- ── (2) executions: grandfathered vs canonical distinction (mandate 9) ──
ALTER TABLE executions
  ADD COLUMN IF NOT EXISTS canonical_evidence_grandfathered BOOLEAN NOT NULL DEFAULT FALSE;

-- One-time guarded backfill: rows whose BOOKED/BOOKED_LEGACY stamp exists
-- WITHOUT canonical fill evidence are explicitly GRANDFATHERED historical
-- rows. Rows with complete canonical evidence stay canonical (FALSE). The
-- mb00a_migration_ledger marker (the durable MB-00A contract mechanism)
-- guarantees the backfill runs exactly once — replays never re-stamp.
DO $mb00b_r3_grandfathered$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM mb00a_migration_ledger
     WHERE id = '020_mb00b_r3_financial_integrity'
  ) THEN
    UPDATE executions
       SET canonical_evidence_grandfathered = TRUE
     WHERE booking_state IN ('BOOKED', 'BOOKED_LEGACY')
       AND fill_side IS NULL;
  END IF;
END
$mb00b_r3_grandfathered$;

CREATE INDEX IF NOT EXISTS idx_executions_grandfathered
  ON executions (canonical_evidence_grandfathered)
  WHERE canonical_evidence_grandfathered = TRUE;

-- Forward binding: a NEW (non-grandfathered) execution may be stamped
-- BOOKED only with COMPLETE canonical fill evidence — the same all-or-
-- nothing contract migration 019 enforces on arbitrary writes, applied to
-- the canonical booking stamp itself. Historical rows are exempt through
-- their grandfathered stamp (the trigger only fires on writes, so pre-
-- existing rows are never re-scanned and replays stay inert).
CREATE OR REPLACE FUNCTION enforce_canonical_booking_evidence() RETURNS trigger AS $mb00b_r3_booking_evidence$
BEGIN
  IF NEW.booking_state = 'BOOKED'
     AND NEW.canonical_evidence_grandfathered = FALSE
     AND (
       NEW.fill_side IS NULL
       OR NEW.filled_token_amount_raw IS NULL
       OR NEW.filled_lamports IS NULL
       OR NEW.fee_lamports IS NULL
       OR NEW.token_decimals IS NULL
       OR NEW.consideration_lamports IS NULL
       OR NEW.rent_lamports IS NULL
       OR NEW.wallet_delta_lamports IS NULL
       OR NEW.other_flow_lamports IS NULL
       OR NEW.token_delta_raw IS NULL
     ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'executions canonical booking is incomplete (MB-00B-R3 migration 020): a non-grandfathered execution can be stamped BOOKED only with complete canonical fill evidence',
      DETAIL = 'execution_id=' || NEW.id || ' booking_state=' || COALESCE(NEW.booking_state, 'NULL');
  END IF;
  RETURN NEW;
END;
$mb00b_r3_booking_evidence$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS executions_canonical_booking_evidence ON executions;
CREATE TRIGGER executions_canonical_booking_evidence
  BEFORE INSERT OR UPDATE ON executions
  FOR EACH ROW EXECUTE FUNCTION enforce_canonical_booking_evidence();

-- ── (3) position_fills: one CANONICAL ledger row per trade request ──────
-- R3 finding 8: multiple canonical ledger rows claiming one trade request
-- are ambiguous double-booked evidence — unwritable at the database
-- boundary. LEGACY rows are explicitly out of scope (their historical shape
-- is preserved verbatim — never re-scanned, never re-classified).
CREATE UNIQUE INDEX IF NOT EXISTS idx_position_fills_canonical_trade_request
  ON position_fills (trade_request_id)
  WHERE booking_provenance = 'CANONICAL';

-- ── (4) ONE-TIME ledger marker (guarded, replay-safe) ────────────────────
DO $mb00b_r3_marker$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM mb00a_migration_ledger
     WHERE id = '020_mb00b_r3_financial_integrity'
  ) THEN
    INSERT INTO mb00a_migration_ledger (id, note)
      VALUES ('020_mb00b_r3_financial_integrity',
              'MB-00B-R3: expense identity FKs + accounting-date uncertainty flag, grandfathered/canonical execution distinction with the forward-binding BOOKED-evidence trigger, one canonical ledger row per trade request');
  END IF;
END
$mb00b_r3_marker$;
