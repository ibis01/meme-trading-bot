-- MB-00A (2026-12-15, acceptance-corrected 2026-12-16): storage-integrity
-- corrective forward migration.
--
-- Why a NEW file (016) instead of editing 014/015 (Rule 31 / MB-00A §5):
-- migrate.ts re-runs every migration file on every invocation and there is
-- no schema-version tracking, so migrations 014/015 may already have been
-- applied to persistent environments. Their history is therefore NOT
-- rewritten; every correction below is forward-only and idempotent.
--
-- Corrections carried here:
--   (1) trade_proposals sizing contract is tightened to the FULL
--       side-discriminated shape. 014 allowed a SELL row to also carry a
--       non-NULL amount_sol (contradictory sizing) and a BUY row to carry
--       sell_percent_bps. Historical rows are NORMALIZED before the stricter
--       constraint is validated — never deleted (MB-00A §5).
--   (2) executions.booking_state classification (MB-00A §6): 015 added
--       booked_at, which makes every pre-015 CONFIRMED row read
--       booked_at IS NULL — the repair-queue scan must NOT classify those
--       as unbooked. Existing rows are classified from VERIFIABLE evidence
--       only; unverifiable rows are quarantined as UNKNOWN for manual
--       investigation. No booking timestamps, quantities, signatures or
--       financial evidence are ever fabricated here.
--
-- ── Replay safety (acceptance item A-01) ────────────────────────────────
-- The historical classification (2a/2b/2c) is DURABLE ONE-TIME, guarded by
-- a marker row in mb00a_migration_ledger — NOT by any wall-clock cutoff
-- (a time-based cutoff would silently misclassify rows created after the
-- upgrade but before the cutoff). Once the marker exists, replaying this
-- file (which migrate.ts does on EVERY invocation) never touches
-- executions.booking_state again, so CONFIRMED executions that the bot
-- legitimately creates AFTER the upgrade — still unbooked, still
-- unclassified — are never mis-quarantined by a replay.
--
-- ── Transactional protection against partial application (A-01) ────────
-- migrate.ts sends this entire file as ONE parameterless multi-statement
-- query (PostgreSQL simple query protocol), which the server executes in a
-- SINGLE implicit transaction: any statement failing aborts every statement
-- in the file, including the marker INSERT. A half-applied classification
-- (rows stamped, marker missing — or the reverse) is therefore impossible.
--
-- ── Supported upgrade assumptions (acceptance item A-04) ────────────────
--   • The environment is at schema ≤ 013, or already carries 014/015/016:
--     every statement below is IF NOT EXISTS / IF EXISTS based and re-runs
--     harmlessly (the classification itself runs exactly once — see above).
--   • Migrations are applied at deploy time, BEFORE the bot process resumes
--     creating CONFIRMED executions. The one-time classification is correct
--     only for rows that existed when the marker was first stamped.
--   • Historical SELL rows (the upgrade fixture) carry a POSITIVE
--     amount_sol: the original schema (001) declared
--     `amount_sol NUMERIC NOT NULL CHECK (amount_sol > 0)`, so a zero-SOL
--     row could NEVER be persisted — SELL writes under 001 crashed on
--     insert (audit C4). Positive-SOL is therefore the only shape that can
--     exist historically, and the normalization below rewrites it to the
--     side-discriminated contract (amount_sol = NULL + integer bps).
--   • Historical rows are normalized or quarantined — never deleted, never
--     back-dated, never given fabricated financial data.
--   • Rollback: reverting application code does NOT reverse database
--     migrations — the DDL, the marker and the classification written here
--     PERSIST after a code revert. Manual reversal (dropping the
--     classification columns/constraints and this ledger table) is an
--     explicit DBA operation; quarantined rows must be resolved by a human
--     either way. See docs/audits/MB-00A §6.

-- ── (1a) Normalize historical rows to the side-discriminated contract ──
-- SELL rows must carry NULL amount_sol and integer bps in [1,10000].
-- 014 defaulted missing bps to 10000 (full close, the only recoverable
-- interpretation) — that default is REUSED VERBATIM, never invented here.
-- Replay-safe: after the first application the tightened constraint (1b)
-- guarantees no row violates this shape, so the UPDATE matches nothing.
UPDATE trade_proposals
   SET amount_sol = NULL,
       sell_percent_bps = COALESCE(sell_percent_bps, 10000)
 WHERE side = 'SELL'
   AND (amount_sol IS NOT NULL OR sell_percent_bps IS NULL);

-- BUY rows must not carry an exit fraction.
UPDATE trade_proposals
   SET sell_percent_bps = NULL
 WHERE side = 'BUY'
   AND sell_percent_bps IS NOT NULL;

-- ── (1b) Tightened side-discriminated constraint ──
ALTER TABLE trade_proposals
  DROP CONSTRAINT IF EXISTS trade_proposals_side_amount_check;

ALTER TABLE trade_proposals
  ADD CONSTRAINT trade_proposals_side_amount_check
  CHECK (
    (side = 'BUY'
      AND amount_sol IS NOT NULL AND amount_sol > 0
      AND sell_percent_bps IS NULL)
    OR
    (side = 'SELL'
      AND amount_sol IS NULL
      AND sell_percent_bps IS NOT NULL
      AND sell_percent_bps BETWEEN 1 AND 10000)
  );

-- ── (2) Booking-state classification ──
ALTER TABLE executions ADD COLUMN IF NOT EXISTS booking_state TEXT;

ALTER TABLE executions
  DROP CONSTRAINT IF EXISTS executions_booking_state_check;

ALTER TABLE executions
  ADD CONSTRAINT executions_booking_state_check
  CHECK (booking_state IS NULL OR booking_state IN ('BOOKED','BOOKED_LEGACY','UNKNOWN'));

-- Durable one-time classification ledger. A row here means "the historical
-- booking-state classification for THIS migration has already been applied
-- to this database" — verified by the guarded DO block below on every
-- replay. Narrowly scoped to MB-00A: it is NOT a general schema-version
-- tracker (that remains deferred housekeeping, see audit §5).
CREATE TABLE IF NOT EXISTS mb00a_migration_ledger (
  id          TEXT PRIMARY KEY,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  note        TEXT
);

-- The classification itself: guarded by the durable marker. Inside one
-- implicit transaction with the marker INSERT (see "transactional
-- protection" above) — all-or-nothing.
DO $mb00a_classification$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM mb00a_migration_ledger
     WHERE id = '016_mb00a_booking_classification'
  ) THEN
    -- (2a) BOOKED — verified: canonical bookkeeper evidence (booked_at was
    -- set in the same transaction that wrote the fill).
    UPDATE executions
       SET booking_state = 'BOOKED'
     WHERE booked_at IS NOT NULL
       AND booking_state IS NULL;

    -- (2b) BOOKED_LEGACY — verified: a position_fills row exists for this
    -- execution's trade_request_id (written by the legacy confirm path).
    -- Signature columns must agree whenever BOTH are present;
    -- contradictory signatures are NOT treated as evidence (they fall
    -- through to quarantine below).
    UPDATE executions e
       SET booking_state = 'BOOKED_LEGACY'
     WHERE e.booked_at IS NULL
       AND e.booking_state IS NULL
       AND e.status = 'CONFIRMED'
       AND EXISTS (
            SELECT 1 FROM position_fills f
             WHERE f.trade_request_id = e.trade_request_id
               AND (f.signature IS NULL OR f.signature = ''
                    OR e.tx_signature IS NULL OR e.tx_signature = ''
                    OR f.signature = e.tx_signature)
       );

    -- (2c) UNKNOWN — historical rows with NO verifiable evidence are
    -- quarantined. They are NEVER classified as unbooked (which would put
    -- them in the repair queue and could trigger automatic rebooking) and
    -- never assigned a booking timestamp.
    -- See listBookingQuarantine() / docs/audits/MB-00A.
    UPDATE executions
       SET booking_state = 'UNKNOWN'
     WHERE status = 'CONFIRMED'
       AND booked_at IS NULL
       AND booking_state IS NULL;

    INSERT INTO mb00a_migration_ledger (id, note)
      VALUES ('016_mb00a_booking_classification',
              'one-time historical booking-state classification (MB-00A, acceptance A-01)');
  END IF;
END
$mb00a_classification$;

-- Quarantine review index: bounded, deterministic listing for investigation.
CREATE INDEX IF NOT EXISTS idx_executions_booking_quarantine
  ON executions (executed_at)
  WHERE booking_state = 'UNKNOWN';
