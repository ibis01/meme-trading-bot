import {prepareFictionalProvenanceManifest, runFictionalProvenance, verifyStoredProvenance,
  FictionalProvenanceManifest} from '../../src/simulation/fictionalProvenanceManifest';
import {FictionalProvenanceMemoryStore} from '../../src/simulation/fictionalProvenanceMemory';
import {FictionalCommand} from '../../src/simulation/fictionalLedger';

export const spec={id:'fixture-account',initialCash:'10000',maxPositionCost:'3000',maxPositions:2};
const identity={source:'synthetic-fixture',chain:'fixture-chain',mint:'fixture-mint',pair:'fixture-pair',symbol:'fixture-symbol'} as const;
const buy={identity,status:'ok' as const,nowMs:1000,maxAgeMs:10,
  step:{id:'fixture-buy',direction:'acquire' as const,units:'10',feeBps:25,slippageBps:50},
  quote:{...identity,id:'fixture-observation-buy',observedAtMs:1000,solObservedAtMs:1000,receivedAtMs:1000,
    tokenDecimals:9,priceUsdPerToken:'100',priceUsdPerSol:'1'}};
const sell={...buy,nowMs:2000,step:{...buy.step,id:'fixture-sell',direction:'dispose' as const},
  quote:{...buy.quote,id:'fixture-observation-sell',observedAtMs:2000,solObservedAtMs:2000,receivedAtMs:2000,priceUsdPerToken:'120'}};
export const manifest:FictionalProvenanceManifest={schemaVersion:2,source:'synthetic-fixture',id:'fixture-provenance',account:spec,quotaLimit:2,steps:[buy,sell]};

describe('immutable fictional provenance manifest v2',()=>{
  it('derives the whole exact evidence and serial quota once, canonicalizes and replays',async()=>{
    const prepared=prepareFictionalProvenanceManifest(manifest);
    expect(prepared.quotaAfter).toEqual({used:2,limit:2});
    expect(prepared.evidence.map(r=>r.quotaAfter.used)).toEqual([1,2]);
    expect(prepared.evidence.map(r=>r.observation.id)).toEqual(['fixture-observation-buy','fixture-observation-sell']);
    expect(verifyStoredProvenance(prepared.canonical,prepared.digest)).toEqual(prepared);
    const reordered=JSON.parse(JSON.stringify(manifest));
    reordered.steps[0].quote={...reordered.steps[0].quote,priceUsdPerToken:'100'};
    expect(prepareFictionalProvenanceManifest(reordered)).toEqual(prepared);
    const store=new FictionalProvenanceMemoryStore(spec);
    await store.bindManifest(prepared);await store.start(prepared.digest);
    expect(await runFictionalProvenance(store,manifest,1)).toMatchObject({status:'PAUSED_BOUND',completedSteps:1,quotaAfter:{used:2,limit:2}});
    expect(await runFictionalProvenance(store,manifest,1)).toMatchObject({status:'COMPLETE',completedSteps:2,quotaAfter:{used:2,limit:2}});
    const before=await store.read();
    expect(before.snapshot).toMatchObject({cash:'10183',realizedResult:'183',cumulativeFees:'6'});
    expect((await runFictionalProvenance(store,manifest,2)).attemptedSteps).toBe(0);
    expect(await store.read()).toEqual(before);
  });
  it.each([
    ['late stale',{steps:[buy,{...sell,quote:{...sell.quote,observedAtMs:1990-1,solObservedAtMs:1990-1}}]}],
    ['duplicate observation',{steps:[buy,{...sell,quote:{...sell.quote,id:buy.quote.id}}]}],
    ['duplicate step',{steps:[buy,{...sell,step:{...sell.step,id:buy.step.id}}]}],
    ['quota exhausted',{quotaLimit:1}],
    ['rate limited',{steps:[buy,{...sell,status:'rate-limited'}]}],
    ['refresh failed',{steps:[buy,{...sell,status:'refresh-failed'}]}],
    ['caller quota',{used:0}],
    ['caller history',{steps:[{...buy,previous:[]},sell]}],
    ['nonincreasing evaluation',{steps:[buy,{...sell,nowMs:1000,quote:{...sell.quote,observedAtMs:1000,solObservedAtMs:1000,receivedAtMs:1000}}]}],
    ['same symbol alias',{steps:[buy,{...sell,identity:{...identity,pair:'fixture-other'},quote:{...sell.quote,pair:'fixture-other'}}]}],
    ['same mint alias',{steps:[buy,{...sell,identity:{...identity,symbol:'fixture-other'},quote:{...sell.quote,symbol:'fixture-other'}}]}],
  ] as [string,Record<string,unknown>][])('rejects %s before binding or append',async(_label,change)=>{
    const store=new FictionalProvenanceMemoryStore(spec);
    const spy=jest.spyOn(store,'bindManifest');const append=jest.spyOn(store,'append');
    await expect(runFictionalProvenance(store,{...manifest,...change},2)).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();expect(append).not.toHaveBeenCalled();
  });
  it('rejects stored evidence tampering and conflicting manifest even for same ratio',async()=>{
    const prepared=prepareFictionalProvenanceManifest(manifest);
    const forged=JSON.parse(prepared.canonical);forged.evidence[0].quotaAfter.used=0;
    expect(()=>verifyStoredProvenance(JSON.stringify(forged),prepared.digest)).toThrow();
    const store=new FictionalProvenanceMemoryStore(spec);
    await store.bindManifest(prepared);
    const changed={...manifest,steps:[{...buy,quote:{...buy.quote,priceUsdPerToken:'200',priceUsdPerSol:'2'}},sell]};
    expect(await runFictionalProvenance(store,changed,2)).toMatchObject({status:'BLOCKED',attemptedSteps:0});
    expect((await store.read()).receipts).toHaveLength(0);
  });
  it('unbound, out-of-order, changed-id, extra commands refuse; exact duplicates converge',async()=>{
    const store=new FictionalProvenanceMemoryStore(spec),prepared=prepareFictionalProvenanceManifest(manifest);
    const [first,second]=prepared.evidence[0] ? [prepared.evidence[0].plan.reservation,prepared.evidence[0].plan.settlement] : [];
    await expect(store.append(first!)).rejects.toThrow('MANIFEST_REQUIRED');
    await store.bindManifest(prepared);await store.start(prepared.digest);
    await expect(store.append(second!)).rejects.toThrow('COMMAND_PREFIX');
    await expect(store.append({...first!,cash:'1'} as FictionalCommand)).rejects.toThrow('COMMAND_PREFIX');
    const results=await Promise.all([store.append(first!),store.append(first!)]);
    expect(results[0]!.receipt).toEqual(results[1]!.receipt);
    expect(results.filter(r=>r.appended)).toHaveLength(1);
    await expect(store.append({...first!,unexpected:true} as unknown as FictionalCommand)).rejects.toThrow('COMMAND_PREFIX');
    expect(await runFictionalProvenance(store,manifest,2)).toMatchObject({status:'COMPLETE',completedSteps:2});
    await expect(store.append({id:'fixture-extra',kind:'cancel',reservation:'fixture-extra-res'})).rejects.toThrow('COMMAND_PREFIX');
    expect((await store.read()).receipts).toHaveLength(4);
  });
});
