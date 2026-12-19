-- MB-00B-R1 (2026-12-16): financial evidence integrity — forward migration.
--
-- WHY a NEW file (018) instead of editing 015/016/017 (Rule 31 / MB-00A §5):
-- migrate.ts re-runs every migration file on every invocation and earlier
-- migrations may already be applied to persistent environments. Their history
-- is NOT rewritten; every change below is forward-only, additive and
-- idempotent.
--
-- ── B-01: GROSS PROCEEDS vs GROSS REALIZED PNL are different quantities ──
-- daily_pnl.gross_realized_lamports was MISLABELED: it stores the Σ trade
-- consideration (gross sale proceeds) of a day, not realized PnL. The
-- correction:
--   1. RENAME gross_realized_lamports → gross_proceeds_lamports — the
--      historical VALUES are preserved verbatim under their true name
--      (a rename never reinterprets a record).
--   2. ADD gross_realized_pnl_lamports — SIGNED BIGINT:
--         gross realized PnL = consideration − allocated cost basis
--      (a losing day is negative). No ≥0 CHECK on this column BY DESIGN.
--   3. Deterministic one-time backfill of the new column from the day's own
--      booked evidence: gross = net + fees (the definitional identity —
--      every booked fill satisfies net = consideration − fee − allocated,
--      so gross = net + fees holds exactly). This is DERIVED ARITHMETIC from
--      persisted evidence, not fabricated data. Guarded by the durable
--      mb00a_migration_ledger marker — replay-inert.
-- migrate.ts re-runs 017 on every invocation; 017 would then re-ADD the old
-- column name (ADD COLUMN IF NOT EXISTS). The DROP of the stray column at
-- the end of this file makes the 017→018 pair idempotent under re-runs.
--
-- ── B-03: complete immutable evidence contract ──
-- The execution row and the immutable fill row now persist EVERY
-- authoritative financial field so a replay can be compared field-by-field
-- BEFORE any mutation:
--   consideration_lamports, rent_lamports (signed), wallet_delta_lamports
--   (signed), other_flow_lamports (signed), token_delta_raw (SIGNED text —
--   SPL supplies can exceed int64, TEXT is the lossless serialization).
-- Historical rows keep these columns NULL (never silently derived) — a
-- replay that CAN derive them fills them via COALESCE; a replay that
-- CONTRADICTS recorded values is rejected (typed conflict, both-present
-- comparison rule).
--
-- ── B-08: verified transaction execution time ──
-- executions.verified_executed_at (TIMESTAMPTZ, NULL allowed): the
-- chain-verified execution time (blockTime) supplied by the provider.
-- NULL = explicit uncertainty (no verified chain time) — NEVER fabricated.
-- The accounting-date policy (verified ?? submitted execution time) is
-- enforced in code; historical rows stay NULL.
--
-- ── Signed balance equation (authoritative definition, enforced in code) ──
--   BUY : walletDelta = −consideration − fee − rent + other
--   SELL: walletDelta = +consideration − fee − rent + other
-- where rent = wallet-attributed (created − released) refundable rent and
-- other = independently attributed non-trade wallet SOL movements.

-- ── (1) daily_pnl: rename the mislabeled column, add the signed PnL ──
DO $mb00b_r1_rename$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_name = 'daily_pnl' AND column_name = 'gross_realized_lamports'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_name = 'daily_pnl' AND column_name = 'gross_proceeds_lamports'
  ) THEN
    ALTER TABLE daily_pnl RENAME COLUMN gross_realized_lamports TO gross_proceeds_lamports;
  END IF;
END
$mb00b_r1_rename$;

-- Idempotence against migrate.ts re-running 017 (which re-adds the old
-- column name via ADD COLUMN IF NOT EXISTS): the stray column (all-zero
-- defaults) is never allowed to coexist with the renamed one.
ALTER TABLE daily_pnl DROP COLUMN IF EXISTS gross_realized_lamports;

ALTER TABLE daily_pnl DROP CONSTRAINT IF EXISTS daily_pnl_exact_gross_check;
ALTER TABLE daily_pnl
  ADD CONSTRAINT daily_pnl_exact_gross_check CHECK (gross_proceeds_lamports >= 0);

-- SIGNED by nature — a losing day is negative. No ≥0 CHECK here.
ALTER TABLE daily_pnl
  ADD COLUMN IF NOT EXISTS gross_realized_pnl_lamports BIGINT NOT NULL DEFAULT 0;

-- ── (2) position_fills: complete per-fill evidence ──
ALTER TABLE position_fills
  ADD COLUMN IF NOT EXISTS gross_realized_pnl_lamports BIGINT,
  ADD COLUMN IF NOT EXISTS token_delta_raw TEXT,
  ADD COLUMN IF NOT EXISTS wallet_delta_lamports BIGINT,
  ADD COLUMN IF NOT EXISTS other_flow_lamports BIGINT;

-- Deterministic backfill from the immutable per-fill evidence (fills NULLs
-- only where both operands exist; re-run is a no-op — never reinterprets a
-- recorded value).
UPDATE position_fills
   SET gross_realized_pnl_lamports = consideration_lamports - allocated_cost_basis_lamports
 WHERE gross_realized_pnl_lamports IS NULL
   AND consideration_lamports IS NOT NULL
   AND allocated_cost_basis_lamports IS NOT NULL;

ALTER TABLE position_fills DROP CONSTRAINT IF EXISTS position_fills_token_delta_check;
ALTER TABLE position_fills
  ADD CONSTRAINT position_fills_token_delta_check
  CHECK (token_delta_raw IS NULL OR token_delta_raw ~ '^-?[0-9]+$');

-- Definition constraints: wherever the operands exist, the derived quantity
-- MUST equal its definition (gross = consideration − allocated;
-- net = gross − fee). NULL operands (legacy rows) are not bound.
ALTER TABLE position_fills DROP CONSTRAINT IF EXISTS position_fills_gross_pnl_definition_check;
ALTER TABLE position_fills
  ADD CONSTRAINT position_fills_gross_pnl_definition_check
  CHECK (
    gross_realized_pnl_lamports IS NULL
    OR consideration_lamports IS NULL
    OR allocated_cost_basis_lamports IS NULL
    OR gross_realized_pnl_lamports = consideration_lamports - allocated_cost_basis_lamports
  );

ALTER TABLE position_fills DROP CONSTRAINT IF EXISTS position_fills_net_pnl_definition_check;
ALTER TABLE position_fills
  ADD CONSTRAINT position_fills_net_pnl_definition_check
  CHECK (
    realized_pnl_lamports IS NULL
    OR gross_realized_pnl_lamports IS NULL
    OR fee_lamports IS NULL
    OR realized_pnl_lamports = gross_realized_pnl_lamports - fee_lamports
  );

CREATE INDEX IF NOT EXISTS idx_fills_wallet_delta ON position_fills(wallet_delta_lamports)
  WHERE wallet_delta_lamports IS NOT NULL;

-- ── (3) executions: complete replay-comparable evidence ──
ALTER TABLE executions
  ADD COLUMN IF NOT EXISTS consideration_lamports BIGINT,
  ADD COLUMN IF NOT EXISTS rent_lamports BIGINT,
  ADD COLUMN IF NOT EXISTS wallet_delta_lamports BIGINT,
  ADD COLUMN IF NOT EXISTS other_flow_lamports BIGINT,
  ADD COLUMN IF NOT EXISTS token_delta_raw TEXT,
  ADD COLUMN IF NOT EXISTS verified_executed_at TIMESTAMPTZ;

ALTER TABLE executions DROP CONSTRAINT IF EXISTS executions_consideration_check;
ALTER TABLE executions
  ADD CONSTRAINT executions_consideration_check
  CHECK (consideration_lamports IS NULL OR consideration_lamports >= 0);

ALTER TABLE executions DROP CONSTRAINT IF EXISTS executions_token_delta_check;
ALTER TABLE executions
  ADD CONSTRAINT executions_token_delta_check
  CHECK (token_delta_raw IS NULL OR token_delta_raw ~ '^-?[0-9]+$');

-- ── (4) ONE-TIME daily backfill (guarded, replay-safe) ──
DO $mb00b_r1_backfill$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM mb00a_migration_ledger
     WHERE id = '018_mb00b_r1_evidence_integrity'
  ) THEN
    -- gross realized PnL = net + fees (definitional identity, derived from
    -- each day's own booked evidence — see header).
    UPDATE daily_pnl
       SET gross_realized_pnl_lamports = net_realized_lamports + fees_lamports;

    INSERT INTO mb00a_migration_ledger (id, note)
      VALUES ('018_mb00b_r1_evidence_integrity',
              'one-time daily_pnl gross-realized-PnL backfill (MB-00B-R1 B-01: gross = net + fees)');
  END IF;
END
$mb00b_r1_backfill$;
