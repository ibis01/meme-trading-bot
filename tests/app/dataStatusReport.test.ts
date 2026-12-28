import {buildDataStatusReport,DEMO_MINT} from '../../src/app/dataStatusReport';

describe('legacy data status reports do not invent provenance',()=>{
  it('reports demo count only as synthetic smoke evidence',()=>{
    const row=Object.freeze({token_mint:DEMO_MINT,count:'100'});const rows=Object.freeze([row]);
    expect(buildDataStatusReport(rows).mints[0]).toMatchObject({kind:'synthetic',provenance:'SYNTHETIC_DEMO',bars:100,countMeetsMinimum:true,countMeetsTarget:false,canRunSyntheticSmoke:true,canRunWalkForward:false,meaningfulSample:false,etaRun:null,etaMeaningful:null});
    expect(row.count).toBe('100');
  });
  it.each([0,99,100,4500,100000])('keeps non-demo history unverified at any count %i',bars=>{
    const result=buildDataStatusReport([{token_mint:'fictional-other-mint',count:String(bars)}]);
    expect(result.mints[0]).toMatchObject({kind:'legacy-unverified',provenance:'LEGACY_UNVERIFIED',bars,countMeetsMinimum:bars>=100,countMeetsTarget:bars>=4500,canRunSyntheticSmoke:false,canRunWalkForward:false,meaningfulSample:false,etaRun:null,etaMeaningful:null});
    expect(result.limitations.join(' ')).toContain('receipt, historical candle, or synthetic time');
  });
  it.each(['','01','-1','1.5','NaN','9007199254740992'])('refuses malformed or unsafe count %s',count=>{
    expect(()=>buildDataStatusReport([{token_mint:'fictional-mint',count}])).toThrow('DATA_STATUS_INVALID');
  });
  it('reports empty source honestly',()=>expect(buildDataStatusReport([]).mints).toEqual([]));
});
