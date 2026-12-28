import {createHash} from 'crypto';
import bs58 from 'bs58';
import {assessPriceObservation,PriceObservationEvidenceV1} from '../../src/data/priceObservationEvidence';
const body=Buffer.from('fictional source payload; no real provider');
const sha=createHash('sha256').update(body).digest('hex');
const mint=bs58.encode(new Uint8Array(32).fill(7)),pair=bs58.encode(new Uint8Array(32).fill(8));
const row:PriceObservationEvidenceV1={schemaVersion:1,provider:'birdeye',endpointVersion:'fixture-price-v1',chain:'solana',mint,pair,sourceObservationId:'fixture-observation',observedAtMs:1000,receivedAtMs:1010,tokenDecimals:9,priceUsdPerToken:'0.0125',responseSha256:sha};
const run=(patch:Record<string,unknown>={},now=1100,maxAge=100,archive?:Uint8Array)=>assessPriceObservation({...row,...patch},now,maxAge,archive);
describe('versioned price observation evidence: validation is not provider verification',()=>{
  it('retains exact arithmetic and does not admit paper data even with matching archived bytes',()=>{
    expect(run({},1100,100,body)).toMatchObject({assessment:'STRUCTURALLY_VALID_UNVERIFIED',exactUsdPrice:{numerator:'1',denominator:'80'},archivedBodyDigestMatches:true,sourceVerified:false,eligibleForPaperEvaluation:false});
    expect(run().archivedBodyDigestMatches).toBeNull();
    expect(run({priceUsdPerToken:'100.000000001'}).exactUsdPrice).toEqual({numerator:'100000000001',denominator:'1000000000'});
  });
  it.each([{observedAtMs:null},{pair:null},{tokenDecimals:null},{priceUsdPerToken:null}])('does not invent missing evidence %j',patch=>{
    expect(run(patch)).toMatchObject({assessment:'INCOMPLETE',sourceVerified:false,eligibleForPaperEvaluation:false});
  });
  it.each([{observedAtMs:1011},{receivedAtMs:1101}])('refuses impossible chronology as evaluation data %j',patch=>expect(run(patch).assessment).toBe('TIME_INVALID'));
  it('uses source time, not fresh receipt time, for stale assessment',()=>{
    expect(run({receivedAtMs:1101},1102,100).assessment).toBe('STALE');
    expect(run({},1100,100).assessment).toBe('STRUCTURALLY_VALID_UNVERIFIED');
    expect(run({},1101,100).assessment).toBe('STALE');
  });
  it.each([0,1.2,'1e-5','-1','0','0.000','01','0.1234567890123456789','1234567890123456789012345678901234567'])('rejects nonpositive, invalid or oversize decimal %j',priceUsdPerToken=>expect(()=>run({priceUsdPerToken})).toThrow('PRICE_EVIDENCE_REFUSED:PRICE'));
  it.each([{mint:'invalid0'},{pair:mint},{pair:'11111111111111111111111111111111111111111111'},{schemaVersion:2},{provider:'unknown'},{endpointVersion:'https://secret'},{chain:'ethereum'},{responseSha256:'bad'},{receivedAtMs:NaN},{tokenDecimals:19},{extra:true}])('rejects invalid evidence %j',patch=>expect(()=>run(patch)).toThrow('PRICE_EVIDENCE_REFUSED:'));
  it('rejects missing fields, invalid body hashes or volume and age bounds',()=>{
    const missing={...row} as Partial<PriceObservationEvidenceV1>;delete missing.observedAtMs;
    expect(()=>assessPriceObservation(missing,1100,100)).toThrow('SHAPE');
    expect(()=>run({},1100,100,Buffer.from('different'))).toThrow('BODY_DIGEST');
    expect(()=>run({},1100,100,new Uint8Array(128*1024+1))).toThrow('BODY_BOUND');
    expect(()=>run({},1100,0)).toThrow('AGE_BOUND');
  });
  it('canonicalizes evidence field order and binds provenance changes',()=>{
    const reordered=Object.fromEntries(Object.entries(row).reverse());
    const baseline=run().evidenceDigest;expect(assessPriceObservation(reordered,1100,100).evidenceDigest).toBe(baseline);
    for(const patch of [{provider:'dexscreener'},{pair:bs58.encode(new Uint8Array(32).fill(9))},{observedAtMs:1001},{responseSha256:'0'.repeat(64)}])expect(run(patch).evidenceDigest).not.toBe(baseline);
  });
});
