-- MB-00B-R4 — CONSOLIDATED FINANCIAL INTEGRITY CLOSURE (2026-12-18):
-- forward migration.
--
-- WHY a NEW file (024) instead of editing 001–023 (Rule 31 / MB-00A §5):
-- migrate.ts re-runs every migration file on every invocation and earlier
-- migrations may already be applied to persistent environments. Their
-- history is NOT rewritten; every change below is forward-only, additive
-- and idempotent. The independent review of the migration-023 state
-- identified remaining integrity defects DESPITE a green CI run; this
-- migration closes their root causes at the DATABASE boundary and
-- completes the end-to-end financial contract:
--
--   R4-01 — ACCOUNTING TIME AND UNCERTAINTY INTEGRITY. The truth table
--     accounting_date_uncertain = (verified_executed_at IS NULL) was
--     enforced for the EXPENSE ledger (020) but NOT for executions: the
--     canonical bookkeeper wrote the flag correctly, yet
--     PostgresExecutionStore.markBooked() never set it (a canonical BOOKED
--     row with no verified chain time carried uncertainty = FALSE — the
--     daily-loss gate could not see the straddle risk), save() dropped the
--     verified time, and nothing at the database boundary bound the pair.
--     Fixed here with a forward-binding truth-table CHECK (application
--     parity in the store layer) and a canonical-fill accounting-date
--     binding: a CANONICAL fill's accounting_date must equal
--     UTC_DATE(verified_executed_at OR executed_at) — explicit UTC
--     conversion, independent of the database session timezone.
--
--   R4-02 — COMPLETE CROSS-TABLE IDENTITY BINDING. The relationship
--       executions.proposal_id = trade_proposals.id  (FK since 001)
--       executions.trade_request_id = trade_proposals.trade_request_id
--     was only half-bound: a matching token mint and side (or a matching
--     proposal id alone) did not bind the trade-request identity. Fixed
--     with a DECLARATIVE composite foreign key (the preferred relational
--     form). Additionally: position_fills.execution_id gains its missing
--     FK; CANONICAL ledger fills must AGREE with their bound execution and
--     the execution's proposal (trade request, submission time, signature,
--     mint, side, accounting-date basis) — a canonical ledger fill cannot
--     silently reference an unrelated execution or proposal; and the
--     executions side enforces the mirror: a non-grandfathered canonical
--     BOOKED stamp requires an agreeing CANONICAL ledger fill bound to the
--     exact execution (id) with every authoritative amount equal — a
--     booked execution without its ledger evidence is unwritable, and a
--     fill referencing another execution/proposal/trade request cannot
--     back a booking. Failed-transaction expenses are bound to their
--     FAILED execution's ACTUAL proposal/request/signature (the 020 FKs
--     bound existence, not agreement).
--
--   R4-03 — (application-level; see reconciliationRunner/executor/store)
--     the convergence contract. The database side contributes the
--     canonical-fill agreement binding above (classification without
--     ledger evidence is unwritable) and the signature⇒failure
--     contradiction guard below (a landed-FAILED transaction's signature
--     can never be classified as a canonical BOOKED fill).
--
--   R4-04 — CANONICAL LEDGER INTEGRITY AND IMMUTABILITY. The documentation
--     calls position_fills "the immutable source of financial truth" but
--     the database enforced only CHECK constraints: UPDATE and DELETE of
--     financial evidence (canonical or legacy) were permitted, and NEW
--     rows could self-declare LEGACY provenance — which, after migration
--     022/023, could be used as AUTHORIZATION for a financial
--     classification. Fixed: position_fills is append-only at the
--     database boundary (every financial/identity field immutable once
--     written; DELETE refused; identical rewrites stay idempotent); new
--     rows must be CANONICAL (the historical LEGACY class is CLOSED —
--     migration 017's one-time marker-guarded stamping was its only
--     legitimate creator); and the LEGACY authorization is bound to the
--     one-time REGISTRY of fills that existed when this migration first
--     applied — a new ledger event can never impersonate a historical
--     row. Privileged-DBA bypass remains documented (below).
--
--   R4-05 — COMPLETE FINANCIAL STATE MACHINE. Two remaining holes closed:
--     FAILED is TERMINAL (a landed failure can never be resurrected into
--     a bookable state — no production path re-visits FAILED rows, so the
--     transition is forward-refused), and a transaction signature cannot
--     both FAIL and SUCCEED: a canonical BOOKED classification is refused
--     when the execution's signature already carries an immutable
--     failed-transaction expense (the symmetric direction is covered by
--     the expense binding's status = FAILED requirement). Protection
--     cannot be defeated by changing status, classification, identity and
--     evidence together: every guard reads the NEW row's composite state.
--
--   R4-07 — historical inconsistent records are NOT rewritten, deleted or
--     silently grandfathered: they are preserved verbatim and surfaced
--     through the mb00b_r4_integrity_inspection view (documented
--     inspection mechanism below). Forward-binding (NOT VALID /
--     trigger-based) enforcement never re-scans pre-existing rows, so
--     upgrade-safe and replay-inert.
--
-- THREAT MODEL (accurate): the ordinary application database role cannot
-- disable these objects. A privileged DBA (the migration/administrative
-- role) can deliberately disable or drop triggers, constraints and the
-- registry — database-enforced integrity NEVER stops a deliberate
-- administrator, and no claim is made here that it does. Automated tests
-- reset fixtures with TRUNCATE (which bypasses row triggers by
-- definition) — that is AUTHORIZED TEST CLEANUP, distinct from the
-- production mutation permissions, which refuse every financial mutation
-- this migration forbids.
--
-- ── Required lock levels ────────────────────────────────────────────────
-- ADD COLUMN / ADD CONSTRAINT (NOT VALID) / CREATE INDEX / CREATE TRIGGER
-- / CREATE OR REPLACE FUNCTION take short ACCESS EXCLUSIVE or SHARE ROW
-- EXCLUSIVE locks on small system-catalog-cached objects; the one
-- table-scanned step is trade_proposals' composite UNIQUE constraint
-- (validated build on the trade_request_id UNIQUE index — already unique
-- by 001, so validation cannot fail; on an empty or small table this is
-- instant). Upgrade prerequisite: no concurrent writer can hold a lock
-- the validation waits on — apply during the standard migration window.
--
-- ── Transaction boundary ────────────────────────────────────────────────
-- migrate.ts sends this entire file as ONE multi-statement simple query —
-- a single implicit transaction: partial application is impossible. On
-- any failure the database is left exactly as before the migration.
--
-- ── Rollback implications / manual recovery ─────────────────────────────
-- Application rollback does NOT reverse database migrations automatically:
-- reverting application code leaves this migration's constraints and
-- triggers in place. There is no automated down-migration; a manual
-- reverse script would have to drop the objects below and would DESTROY
-- the integrity guarantees for any rows written meanwhile — it is
-- deliberately not provided (MB-00A audit §6 convention). Manual recovery
-- for a genuinely inconsistent historical row runs through the
-- documented inspection view and an explicit human/DBA decision outside
-- every automated path.
--
-- ── Replay safety (accepted MB-00A A-01 contract) ───────────────────────
-- Every constraint is added only when absent (pg_constraint probes),
-- functions are CREATE OR REPLACE, triggers are DROP IF EXISTS + CREATE,
-- the registry backfill and marker INSERT are guarded by the durable
-- ledger. migrate.ts re-runs EARLIER files before this one: 016/017/019/
-- 020's one-time writes are marker-guarded and always precede 024's
-- objects, so full replays are byte-inert.

-- ════════════════════════════════════════════════════════════════════════
-- R4-01 — the accounting-time truth table binds EXECUTIONS
-- ════════════════════════════════════════════════════════════════════════
-- For every new non-grandfathered canonical BOOKED execution:
--   accounting_date_uncertain = (verified_executed_at IS NULL)
-- Truth table: verified present + uncertainty FALSE → ACCEPT; verified
-- absent + uncertainty TRUE → ACCEPT; verified present + uncertainty TRUE
-- → REJECT; verified absent + uncertainty FALSE → REJECT.
-- NOT VALID: binds every INSERT/UPDATE from the moment it exists, never
-- re-scans pre-existing rows (upgrade-safe, replay-inert). Grandfathered
-- rows are exempt (the documented historical policy). BOOKED_LEGACY rows
-- never carry a booking stamp and are out of scope by design.
ALTER TABLE executions DROP CONSTRAINT IF EXISTS executions_accounting_time_binding_check;
DO $mb00b_r4_time_binding$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'executions_accounting_time_binding_check'
  ) THEN
    ALTER TABLE executions
      ADD CONSTRAINT executions_accounting_time_binding_check CHECK (
        canonical_evidence_grandfathered
        OR booking_state IS DISTINCT FROM 'BOOKED'
        OR accounting_date_uncertain = (verified_executed_at IS NULL)
      ) NOT VALID;
  END IF;
END
$mb00b_r4_time_binding$;

-- ════════════════════════════════════════════════════════════════════════
-- R4-02 — COMPLETE cross-table identity binding (declarative FK)
-- ════════════════════════════════════════════════════════════════════════
-- executions.proposal_id = trade_proposals.id  (FK since 001)
-- executions.trade_request_id = trade_proposals.trade_request_id  (NEW)
-- The composite FK is the preferred declarative form: an execution whose
-- proposal and trade request disagree is unwritable from the moment the
-- constraint exists. NOT VALID: pre-existing rows are never re-scanned
-- (historical databases upgrade cleanly, replays stay inert).
DO $mb00b_r4_proposal_unique$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'trade_proposals_id_request_unique'
  ) THEN
    ALTER TABLE trade_proposals
      ADD CONSTRAINT trade_proposals_id_request_unique UNIQUE (id, trade_request_id);
  END IF;
END
$mb00b_r4_proposal_unique$;

ALTER TABLE executions DROP CONSTRAINT IF EXISTS executions_proposal_request_fk;
DO $mb00b_r4_proposal_fk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'executions_proposal_request_fk'
  ) THEN
    ALTER TABLE executions
      ADD CONSTRAINT executions_proposal_request_fk
      FOREIGN KEY (proposal_id, trade_request_id)
      REFERENCES trade_proposals (id, trade_request_id) NOT VALID;
  END IF;
END
$mb00b_r4_proposal_fk$;

-- The ledger fill's execution reference gains its missing FK (017 added
-- the column + an index but no relational binding): a fill bound to a
-- non-existent execution is unwritable. NOT VALID (upgrade-safe).
ALTER TABLE position_fills DROP CONSTRAINT IF EXISTS position_fills_execution_fk;
DO $mb00b_r4_fill_execution_fk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'position_fills_execution_fk'
  ) THEN
    ALTER TABLE position_fills
      ADD CONSTRAINT position_fills_execution_fk
      FOREIGN KEY (execution_id) REFERENCES executions(id) NOT VALID;
  END IF;
END
$mb00b_r4_fill_execution_fk$;

-- ════════════════════════════════════════════════════════════════════════
-- R4-04 — position_fills is APPEND-ONLY at the database boundary
-- ════════════════════════════════════════════════════════════════════════
-- The documented "immutable source of financial truth" is now actually
-- immutable:
--   • DELETE is refused for every row (canonical and legacy).
--   • UPDATE is refused when ANY field changes — the full authoritative
--     set (identity, amounts, provenance, accounting date, execution
--     reference, signature, side, quantities, fees, cost basis, realized
--     PnL) plus the legacy display columns. Identical rewrites stay
--     idempotent (the accepted replay shape).
--   • INSERT requires booking_provenance = 'CANONICAL': the historical
--     LEGACY class is CLOSED. Migration 017's one-time marker-guarded
--     stamping was its only legitimate creator, and it always runs BEFORE
--     this migration in numeric order (fresh databases have no rows for
--     it to stamp; replays never re-stamp). A new ledger event can no
--     longer self-declare historical provenance and use it as
--     authorization for a financial classification (see the registry
--     below for the second layer of that closure).
-- Legitimate migration provenance is protected verbatim: 017's stamped
-- rows keep their classification, their evidence and their role in the
-- grandfathered/legacy convergence paths.
CREATE OR REPLACE FUNCTION prohibit_position_fill_mutation() RETURNS trigger AS $mb00b_r4_fill_immutable$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'position_fills is APPEND-ONLY — the immutable source of financial truth (MB-00B-R4 migration 024): DELETE of a ledger fill (canonical or historical legacy) is prohibited; contradictory evidence is a typed refusal for investigation, never a silent deletion',
      DETAIL = 'fill_id=' || COALESCE(OLD.id::text, 'NULL')
        || ' trade_request_id=' || COALESCE(OLD.trade_request_id, 'NULL')
        || ' provenance=' || COALESCE(OLD.booking_provenance, 'NULL');
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.id                       IS DISTINCT FROM NEW.id
       OR OLD.position_id           IS DISTINCT FROM NEW.position_id
       OR OLD.trade_request_id      IS DISTINCT FROM NEW.trade_request_id
       OR OLD.side                  IS DISTINCT FROM NEW.side
       OR OLD.quantity              IS DISTINCT FROM NEW.quantity
       OR OLD.price_sol             IS DISTINCT FROM NEW.price_sol
       OR OLD.total_sol             IS DISTINCT FROM NEW.total_sol
       OR OLD.signature             IS DISTINCT FROM NEW.signature
       OR OLD.executed_at           IS DISTINCT FROM NEW.executed_at
       OR OLD.execution_id          IS DISTINCT FROM NEW.execution_id
       OR OLD.token_mint            IS DISTINCT FROM NEW.token_mint
       OR OLD.token_decimals        IS DISTINCT FROM NEW.token_decimals
       OR OLD.quantity_raw          IS DISTINCT FROM NEW.quantity_raw
       OR OLD.consideration_lamports IS DISTINCT FROM NEW.consideration_lamports
       OR OLD.fee_lamports          IS DISTINCT FROM NEW.fee_lamports
       OR OLD.rent_lamports         IS DISTINCT FROM NEW.rent_lamports
       OR OLD.allocated_cost_basis_lamports IS DISTINCT FROM NEW.allocated_cost_basis_lamports
       OR OLD.net_proceeds_lamports IS DISTINCT FROM NEW.net_proceeds_lamports
       OR OLD.realized_pnl_lamports IS DISTINCT FROM NEW.realized_pnl_lamports
       OR OLD.gross_realized_pnl_lamports   IS DISTINCT FROM NEW.gross_realized_pnl_lamports
       OR OLD.token_delta_raw       IS DISTINCT FROM NEW.token_delta_raw
       OR OLD.wallet_delta_lamports IS DISTINCT FROM NEW.wallet_delta_lamports
       OR OLD.other_flow_lamports   IS DISTINCT FROM NEW.other_flow_lamports
       OR OLD.booking_provenance    IS DISTINCT FROM NEW.booking_provenance
       OR OLD.accounting_date       IS DISTINCT FROM NEW.accounting_date THEN
      RAISE EXCEPTION USING
        ERRCODE = 'check_violation',
        MESSAGE = 'position_fills is APPEND-ONLY — the immutable source of financial truth (MB-00B-R4 migration 024): UPDATE of a ledger fill''s financial fields, identity, execution reference, transaction signature, accounting date or provenance is prohibited; contradictory evidence is a typed refusal for investigation, the original evidence is preserved',
        DETAIL = 'fill_id=' || COALESCE(OLD.id::text, 'NULL')
          || ' trade_request_id=' || COALESCE(OLD.trade_request_id, 'NULL')
          || ' provenance=' || COALESCE(OLD.booking_provenance, 'NULL');
    END IF;
    RETURN NEW; -- identical rewrite — idempotent
  END IF;

  -- INSERT: the historical LEGACY class is closed; only canonical events
  -- are writable (NULL provenance is the pre-stamping historical shape —
  -- equally unwritable as a NEW row).
  IF NEW.booking_provenance IS DISTINCT FROM 'CANONICAL' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'position_fills is APPEND-ONLY with CANONICAL provenance only (MB-00B-R4 migration 024): new ledger events cannot self-declare LEGACY provenance (the historical class was stamped exactly once by migration 017 before this boundary existed) — a new financial event impersonating a historical row is refused; anonymous/NULL provenance is likewise not writable',
      DETAIL = 'trade_request_id=' || COALESCE(NEW.trade_request_id, 'NULL')
        || ' attempted provenance=' || COALESCE(NEW.booking_provenance, 'NULL');
  END IF;
  RETURN NEW;
END;
$mb00b_r4_fill_immutable$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS position_fills_append_only ON position_fills;
CREATE TRIGGER position_fills_append_only
  BEFORE INSERT OR UPDATE OR DELETE ON position_fills
  FOR EACH ROW EXECUTE FUNCTION prohibit_position_fill_mutation();

-- ════════════════════════════════════════════════════════════════════════
-- R4-02 — CANONICAL fill ↔ execution/proposal IDENTITY AGREEMENT
-- ════════════════════════════════════════════════════════════════════════
-- A canonical ledger fill must agree with its bound execution and the
-- execution's proposal (the mint/side source of truth):
--   • trade_request_id — the fill documents THAT trade request;
--   • executed_at — the fill's submission-time basis is the execution's;
--   • signature — both-present equality (whitespace-normalized);
--   • side and token_mint — the PROPOSAL's (proposal_id → trade_proposals);
--   • accounting_date = UTC_DATE(verified_executed_at OR executed_at) —
--     the authoritative execution-time policy, explicit UTC conversion
--     (AT TIME ZONE 'UTC'), independent of the database session timezone.
-- The canonical bookkeeper writes the row's verified_executed_at BEFORE
-- the fill insert (application parity, same transaction), so the basis is
-- always observable here. Fires BEFORE INSERT OR UPDATE; the append-only
-- trigger above already froze updates, so this binds INSERT (and any
-- identical rewrite) authoritatively.
CREATE OR REPLACE FUNCTION enforce_canonical_fill_identity() RETURNS trigger AS $mb00b_r4_fill_identity$
BEGIN
  IF NEW.booking_provenance = 'CANONICAL' THEN
    IF NEW.execution_id IS NULL THEN
      RAISE EXCEPTION USING
        ERRCODE = 'check_violation',
        MESSAGE = 'position_fills CANONICAL rows require their execution reference (MB-00B-R4 migration 024): a canonical ledger fill cannot exist unbound to the execution it documents',
        DETAIL = 'trade_request_id=' || COALESCE(NEW.trade_request_id, 'NULL');
    END IF;
    IF NOT EXISTS (
      SELECT 1
        FROM executions e
        JOIN trade_proposals tp ON tp.id = e.proposal_id
       WHERE e.id = NEW.execution_id
         AND e.trade_request_id = NEW.trade_request_id
         AND e.executed_at = NEW.executed_at
         AND (NEW.signature IS NULL OR btrim(NEW.signature, E' \t\n\r') = ''
              OR (e.tx_signature IS NOT NULL AND btrim(e.tx_signature, E' \t\n\r') <> ''
                  AND NEW.signature = e.tx_signature))
         AND tp.side = NEW.side
         AND tp.token_mint = NEW.token_mint
         AND NEW.accounting_date =
               (COALESCE(e.verified_executed_at, NEW.executed_at) AT TIME ZONE 'UTC')::date
    ) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'check_violation',
        MESSAGE = 'position_fills CANONICAL identity agreement failed (MB-00B-R4 migration 024): the fill''s trade request, submission time, transaction signature, side, token mint or accounting date disagrees with its bound execution and the execution''s proposal — a canonical ledger fill cannot silently reference an unrelated execution or proposal, and its accounting date must be UTC_DATE(verified_executed_at OR executed_at)',
        DETAIL = 'fill_execution_id=' || COALESCE(NEW.execution_id::text, 'NULL')
          || ' trade_request_id=' || COALESCE(NEW.trade_request_id, 'NULL')
          || ' signature=' || COALESCE(NEW.signature, 'NULL')
          || ' side=' || COALESCE(NEW.side, 'NULL')
          || ' token_mint=' || COALESCE(NEW.token_mint, 'NULL')
          || ' accounting_date=' || COALESCE(NEW.accounting_date::text, 'NULL');
    END IF;
  END IF;
  RETURN NEW;
END;
$mb00b_r4_fill_identity$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS position_fills_canonical_identity ON position_fills;
CREATE TRIGGER position_fills_canonical_identity
  BEFORE INSERT OR UPDATE ON position_fills
  FOR EACH ROW EXECUTE FUNCTION enforce_canonical_fill_identity();

-- ════════════════════════════════════════════════════════════════════════
-- R4-02/R4-03 — the EXECUTION side of the ledger agreement
-- ════════════════════════════════════════════════════════════════════════
-- The INITIAL canonical booking evidence write (OLD carries no fill
-- evidence, NEW is a complete non-grandfathered canonical evidence set)
-- requires an agreeing CANONICAL position_fills row bound to THIS
-- execution id: trade request, side, signature, executed_at (submission
-- basis), token mint (vs the proposal), decimals, raw quantity, signed
-- token delta, consideration, fee, rent, wallet delta, other flows and
-- the accounting date must ALL be equal. A booked execution without its
-- ledger evidence is unwritable; a fill referencing another execution,
-- another proposal or another trade request cannot back a booking.
-- The canonical bookkeeper writes the fill and the evidence in ONE
-- transaction from the same input — every legitimate path agrees by
-- construction. Grandfathered rows are exempt (the documented historical
-- policy). Fires only on the INITIAL evidence write (OLD.fill_side IS
-- NULL): re-stamps/replays pass through the immutability triggers.
CREATE OR REPLACE FUNCTION enforce_execution_fill_agreement() RETURNS trigger AS $mb00b_r4_exec_fill_agree$
BEGIN
  IF NEW.canonical_evidence_grandfathered = FALSE
     AND NEW.fill_side IS NOT NULL
     AND (TG_OP = 'INSERT' OR OLD.fill_side IS NULL) THEN
    IF NOT EXISTS (
      SELECT 1
        FROM position_fills f
        JOIN trade_proposals tp ON tp.id = NEW.proposal_id
       WHERE f.execution_id = NEW.id
         AND f.booking_provenance = 'CANONICAL'
         AND f.trade_request_id = NEW.trade_request_id
         AND f.side = NEW.fill_side
         AND f.executed_at = NEW.executed_at
         AND f.signature = NEW.tx_signature
         AND f.token_mint = tp.token_mint
         AND f.token_decimals = NEW.token_decimals
         AND f.quantity_raw = NEW.filled_token_amount_raw
         AND f.token_delta_raw = NEW.token_delta_raw
         AND f.consideration_lamports = NEW.consideration_lamports
         AND f.fee_lamports = NEW.fee_lamports
         AND f.rent_lamports = NEW.rent_lamports
         AND f.wallet_delta_lamports = NEW.wallet_delta_lamports
         AND f.other_flow_lamports = NEW.other_flow_lamports
         AND f.accounting_date =
               (COALESCE(NEW.verified_executed_at, NEW.executed_at) AT TIME ZONE 'UTC')::date
    ) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'check_violation',
        MESSAGE = 'executions canonical BOOKED evidence requires an agreeing CANONICAL ledger fill bound to the exact execution identity (MB-00B-R4 migration 024): the booking''s execution id, proposal, trade request, signature, side, submission time, mint, decimals, quantity, token delta, consideration, fee, rent, wallet delta, other flows or accounting date disagrees with the ledger fill (or no such fill exists) — a booked execution without its immutable ledger evidence, or backed by another execution''s fill, is unwritable',
        DETAIL = 'execution_id=' || COALESCE(NEW.id::text, 'NULL')
          || ' proposal_id=' || COALESCE(NEW.proposal_id::text, 'NULL')
          || ' trade_request_id=' || COALESCE(NEW.trade_request_id, 'NULL')
          || ' fill_side=' || COALESCE(NEW.fill_side, 'NULL');
    END IF;
  END IF;
  RETURN NEW;
END;
$mb00b_r4_exec_fill_agree$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS executions_canonical_fill_agreement ON executions;
CREATE TRIGGER executions_canonical_fill_agreement
  BEFORE INSERT OR UPDATE ON executions
  FOR EACH ROW EXECUTE FUNCTION enforce_execution_fill_agreement();

-- ════════════════════════════════════════════════════════════════════════
-- R4-04 — the LEGACY fill REGISTRY (one-time attestation of provenance)
-- ════════════════════════════════════════════════════════════════════════
-- The registry records EXACTLY the LEGACY-provenance fills that existed
-- when this migration first applied — the durable attestation that those
-- rows are legitimate migration-stamped historical evidence (migration
-- 017's one-time stamping). It is append-only-guarded and CLOSED: no new
-- registry rows can be created after the backfill (and no new LEGACY
-- fills can be created at all — see the append-only trigger), so a
-- self-declared legacy fill can never exist, let alone authorize a
-- financial classification.
CREATE TABLE IF NOT EXISTS mb00b_r4_legacy_fill_registry (
  fill_id UUID PRIMARY KEY,
  trade_request_id TEXT NOT NULL,
  signature TEXT,
  registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $mb00b_r4_registry_backfill$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM mb00a_migration_ledger
     WHERE id = '024_mb00b_r4_financial_integrity_closure'
  ) THEN
    INSERT INTO mb00b_r4_legacy_fill_registry (fill_id, trade_request_id, signature)
    SELECT f.id, f.trade_request_id, f.signature
      FROM position_fills f
     WHERE f.booking_provenance = 'LEGACY'
    ON CONFLICT (fill_id) DO NOTHING;
  END IF;
END
$mb00b_r4_registry_backfill$;

CREATE OR REPLACE FUNCTION prohibit_registry_mutation() RETURNS trigger AS $mb00b_r4_registry$
BEGIN
  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'mb00b_r4_legacy_fill_registry is CLOSED (MB-00B-R4 migration 024): the registry attests the legacy fills that existed when the migration first applied — no new attestation can be created, a new ledger event can never impersonate a historical row',
      DETAIL = 'fill_id=' || COALESCE(NEW.fill_id::text, 'NULL');
  END IF;
  RAISE EXCEPTION USING
    ERRCODE = 'check_violation',
    MESSAGE = 'mb00b_r4_legacy_fill_registry is IMMUTABLE (MB-00B-R4 migration 024): the historical-provenance attestation cannot be altered or removed',
    DETAIL = 'fill_id=' || COALESCE(OLD.fill_id::text, 'NULL');
END;
$mb00b_r4_registry$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS mb00b_r4_legacy_fill_registry_closed ON mb00b_r4_legacy_fill_registry;
CREATE TRIGGER mb00b_r4_legacy_fill_registry_closed
  BEFORE INSERT OR UPDATE OR DELETE ON mb00b_r4_legacy_fill_registry
  FOR EACH ROW EXECUTE FUNCTION prohibit_registry_mutation();

-- ════════════════════════════════════════════════════════════════════════
-- R4-04 — the legacy authorization is REGISTRY-BOUND (final authority)
-- ════════════════════════════════════════════════════════════════════════
-- Migration 023 bound the BOOKED_LEGACY authorization to the exact
-- execution identity. This migration re-defines the SAME trigger function
-- (CREATE OR REPLACE — migrate.ts re-runs 023 before 024 on every
-- invocation, so the final authoritative enforcement is restored here
-- safely) with one further requirement: the authorizing fill must be a
-- REGISTERED historical row. The effective boundary stays the
-- CONJUNCTION of every trigger in name order (022 classification → 023
-- identity → 024 registry); this function additionally requires positive
-- identity binding and zero contradictions exactly as 023 defined them.
-- Where migration replay recreates the 023 function, this file re-runs
-- after it and restores the final authoritative enforcement.
CREATE OR REPLACE FUNCTION authorize_booked_legacy_identity() RETURNS trigger AS $mb00b_r4_legacy_identity$
BEGIN
  -- Scope: rows BECOMING BOOKED_LEGACY (INSERT, or UPDATE from another
  -- state) that are NOT grandfathered — identical scope to migration 023.
  IF NEW.booking_state = 'BOOKED_LEGACY'
     AND NEW.canonical_evidence_grandfathered = FALSE
     AND (TG_OP = 'INSERT' OR OLD.booking_state IS DISTINCT FROM 'BOOKED_LEGACY') THEN

    IF NOT EXISTS (
      SELECT 1
        FROM position_fills f
        JOIN mb00b_r4_legacy_fill_registry r ON r.fill_id = f.id
       WHERE f.trade_request_id = NEW.trade_request_id
         AND f.booking_provenance = 'LEGACY'
         -- POSITIVE identity bind (at least one required):
         AND (
               (f.execution_id IS NOT NULL AND f.execution_id = NEW.id)
               OR
               (f.signature IS NOT NULL AND btrim(f.signature, E' \t\n\r') <> ''
                AND NEW.tx_signature IS NOT NULL AND btrim(NEW.tx_signature, E' \t\n\r') <> ''
                AND f.signature = NEW.tx_signature)
             )
         -- ZERO contradictions:
         AND (f.execution_id IS NULL OR f.execution_id = NEW.id)
         AND (f.signature IS NULL OR btrim(f.signature, E' \t\n\r') = ''
              OR NEW.tx_signature IS NULL OR btrim(NEW.tx_signature, E' \t\n\r') = ''
              OR f.signature = NEW.tx_signature)
         AND (f.token_mint IS NULL
              OR f.token_mint = (SELECT tp.token_mint FROM trade_proposals tp WHERE tp.id = NEW.proposal_id))
         AND f.side = (SELECT tp.side FROM trade_proposals tp WHERE tp.id = NEW.proposal_id)
         AND (NEW.fill_side IS NULL OR NEW.fill_side = f.side)
    ) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'check_violation',
        MESSAGE = 'executions booking_state = BOOKED_LEGACY requires a REGISTERED legacy ledger fill BOUND TO THE EXACT EXECUTION IDENTITY (MB-00B-R4 migration 024): the authorization demands a registered migration-era historical fill (the one-time registry attestation), a positive identity bind (position_fills.execution_id = executions.id, or an exact whitespace-normalized signature match) and tolerates zero identity contradictions (execution_id, signature, token mint, side, proposal identity) — a new or unregistered legacy fill, a fill for ANOTHER execution, with a mismatched signature or mismatched proposal/token/side identity is not evidence; anonymous historical fills authorize only the one-time migration-classified grandfathered rows',
        DETAIL = 'execution_id=' || COALESCE(NEW.id::text, 'NULL')
          || ' trade_request_id=' || COALESCE(NEW.trade_request_id, 'NULL')
          || ' status=' || COALESCE(NEW.status, 'NULL')
          || ' grandfathered=' || NEW.canonical_evidence_grandfathered::text;
    END IF;
  END IF;
  RETURN NEW;
END;
$mb00b_r4_legacy_identity$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS executions_booked_legacy_identity ON executions;
CREATE TRIGGER executions_booked_legacy_identity
  BEFORE INSERT OR UPDATE ON executions
  FOR EACH ROW EXECUTE FUNCTION authorize_booked_legacy_identity();

-- ════════════════════════════════════════════════════════════════════════
-- R4-02 — failed-transaction expenses bind to the ACTUAL execution identity
-- ════════════════════════════════════════════════════════════════════════
-- Migration 020's FKs bound an expense to A genuine execution/proposal —
-- not to THE execution's actual proposal, trade request and signature.
-- The expense ledger is append-only (019), so this binds every new write:
--   • the bound execution must be FAILED (a landed-FAILED transaction —
--     never an expense for a CONFIRMED/SUBMITTED/UNKNOWN execution; this
--     also covers the reverse contradiction: a signature that was booked
--     canonically is CONFIRMED and can never carry an expense);
--   • proposal_id, trade_request_id and tx_signature must be the
--     execution's ACTUAL identities — an expense carrying an unrelated
--     proposal or a different signature is unwritable.
-- Historical rows are never re-scanned (trigger-based, fires on new
-- writes only).
CREATE OR REPLACE FUNCTION enforce_failed_expense_binding() RETURNS trigger AS $mb00b_r4_expense_binding$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM executions e
     WHERE e.id = NEW.execution_id
       AND e.status = 'FAILED'
       AND (NEW.proposal_id IS NULL OR NEW.proposal_id = e.proposal_id)
       AND (NEW.trade_request_id IS NULL OR NEW.trade_request_id = e.trade_request_id)
       AND NEW.tx_signature = e.tx_signature
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'failed_transaction_expenses bind to the ACTUAL FAILED execution identity (MB-00B-R4 migration 024): the expense''s execution must exist with status = FAILED and its proposal, trade request and transaction signature must be the execution''s own — an expense for a non-failed execution, carrying an unrelated proposal or trade request, or signed by a different transaction (including a signature that was classified as a canonical BOOKED fill) is refused',
      DETAIL = 'execution_id=' || COALESCE(NEW.execution_id::text, 'NULL')
        || ' proposal_id=' || COALESCE(NEW.proposal_id::text, 'NULL')
        || ' trade_request_id=' || COALESCE(NEW.trade_request_id, 'NULL')
        || ' tx_signature=' || COALESCE(NEW.tx_signature, 'NULL');
  END IF;
  RETURN NEW;
END;
$mb00b_r4_expense_binding$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS failed_expenses_binding ON failed_transaction_expenses;
CREATE TRIGGER failed_expenses_binding
  BEFORE INSERT OR UPDATE ON failed_transaction_expenses
  FOR EACH ROW EXECUTE FUNCTION enforce_failed_expense_binding();

-- ════════════════════════════════════════════════════════════════════════
-- R4-05 — FAILED is TERMINAL + the signature ⇒ failure contradiction guard
-- ════════════════════════════════════════════════════════════════════════
-- (1) A FAILED execution can never leave the FAILED state: no production
-- path re-visits FAILED rows (the reconciliation queue excludes them, the
-- executor never revisits them), so every transition out of FAILED is a
-- resurrection of a known-failed transaction into a bookable state —
-- refused, including the single-statement
-- `SET status = 'CONFIRMED', booking_state = 'BOOKED', ...` composite
-- defeat (the guard reads the NEW row's status transition directly).
-- (2) A transaction signature cannot both FAIL and SUCCEED: a canonical
-- BOOKED classification (non-grandfathered, initial or re-stamp) is
-- refused when the execution's signature already carries an immutable
-- failed-transaction expense. The symmetric direction (an expense for a
-- canonically-booked signature) is refused by the expense binding's
-- status = FAILED requirement above.
-- Manual human resolution of a genuinely mislabeled FAILED row remains an
-- explicit DBA operation outside every automated path (MB-00A §6).
CREATE OR REPLACE FUNCTION enforce_failed_terminality() RETURNS trigger AS $mb00b_r4_failed_terminal$
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.status = 'FAILED'
     AND NEW.status IS DISTINCT FROM 'FAILED' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'executions status = FAILED is TERMINAL (MB-00B-R4 migration 024): a landed-failed transaction can never be resurrected into a bookable state — no automated write may transition a FAILED execution to CONFIRMED/SUBMITTED/UNKNOWN (with or without simultaneous booking evidence); resolution of a genuinely mislabeled FAILED row is an explicit human/DBA operation outside every automated path',
      DETAIL = 'execution_id=' || COALESCE(OLD.id::text, 'NULL')
        || ' attempted ' || COALESCE(OLD.status, 'NULL')
        || ' -> ' || COALESCE(NEW.status, 'NULL');
  END IF;
  RETURN NEW;
END;
$mb00b_r4_failed_terminal$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS executions_failed_terminal ON executions;
CREATE TRIGGER executions_failed_terminal
  BEFORE UPDATE ON executions
  FOR EACH ROW EXECUTE FUNCTION enforce_failed_terminality();

CREATE OR REPLACE FUNCTION prohibit_booked_failed_signature() RETURNS trigger AS $mb00b_r4_booked_failed_sig$
BEGIN
  IF NEW.booking_state = 'BOOKED'
     AND NEW.canonical_evidence_grandfathered = FALSE
     AND NEW.tx_signature IS NOT NULL
     AND btrim(NEW.tx_signature, E' \t\n\r') <> ''
     AND EXISTS (
       SELECT 1 FROM failed_transaction_expenses x
        WHERE x.tx_signature = NEW.tx_signature
     ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'executions canonical BOOKED classification contradicts the immutable expense ledger (MB-00B-R4 migration 024): the transaction signature already carries a verified failed-transaction expense — a transaction cannot both fail (its fee is recorded as an exact expense) and succeed (its fill is booked into positions and PnL); the contradiction is refused, both records preserved for investigation',
      DETAIL = 'execution_id=' || COALESCE(NEW.id::text, 'NULL')
        || ' tx_signature=' || COALESCE(NEW.tx_signature, 'NULL');
  END IF;
  RETURN NEW;
END;
$mb00b_r4_booked_failed_sig$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS executions_booked_failed_signature ON executions;
CREATE TRIGGER executions_booked_failed_signature
  BEFORE INSERT OR UPDATE ON executions
  FOR EACH ROW EXECUTE FUNCTION prohibit_booked_failed_signature();

-- ════════════════════════════════════════════════════════════════════════
-- R4-07 — the documented INSPECTION mechanism (read-only; never rewrites)
-- ════════════════════════════════════════════════════════════════════════
-- Surfaces pre-existing rows whose shape the forward-binding invariants
-- would refuse for NEW writes (historical inconsistent records are
-- PRESERVED verbatim — never deleted, rewritten or silently
-- grandfathered — and are visible here for explicit human resolution).
CREATE OR REPLACE VIEW mb00b_r4_integrity_inspection AS
SELECT
  'executions_uncertain_time_binding' AS inspection,
  e.id::text AS record_id,
  'accounting_date_uncertain <> (verified_executed_at IS NULL) on a booked row' AS observation
  FROM executions e
 WHERE e.booking_state = 'BOOKED'
   AND e.canonical_evidence_grandfathered = FALSE
   AND e.accounting_date_uncertain <> (e.verified_executed_at IS NULL)
UNION ALL
SELECT
  'executions_booked_without_ledger_fill',
  e.id::text,
  'canonical BOOKED execution without an agreeing CANONICAL ledger fill bound to this execution id'
  FROM executions e
 WHERE e.booking_state = 'BOOKED'
   AND e.canonical_evidence_grandfathered = FALSE
   AND e.fill_side IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM position_fills f
      WHERE f.execution_id = e.id
        AND f.booking_provenance = 'CANONICAL'
        AND f.trade_request_id = e.trade_request_id
        AND f.side = e.fill_side
        AND f.executed_at = e.executed_at
        AND f.signature = e.tx_signature
        AND f.token_decimals = e.token_decimals
        AND f.quantity_raw = e.filled_token_amount_raw
        AND f.token_delta_raw = e.token_delta_raw
        AND f.consideration_lamports = e.consideration_lamports
        AND f.fee_lamports = e.fee_lamports
        AND f.rent_lamports = e.rent_lamports
        AND f.wallet_delta_lamports = e.wallet_delta_lamports
        AND f.other_flow_lamports = e.other_flow_lamports
        AND f.accounting_date =
              (COALESCE(e.verified_executed_at, e.executed_at) AT TIME ZONE 'UTC')::date
   )
UNION ALL
SELECT
  'expenses_not_bound_to_failed_execution',
  x.id::text,
  'expense whose execution is not FAILED or whose proposal/request/signature disagree with it'
  FROM failed_transaction_expenses x
 WHERE NOT EXISTS (
   SELECT 1 FROM executions e
    WHERE e.id = x.execution_id
      AND e.status = 'FAILED'
      AND (x.proposal_id IS NULL OR x.proposal_id = e.proposal_id)
      AND (x.trade_request_id IS NULL OR x.trade_request_id = e.trade_request_id)
      AND x.tx_signature = e.tx_signature
 )
UNION ALL
SELECT
  'canonical_booked_failed_signature_contradiction',
  e.id::text,
  'canonical BOOKED execution whose transaction signature already carries a verified failed-transaction expense — a transaction cannot both fail and succeed'
  FROM executions e
 WHERE e.booking_state = 'BOOKED'
   AND e.canonical_evidence_grandfathered = FALSE
   AND e.tx_signature IS NOT NULL
   AND btrim(e.tx_signature, E' \t\n\r') <> ''
   AND EXISTS (
     SELECT 1 FROM failed_transaction_expenses x
      WHERE x.tx_signature = e.tx_signature
   )
UNION ALL
SELECT
  'canonical_fill_identity_mismatch',
  f.id::text,
  'CANONICAL fill whose identity disagrees with its bound execution / proposal or whose accounting date is not UTC_DATE(verified OR executed)'
  FROM position_fills f
  LEFT JOIN executions e ON e.id = f.execution_id
  LEFT JOIN trade_proposals tp ON tp.id = e.proposal_id
 WHERE f.booking_provenance = 'CANONICAL'
   AND (e.id IS NULL
        OR e.trade_request_id <> f.trade_request_id
        OR e.executed_at <> f.executed_at
        OR (f.signature IS NOT NULL AND btrim(f.signature, E' \t\n\r') <> ''
            AND (e.tx_signature IS NULL OR f.signature <> e.tx_signature))
        OR tp.side IS DISTINCT FROM f.side
        OR tp.token_mint IS DISTINCT FROM f.token_mint
        OR f.accounting_date IS DISTINCT FROM
             (COALESCE(e.verified_executed_at, f.executed_at) AT TIME ZONE 'UTC')::date);

-- ════════════════════════════════════════════════════════════════════════
-- ONE-TIME ledger marker (guarded, replay-safe)
-- ════════════════════════════════════════════════════════════════════════
DO $mb00b_r4_marker$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM mb00a_migration_ledger
     WHERE id = '024_mb00b_r4_financial_integrity_closure'
  ) THEN
    INSERT INTO mb00a_migration_ledger (id, note)
      VALUES ('024_mb00b_r4_financial_integrity_closure',
              'MB-00B-R4 CONSOLIDATED FINANCIAL INTEGRITY CLOSURE: the executions accounting-time truth table (accounting_date_uncertain = (verified_executed_at IS NULL) on canonical BOOKED rows); complete cross-table identity binding (composite executions↔trade_proposals FK, position_fills.execution_id FK, canonical fill↔execution/proposal identity agreement both directions); position_fills append-only at the database boundary (all financial fields immutable, DELETE refused, new rows CANONICAL-only — the historical LEGACY class closed) with the one-time legacy-fill registry attestation binding the BOOKED_LEGACY authorization to registered migration-era rows; failed-transaction expenses bound to their actual FAILED execution identity (proposal/request/signature agreement); FAILED terminal; the signature⇒failure contradiction guard; the mb00b_r4_integrity_inspection view surfacing inconsistent historical records without rewriting them');
  END IF;
END
$mb00b_r4_marker$;
