import { createHash, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { Pool } from 'pg';
import { UnverifiedPriceReceiptStore, buildUnverifiedPriceReceipt } from '../../src/state/priceObservationReceipts';
import type { PriceObservationEvidenceV1 } from '../../src/data/priceObservationEvidence';
import { localFixtureUrl } from './fixtures/fictionalLoadHarness';

const describeIf = process.env.INTEGRATION === '1' ? describe : describe.skip;
const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const id = () => 'capture-' + randomUUID().replace(/-/g, '');
const body = Buffer.from('{"example":"fictional private body discarded by receipt"}');
const evidence: PriceObservationEvidenceV1 = {
  schemaVersion: 1, provider: 'birdeye', endpointVersion: 'fictional_fixture_v1', chain: 'solana',
  mint: 'So11111111111111111111111111111111111111112',
  pair: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  sourceObservationId: 'fixture-event', observedAtMs: 1000, receivedAtMs: 1100,
  tokenDecimals: 9, priceUsdPerToken: '0.000000000000000123', responseSha256: hash(body),
};
const now = 1200, maxAge = 500;
const sql = readFileSync('db/migrations/029_mb00e_unverified_price_receipts.sql', 'utf8');
describeIf('MB-00E durable unverified capture receipts', () => {
  let admin: Pool, pool: Pool, url: string, db: string;
  let created = false;
  let store: UnverifiedPriceReceiptStore;
  beforeAll(async () => {
    const adminUrl = localFixtureUrl(process.env.ADMIN_DATABASE_URL ?? 'postgresql://user:pass@127.0.0.1:5432/postgres', 'postgres');
    const base = localFixtureUrl(process.env.TEST_DATABASE_URL ?? 'postgresql://user:pass@127.0.0.1:5432/meme_bot_test', 'meme_bot_test');
    if (!adminUrl.username || !base.username || !adminUrl.password || !base.password || !adminUrl.port || adminUrl.port !== base.port) {
      throw new Error('EXPLICIT_LOCAL_FIXTURE_DATABASE_REQUIRED');
    }
    admin = new Pool({ connectionString: adminUrl.toString(), connectionTimeoutMillis:3000 });
    db = 'mb00e_fixture_' + randomUUID().replace(/-/g, '');
    await admin.query('CREATE DATABASE ' + db);
    created = true;
    base.pathname = '/' + db;
    url = base.toString();
    pool = new Pool({ connectionString: url });
    await pool.query(sql);
    await pool.query(sql);
    store = new UnverifiedPriceReceiptStore(pool);
  });
  afterAll(async () => {
    await pool?.end();
    if (admin) {
      if (created) await admin.query('DROP DATABASE ' + db);
      await admin.end();
    }
  });
  it('concurrent identical attempts append exactly once and preserve decimal and body hash', async () => {
    const capture = id();
    const results = await Promise.all(Array.from({length:5}, () => store.append(capture, evidence, now, maxAge, body)));
    expect(results.filter(x => x.appended)).toHaveLength(1);
    expect(new Set(results.map(x => x.receiptDigest)).size).toBe(1);
    expect(results[0]!.receipt).toMatchObject({
      captureId: capture, assessmentAtAdmission: 'STRUCTURALLY_VALID_UNVERIFIED',
      exactUsdPrice: { numerator: '123', denominator: '1000000000000000000' },
      bodyDigestMatched: true, sourceVerified: false, eligibleForPaperEvaluation: false
    });
    const row = await pool.query('SELECT * FROM unverified_price_capture_receipts WHERE capture_id=$1', [capture]);
    expect(row.rows).toHaveLength(1);
    expect(JSON.stringify(row.rows)).not.toContain('fictional private body');
    expect(await store.read(capture)).toEqual({receipt: results[0]!.receipt, receiptDigest: results[0]!.receiptDigest});
  });
  it('conflicting same capture refuses and retains exactly one winner', async () => {
    const capture = id();
    const otherBody = Buffer.from('fictional alternative response');
    const results = await Promise.allSettled([
      store.append(capture, evidence, now, maxAge, body),
      store.append(capture, {...evidence, responseSha256:hash(otherBody)}, now, maxAge, otherBody),
    ]);
    expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find(x => x.status === 'rejected') as PromiseRejectedResult;
    expect(String(refused.reason)).toContain('IDENTITY_CONFLICT');
    const winner = results.find(x => x.status === 'fulfilled');
    if (!winner || winner.status !== 'fulfilled') throw new Error('NO_WINNER');
    expect(await store.read(capture)).toEqual({receipt:winner.value.receipt,receiptDigest:winner.value.receiptDigest});
  });
  it('separate capture IDs do not claim independent market samples', async () => {
    const first = await store.append(id(), evidence, now, maxAge, body);
    const second = await store.append(id(), evidence, now, maxAge, body);
    expect(first.receipt.evidenceDigest).toBe(second.receipt.evidenceDigest);
    expect(first.receiptDigest).not.toBe(second.receiptDigest);
    expect(second.receipt.eligibleForPaperEvaluation).toBe(false);
  });
  it('unknown and stale source clocks are immutable and recomputed after reconnect', async () => {
    const incomplete = await store.append(id(), {...evidence, observedAtMs:null}, now, maxAge, body);
    const stale = await store.append(id(), evidence, 2000, maxAge, body);
    const invalid = await store.append(id(), {...evidence, observedAtMs:1150}, now, maxAge, body);
    expect([incomplete.receipt.assessmentAtAdmission,stale.receipt.assessmentAtAdmission,invalid.receipt.assessmentAtAdmission]).toEqual(['INCOMPLETE','STALE','TIME_INVALID']);
    await pool.end();
    pool = new Pool({connectionString:url});
    store = new UnverifiedPriceReceiptStore(pool);
    for (const result of [incomplete,stale,invalid]) {
      expect(await store.read(result.receipt.captureId)).toEqual({receipt:result.receipt,receiptDigest:result.receiptDigest});
      expect(result.receipt.sourceVerified).toBe(false);
    }
  });
  it('rejects bad body/id without creating rows', async () => {
    const capture = id();
    await expect(store.append(capture,evidence,now,maxAge,Buffer.from('wrong'))).rejects.toThrow('BODY_DIGEST');
    expect(await store.read(capture)).toBeNull();
    expect(() => buildUnverifiedPriceReceipt('bad',evidence,now,maxAge,body)).toThrow('CAPTURE_ID');
    expect(() => buildUnverifiedPriceReceipt(id(),evidence,now,maxAge,Buffer.alloc(0))).toThrow('BODY_BOUND');
    expect(() => buildUnverifiedPriceReceipt(id(),evidence,now,maxAge,Buffer.alloc(128*1024+1))).toThrow('BODY_BOUND');
  });
  it('SQL refuses UPDATE, DELETE, TRUNCATE and forged verification', async () => {
    const r = await store.append(id(),evidence,now,maxAge,body);
    const capture = r.receipt.captureId;
    await expect(pool.query('UPDATE unverified_price_capture_receipts SET canonical=canonical WHERE capture_id=$1',[capture])).rejects.toThrow('IMMUTABLE');
    await expect(pool.query('DELETE FROM unverified_price_capture_receipts WHERE capture_id=$1',[capture])).rejects.toThrow('IMMUTABLE');
    await expect(pool.query('TRUNCATE unverified_price_capture_receipts')).rejects.toThrow('IMMUTABLE');
    const newId = id(), forged = JSON.stringify({...r.receipt,captureId:newId,sourceVerified:true});
    await expect(pool.query('INSERT INTO unverified_price_capture_receipts VALUES ($1,$2,$3,$4)',[newId,hash(forged),forged,r.receipt.evidenceDigest])).rejects.toThrow();
    expect(await store.read(capture)).not.toBeNull();
  });
  it.each([true,false])('does not retry an ambiguous write and discards connection if rollback fails (%s)', async (rollbackFails) => {
    const release = jest.fn();
    const query = jest.fn(async (statement: string) => {
      if (statement.startsWith('BEGIN')) return {};
      if (statement.startsWith('INSERT')) throw new Error('fixture ambiguous write');
      if (statement === 'ROLLBACK' && rollbackFails) throw new Error('fixture rollback failure');
      return {};
    });
    const fakePool = {connect: async () => ({query,release})} as unknown as Pool;
    const fake = new UnverifiedPriceReceiptStore(fakePool);
    await expect(fake.append(id(),evidence,now,maxAge,body)).rejects.toThrow('fixture ambiguous write');
    expect(query).toHaveBeenCalledTimes(3);
    expect(release).toHaveBeenCalledWith(rollbackFails);
  });
  it('fails closed on malformed canonical receipt even with a self-consistent digest', async () => {
    const capture = id();
    const r = buildUnverifiedPriceReceipt(capture,evidence,now,maxAge,body);
    const forged = JSON.stringify({...r,unexpected:'fixture'});
    await pool.query('INSERT INTO unverified_price_capture_receipts VALUES ($1,$2,$3,$4)',[capture,hash(forged),forged,r.evidenceDigest]);
    await expect(store.read(capture)).rejects.toThrow('CORRUPT_RECEIPT');
  });
});
