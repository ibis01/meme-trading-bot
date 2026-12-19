-- MB-00B (2026-12-16): exact financial accounting — forward migration.
--
-- WHY a NEW file (017) instead of editing 001/006/015 (Rule 31 / MB-00A §5):
-- migrate.ts re-runs every migration file on every invocation and there is
-- no schema-version tracking, so earlier migrations may already be applied
-- to persistent environments. Their history is NOT rewritten; every change
-- below is forward-only, additive and idempotent.
--
-- ── Canonical unit contract (docs/audits/MB-00B-exact-financial-accounting.md) ──
--   SOL amounts       → integer LAMPORTS (BIGINT columns, decimal strings
--                       at the JSON boundary).
--   Token quantities  → integer BASE UNITS (TEXT digit-string columns —
--                       SPL supplies can exceed int64 range, so TEXT is the
--                       lossless serialization).
--   Token decimals    → explicit INT column, validated 0..30.
--   positions.quantity / avg_cost_sol / position_fills.price_sol /
--   total_sol / daily_pnl.realized_pnl_sol remain as DERIVED DISPLAY
--   columns (written from exact values by the bookkeeper) — they are no
--   longer authoritative.
--
-- ── Fee attribution policy (authoritative definition) ──
--   consideration_lamports — trade-only SOL (wallet delta with fee and rent
--                            effects removed). Never conflated with fees.
--   fee_lamports           — network + priority fee (meta.fee).
--   rent_lamports          — refundable account-rent balance change
--                            (created minus released; signed). NEVER part
--                            of cost basis.
--   BUY  cost basis       += consideration + fee   (acquisition costs
--                            capitalized ONCE — never re-counted as an
--                            expense on the BUY day).
--   SELL net proceeds      = consideration − fee.
--   SELL realized PnL      = net proceeds − allocated cost basis.
--
-- ── Historical data policy (quarantine, never guessed) ──
-- Pre-existing rows carry quantities whose UNIT (raw base units vs display
-- units) cannot be independently established — MB-00A recorded that the old
-- bookkeeper wrote RAW units into positions.quantity on BUY while SELL math
-- ran in DISPLAY units. This migration therefore NEVER multiplies or divides
-- a historical quantity by a decimal factor. Instead, a ONE-TIME guarded
-- stamp (marker row in mb00a_migration_ledger — the same durable mechanism
-- as MB-00A acceptance item A-01) marks:
--   positions.cost_basis_state = 'LEGACY_AMBIGUOUS' (quantity_raw stays NULL)
--   position_fills.booking_provenance = 'LEGACY'    (exact columns stay NULL)
-- The canonical bookkeeper REFUSES to mutate LEGACY_AMBIGUOUS positions
-- (typed BOOKING_POSITION_AMBIGUOUS) — an explicit human repair (verifying
-- units and setting quantity_raw + cost_basis_state='EXACT') is the only
-- path back. accounting_date IS backfilled for historical fills: it is
-- derivable metadata (executed_at::date in UTC), not fabricated financial
-- evidence.
--
-- ── Replay safety ──
-- The one-time stamping is guarded by the marker row below; replaying this
-- file never re-stamps rows (rows the bot creates after the upgrade carry
-- EXACT/CANONICAL written by the bookkeeper and are never touched).
-- All DDL is IF NOT EXISTS / IF EXISTS based and re-runs harmlessly.
-- migrate.ts sends the whole file as ONE multi-statement simple query —
-- a single implicit transaction: partial application is impossible.

-- ── (1) positions: exact authoritative columns ──
ALTER TABLE positions
  ADD COLUMN IF NOT EXISTS token_decimals INT,
  ADD COLUMN IF NOT EXISTS quantity_raw TEXT,
  ADD COLUMN IF NOT EXISTS total_cost_basis_lamports BIGINT,
  ADD COLUMN IF NOT EXISTS cost_basis_state TEXT;

ALTER TABLE positions DROP CONSTRAINT IF EXISTS positions_token_decimals_check;
ALTER TABLE positions
  ADD CONSTRAINT positions_token_decimals_check
  CHECK (token_decimals IS NULL OR token_decimals BETWEEN 0 AND 30);

ALTER TABLE positions DROP CONSTRAINT IF EXISTS positions_quantity_raw_check;
ALTER TABLE positions
  ADD CONSTRAINT positions_quantity_raw_check
  CHECK (quantity_raw IS NULL OR quantity_raw ~ '^[0-9]+$');

ALTER TABLE positions DROP CONSTRAINT IF EXISTS positions_total_cost_basis_check;
ALTER TABLE positions
  ADD CONSTRAINT positions_total_cost_basis_check
  CHECK (total_cost_basis_lamports IS NULL OR total_cost_basis_lamports >= 0);

ALTER TABLE positions DROP CONSTRAINT IF EXISTS positions_cost_basis_state_check;
ALTER TABLE positions
  ADD CONSTRAINT positions_cost_basis_state_check
  CHECK (cost_basis_state IN ('EXACT', 'LEGACY_AMBIGUOUS'));

-- ── (2) position_fills: immutable exact evidence ──
ALTER TABLE position_fills
  ADD COLUMN IF NOT EXISTS execution_id UUID,
  ADD COLUMN IF NOT EXISTS token_mint TEXT,
  ADD COLUMN IF NOT EXISTS token_decimals INT,
  ADD COLUMN IF NOT EXISTS quantity_raw TEXT,
  ADD COLUMN IF NOT EXISTS consideration_lamports BIGINT,
  ADD COLUMN IF NOT EXISTS fee_lamports BIGINT,
  ADD COLUMN IF NOT EXISTS rent_lamports BIGINT,
  ADD COLUMN IF NOT EXISTS allocated_cost_basis_lamports BIGINT,
  ADD COLUMN IF NOT EXISTS net_proceeds_lamports BIGINT,
  ADD COLUMN IF NOT EXISTS realized_pnl_lamports BIGINT,
  ADD COLUMN IF NOT EXISTS booking_provenance TEXT,
  ADD COLUMN IF NOT EXISTS accounting_date DATE;

ALTER TABLE position_fills DROP CONSTRAINT IF EXISTS position_fills_token_decimals_check;
ALTER TABLE position_fills
  ADD CONSTRAINT position_fills_token_decimals_check
  CHECK (token_decimals IS NULL OR token_decimals BETWEEN 0 AND 30);

ALTER TABLE position_fills DROP CONSTRAINT IF EXISTS position_fills_quantity_raw_check;
ALTER TABLE position_fills
  ADD CONSTRAINT position_fills_quantity_raw_check
  CHECK (quantity_raw IS NULL OR quantity_raw ~ '^[0-9]+$');

-- Unsigned amounts are never negative; realized PnL is signed by nature.
ALTER TABLE position_fills DROP CONSTRAINT IF EXISTS position_fills_exact_amounts_check;
ALTER TABLE position_fills
  ADD CONSTRAINT position_fills_exact_amounts_check
  CHECK (
    (consideration_lamports IS NULL OR consideration_lamports >= 0)
    AND (fee_lamports IS NULL OR fee_lamports >= 0)
    AND (allocated_cost_basis_lamports IS NULL OR allocated_cost_basis_lamports >= 0)
    AND (net_proceeds_lamports IS NULL OR net_proceeds_lamports >= 0)
  );

ALTER TABLE position_fills DROP CONSTRAINT IF EXISTS position_fills_provenance_check;
ALTER TABLE position_fills
  ADD CONSTRAINT position_fills_provenance_check
  CHECK (booking_provenance IN ('CANONICAL', 'LEGACY'));

CREATE INDEX IF NOT EXISTS idx_fills_execution ON position_fills(execution_id);
CREATE INDEX IF NOT EXISTS idx_fills_accounting_date ON position_fills(accounting_date);

-- ── (3) daily_pnl: exact lamport accounting (authoritative) ──
-- gross_realized_lamports — Σ consideration of SELL fills booked that day.
-- fees_lamports           — Σ fee of SELL fills booked that day (expenses).
-- net_realized_lamports   — Σ realized PnL of SELL fills booked that day
--                           (SIGNED: a losing day is negative — this is the
--                           authoritative input of the daily-loss gate).
-- BUY fills contribute nothing here (their fees are capitalized into the
-- position cost basis exactly once). Historical days keep their legacy
-- realized_pnl_sol display value; exact columns start at 0 — never
-- retro-fabricated. net has NO equality CHECK against gross − fees because
-- allocated cost basis (a per-fill column) sits between them:
--   net = gross − fees − Σ allocated_cost_basis_lamports(fills of the day).
ALTER TABLE daily_pnl
  ADD COLUMN IF NOT EXISTS gross_realized_lamports BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fees_lamports BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS net_realized_lamports BIGINT NOT NULL DEFAULT 0;

ALTER TABLE daily_pnl DROP CONSTRAINT IF EXISTS daily_pnl_exact_gross_check;
ALTER TABLE daily_pnl
  ADD CONSTRAINT daily_pnl_exact_gross_check CHECK (gross_realized_lamports >= 0);
ALTER TABLE daily_pnl DROP CONSTRAINT IF EXISTS daily_pnl_exact_fees_check;
ALTER TABLE daily_pnl
  ADD CONSTRAINT daily_pnl_exact_fees_check CHECK (fees_lamports >= 0);

-- ── (4) executions: exact fill-evidence additions ──
-- filled_lamports: the trade-attributable SOL delta in lamports (same
-- semantics as the legacy filled_amount_sol text — wallet delta with fee and
-- rent effects re-attributed — so both columns describe the same evidence).
-- fee_lamports / token_decimals extend the A-02 conflict-guarded evidence.
ALTER TABLE executions
  ADD COLUMN IF NOT EXISTS filled_lamports BIGINT,
  ADD COLUMN IF NOT EXISTS fee_lamports BIGINT,
  ADD COLUMN IF NOT EXISTS token_decimals INT;

ALTER TABLE executions DROP CONSTRAINT IF EXISTS executions_filled_lamports_check;
ALTER TABLE executions
  ADD CONSTRAINT executions_filled_lamports_check
  CHECK (filled_lamports IS NULL OR filled_lamports >= 0);

ALTER TABLE executions DROP CONSTRAINT IF EXISTS executions_fee_lamports_check;
ALTER TABLE executions
  ADD CONSTRAINT executions_fee_lamports_check
  CHECK (fee_lamports IS NULL OR fee_lamports >= 0);

ALTER TABLE executions DROP CONSTRAINT IF EXISTS executions_token_decimals_check;
ALTER TABLE executions
  ADD CONSTRAINT executions_token_decimals_check
  CHECK (token_decimals IS NULL OR token_decimals BETWEEN 0 AND 30);

-- ── (5) ONE-TIME historical stamping (guarded, replay-safe) ──
DO $mb00b_exact_accounting$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM mb00a_migration_ledger
     WHERE id = '017_mb00b_exact_accounting'
  ) THEN
    -- Historical position rows: units cannot be established → quarantine.
    -- quantity_raw / total_cost_basis_lamports stay NULL (never guessed).
    UPDATE positions
       SET cost_basis_state = 'LEGACY_AMBIGUOUS'
     WHERE cost_basis_state IS NULL;

    -- Historical fills: booked by the legacy confirm path; exact amounts
    -- unknowable → provenance LEGACY, exact columns stay NULL.
    -- accounting_date is derivable metadata (UTC date of executed_at).
    UPDATE position_fills
       SET booking_provenance = 'LEGACY',
           accounting_date = (executed_at AT TIME ZONE 'UTC')::date
     WHERE booking_provenance IS NULL;

    INSERT INTO mb00a_migration_ledger (id, note)
      VALUES ('017_mb00b_exact_accounting',
              'one-time historical exact-accounting stamp (MB-00B: LEGACY_AMBIGUOUS positions, LEGACY fills)');
  END IF;
END
$mb00b_exact_accounting$;

-- Quarantine review index: bounded, deterministic listing for investigation.
CREATE INDEX IF NOT EXISTS idx_positions_ambiguous
  ON positions (opened_at)
  WHERE cost_basis_state = 'LEGACY_AMBIGUOUS';
