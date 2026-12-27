import { FictionalAccount, FictionalCommand, appendFictionalCommand, replayFictionalLedger } from '../../src/simulation/fictionalLedger';
import { FictionalMemoryStore } from '../../src/simulation/fictionalMemoryStore';

const account:FictionalAccount={id:'fixture-account',initialCash:'1000',maxPositionCost:'500',maxPositions:2};
const cash=(n:string,symbol='fixture-a',value='400'):FictionalCommand=>({id:'fixture-event-'+n,kind:'reserve-cash',reservation:'fixture-res-'+n,symbol,cash:value});
const units=(n:string,symbol='fixture-a',value='10'):FictionalCommand=>({id:'fixture-event-'+n,kind:'reserve-units',reservation:'fixture-res-'+n,symbol,units:value});
const settle=(n:string,c:string,u:string,f:string):FictionalCommand=>({id:'fixture-settle-'+n,kind:'settle',reservation:'fixture-res-'+n,cash:c,units:u,fee:f});
const cancel=(n:string):FictionalCommand=>({id:'fixture-cancel-'+n,kind:'cancel',reservation:'fixture-res-'+n});

describe('MB-00D isolated fictional ledger',()=>{
  it('conserves cash and basis across reservation, acquisition, partial and full fictional disposal, fees once', async()=>{
    const store=new FictionalMemoryStore(account);
    await store.append(cash('1'));
    expect((await store.read()).snapshot).toMatchObject({cash:'1000',reservedCash:'400',freeCash:'600'});
    await store.append(settle('1','300','30','10'));
    expect((await store.read()).snapshot).toMatchObject({cash:'690',freeCash:'690',reservedCash:'0',cumulativeFees:'10',positions:[{symbol:'fixture-a',units:'30',cost:'310',reservedUnits:'0'}]});
    await store.append(units('2','fixture-a','12'));
    await store.append(settle('2','150','10','5'));
    expect((await store.read()).snapshot).toMatchObject({cash:'835',realizedResult:'42',positions:[{units:'20',cost:'207',reservedUnits:'0'}]});
    await store.append(units('3','fixture-a','20'));
    await store.append(settle('3','180','20','3'));
    expect((await store.read()).snapshot).toMatchObject({cash:'1012',realizedResult:'12',cumulativeFees:'18',reservedCash:'0',positions:[{units:'0',cost:'0',reservedUnits:'0'}]});
  });
  it('rejects same-symbol cumulative basis+reservations and active position count, not merely command amount', async()=>{
    const store=new FictionalMemoryStore(account);
    await store.append(cash('1'));
    await store.append(settle('1','300','30','10'));
    await expect(store.append(cash('2','fixture-a','191'))).rejects.toThrow('CUMULATIVE_POSITION_CAP');
    await store.append(cash('3','fixture-b','300'));
    await expect(store.append(cash('4','fixture-c','1'))).rejects.toThrow('POSITION_COUNT_CAP');
    await store.append(cancel('3'));
    await store.append(cash('4','fixture-c','1'));
    expect((await store.read()).snapshot.freeCash).toBe('689');
  });
  it('one concurrent reservation can win fictional cash contention; no partial state on refusal',async()=>{
    const store=new FictionalMemoryStore({...account,initialCash:'500'});
    const outcomes=await Promise.allSettled([store.append(cash('1')),store.append(cash('2','fixture-b'))]);
    expect(outcomes.filter(o=>o.status==='fulfilled')).toHaveLength(1);
    expect((await store.read()).snapshot).toMatchObject({cash:'500',freeCash:'100',reservedCash:'400'});
    expect((await store.read()).receipts).toHaveLength(1);
  });
  it('rejects oversell, over-reserve, excessive fee and a second terminal settlement without changing receipts',async()=>{
    const store=new FictionalMemoryStore(account);
    await store.append(cash('1'));
    const before=await store.read();
    await expect(store.append(settle('1','400','30','1'))).rejects.toThrow('SETTLEMENT_EXCEEDS_RESERVE');
    expect(await store.read()).toEqual(before);
    await store.append(settle('1','300','30','1'));
    await store.append(units('2','fixture-a','20'));
    await expect(store.append(units('3','fixture-a','11'))).rejects.toThrow('RESERVE_EXCEEDS_UNITS');
    const pending=await store.read();
    await expect(store.append(settle('2','20','21','0'))).rejects.toThrow('SETTLEMENT_EXCEEDS_RESERVE');
    await expect(store.append(settle('2','20','20','21'))).rejects.toThrow('FEE_EXCEEDS_CASH');
    expect(await store.read()).toEqual(pending);
    await store.append(cancel('2'));
    await expect(store.append(settle('2','20','20','0'))).rejects.toThrow('RESERVATION_NOT_PENDING');
  });
  it('returns original immutable receipt on replay, refuses contradictory duplicate ID, and prevents duplicate journal rows', async()=>{
    const store=new FictionalMemoryStore(account);
    const first=await store.append(cash('1'));
    await store.append(settle('1','300','30','1'));
    expect(await store.append(cash('1'))).toEqual({receipt:first.receipt,appended:false});
    // Mutation of returned receipt/command cannot modify the stored journal.
    first.receipt.command.id='fixture-mutated';
    const persisted=await store.read();
    expect(persisted.receipts[0]?.id).toBe('fixture-event-1');
    await expect(store.append(cash('1','fixture-a','401'))).rejects.toThrow('COMMAND_IDENTITY_CONFLICT');
    expect(await store.read()).toEqual(persisted);
    expect(()=>replayFictionalLedger(account,[cash('1'),cash('1')])).toThrow('DUPLICATE_JOURNAL_ID');
  });
  it.each(['-1','0','1.2','1e3','01','NaN','Infinity','1'.repeat(37)])('rejects unsafe or unusable fixture reserve %s',value=>{
    expect(()=>appendFictionalCommand(account,[],cash('1','fixture-a',value))).toThrow();
  });
  it('rejects non-fixture identity and non-integer input, without network or fallback pricing',()=>{
    expect(()=>replayFictionalLedger({...account,id:'actual-account'},[])).toThrow('FIXTURE_ID_REQUIRED');
    expect(()=>appendFictionalCommand(account,[],cash('1','actual-mint'))).toThrow('FIXTURE_ID_REQUIRED');
    expect(()=>appendFictionalCommand(account,[],cash('1','fixture-a',2 as unknown as string))).toThrow('INVALID_INTEGER');
    expect(()=>appendFictionalCommand(account,[],{id:'fixture-event',kind:'settle',reservation:'fixture-absent',cash:'1',units:'1',fee:'0'})).toThrow('RESERVATION_NOT_PENDING');
  });
  it('bounds accumulated amounts and exact replay remains deterministic',()=>{
    const huge='9'.repeat(36), a={...account,initialCash:huge,maxPositionCost:huge};
    const journal=[cash('1','fixture-a','1'),settle('1','1','1','0'),units('2','fixture-a','1')];
    expect(()=>appendFictionalCommand(a,journal,settle('2',huge,'1','0'))).toThrow('AMOUNT_BOUND');
    expect(replayFictionalLedger(account,journal)).toEqual(replayFictionalLedger(account,JSON.parse(JSON.stringify(journal))));
  });
});
