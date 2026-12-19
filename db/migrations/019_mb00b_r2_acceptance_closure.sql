-- MB-00B-R2 (2026-12-16): independent financial acceptance closure — forward migration.
--
-- WHY a NEW file (019) instead of editing 001/006/007/017/018 (Rule 31 /
-- MB-00A §5): migrate.ts re-runs every migration file on every invocation
-- and earlier migrations may already be applied to persistent environments.
-- Their history is NOT rewritten; every change below is forward-only,
-- additive and idempotent.
--
-- ── B-13: complete canonical records enforced at the DATABASE boundary ──
-- The application-level validations are now duplicated as CHECK constraints
-- so an invalid DIRECT SQL write cannot corrupt the accounting either:
--   • position_fills CANONICAL rows must carry EVERY authoritative field
--     (mint, decimals, raw quantity, consideration, fee, signed rent,
--     signed wallet delta, signed other flow, signed token delta,
--     execution reference, accounting date, signature) — immutable evidence
--     is required, never optional;
--   • canonical SELL rows must carry the derived quantities (allocated
--     basis, net proceeds, gross/realized PnL); canonical BUY rows must NOT
--     (their fees are capitalized into the basis exactly once);
--   • the SIGNED BALANCE EQUATION binds wherever its operands exist:
--       wallet_delta = (SELL ? +1 : −1) × consideration − fee − rent + other
--   • TOKEN DIRECTION binds on canonical rows: BUY deltas positive, SELL
--     deltas negative, and the booked quantity is exactly |delta|;
--   • daily_pnl binds the financial definition net = gross realized − fees;
--   • executions fill evidence is ALL-OR-NOTHING: a row carries either no
--     canonical evidence (the explicit historical shape) or every
--     authoritative field (partial canonical evidence is unwritable).
-- LEGACY rows keep their nullable historical classification (they are the
-- explicit historical classes; their exact amounts were never derivable and
-- are never guessed). Constraints are written so they validate cleanly on
-- databases already carrying LEGACY/canonical rows (upgrade-safe).
--
-- ── B-08-R: explicit accounting-date uncertainty ──
-- executions.accounting_date_uncertain (BOOLEAN, default FALSE): TRUE when
-- a fill was booked WITHOUT a chain-verified execution time — the
-- accounting date could sit either side of a UTC midnight. One-time
-- guarded backfill stamps already-booked rows without verified time.
-- The entry gate refuses new exposure while uncertain SELLs sit inside the
-- applicable risk period (enforced in code, B-09-R).
--
-- ── B-14: immutable exact failed-transaction expense ledger ──
-- failed_transaction_expenses: one row per VERIFIED failed-transaction fee
-- (the fee a landed-but-failed tx still paid), with its execution
-- reference, exact lamports, chain-verified failure time and accounting
-- date. Append-only at the DATABASE boundary (UPDATE/DELETE raise via
-- trigger). daily_pnl gains failed_tx_fees_lamports so the day's expense
-- aggregate reconciles with the ledger (B-11 probe). No position is ever
-- created for a failed trade (enforced by the bookkeeper: booking runs
-- exclusively on CONFIRMED outcomes). Durable pre-broadcast identity
-- remains the MB-00C dependency: only VERIFIED failed fees are recorded,
-- never estimates.
--
-- ── B-15: network confirmation ≠ financial completion ──
-- trade_proposals.status gains CONFIRMED (landed on-chain, fill not yet
-- booked). The canonical bookkeeper applies EXECUTED inside its booking
-- transaction, so financial completion is atomic with the financial
-- mutation; a crash between confirmation and booking leaves CONFIRMED,
-- never EXECUTED.

-- ── (1) trade_proposals: CONFIRMED is a distinct status (B-15) ──
ALTER TABLE trade_proposals DROP CONSTRAINT IF EXISTS trade_proposals_status_check;
ALTER TABLE trade_proposals
  ADD CONSTRAINT trade_proposals_status_check
  CHECK (status IN ('PENDING','APPROVED','REJECTED','SUBMITTED','CONFIRMED','EXECUTED','UNKNOWN','FAILED'));

-- ── (2) executions: accounting-date uncertainty flag (B-08-R) ──
ALTER TABLE executions
  ADD COLUMN IF NOT EXISTS accounting_date_uncertain BOOLEAN NOT NULL DEFAULT FALSE;

DO $mb00b_r2_uncertainty$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM mb00a_migration_ledger
     WHERE id = '019_mb00b_r2_acceptance_closure'
  ) THEN
    -- Booked fills without a chain-verified execution time carry explicit
    -- accounting-date uncertainty (derived evidence, never fabricated).
    UPDATE executions
       SET accounting_date_uncertain = TRUE
     WHERE booked_at IS NOT NULL AND verified_executed_at IS NULL;
  END IF;
END
$mb00b_r2_uncertainty$;

CREATE INDEX IF NOT EXISTS idx_executions_uncertain
  ON executions (booked_at) WHERE accounting_date_uncertain = TRUE;

-- ── (3) daily_pnl: failed-tx expense aggregate (B-14) + definition (B-13) ──
ALTER TABLE daily_pnl
  ADD COLUMN IF NOT EXISTS failed_tx_fees_lamports BIGINT NOT NULL DEFAULT 0;

ALTER TABLE daily_pnl DROP CONSTRAINT IF EXISTS daily_pnl_failed_tx_fees_check;
ALTER TABLE daily_pnl
  ADD CONSTRAINT daily_pnl_failed_tx_fees_check CHECK (failed_tx_fees_lamports >= 0);

-- Financial definition (B-13): net realized = gross realized PnL − fees,
-- exact for every row (018's backfill made the historical rows satisfy it;
-- every booking maintains it by construction).
ALTER TABLE daily_pnl DROP CONSTRAINT IF EXISTS daily_pnl_net_definition_check;
ALTER TABLE daily_pnl
  ADD CONSTRAINT daily_pnl_net_definition_check
  CHECK (net_realized_lamports = gross_realized_pnl_lamports - fees_lamports);

-- ── (4) failed_transaction_expenses: append-only expense ledger (B-14) ──
CREATE TABLE IF NOT EXISTS failed_transaction_expenses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id UUID NOT NULL,
  proposal_id UUID,
  trade_request_id TEXT,
  tx_signature TEXT NOT NULL UNIQUE,
  fee_lamports BIGINT NOT NULL,
  verified_at TIMESTAMPTZ,
  accounting_date DATE NOT NULL,
  booking_provenance TEXT NOT NULL DEFAULT 'CANONICAL',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE failed_transaction_expenses DROP CONSTRAINT IF EXISTS failed_expenses_fee_check;
ALTER TABLE failed_transaction_expenses
  ADD CONSTRAINT failed_expenses_fee_check CHECK (fee_lamports >= 0);

ALTER TABLE failed_transaction_expenses DROP CONSTRAINT IF EXISTS failed_expenses_provenance_check;
ALTER TABLE failed_transaction_expenses
  ADD CONSTRAINT failed_expenses_provenance_check
  CHECK (booking_provenance IN ('CANONICAL'));

CREATE INDEX IF NOT EXISTS idx_failed_expenses_date
  ON failed_transaction_expenses (accounting_date);
CREATE INDEX IF NOT EXISTS idx_failed_expenses_execution
  ON failed_transaction_expenses (execution_id);

-- Append-only at the database boundary: UPDATE and DELETE are refused.
CREATE OR REPLACE FUNCTION prohibit_failed_expense_mutation() RETURNS trigger AS $failed_expense_immutable$
BEGIN
  RAISE EXCEPTION 'failed_transaction_expenses is append-only (MB-00B-R2 B-14): % is prohibited', TG_OP;
END;
$failed_expense_immutable$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS failed_transaction_expenses_immutable ON failed_transaction_expenses;
CREATE TRIGGER failed_transaction_expenses_immutable
  BEFORE UPDATE OR DELETE ON failed_transaction_expenses
  FOR EACH ROW EXECUTE FUNCTION prohibit_failed_expense_mutation();

-- ── (5) position_fills: canonical completeness + definitions (B-13) ──
ALTER TABLE position_fills DROP CONSTRAINT IF EXISTS position_fills_canonical_complete_check;
ALTER TABLE position_fills
  ADD CONSTRAINT position_fills_canonical_complete_check CHECK (
    booking_provenance IS DISTINCT FROM 'CANONICAL' OR (
      token_mint IS NOT NULL
      AND token_decimals IS NOT NULL
      AND quantity_raw IS NOT NULL
      AND consideration_lamports IS NOT NULL
      AND fee_lamports IS NOT NULL
      AND rent_lamports IS NOT NULL
      AND wallet_delta_lamports IS NOT NULL
      AND other_flow_lamports IS NOT NULL
      AND token_delta_raw IS NOT NULL
      AND execution_id IS NOT NULL
      AND accounting_date IS NOT NULL
      AND signature IS NOT NULL
    )
  );

ALTER TABLE position_fills DROP CONSTRAINT IF EXISTS position_fills_canonical_sell_fields_check;
ALTER TABLE position_fills
  ADD CONSTRAINT position_fills_canonical_sell_fields_check CHECK (
    (booking_provenance IS DISTINCT FROM 'CANONICAL')
    OR (side <> 'SELL')
    OR (
      allocated_cost_basis_lamports IS NOT NULL
      AND net_proceeds_lamports IS NOT NULL
      AND realized_pnl_lamports IS NOT NULL
      AND gross_realized_pnl_lamports IS NOT NULL
    )
  );

ALTER TABLE position_fills DROP CONSTRAINT IF EXISTS position_fills_canonical_buy_fields_check;
ALTER TABLE position_fills
  ADD CONSTRAINT position_fills_canonical_buy_fields_check CHECK (
    (booking_provenance IS DISTINCT FROM 'CANONICAL')
    OR (side <> 'BUY')
    OR (
      allocated_cost_basis_lamports IS NULL
      AND net_proceeds_lamports IS NULL
      AND realized_pnl_lamports IS NULL
      AND gross_realized_pnl_lamports IS NULL
    )
  );

-- The SIGNED BALANCE EQUATION, enforced at the database boundary wherever
-- its operands exist (legacy rows carry NULL operands and stay unbound):
--   BUY : wallet_delta = −consideration − fee − rent + other
--   SELL: wallet_delta = +consideration − fee − rent + other
ALTER TABLE position_fills DROP CONSTRAINT IF EXISTS position_fills_wallet_equation_check;
ALTER TABLE position_fills
  ADD CONSTRAINT position_fills_wallet_equation_check CHECK (
    wallet_delta_lamports IS NULL
    OR consideration_lamports IS NULL
    OR fee_lamports IS NULL
    OR rent_lamports IS NULL
    OR other_flow_lamports IS NULL
    OR wallet_delta_lamports =
         (CASE WHEN side = 'SELL' THEN 1 ELSE -1 END) * consideration_lamports
         - fee_lamports - rent_lamports + other_flow_lamports
  );

-- TOKEN DIRECTION on canonical rows: BUY receives (positive delta), SELL
-- pays out (negative delta), and the booked quantity is exactly |delta|.
ALTER TABLE position_fills DROP CONSTRAINT IF EXISTS position_fills_token_direction_check;
ALTER TABLE position_fills
  ADD CONSTRAINT position_fills_token_direction_check CHECK (
    booking_provenance IS DISTINCT FROM 'CANONICAL'
    OR token_delta_raw IS NULL
    OR quantity_raw IS NULL
    OR (
      (side = 'BUY'
       AND token_delta_raw NOT LIKE '-%'
       AND token_delta_raw <> '0'
       AND quantity_raw = token_delta_raw)
      OR (side = 'SELL'
          AND token_delta_raw LIKE '-%'
          AND token_delta_raw <> '-0'
          AND quantity_raw = substr(token_delta_raw, 2))
    )
  );

-- ── (6) executions: canonical fill evidence is ALL-OR-NOTHING (B-13) ──
-- A row carries either NO canonical fill evidence at all (the explicit
-- historical/legacy shape — the amounts were never derivable and are never
-- guessed) or ALL of it (canonical completeness). PARTIAL evidence is
-- unwritable at the database boundary: an incomplete canonical claim cannot
-- corrupt the accounting, and a complete record cannot be stripped field by
-- field.
--
-- The binding deliberately does NOT key on booking_state='BOOKED': migration
-- 016's one-time historical classification legitimately stamps booked rows
-- WITHOUT evidence (the old bookkeeper wrote only booked_at), and migration
-- 017/018 added the evidence columns without backfilling them. Keying on
-- BOOKED would make this migration fail on databases carrying those
-- historical rows — violating the accepted MB-00A A-01 replay-safety
-- contract (re-applying the FULL migration runner must stay inert). NOT
-- VALID keeps that guarantee: the constraint binds EVERY INSERT/UPDATE from
-- the moment it exists (a partial-evidence write is refused with 23514)
-- while pre-existing rows are never re-scanned and replays stay inert.
ALTER TABLE executions DROP CONSTRAINT IF EXISTS executions_canonical_booking_complete_check;
ALTER TABLE executions
  ADD CONSTRAINT executions_canonical_booking_complete_check CHECK (
    (
      fill_side IS NULL
      AND filled_token_amount_raw IS NULL
      AND filled_lamports IS NULL
      AND fee_lamports IS NULL
      AND token_decimals IS NULL
      AND consideration_lamports IS NULL
      AND rent_lamports IS NULL
      AND wallet_delta_lamports IS NULL
      AND other_flow_lamports IS NULL
      AND token_delta_raw IS NULL
    )
    OR (
      fill_side IN ('BUY','SELL')
      AND filled_token_amount_raw IS NOT NULL
      AND filled_lamports IS NOT NULL
      AND fee_lamports IS NOT NULL
      AND token_decimals IS NOT NULL
      AND consideration_lamports IS NOT NULL
      AND rent_lamports IS NOT NULL
      AND wallet_delta_lamports IS NOT NULL
      AND other_flow_lamports IS NOT NULL
      AND token_delta_raw IS NOT NULL
    )
  ) NOT VALID;

-- ── (7) ONE-TIME ledger marker (guarded, replay-safe) ──
DO $mb00b_r2_marker$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM mb00a_migration_ledger
     WHERE id = '019_mb00b_r2_acceptance_closure'
  ) THEN
    INSERT INTO mb00a_migration_ledger (id, note)
      VALUES ('019_mb00b_r2_acceptance_closure',
              'MB-00B-R2: B-13 canonical DB constraints, B-08 uncertainty stamp, B-14 expense ledger, B-15 CONFIRMED status');
  END IF;
END
$mb00b_r2_marker$;
