import { planFictionalPriceEvidence, FictionalPriceEvidenceRequest } from '../../src/simulation/fictionalQuoteProvenance';
import { FictionalMemoryStore } from '../../src/simulation/fictionalMemoryStore';
import { runFictionalPaperStep } from '../../src/simulation/fictionalPaperStep';

const identity = { source:'synthetic-fixture', chain:'fixture-chain', mint:'fixture-mint', pair:'fixture-pair', symbol:'fixture-token' } as const;
const base: FictionalPriceEvidenceRequest = {
  identity, status:'ok', nowMs:10_000, maxAgeMs:1000,
  quota:{used:0,limit:2}, previous:[],
  step:{id:'fixture-step-buy',direction:'acquire',units:'5000000',feeBps:25,slippageBps:50},
  quote:{...identity,id:'fixture-observation', observedAtMs:9000,solObservedAtMs:9000,receivedAtMs:9500,
    tokenDecimals:6,priceUsdPerToken:'0.125',priceUsdPerSol:'125'},
};

function changeQuote(change:Record<string,unknown>):FictionalPriceEvidenceRequest {
  return {...base,quote:{...base.quote!,...change} as FictionalPriceEvidenceRequest['quote']};
}

describe('MB-00D isolated fictional quote provenance',()=>{
  it('converts the two exact USD quotes into fictional base-cash per token unit and applies conservative costs',()=>{
    const result=planFictionalPriceEvidence(base);
    expect(result.plan.input.quote).toMatchObject({cashNumerator:'1',unitsDenominator:'1',observedTick:9000});
    expect(result.plan).toMatchObject({unadjustedGross:'5000000',adjustedGross:'5025000',fee:'12563',
      reservation:{cash:'5037563'},settlement:{cash:'5025000',fee:'12563',units:'5000000'}});
    expect(result.quotaAfter).toEqual({used:1,limit:2});
    expect(result.observation.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(result.receiptDigest).toMatch(/^[a-f0-9]{64}$/);
  });
  it('rounds fractional amounts conservatively through the existing planner',()=>{
    const x=changeQuote({tokenDecimals:9,priceUsdPerToken:'1',priceUsdPerSol:'3'});
    const common={...x,step:{...x.step,units:'7',feeBps:0,slippageBps:0}};
    expect(planFictionalPriceEvidence(common).plan).toMatchObject({unadjustedGross:'3',fee:'0'});
    expect(planFictionalPriceEvidence({...common,step:{...common.step,direction:'dispose'}}).plan).toMatchObject({unadjustedGross:'2',fee:'0'});
  });
  it('replays exact price evidence through the existing fictional ledger without network calls',async()=>{
    const fetch=jest.spyOn(globalThis,'fetch').mockRejectedValue(new Error('network forbidden'));
    try{
      const before=JSON.stringify(base),a=planFictionalPriceEvidence(base),b=planFictionalPriceEvidence(JSON.parse(before));
      expect(a).toEqual(b);
      const store=new FictionalMemoryStore({id:'fixture-account',initialCash:'10000000',maxPositionCost:'9000000',maxPositions:2});
      await runFictionalPaperStep(store,a.plan.input);
      const state=await store.read();
      await runFictionalPaperStep(store,b.plan.input);
      expect(await store.read()).toEqual(state);
      expect(state.receipts).toHaveLength(2);
      expect(JSON.stringify(base)).toBe(before);
      expect(fetch).not.toHaveBeenCalled();
    } finally {fetch.mockRestore();}
  });
  it('binds received time and price provenance even where the numerical ratio is identical',()=>{
    const a=planFictionalPriceEvidence(base),b=planFictionalPriceEvidence(changeQuote({priceUsdPerToken:'0.25',priceUsdPerSol:'250'}));
    const c=planFictionalPriceEvidence(changeQuote({receivedAtMs:9600}));
    expect(a.plan.input.quote!.cashNumerator).toBe(b.plan.input.quote!.cashNumerator);
    expect(a.plan.stepDigest).not.toBe(b.plan.stepDigest);
    expect(a.plan.stepDigest).not.toBe(c.plan.stepDigest);
  });
  it.each([
    ['missing observation time',{observedAtMs:undefined}],
    ['missing received time',{receivedAtMs:undefined}],
    ['missing SOL time',{solObservedAtMs:undefined}],
    ['future market observation',{observedAtMs:10001,solObservedAtMs:10001,receivedAtMs:10001}],
    ['receipt before observation',{receivedAtMs:8999}],
    ['future receipt',{receivedAtMs:10001}],
    ['stale despite recent receipt',{observedAtMs:8999,solObservedAtMs:8999,receivedAtMs:10000}],
    ['inconsistent conversion time',{solObservedAtMs:9001}],
    ['fractional observation time',{observedAtMs:9000.5,solObservedAtMs:9000.5}],
    ['wrong chain',{chain:'fixture-other'}],
    ['wrong mint',{mint:'fixture-other'}],
    ['wrong pair',{pair:'fixture-other'}],
    ['wrong symbol',{symbol:'fixture-other'}],
    ['real source',{source:'external'}],
    ['nonfixture id',{id:'real-observation'}],
    ['zero USD price',{priceUsdPerToken:'0'}],
    ['negative USD price',{priceUsdPerToken:'-1'}],
    ['scientific notation',{priceUsdPerToken:'1e-6'}],
    ['numeric USD price',{priceUsdPerToken:0.125}],
    ['noncanonical price',{priceUsdPerToken:'01.2'}],
    ['unbounded decimal',{priceUsdPerToken:'9'.repeat(37)}],
    ['unbounded fraction',{priceUsdPerToken:'0.'+'1'.repeat(19)}],
    ['zero SOL conversion',{priceUsdPerSol:'0'}],
    ['invalid token decimal count',{tokenDecimals:19}],
    ['unknown provider private metadata',{apiKey:'fixture-unknown'}],
  ] as [string,Record<string,unknown>][])('fails closed for %s',(_label,patch)=>{
    const input=changeQuote(patch),before=JSON.stringify(input);
    expect(()=>planFictionalPriceEvidence(input)).toThrow('FICTIONAL_PROVENANCE_REFUSED:');
    expect(JSON.stringify(input)).toBe(before);
  });
  it.each([
    [{quote:null},'QUOTE_REQUIRED'],
    [{status:'refresh-failed'},'REFRESH_FAILED'],
    [{status:'rate-limited'},'RATE_LIMITED'],
    [{quota:{used:2,limit:2}},'QUOTA_EXHAUSTED'],
    [{quota:{used:-1,limit:2}},'INVALID_QUOTA'],
    [{quota:{used:0,limit:0}},'INVALID_QUOTA'],
    [{step:{...base.step,feeBps:undefined}},'INVALID_COST_ASSUMPTION'],
    [{step:{...base.step,slippageBps:-1}},'INVALID_COST_ASSUMPTION'],
    [{nowMs:undefined},'INVALID_FIXTURE_TIME'],
    [{maxAgeMs:0},'INVALID_MAX_AGE'],
  ] as [Record<string,unknown>,string][])('refuses quota, refresh, clock or fee errors without mutation', (patch,reason)=>{
    const input={...base,...patch},before=JSON.stringify(input);
    expect(()=>planFictionalPriceEvidence(input)).toThrow('FICTIONAL_PROVENANCE_REFUSED:'+reason);
    expect(JSON.stringify(input)).toBe(before);
  });
  it('rejects exact duplicate and conflicting observation IDs rather than retrying',()=>{
    const prior=planFictionalPriceEvidence(base).observation;
    expect(()=>planFictionalPriceEvidence({...base,previous:[prior]})).toThrow('FICTIONAL_PROVENANCE_REFUSED:DUPLICATE_OBSERVATION');
    expect(()=>planFictionalPriceEvidence({...changeQuote({priceUsdPerToken:'0.25'}),previous:[prior]})).toThrow('FICTIONAL_PROVENANCE_REFUSED:CONFLICTING_OBSERVATION');
    expect(()=>planFictionalPriceEvidence({...base,previous:[{...prior,digest:'bad'}]})).toThrow('FICTIONAL_PROVENANCE_REFUSED:INVALID_HISTORY');
  });
});
