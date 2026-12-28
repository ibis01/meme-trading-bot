/** Pure versioned observation evidence, not a provider adapter or execution authority. */
import {createHash} from 'crypto';
import bs58 from 'bs58';
export interface PriceObservationEvidenceV1 {
  schemaVersion:1;provider:'birdeye'|'dexscreener';endpointVersion:string;chain:'solana';mint:string;pair:string|null;
  sourceObservationId:string|null;observedAtMs:number|null;receivedAtMs:number;tokenDecimals:number|null;
  priceUsdPerToken:string|null;responseSha256:string;
}
export type ObservationAssessment='INCOMPLETE'|'TIME_INVALID'|'STALE'|'STRUCTURALLY_VALID_UNVERIFIED';
const FIELDS=['schemaVersion','provider','endpointVersion','chain','mint','pair','sourceObservationId','observedAtMs','receivedAtMs','tokenDecimals','priceUsdPerToken','responseSha256'];
const DIGEST=/^[a-f0-9]{64}$/;const MAX_BODY=128*1024;
function fail(reason:string):never{throw new Error('PRICE_EVIDENCE_REFUSED:'+reason);}
function object(raw:unknown):Record<string,unknown>{
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||(Object.getPrototypeOf(raw)!==Object.prototype&&Object.getPrototypeOf(raw)!==null)||Object.keys(raw).length!==FIELDS.length||!FIELDS.every(k=>Object.prototype.hasOwnProperty.call(raw,k)))fail('SHAPE');return raw as Record<string,unknown>;
}
function addr(v:unknown):string{if(typeof v!=='string'||v.length<32||v.length>44||!/^[1-9A-HJ-NP-Za-km-z]+$/.test(v))fail('ADDRESS');try{const bytes=bs58.decode(v);if(bytes.length!==32||bs58.encode(bytes)!==v)fail('ADDRESS');}catch{fail('ADDRESS');}return v;}
function ms(v:unknown):number{if(typeof v!=='number'||!Number.isSafeInteger(v)||v<0)fail('TIME');return v;}
function nullableMs(v:unknown){return v===null?null:ms(v);}
function gcd(a:bigint,b:bigint):bigint{while(b!==0n){const x=a%b;a=b;b=x;}return a;}
function price(v:unknown):{text:string;numerator:string;denominator:string}|null{
  if(v===null)return null;
  if(typeof v!=='string'||v.length>37||!/^(0|[1-9][0-9]{0,35})(\.[0-9]{1,18})?$/.test(v))fail('PRICE');
  const [whole,fraction='']=v.split('.');if(whole!.length+fraction.length>36)fail('PRICE');
  const n=BigInt(whole!+fraction),d=10n**BigInt(fraction.length);if(n<=0n)fail('PRICE');const f=gcd(n,d);return {text:v,numerator:(n/f).toString(),denominator:(d/f).toString()};
}
/** A matching supplied body hash does not establish provider authenticity,
 * actual response-to-DTO field mapping, entitlement, or price verification.
 * Receipt time cannot substitute for unknown observation time. */
export function assessPriceObservation(raw:unknown,evaluatedAtMs:number,maxAgeMs:number,archivedBody?:Uint8Array){
  const v=object(raw),now=ms(evaluatedAtMs);
  if(!Number.isSafeInteger(maxAgeMs)||maxAgeMs<1||maxAgeMs>86400000)fail('AGE_BOUND');
  if(v.schemaVersion!==1||v.chain!=='solana'||(v.provider!=='birdeye'&&v.provider!=='dexscreener')||typeof v.endpointVersion!=='string'||!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(v.endpointVersion))fail('SOURCE');
  const mint=addr(v.mint),pair=v.pair===null?null:addr(v.pair);
  if(pair===mint)fail('PAIR');
  if(v.sourceObservationId!==null&&(typeof v.sourceObservationId!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(v.sourceObservationId)))fail('OBSERVATION_ID');
  const observedAtMs=nullableMs(v.observedAtMs),receivedAtMs=ms(v.receivedAtMs);
  if(v.tokenDecimals!==null&&(typeof v.tokenDecimals!=='number'||!Number.isSafeInteger(v.tokenDecimals)||v.tokenDecimals<0||v.tokenDecimals>18))fail('TOKEN_DECIMALS');
  const exact=price(v.priceUsdPerToken);
  if(typeof v.responseSha256!=='string'||!DIGEST.test(v.responseSha256))fail('RESPONSE_DIGEST');
  let archivedBodyDigestMatches:boolean|null=null;
  if(archivedBody!==undefined){if(!(archivedBody instanceof Uint8Array)||archivedBody.byteLength<1||archivedBody.byteLength>MAX_BODY)fail('BODY_BOUND');if(createHash('sha256').update(archivedBody).digest('hex')!==v.responseSha256)fail('BODY_DIGEST');archivedBodyDigestMatches=true;}
  const evidence:PriceObservationEvidenceV1={schemaVersion:1,provider:v.provider,endpointVersion:v.endpointVersion,chain:'solana',mint,pair,sourceObservationId:v.sourceObservationId as string|null,observedAtMs,receivedAtMs,tokenDecimals:v.tokenDecimals as number|null,priceUsdPerToken:exact?.text??null,responseSha256:v.responseSha256};
  let assessment:ObservationAssessment='STRUCTURALLY_VALID_UNVERIFIED';
  if(receivedAtMs>now||(observedAtMs!==null&&observedAtMs>receivedAtMs))assessment='TIME_INVALID';
  else if(observedAtMs===null||pair===null||v.tokenDecimals===null||exact===null)assessment='INCOMPLETE';
  else if(now-observedAtMs>maxAgeMs)assessment='STALE';
  return {evidence,assessment,evaluatedAtMs:now,maxAgeMs,exactUsdPrice:exact?{numerator:exact.numerator,denominator:exact.denominator}:null,archivedBodyDigestMatches,sourceVerified:false as const,eligibleForPaperEvaluation:false as const,evidenceDigest:createHash('sha256').update(JSON.stringify(evidence)).digest('hex')};
}
