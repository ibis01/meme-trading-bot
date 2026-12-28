/** Durable byte-integrity receipts. No provider, strategy or execution dependency. */
import { createHash } from 'crypto';
import type { Pool } from 'pg';
import { assessPriceObservation } from '../data/priceObservationEvidence';

const CAPTURE_ID = /^capture-[a-f0-9]{32}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const MAX_BODY = 128 * 1024;
const sha = (data: string) => createHash('sha256').update(data).digest('hex');
function refuse(reason: string): never { throw new Error('PRICE_CAPTURE_REFUSED:' + reason); }
function captureId(value: unknown): string {
  if (typeof value !== 'string' || !CAPTURE_ID.test(value)) refuse('CAPTURE_ID');
  return value;
}
function bodyCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_BODY) refuse('BODY_BOUND');
  return value;
}
type Assessment = ReturnType<typeof assessPriceObservation>;
function canonicalReceipt(id: string, result: Assessment, count: number) {
  return {
    schemaVersion: 1 as const, captureId: id, evidence: result.evidence,
    evidenceDigest: result.evidenceDigest, evaluatedAtMs: result.evaluatedAtMs,
    maxAgeMs: result.maxAgeMs, assessmentAtAdmission: result.assessment,
    exactUsdPrice: result.exactUsdPrice, bodyByteCount: count, bodyDigestMatched: true as const,
    provenance: 'CAPTURE_UNVERIFIED' as const, sourceVerified: false as const,
    eligibleForPaperEvaluation: false as const,
  };
}
export type UnverifiedPriceReceipt = ReturnType<typeof canonicalReceipt>;
interface ReceiptRow {
  capture_id: string; receipt_digest: string; canonical: string; evidence_digest: string;
}
/** A caller-supplied capture ID is a replay key, not the source event identity.
 * One archived body is hashed in memory and discarded; it is never persisted here.
 */
export function buildUnverifiedPriceReceipt(id: unknown, evidence: unknown, evaluatedAtMs: number, maxAgeMs: number, archivedBody: Uint8Array): UnverifiedPriceReceipt {
  if (!(archivedBody instanceof Uint8Array)) refuse('BODY_REQUIRED');
  const n = bodyCount(archivedBody.byteLength);
  const result = assessPriceObservation(evidence, evaluatedAtMs, maxAgeMs, archivedBody);
  if (result.archivedBodyDigestMatches !== true) refuse('BODY_DIGEST');
  return canonicalReceipt(captureId(id), result, n);
}
/** Revalidates normalized values, fixed provenance and exact canonical bytes.
 * This cannot re-hash the original body; the DB stores the admission receipt, not it.
 */
function decode(row: ReceiptRow): UnverifiedPriceReceipt {
  if (typeof row.canonical !== 'string' || Buffer.byteLength(row.canonical) > 8192 ||
      !DIGEST.test(row.receipt_digest) || sha(row.canonical) !== row.receipt_digest) refuse('CORRUPT_RECEIPT');
  let raw: unknown;
  try { raw = JSON.parse(row.canonical); } catch { return refuse('CORRUPT_RECEIPT'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuse('CORRUPT_RECEIPT');
  const v = raw as Record<string, unknown>;
  const id = captureId(v.captureId);
  if (id !== row.capture_id || typeof v.evaluatedAtMs !== 'number' || typeof v.maxAgeMs !== 'number') refuse('CORRUPT_RECEIPT');
  const result = assessPriceObservation(v.evidence, v.evaluatedAtMs, v.maxAgeMs);
  const rebuilt = canonicalReceipt(id, result, bodyCount(v.bodyByteCount));
  if (result.evidenceDigest !== row.evidence_digest || JSON.stringify(rebuilt) !== row.canonical) refuse('CORRUPT_RECEIPT');
  return rebuilt;
}
export class UnverifiedPriceReceiptStore {
  constructor(private readonly pool: Pool) {}
  async append(id: unknown, evidence: unknown, evaluatedAtMs: number, maxAgeMs: number, archivedBody: Uint8Array) {
    const receipt = buildUnverifiedPriceReceipt(id, evidence, evaluatedAtMs, maxAgeMs, archivedBody);
    const canonical = JSON.stringify(receipt), digest = sha(canonical);
    const client = await this.pool.connect();
    let discard = false;
    try {
      // READ COMMITTED is required so the post-conflict SELECT sees the
      // winner of a concurrent INSERT after PostgreSQL's unique-key wait.
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      const inserted = await client.query<ReceiptRow>(
        'INSERT INTO unverified_price_capture_receipts (capture_id,receipt_digest,canonical,evidence_digest) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING *',
        [receipt.captureId, digest, canonical, receipt.evidenceDigest]);
      if (inserted.rows.length === 1) {
        const stored = decode(inserted.rows[0]!);
        await client.query('COMMIT');
        return { receipt: stored, appended: true, receiptDigest: digest };
      }
      const existing = await client.query<ReceiptRow>(
        'SELECT * FROM unverified_price_capture_receipts WHERE capture_id=$1 OR receipt_digest=$2',
        [receipt.captureId, digest]);
      if (existing.rows.length !== 1 || existing.rows[0]!.canonical !== canonical || existing.rows[0]!.receipt_digest !== digest) refuse('IDENTITY_CONFLICT');
      const stored = decode(existing.rows[0]!);
      await client.query('COMMIT');
      return { receipt: stored, appended: false, receiptDigest: digest };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { discard = true; /* never recycle an uncertain connection */ }
      throw error;
    } finally { client.release(discard); }
  }
  async read(id: unknown): Promise<{ receipt: UnverifiedPriceReceipt; receiptDigest: string } | null> {
    const result = await this.pool.query<ReceiptRow>('SELECT * FROM unverified_price_capture_receipts WHERE capture_id=$1', [captureId(id)]);
    if (result.rows.length === 0) return null;
    if (result.rows.length !== 1) refuse('CORRUPT_RECEIPT');
    const row = result.rows[0]!;
    return { receipt: decode(row), receiptDigest: row.receipt_digest };
  }
}
