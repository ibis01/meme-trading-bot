-- MB-00C R3: require the actual persisted execution for live terminal outcomes.
-- Forward-only schema repair; no historical rows rewritten.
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
       OR NEW.outcome_status IS NOT NULL OR NEW.release_proof IS NOT NULL OR NEW.quarantine_reason IS NOT NULL
       OR NEW.recent_blockhash IS NOT NULL
       OR NEW.release_reason IS NOT NULL OR NEW.release_evidence_source IS NOT NULL
       OR NEW.release_observed_at IS NOT NULL OR NEW.release_chain_evidence IS NOT NULL THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: a PREPARED attempt carries no evidence (signature/execution/hash/outcome/blockhash/release fields must be NULL)';
    END IF;
    -- MB-00C-R1 (C-05 item 6): a LIVE broadcast attempt without its PUBLIC
    -- wallet identity is an unattributable obligation — refused at the
    -- boundary (the identity is the recovery/attribution anchor).
    IF NEW.trading_mode = 'live' AND (NEW.wallet_pubkey IS NULL OR btrim(NEW.wallet_pubkey, E' \t\n\r') = '') THEN
      RAISE EXCEPTION 'transaction_attempts_identity_wallet_required: a live-mode attempt requires its PUBLIC wallet identity (attempt %)', NEW.id;
    END IF;
    RETURN NEW;
  END IF;

  -- Terminal rows are frozen: a definitive lifecycle record can never be
  -- rewritten (silently replaced / cancelled / resubmitted is impossible).
  IF OLD.phase IN ('CONFIRMED','FAILED','RELEASED','QUARANTINED') THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: attempt % is TERMINAL (%) and frozen — no update is legal', OLD.id, OLD.phase;
  END IF;

  -- Set-once evidence: message hash, signature, execution binding,
  -- recent blockhash (MB-00C-R1 C-04).
  IF OLD.message_hash IS NOT NULL AND NEW.message_hash IS DISTINCT FROM OLD.message_hash THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: message_hash is set-once (attempt %)', OLD.id;
  END IF;
  IF OLD.signature IS NOT NULL AND NEW.signature IS DISTINCT FROM OLD.signature THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: signature is set-once — two identities cannot claim one attempt (%)', OLD.id;
  END IF;
  IF OLD.execution_id IS NOT NULL AND NEW.execution_id IS DISTINCT FROM OLD.execution_id THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: execution binding is set-once (attempt %)', OLD.id;
  END IF;
  IF OLD.recent_blockhash IS NOT NULL AND NEW.recent_blockhash IS DISTINCT FROM OLD.recent_blockhash THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: recent_blockhash is set-once (MB-00C-R1 C-04, attempt %)', OLD.id;
  END IF;

  -- Outcome: SUBMITTED/UNKNOWN observations may be superseded; CONFIRMED/FAILED
  -- are definitive set-once.
  IF OLD.outcome_status IN ('CONFIRMED','FAILED') AND NEW.outcome_status IS DISTINCT FROM OLD.outcome_status THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: definitive outcome % of attempt % is set-once', OLD.outcome_status, OLD.id;
  END IF;

  IF OLD.trading_mode = 'live' AND OLD.phase IN ('PREPARED','MESSAGE_BUILT','SIGNED')
     AND NEW.outcome_status IS NOT NULL
     AND NOT (NEW.phase = 'FAILED' AND NEW.outcome_status = 'FAILED' AND NEW.signature IS NULL) THEN
    RAISE EXCEPTION 'transaction_attempts_lifecycle: live outcome requires prior broadcast authority (attempt %)', OLD.id;
  END IF;

  -- The immutable local signature binds the wallet-scoped broadcast; a
  -- missing legacy signature cannot be manufactured by an outcome update.
  -- Lock the matching execution through this transaction. A caller-provided
  -- UUID/status is not evidence; the existing execution/accounting authority
  -- must have persisted the definitive result for the same identity first.
  IF OLD.trading_mode = 'live' AND OLD.phase IN ('BROADCAST_STARTED','SIGNATURE_RETURNED','AMBIGUOUS') THEN
    IF OLD.signature IS NULL AND NEW.signature IS NOT NULL THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: legacy live broadcast signature graft refused (attempt %)', OLD.id;
    END IF;
    IF NEW.outcome_status IN ('CONFIRMED','FAILED') OR NEW.phase IN ('CONFIRMED','FAILED') THEN
      IF NEW.phase IS DISTINCT FROM NEW.outcome_status
         OR NULLIF(btrim(OLD.signature), '') IS NULL
         OR NEW.signature IS DISTINCT FROM OLD.signature
         OR NEW.execution_id IS NULL
         OR NULLIF(btrim(OLD.wallet_pubkey), '') IS NULL THEN
        RAISE EXCEPTION 'transaction_attempts_lifecycle: live terminal outcome requires persisted signature, wallet and bound execution identity (attempt %)', OLD.id;
      END IF;
      PERFORM 1 FROM executions e WHERE e.id = NEW.execution_id AND e.proposal_id = OLD.proposal_id
        AND e.trade_request_id = OLD.trade_request_id AND e.tx_signature = OLD.signature AND e.status = NEW.phase
        FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'transaction_attempts_lifecycle: live terminal outcome requires an actual matching definitive execution row (attempt %)', OLD.id;
      END IF;
    END IF;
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
    IF NEW.phase = 'BROADCAST_STARTED' AND OLD.phase = 'PREPARED' THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: the build/sign progression (MESSAGE_BUILT/SIGNED) must precede BROADCAST_STARTED (attempt %)', OLD.id;
    END IF;
    -- MB-00C-R1 (C-04): the broadcast grant REQUIRES the durable local
    -- signature evidence (bound at SIGNED) — a broadcast without its chain
    -- identifier is the MB-00C gap re-opened at the boundary.
    IF NEW.phase = 'BROADCAST_STARTED' AND (NEW.signature IS NULL OR btrim(NEW.signature, E' \t\n\r') = '') THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: BROADCAST_STARTED requires the durable local signature evidence (MB-00C-R1 C-04, attempt %)', OLD.id;
    END IF;
    IF OLD.trading_mode = 'live' AND NEW.phase = 'BROADCAST_STARTED'
       AND (OLD.phase <> 'SIGNED' OR OLD.signature IS NULL OR OLD.message_hash IS NULL OR OLD.recent_blockhash IS NULL) THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: live broadcast requires complete persisted SIGNED identity (attempt %)', OLD.id;
    END IF;
    -- R2: match the application outcome-authority guard (live only).
    IF OLD.trading_mode = 'live'
       AND OLD.phase IN ('PREPARED','MESSAGE_BUILT','SIGNED')
       AND NEW.phase IN ('SIGNATURE_RETURNED','AMBIGUOUS','CONFIRMED','FAILED')
       AND NOT (NEW.phase = 'FAILED' AND NEW.signature IS NULL) THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: live outcome requires prior broadcast authority (attempt %)', OLD.id;
    END IF;
    -- MB-00C-R1 (C-03): the release authorization is STRUCTURED evidence.
    IF NEW.phase = 'RELEASED' THEN
      IF NEW.release_proof IS NULL OR btrim(NEW.release_proof, E' \t\n\r') = ''
         OR NEW.release_reason IS NULL OR btrim(NEW.release_reason, E' \t\n\r') = ''
         OR NEW.release_evidence_source IS NULL OR btrim(NEW.release_evidence_source, E' \t\n\r') = ''
         OR NEW.release_observed_at IS NULL THEN
        RAISE EXCEPTION 'transaction_attempts_lifecycle: RELEASED requires the structured release evidence (release_proof + release_reason + release_evidence_source + release_observed_at — MB-00C-R1 C-03, attempt %)', OLD.id;
      END IF;
      IF OLD.phase IN ('BROADCAST_STARTED','SIGNATURE_RETURNED','AMBIGUOUS') THEN
        RAISE EXCEPTION 'transaction_attempts_lifecycle: post-broadcast release disabled until authoritative non-landing verifier is available (attempt %)', OLD.id;
      END IF;
    END IF;
    IF NEW.phase = 'QUARANTINED' AND (NEW.quarantine_reason IS NULL OR btrim(NEW.quarantine_reason, E' \t\n\r') = '') THEN
      RAISE EXCEPTION 'transaction_attempts_lifecycle: QUARANTINED requires a reason (attempt %)', OLD.id;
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


-- Narrow durable guard for the one legitimate NULL-to-known signature
-- repair. A signature cannot be grafted onto an unrelated execution by SQL.
CREATE OR REPLACE FUNCTION guard_recovery_signature_binding() RETURNS TRIGGER AS $r2$
BEGIN
  IF OLD.tx_signature IS NULL AND NEW.tx_signature IS NOT NULL THEN
    IF OLD.status NOT IN ('UNKNOWN','SUBMITTED') OR OLD.booked_at IS NOT NULL
       OR OLD.booking_state IS NOT NULL OR OLD.fill_side IS NOT NULL
       OR (to_jsonb(NEW) - 'tx_signature') IS DISTINCT FROM (to_jsonb(OLD) - 'tx_signature')
       OR NOT EXISTS (SELECT 1 FROM transaction_attempts a WHERE a.execution_id = OLD.id
            AND a.proposal_id = OLD.proposal_id AND a.trade_request_id = OLD.trade_request_id
            AND a.signature = NEW.tx_signature AND a.phase IN ('BROADCAST_STARTED','SIGNATURE_RETURNED','AMBIGUOUS')
            AND (a.trading_mode <> 'live' OR NULLIF(btrim(a.wallet_pubkey), '') IS NOT NULL)) THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'recovery signature requires matching immutable unresolved attempt and execution';
    END IF;
  END IF;
  RETURN NEW;
END;
$r2$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS zz_executions_recovery_signature_binding ON executions;
CREATE TRIGGER zz_executions_recovery_signature_binding BEFORE UPDATE OF tx_signature ON executions
  FOR EACH ROW EXECUTE FUNCTION guard_recovery_signature_binding();
