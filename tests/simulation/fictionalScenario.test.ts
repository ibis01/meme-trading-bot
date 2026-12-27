import { FictionalScenarioManifest, prepareFictionalManifest, runFictionalScenario } from '../../src/simulation/fictionalScenario';
import { FictionalScenarioMemoryStore } from '../../src/simulation/fictionalScenarioMemory';
import { FictionalPaperStep } from '../../src/simulation/fictionalPaperStep';

const account={id:'fixture-account',initialCash:'10000',maxPositionCost:'3000',maxPositions:2};
const buy:FictionalPaperStep={id:'fixture-buy',symbol:'fixture-symbol',direction:'acquire',units:'10',atTick:1,maxQuoteAgeTicks:1,feeBps:25,slippageBps:50,
  quote:{source:'synthetic-fixture',fixtureId:'fixture-quote-a',symbol:'fixture-symbol',observedTick:1,cashNumerator:'100',unitsDenominator:'1'}};
const sell:FictionalPaperStep={...buy,id:'fixture-sell',direction:'dispose',atTick:2,quote:{...buy.quote!,fixtureId:'fixture-quote-b',observedTick:2,cashNumerator:'120'}};
const manifest:FictionalScenarioManifest={schemaVersion:1,source:'synthetic-fixture',id:'fixture-scenario',account,steps:[buy,sell]};

describe('fictional canonical manifest and bounded runner',()=>{
  it('halts at explicit budget, resumes same manifest with synthetic clock and deterministic receipt parity',async()=>{
    const store=new FictionalScenarioMemoryStore(account),fresh=new FictionalScenarioMemoryStore(account);
    const pause=await runFictionalScenario(store,manifest,1);
    expect(pause).toMatchObject({status:'PAUSED_BOUND',attemptedSteps:1,completedSteps:1,pendingStepId:null,nextTick:2});
    const resumed=await runFictionalScenario(store,JSON.parse(JSON.stringify(manifest)),1);
    expect(resumed).toMatchObject({status:'COMPLETE',attemptedSteps:1,completedSteps:2,nextTick:null});
    expect(resumed.manifestDigest).toBe(pause.manifestDigest);
    await runFictionalScenario(fresh,manifest,2);
    expect(await fresh.read()).toEqual(await store.read());
    expect((await store.read()).snapshot).toMatchObject({cash:'10183',reservedCash:'0',realizedResult:'183',cumulativeFees:'6'});
    expect(await runFictionalScenario(store,manifest,2)).toMatchObject({status:'COMPLETE',attemptedSteps:0,completedSteps:2});
  });
  it('refuses revised manifest before any new mutation, including later step drift',async()=>{
    const store=new FictionalScenarioMemoryStore(account);
    await runFictionalScenario(store,manifest,1);
    const before=await store.read();
    const changed={...manifest,steps:[buy,{...sell,feeBps:26}]};
    expect((await runFictionalScenario(store,changed,2))).toMatchObject({status:'BLOCKED',reason:'MANIFEST_CONFLICT',attemptedSteps:0});
    expect(await store.read()).toEqual(before);
  });
  it('validates all steps and clock before binding; refuses duplicate IDs and bounds',async()=>{
    const store=new FictionalScenarioMemoryStore(account),spy=jest.spyOn(store,'bindManifest');
    for(const bad of [
      {...manifest,steps:[buy,{...sell,quote:null}]},
      {...manifest,steps:[buy,{...sell,id:buy.id}]},
      {...manifest,steps:[sell,buy]},
      {...manifest,steps:[buy,{...sell,atTick:1,quote:{...sell.quote!,observedTick:1}}]},
      {...manifest,steps:Array(33).fill(buy)},
    ]) await expect(runFictionalScenario(store,bad,1)).rejects.toThrow();
    await expect(runFictionalScenario(store,manifest,9)).rejects.toThrow('CALL_STEP_BOUND');
    expect(spy).not.toHaveBeenCalled();
    expect((await store.read()).receipts).toHaveLength(0);
  });
  it('stops unknown after settlement failure and explicitly resumes pending step only',async()=>{
    const store=new FictionalScenarioMemoryStore(account);
    let failed=false;
    const wrapper={bindManifest:store.bindManifest.bind(store),read:store.read.bind(store),
      append:async(command:Parameters<typeof store.append>[0])=>{
        if(command.kind==='settle'&&!failed){failed=true;throw new Error('FICTIONAL_FIXTURE_FAILURE');}
        return store.append(command);
      }};
    const stopped=await runFictionalScenario(wrapper,manifest,2);
    expect(stopped).toMatchObject({status:'UNKNOWN',attemptedSteps:1,completedSteps:0,pendingStepId:buy.id,nextTick:1});
    expect((await store.read()).snapshot.reservedCash).toBe('1008');
    expect((await runFictionalScenario(store,manifest,2))).toMatchObject({status:'COMPLETE',completedSteps:2});
    expect((await store.read()).receipts).toHaveLength(4);
  });
  it('ambiguous success after commit does not falsely complete or repeat a receipt; next call reads exact prefix',async()=>{
    const store=new FictionalScenarioMemoryStore(account);
    let failed=false;
    const wrapper={bindManifest:store.bindManifest.bind(store),read:store.read.bind(store),append:async(command:Parameters<typeof store.append>[0])=>{
      const answer=await store.append(command);
      if(command.kind==='settle'&&!failed){failed=true;throw new Error('lost fictional response');}
      return answer;
    }};
    expect(await runFictionalScenario(wrapper,manifest,2)).toMatchObject({status:'UNKNOWN',attemptedSteps:1,completedSteps:1,pendingStepId:null,nextTick:2});
    expect(await runFictionalScenario(store,manifest,2)).toMatchObject({status:'COMPLETE',attemptedSteps:1,completedSteps:2});
    expect((await store.read()).receipts).toHaveLength(4);
  });
  it('read outage or mismatching receipt prefix is UNKNOWN and does not append',async()=>{
    const store=new FictionalScenarioMemoryStore(account);
    const append=jest.fn(store.append.bind(store));
    const outage={bindManifest:store.bindManifest.bind(store),read:async()=>{throw new Error('offline fixture');},append};
    expect(await runFictionalScenario(outage,manifest,1)).toMatchObject({status:'UNKNOWN',completedSteps:null,attemptedSteps:0});
    expect(append).not.toHaveBeenCalled();
    await store.append({id:'fixture-unrelated',kind:'reserve-cash',reservation:'fixture-unrelated-res',symbol:'fixture-symbol',cash:'1'});
    const before=await store.read();
    expect(await runFictionalScenario(store,manifest,1)).toMatchObject({status:'UNKNOWN',reason:'RECEIPT_STATE_UNKNOWN',attemptedSteps:0});
    expect(await store.read()).toEqual(before);
  });
  it('cap refusal stops the scenario rather than skipping to another step',async()=>{
    const limited={...account,initialCash:'5'},store=new FictionalScenarioMemoryStore(limited);
    const bad={...manifest,account:limited};
    expect(await runFictionalScenario(store,bad,2)).toMatchObject({status:'BLOCKED',reason:'LEDGER_CAP_REFUSED',completedSteps:0,attemptedSteps:1});
    expect((await store.read()).receipts).toHaveLength(0);
  });
  it('refuses forged binding and receipt snapshots even when command IDs match',async()=>{
    const store=new FictionalScenarioMemoryStore(account);
    const prepared=prepareFictionalManifest(manifest);
    await expect(store.bindManifest({...prepared,digest:'0'.repeat(64)})).rejects.toThrow('MANIFEST_CONFLICT');
    await runFictionalScenario(store,manifest,1);
    const before=await store.read(),append=jest.fn(store.append.bind(store));
    const corrupted={bindManifest:store.bindManifest.bind(store),read:async()=>({...before,snapshot:{...before.snapshot,cash:'0'}}),append};
    expect(await runFictionalScenario(corrupted,manifest,1)).toMatchObject({status:'UNKNOWN',reason:'RECEIPT_STATE_UNKNOWN',attemptedSteps:0});
    expect(append).not.toHaveBeenCalled();
    expect(await store.read()).toEqual(before);
  });
  it('canonical digest binds all quote assumptions and exact account settings',()=>{
    const prepared=prepareFictionalManifest(manifest);
    expect(prepareFictionalManifest(JSON.parse(JSON.stringify(manifest))).digest).toBe(prepared.digest);
    expect(prepareFictionalManifest({...manifest,account:{...account,maxPositions:3}}).digest).not.toBe(prepared.digest);
  });
});
