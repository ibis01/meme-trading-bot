import {FictionalProvenanceManifest,prepareFictionalProvenanceManifest,runFictionalProvenance} from '../../src/simulation/fictionalProvenanceManifest';
import {FictionalProvenanceMemoryStore} from '../../src/simulation/fictionalProvenanceMemory';

const account={id:'fixture-control-a',initialCash:'10000',maxPositionCost:'3000',maxPositions:2};
const identity={source:'synthetic-fixture',chain:'fixture-chain',mint:'fixture-mint',pair:'fixture-pair',symbol:'fixture-symbol'} as const;
const manifest:FictionalProvenanceManifest={schemaVersion:2,source:'synthetic-fixture',id:'fixture-control',account,quotaLimit:1,steps:[{
  identity,status:'ok',nowMs:1000,maxAgeMs:10,step:{id:'fixture-buy',direction:'acquire',units:'10',feeBps:25,slippageBps:50},
  quote:{...identity,id:'fixture-observation',observedAtMs:1000,solObservedAtMs:1000,receivedAtMs:1000,tokenDecimals:9,priceUsdPerToken:'100',priceUsdPerSol:'1'}
}]};
const prepared=prepareFictionalProvenanceManifest(manifest);
const plan=prepared.evidence[0]!.plan;
describe('durable fictional control contract (memory)',()=>{
  it('first bind is not started, never starts implicitly, requires exact one-time activation',async()=>{
    const store=new FictionalProvenanceMemoryStore(account);
    await store.bindManifest(prepared);
    expect(await store.control()).toEqual({manifestDigest:prepared.digest,state:'NOT_STARTED'});
    expect(await runFictionalProvenance(store,manifest,1)).toMatchObject({status:'BLOCKED',reason:'NOT_STARTED',attemptedSteps:0,completedSteps:0});
    await expect(store.append(plan.reservation)).rejects.toThrow('NOT_STARTED');
    await expect(store.start('0'.repeat(64))).rejects.toThrow('CONTROL_DIGEST');
    expect(await store.start(prepared.digest)).toEqual({manifestDigest:prepared.digest,state:'ACTIVE'});
    await expect(store.start(prepared.digest)).rejects.toThrow('CONTROL_ALREADY_STARTED');
    expect(await runFictionalProvenance(store,manifest,1)).toMatchObject({status:'COMPLETE',completedSteps:1});
  });
  it('stop is terminal even before start; rebind does not reactivate and history remains readable',async()=>{
    const store=new FictionalProvenanceMemoryStore(account);await store.bindManifest(prepared);
    const stopped=await store.stop(prepared.digest);
    expect(stopped).toEqual({manifestDigest:prepared.digest,state:'STOPPED'});
    await store.bindManifest(prepared);
    expect(await store.stop(prepared.digest)).toEqual(stopped);
    await expect(store.start(prepared.digest)).rejects.toThrow('CONTROL_STOPPED');
    await expect(store.append(plan.reservation)).rejects.toThrow('CONTROL_STOPPED');
    expect(await runFictionalProvenance(store,manifest,1)).toMatchObject({status:'BLOCKED',reason:'STOPPED',attemptedSteps:0,completedSteps:0});
    expect((await store.read()).receipts).toHaveLength(0);
  });
  it('a stop after reservation preserves the pending receipt and refuses even exact duplicates',async()=>{
    const store=new FictionalProvenanceMemoryStore(account);await store.bindManifest(prepared);await store.start(prepared.digest);
    await store.append(plan.reservation);const before=await store.read();
    await store.stop(prepared.digest);
    await expect(store.append(plan.reservation)).rejects.toThrow('CONTROL_STOPPED');
    await expect(store.append(plan.settlement)).rejects.toThrow('CONTROL_STOPPED');
    expect(await runFictionalProvenance(store,manifest,1)).toMatchObject({status:'BLOCKED',reason:'STOPPED',completedSteps:0,pendingStepId:'fixture-buy'});
    expect(await store.read()).toEqual(before);
  });
  it('missing, wrong or unavailable control is not interpreted as active',async()=>{
    const s=new FictionalProvenanceMemoryStore(account);
    for(const value of [null,{manifestDigest:prepared.digest,state:'unknown'},{manifestDigest:'0'.repeat(64),state:'ACTIVE'}]){
      const wrapper={bindManifest:s.bindManifest.bind(s),read:s.read.bind(s),control:async()=>value,
        append:jest.fn(s.append.bind(s))};
      expect(await runFictionalProvenance(wrapper,manifest,1)).toMatchObject({status:'UNKNOWN',attemptedSteps:0});
      expect(wrapper.append).not.toHaveBeenCalled();
    }
    const wrapper={bindManifest:s.bindManifest.bind(s),read:s.read.bind(s),control:async()=>{throw new Error('unavailable')},append:jest.fn(s.append.bind(s))};
    expect(await runFictionalProvenance(wrapper,manifest,1)).toMatchObject({status:'UNKNOWN',attemptedSteps:0});
    expect(wrapper.append).not.toHaveBeenCalled();
  });
  it('stop interleaved inside a bounded invocation refuses settlement without reversing history',async()=>{
    const s=new FictionalProvenanceMemoryStore(account);await s.bindManifest(prepared);await s.start(prepared.digest);
    const wrapper={bindManifest:s.bindManifest.bind(s),read:s.read.bind(s),control:s.control.bind(s),
      append:async(cmd:Parameters<typeof s.append>[0])=>{const x=await s.append(cmd);if(cmd.kind==='reserve-cash')await s.stop(prepared.digest);return x;}};
    expect(await runFictionalProvenance(wrapper,manifest,1)).toMatchObject({status:'BLOCKED',reason:'STOPPED',attemptedSteps:1,completedSteps:0,pendingStepId:'fixture-buy'});
    expect((await s.read()).receipts).toHaveLength(1);
  });
});
