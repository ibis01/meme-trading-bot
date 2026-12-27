import { FictionalMemoryStore } from '../../src/simulation/fictionalMemoryStore';
import { FictionalAccount, FictionalCommand } from '../../src/simulation/fictionalLedger';
import { FictionalPaperStep, planFictionalPaperStep, runFictionalPaperStep } from '../../src/simulation/fictionalPaperStep';

const account:FictionalAccount={id:'fixture-account',initialCash:'10000',maxPositionCost:'3000',maxPositions:2};
const acquire:FictionalPaperStep={
  id:'fixture-step-acquire',symbol:'fixture-symbol',direction:'acquire',units:'10',atTick:4,maxQuoteAgeTicks:2,
  feeBps:25,slippageBps:50,quote:{source:'synthetic-fixture',fixtureId:'fixture-quote-1',symbol:'fixture-symbol',observedTick:3,cashNumerator:'100',unitsDenominator:'1'},
};
const dispose:FictionalPaperStep={
  ...acquire,id:'fixture-step-dispose',direction:'dispose',atTick:5,
  quote:{...acquire.quote!,fixtureId:'fixture-quote-2',cashNumerator:'120',observedTick:5},
};

describe('isolated fictional paper step',()=>{
  it('applies exact conservative slippage and fee rounding, preserving synthetic quote',()=>{
    const buy=planFictionalPaperStep(acquire),sell=planFictionalPaperStep(dispose);
    expect(buy).toMatchObject({unadjustedGross:'1000',adjustedGross:'1005',slippageCost:'5',fee:'3',reservation:{cash:'1008'},settlement:{cash:'1005',units:'10',fee:'3'},input:acquire});
    expect(sell).toMatchObject({unadjustedGross:'1200',adjustedGross:'1194',slippageCost:'6',fee:'3',reservation:{units:'10'},settlement:{cash:'1194',units:'10',fee:'3'},input:dispose});
    const rational:FictionalPaperStep={...acquire,units:'7',feeBps:0,slippageBps:0,quote:{...acquire.quote!,cashNumerator:'5',unitsDenominator:'3'}};
    expect(planFictionalPaperStep(rational)).toMatchObject({unadjustedGross:'12',adjustedGross:'12',fee:'0'});
    expect(planFictionalPaperStep({...rational,direction:'dispose'})).toMatchObject({unadjustedGross:'11',adjustedGross:'11',fee:'0'});
  });
  it('replays identical plans and receipts, reconciles exact fictional final cash/cost',async()=>{
    const one=new FictionalMemoryStore(account),two=new FictionalMemoryStore(account);
    const first=await runFictionalPaperStep(one,acquire);
    const second=await runFictionalPaperStep(one,dispose);
    await runFictionalPaperStep(two,JSON.parse(JSON.stringify(acquire)));
    await runFictionalPaperStep(two,JSON.parse(JSON.stringify(dispose)));
    expect(await one.read()).toEqual(await two.read());
    expect((await one.read()).snapshot).toMatchObject({cash:'10183',freeCash:'10183',realizedResult:'183',cumulativeFees:'6',reservedCash:'0',positions:[{units:'0',cost:'0',reservedUnits:'0'}]});
    const before=await one.read(),retry=await runFictionalPaperStep(one,acquire);
    expect(retry.plan).toEqual(first.plan);
    expect(retry.reserved).toEqual({receipt:first.reserved.receipt,appended:false});
    expect(retry.settled).toEqual({receipt:first.settled.receipt,appended:false});
    expect(second.settled.receipt.sequence).toBe(4);
    expect(await one.read()).toEqual(before);
  });
  it.each([
    ['missing',{quote:null}],
    ['stale',{atTick:6}],
    ['future',{atTick:2}],
    ['symbol mismatch',{quote:{...acquire.quote!,symbol:'fixture-other'}}],
    ['non-fictional source',{quote:{...acquire.quote!,source:'external'}}],
    ['invalid cost',{feeBps:-1}],
    ['noninteger tick',{atTick:3.5}],
    ['invalid units',{units:'1e2'}],
    ['unbounded amount',{units:'9'.repeat(36),quote:{...acquire.quote!,cashNumerator:'9'.repeat(36)}}],
    ['zero price',{quote:{...acquire.quote!,cashNumerator:'0'}}],
    ['nonpositive disposal',{direction:'dispose',slippageBps:10000}],
    ['nonpositive net disposal',{direction:'dispose',feeBps:10000}],
  ] as unknown as Array<[string,Partial<FictionalPaperStep>]>)('fails closed before append for %s',async(_label,change)=>{
    const store=new FictionalMemoryStore(account),append=jest.fn((c:FictionalCommand)=>store.append(c));
    await expect(runFictionalPaperStep({append},{...acquire,...change})).rejects.toThrow('FICTIONAL_STEP_REFUSED');
    expect(append).not.toHaveBeenCalled();
    expect((await store.read()).receipts).toHaveLength(0);
  });
  it('interrupted settlement keeps pending reserve; changed quote/assumptions cannot settle it',async()=>{
    const store=new FictionalMemoryStore(account);
    await expect(runFictionalPaperStep({append:async command=>{
      if(command.kind==='settle') throw new Error('FIXTURE_INTERRUPTED');
      return store.append(command);
    }},acquire)).rejects.toThrow('FIXTURE_INTERRUPTED');
    const pending=await store.read();
    expect(pending.snapshot).toMatchObject({cash:'10000',reservedCash:'1008',freeCash:'8992',reservations:[{state:'pending'}]});
    for(const replacement of [
      {...acquire,feeBps:0},
      {...acquire,quote:{...acquire.quote!,fixtureId:'fixture-different'}},
      {...acquire,quote:{...acquire.quote!,cashNumerator:'101'}},
    ]) {
      await expect(runFictionalPaperStep(store,replacement)).rejects.toThrow('RESERVATION_EXISTS');
      expect(await store.read()).toEqual(pending);
    }
    const resumed=await runFictionalPaperStep(store,acquire);
    expect(resumed.reserved.appended).toBe(false);expect(resumed.settled.appended).toBe(true);
    expect((await store.read()).snapshot).toMatchObject({cash:'8992',freeCash:'8992',positions:[{units:'10',cost:'1008'}],reservedCash:'0'});
  });
  it('respects existing cash/cap and unit refusal without creating false receipts',async()=>{
    const poor=new FictionalMemoryStore({...account,initialCash:'10'});
    await expect(runFictionalPaperStep(poor,acquire)).rejects.toThrow('RESERVE_EXCEEDS_CASH');
    expect((await poor.read()).receipts).toHaveLength(0);
    const empty=new FictionalMemoryStore(account);
    await expect(runFictionalPaperStep(empty,dispose)).rejects.toThrow('NO_POSITION');
    expect((await empty.read()).receipts).toHaveLength(0);
  });
  it('concurrent identical fixture step converges to same two journal entries',async()=>{
    const store=new FictionalMemoryStore(account);
    const results=await Promise.all([runFictionalPaperStep(store,acquire),runFictionalPaperStep(store,acquire)]);
    expect(results[0]?.reserved.receipt).toEqual(results[1]?.reserved.receipt);
    expect(results[0]?.settled.receipt).toEqual(results[1]?.settled.receipt);
    expect((await store.read()).receipts).toHaveLength(2);
  });
});
