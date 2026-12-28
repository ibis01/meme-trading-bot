-- Byte-integrity receipt only. This is not a provider authentication or price
-- verification authority. Never consumes or upgrades legacy price_bars.
CREATE TABLE IF NOT EXISTS unverified_price_capture_receipts (
  capture_id TEXT PRIMARY KEY CHECK (capture_id ~ '^capture-[a-f0-9]{32}$'),
  receipt_digest TEXT NOT NULL UNIQUE CHECK (receipt_digest ~ '^[a-f0-9]{64}$'),
  canonical TEXT NOT NULL CHECK (octet_length(canonical) BETWEEN 1 AND 8192),
  evidence_digest TEXT NOT NULL CHECK (evidence_digest ~ '^[a-f0-9]{64}$'),
  CHECK (encode(sha256(convert_to(canonical, 'UTF8')), 'hex') = receipt_digest),
  CHECK ((canonical::jsonb ->> 'captureId' = capture_id) IS TRUE),
  CHECK ((canonical::jsonb ->> 'evidenceDigest' = evidence_digest) IS TRUE),
  CHECK ((canonical::jsonb -> 'schemaVersion' = '1'::jsonb) IS TRUE),
  CHECK ((canonical::jsonb ->> 'provenance' = 'CAPTURE_UNVERIFIED') IS TRUE),
  CHECK ((canonical::jsonb -> 'sourceVerified' = 'false'::jsonb) IS TRUE),
  CHECK ((canonical::jsonb -> 'eligibleForPaperEvaluation' = 'false'::jsonb) IS TRUE),
  CHECK ((canonical::jsonb -> 'bodyDigestMatched' = 'true'::jsonb) IS TRUE)
);
CREATE OR REPLACE FUNCTION refuse_unverified_price_capture_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'UNVERIFIED_PRICE_CAPTURE_IMMUTABLE';
END;
$$;
DROP TRIGGER IF EXISTS unverified_price_capture_mutation ON unverified_price_capture_receipts;
CREATE TRIGGER unverified_price_capture_mutation
  BEFORE UPDATE OR DELETE OR TRUNCATE ON unverified_price_capture_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_unverified_price_capture_mutation();
