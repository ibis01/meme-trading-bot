-- MB-00B-R3 FINAL ACCEPTANCE REMEDIATION (2026-12-18): identity and time
-- integrity — forward migration.
--
-- WHY a NEW file (023) instead of editing 001–022 (Rule 31 / MB-00A §5):
-- migrate.ts re-runs every migration file on every invocation and earlier
-- migrations may already be applied to persistent environments. Their history
-- is NOT rewritten; every change below is forward-only, additive and
-- idempotent. Migration 022 closed the remaining direct-SQL bypasses
-- (BOOKED_LEGACY reservation, state machine, canonical-evidence
-- immutability, signature validation); the independent acceptance audit of
-- that state identified FOUR further database-boundary weaknesses, each
-- closed here AT THE DATABASE boundary (never in application code):
--
--   FIX 1 — LEGACY AUTHORIZATION IS IDENTITY-BOUND. Migration 022
--     authorized a non-grandfathered BOOKED_LEGACY classification from ANY
--     position_fills row with booking_provenance = 'LEGACY' for the same
--     trade_request_id — a DIFFERENT execution reusing that trade request
--     could obtain the classification. The authorization is now bound to
--     the EXACT execution identity (the schema's identity columns, applied
--     "where the fields exist" — legacy fills legitimately carry NULLs):
--       • a POSITIVE identity bind is REQUIRED (at least one of):
--           - position_fills.execution_id = executions.id (the fill names
--             this execution), OR
--           - position_fills.signature = executions.tx_signature with BOTH
--             non-empty over the full whitespace set (btrim) — the same
--             both-present signature comparison the canonical bookkeeper
--             applies before its LEDGER verdict, so every production
--             convergence path already satisfies it;
--       • ZERO contradictions are tolerated:
--           - a fill bound to a DIFFERENT execution_id is never evidence;
--           - a fill whose usable signature differs from the execution's
--             is never evidence;
--           - a fill whose token_mint (when present) differs from the
--             proposal's token_mint is never evidence (the proposal is the
--             mint source of truth — executions carries no mint column);
--           - a fill whose side differs from the proposal's side is never
--             evidence;
--           - a fill whose side differs from executions.fill_side (when
--             the row carries one) is never evidence.
--       • the fill must carry booking_provenance = 'LEGACY' exactly — a
--         CANONICAL fill authorizes nothing (unchanged from migration 022).
--     HISTORICAL COMPATIBILITY EXCEPTION (documented, deliberate): legacy
--     fills with NO execution identity at all (execution_id IS NULL AND
--     signature NULL/empty — the pre-classification shape the legacy
--     confirm path could leave behind) authorize ONLY the one-time
--     migration-classified (grandfathered) rows, which are exempt through
--     their canonical_evidence_grandfathered stamp (immutable since
--     migration 021). A non-grandfathered execution requires a positive
--     identity bind — an anonymous fill is not evidence of anything. The
--     accepted convergence paths (the executor's LEDGER verdict and the
--     reconciliation runner) both pass a signature that the legacy fill
--     carries, so no production write path is narrowed.
--
--   FIX 2 — NON-GRANDFATHERED BOOKED_LEGACY IDENTITY IS IMMUTABLE.
--     Migration 022's classification trigger returned early for a row that
--     was ALREADY BOOKED_LEGACY, leaving every subsequent UPDATE
--     unguarded. Once a non-grandfathered row carries the BOOKED_LEGACY
--     classification, NO financial identity field can change afterwards:
--       booking_state (including removal — a classified row can never
--         become unclassified/quarantined), id, proposal_id,
--         trade_request_id, tx_signature, fill_side (side identity — with
--         migration 019's all-or-nothing evidence constraint this also
--         locks the whole evidence set: partial evidence is unwritable and
--         adding evidence requires setting fill_side), token_decimals,
--         executed_at, status (a financially booked row stays CONFIRMED),
--         booked_at (a legacy classification never gains a booking
--         timestamp — booking timestamps are never fabricated), 
--         verified_executed_at and accounting_date_uncertain.
--     Identical rewrites (COALESCE replays) remain idempotent. The error
--     column stays writable (non-financial diagnostic metadata, written by
--     updateStatus). Grandfathered rows keep the documented historical
--     policy (the converging-evidence path) — the exemption is NOT
--     silently broadened to newly classified legacy rows.
--
--   FIX 3 — CANONICAL TIME AND ACCOUNTING IDENTITY ARE IMMUTABLE.
--     Migration 022's evidence trigger protects the amount and identity
--     fields but not the TIME fields that determine accounting-day
--     attribution. On a non-grandfathered row that ALREADY carries
--     canonical fill evidence (fill_side IS NOT NULL — migration 019's
--     all-or-nothing class marker), the following can never change:
--       executed_at (an execution can never be shifted to another UTC
--         accounting day), verified_executed_at (the chain-verified time
--         can never be added, removed or replaced after the evidence is
--         written), booked_at (booking history can never be re-dated),
--         booking_state (a canonical BOOKED row can never become an
--         unbooked or incomplete accounting state — FINDING 4 invariant 6),
--         accounting_date_uncertain (uncertainty can never be hidden or
--         fabricated after the fact).
--     The INITIAL unbooked → canonical booking transition stays allowed:
--     the trigger keys on OLD.fill_side IS NOT NULL, and the bookkeeper /
--     markBooked write the evidence and the time fields in the SAME first
--     statement (OLD carries no evidence yet). Identical writes are
--     idempotent (IS DISTINCT FROM). Grandfathered rows are exempt — the
--     documented converging-evidence path is preserved verbatim.
--
--   FIX 4 — COMPLETE STATE-MACHINE INVARIANT. Combined with migrations
--     016/019/020/021/022 the database now enforces the full machine:
--       1. BOOKED requires status = CONFIRMED (022), booked_at (022),
--          complete canonical fill evidence (020), a non-empty signature,
--          proposal and execution identity (021), and — new here —
--          booked_at REQUIRES the BOOKED classification on
--          non-grandfathered rows (a booking stamp without its
--          classification would evade the repair queue AND the
--          unresolved-accounting count simultaneously; historical rows are
--          exempt through their grandfathered stamp, and migration 016's
--          classification already stamped every booked_at row BOOKED
--          before this constraint can exist);
--       2. BOOKED_LEGACY requires status = CONFIRMED (022) and the
--          identity-bound legacy-ledger authorization (FINDING 1 here);
--       3. FAILED is never financially booked (022);
--       4. SUBMITTED is never financially booked (022);
--       5. the UNKNOWN quarantine is immutable (022);
--       6. a canonical BOOKED row can never become an unbooked or
--          incomplete accounting state (FINDING 3 here — booking_state and
--          the whole evidence set are frozen once evidence exists);
--       7. historical grandfathered rows remain compatible with the
--          documented migration policy (every new trigger exempts them).
--     NOT VALID is used where a constraint could otherwise re-scan
--     pre-existing rows; every new INSERT/UPDATE is bound from the moment
--     the constraint exists.
--
--   FIX 5 — WRITE-PATH AUDIT. All application writes to booking_state,
--     booked_at, canonical_evidence_grandfathered, executed_at,
--     verified_executed_at, accounting_date_uncertain, status and the
--     canonical financial evidence were re-audited against this boundary
--     (PostgresExecutionStore.save / updateStatus / markBooked /
--     markLegacyBooked, PostgresFillBookkeeper stages 1–8,
--     InMemoryExecutionStore, InMemoryFillBookkeeper, the reconciliation
--     runner, the immediate executor path and the migration backfills):
--     NO production path requires a trigger bypass. markBooked's COALESCE
--     replays write byte-identical values (idempotent); the bookkeeper's
--     stage-7 evidence write is the INITIAL transition (OLD carries no
--     evidence); markLegacyBooked's store-level guard is upgraded to the
--     same identity-bound predicate; the in-memory backend gains the
--     migration-023 parity guards (typed refusals for identity/time
--     mutations of classified rows and an identity-aware legacy-ledger
--     witness). The migration backfills (016/017/019/020) are one-time,
--     marker-guarded and run BEFORE this file's objects exist on every
--     legitimate path — replays stay inert.
--
-- ── Replay safety (accepted MB-00A A-01 contract) ────────────────────────
-- migrate.ts re-runs this file on EVERY invocation: the constraint is
-- added only when absent (pg_constraint probe, NOT VALID), the functions
-- are CREATE OR REPLACE, the triggers are DROP IF EXISTS + CREATE, and the
-- marker INSERT is guarded by the durable ledger. No migration-triggered
-- execution write happens after 023 exists in the numeric order (016/019/
-- 020's one-time writes are marker-guarded and always precede 023), so
-- full replays are byte-inert. migrate.ts sends this entire file as ONE
-- multi-statement simple query — a single implicit transaction: partial
-- application is impossible.
--
-- ── rollback documentation (accurate) ────────────────────────────────────
-- Application rollback does NOT reverse database migrations automatically:
-- reverting application code leaves this migration's triggers and
-- constraint in place. There is no automated down-migration; a manual
-- reverse script would have to drop the objects below and would DESTROY
-- the integrity guarantees for any rows written meanwhile — it is
-- deliberately not provided (MB-00A audit §6 convention).

-- ════════════════════════════════════════════════════════════════════════
-- FIX 1 — the BOOKED_LEGACY ledger-evidence authorization is IDENTITY-BOUND
-- ════════════════════════════════════════════════════════════════════════
-- Fires AFTER migration 022's executions_booked_legacy_classification
-- (PostgreSQL fires same-event BEFORE ROW triggers in trigger-name order:
-- ..._classification < ..._identity). Migration 022 authorizes the
-- trade-request-matched legacy class; this trigger additionally requires
-- the positive identity bind and refuses every contradiction. The
-- effective boundary is the CONJUNCTION — both triggers must pass.
CREATE OR REPLACE FUNCTION authorize_booked_legacy_identity() RETURNS trigger AS $mb00b_r3_023_legacy_identity$
BEGIN
  -- Scope: rows BECOMING BOOKED_LEGACY (INSERT, or UPDATE from another
  -- state) that are NOT grandfathered. Re-stamps of rows that are ALREADY
  -- BOOKED_LEGACY are exempt here — their identity immutability is
  -- enforced by prohibit_booked_legacy_identity_mutation() below.
  IF NEW.booking_state = 'BOOKED_LEGACY'
     AND NEW.canonical_evidence_grandfathered = FALSE
     AND (TG_OP = 'INSERT' OR OLD.booking_state IS DISTINCT FROM 'BOOKED_LEGACY') THEN

    IF NOT EXISTS (
      SELECT 1
        FROM position_fills f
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
        MESSAGE = 'executions booking_state = BOOKED_LEGACY requires a legacy ledger fill BOUND TO THE EXACT EXECUTION IDENTITY (MB-00B-R3 migration 023): the authorization demands a positive identity bind (position_fills.execution_id = executions.id, or an exact signature match over the full whitespace set) and tolerates zero identity contradictions (execution_id, signature, token mint, side, proposal identity) — a legacy fill for the trade request alone, for ANOTHER execution, with a mismatched signature or mismatched proposal/token/side identity is not evidence; anonymous historical fills (no execution identity) authorize only the one-time migration-classified grandfathered rows',
        DETAIL = 'execution_id=' || COALESCE(NEW.id::text, 'NULL')
          || ' trade_request_id=' || COALESCE(NEW.trade_request_id, 'NULL')
          || ' status=' || COALESCE(NEW.status, 'NULL')
          || ' grandfathered=' || NEW.canonical_evidence_grandfathered::text;
    END IF;
  END IF;
  RETURN NEW;
END;
$mb00b_r3_023_legacy_identity$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS executions_booked_legacy_identity ON executions;
CREATE TRIGGER executions_booked_legacy_identity
  BEFORE INSERT OR UPDATE ON executions
  FOR EACH ROW EXECUTE FUNCTION authorize_booked_legacy_identity();

-- ════════════════════════════════════════════════════════════════════════
-- FIX 2 — non-grandfathered BOOKED_LEGACY identity is IMMUTABLE
-- ════════════════════════════════════════════════════════════════════════
-- Closes the migration-022 early-return: a row that is ALREADY
-- BOOKED_LEGACY can no longer be mutated in any financial identity field.
-- Identical rewrites stay idempotent; the error column (diagnostic
-- metadata) stays writable. The evidence amount columns are transitively
-- locked by freezing fill_side together with migration 019's all-or-
-- nothing constraint (partial evidence is unwritable; adding evidence
-- requires setting fill_side, which is frozen).
CREATE OR REPLACE FUNCTION prohibit_booked_legacy_identity_mutation() RETURNS trigger AS $mb00b_r3_023_legacy_immutable$
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.booking_state = 'BOOKED_LEGACY'
     AND OLD.canonical_evidence_grandfathered = FALSE
     AND (
       NEW.booking_state           IS DISTINCT FROM OLD.booking_state
       OR NEW.id                   IS DISTINCT FROM OLD.id
       OR NEW.proposal_id          IS DISTINCT FROM OLD.proposal_id
       OR NEW.trade_request_id     IS DISTINCT FROM OLD.trade_request_id
       OR NEW.tx_signature         IS DISTINCT FROM OLD.tx_signature
       OR NEW.fill_side            IS DISTINCT FROM OLD.fill_side
       OR NEW.token_decimals       IS DISTINCT FROM OLD.token_decimals
       OR NEW.executed_at          IS DISTINCT FROM OLD.executed_at
       OR NEW.status               IS DISTINCT FROM OLD.status
       OR NEW.booked_at            IS DISTINCT FROM OLD.booked_at
       OR NEW.verified_executed_at IS DISTINCT FROM OLD.verified_executed_at
       OR NEW.accounting_date_uncertain IS DISTINCT FROM OLD.accounting_date_uncertain
     ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'executions BOOKED_LEGACY financial identity is IMMUTABLE on non-grandfathered rows (MB-00B-R3 migration 023): booking_state (including removal), execution id, proposal identity, trade-request identity, transaction signature, side identity (fill_side — with the all-or-nothing evidence constraint this locks the whole evidence set), token decimals, executed_at, status, booked_at (a legacy classification never gains a booking timestamp), verified_executed_at and accounting-date uncertainty can never change after the classification; identical rewrites stay idempotent',
      DETAIL = 'execution_id=' || COALESCE(OLD.id::text, 'NULL')
        || ' attempted mutation of a non-grandfathered BOOKED_LEGACY row';
  END IF;
  RETURN NEW;
END;
$mb00b_r3_023_legacy_immutable$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS executions_booked_legacy_identity_immutable ON executions;
CREATE TRIGGER executions_booked_legacy_identity_immutable
  BEFORE UPDATE ON executions
  FOR EACH ROW EXECUTE FUNCTION prohibit_booked_legacy_identity_mutation();

-- ════════════════════════════════════════════════════════════════════════
-- FIX 3 — canonical TIME and accounting identity are IMMUTABLE (non-
--         grandfathered evidence-bearing rows)
-- ════════════════════════════════════════════════════════════════════════
-- Extends migration 022's evidence immutability to the fields that
-- determine accounting-day attribution and booking history. The INITIAL
-- unbooked → canonical booking transition stays allowed (the trigger keys
-- on OLD.fill_side IS NOT NULL; the bookkeeper and markBooked write the
-- evidence and the time fields in the SAME first statement). Identical
-- writes stay idempotent. Grandfathered rows are exempt (the documented
-- converging-evidence path).
CREATE OR REPLACE FUNCTION prohibit_canonical_time_replacement() RETURNS trigger AS $mb00b_r3_023_time_immutable$
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.fill_side IS NOT NULL
     AND NEW.canonical_evidence_grandfathered = FALSE
     AND (
       NEW.executed_at              IS DISTINCT FROM OLD.executed_at
       OR NEW.verified_executed_at  IS DISTINCT FROM OLD.verified_executed_at
       OR NEW.booked_at             IS DISTINCT FROM OLD.booked_at
       OR NEW.booking_state         IS DISTINCT FROM OLD.booking_state
       OR NEW.accounting_date_uncertain IS DISTINCT FROM OLD.accounting_date_uncertain
     ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'executions canonical time and accounting identity are IMMUTABLE once evidence is written (MB-00B-R3 migration 023): executed_at (the accounting-day attribution), verified_executed_at (chain-verified time — it can never be added, removed or replaced after the evidence), booked_at (booking history), booking_state (a canonical BOOKED row can never become an unbooked or incomplete accounting state) and accounting_date_uncertain (uncertainty can never be hidden or fabricated) can never change on a non-grandfathered evidence-bearing row; identical rewrites stay idempotent',
      DETAIL = 'execution_id=' || COALESCE(OLD.id::text, 'NULL')
        || ' booking_state=' || COALESCE(OLD.booking_state, 'NULL')
        || ' fill_side=' || COALESCE(OLD.fill_side, 'NULL');
  END IF;
  RETURN NEW;
END;
$mb00b_r3_023_time_immutable$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS executions_canonical_time_immutable ON executions;
CREATE TRIGGER executions_canonical_time_immutable
  BEFORE UPDATE ON executions
  FOR EACH ROW EXECUTE FUNCTION prohibit_canonical_time_replacement();

-- ════════════════════════════════════════════════════════════════════════
-- FIX 4 — a booking timestamp REQUIRES the BOOKED classification
--         (non-grandfathered rows)
-- ════════════════════════════════════════════════════════════════════════
-- A CONFIRMED row carrying booked_at WITHOUT the BOOKED classification
-- would evade the repair queue (listPendingBookings filters booked_at IS
-- NULL), the unresolved-accounting count AND the canonical-evidence gates
-- simultaneously — an unaccounted row masquerading as booked. The BOOKED
-- class is required EXACTLY (IS NOT DISTINCT FROM — three-valued logic:
-- a plain `booking_state = 'BOOKED'` evaluates NULL when booking_state is
-- NULL and would let the phantom shape pass the CHECK). BOOKED_LEGACY
-- deliberately does NOT satisfy this: a legacy classification never
-- carries a booking timestamp (migration 016's rule 2b required booked_at
-- IS NULL; fabricating one on a legacy row is a timestamp fabrication).
-- Historical rows are exempt through their grandfathered stamp (migration
-- 016's classification had already stamped every booked_at row BOOKED
-- before this constraint can exist). NOT VALID: binds every new
-- INSERT/UPDATE from the moment it exists, never re-scans pre-existing
-- rows (upgrade-safe, replay-inert).
ALTER TABLE executions DROP CONSTRAINT IF EXISTS executions_booked_at_classification_check;
DO $mb00b_r3_023_booked_at_classification$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'executions_booked_at_classification_check'
  ) THEN
    ALTER TABLE executions
      ADD CONSTRAINT executions_booked_at_classification_check CHECK (
        canonical_evidence_grandfathered
        OR booked_at IS NULL
        OR booking_state IS NOT DISTINCT FROM 'BOOKED'
      ) NOT VALID;
  END IF;
END
$mb00b_r3_023_booked_at_classification$;

-- ════════════════════════════════════════════════════════════════════════
-- ONE-TIME ledger marker (guarded, replay-safe)
-- ════════════════════════════════════════════════════════════════════════
DO $mb00b_r3_023_marker$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM mb00a_migration_ledger
     WHERE id = '023_mb00b_r3_final_identity_and_time_integrity'
  ) THEN
    INSERT INTO mb00a_migration_ledger (id, note)
      VALUES ('023_mb00b_r3_final_identity_and_time_integrity',
              'MB-00B-R3 FINAL ACCEPTANCE REMEDIATION: the BOOKED_LEGACY ledger-evidence authorization is bound to the exact execution identity (positive bind on execution_id or an exact whitespace-normalized signature match; zero contradictions on execution_id/signature/token mint/side/proposal; anonymous historical fills authorize only grandfathered rows); non-grandfathered BOOKED_LEGACY financial identity is immutable after classification (state, id, proposal, trade request, signature, side+evidence set, decimals, executed_at, status, booked_at, verified time, uncertainty); canonical time and accounting identity are immutable once evidence is written (executed_at, verified_executed_at, booked_at, booking_state, accounting_date_uncertain — the initial unbooked-to-booked transition stays allowed); a booking timestamp requires the BOOKED classification on non-grandfathered rows');
  END IF;
END
$mb00b_r3_023_marker$;
