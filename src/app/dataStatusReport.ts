/** Legacy count report: quantity is not observed market-data provenance. */
export const DEMO_MINT='DEMO_TOKEN_MINT_11111111111111111111111111111';
export const thresholds={MIN_TO_RUN:100,TARGET_FOR_MEANINGFUL:4500,SECONDS_PER_BAR:30} as const;
export interface DataStatusRow {token_mint:string;count:string}
export function buildDataStatusReport(rows:readonly DataStatusRow[]){
  const mints=rows.map(r=>{
    if(typeof r.token_mint!=='string'||!r.token_mint||typeof r.count!=='string'||!/^(0|[1-9][0-9]*)$/.test(r.count))throw new Error('DATA_STATUS_INVALID_ROW');
    const bars=Number(r.count);if(!Number.isSafeInteger(bars)||bars<0)throw new Error('DATA_STATUS_INVALID_COUNT');
    const demo=r.token_mint===DEMO_MINT;
    return {mint:r.token_mint,bars,kind:demo?'synthetic':'legacy-unverified',provenance:demo?'SYNTHETIC_DEMO':'LEGACY_UNVERIFIED',
      countMeetsMinimum:bars>=thresholds.MIN_TO_RUN,countMeetsTarget:bars>=thresholds.TARGET_FOR_MEANINGFUL,
      canRunSyntheticSmoke:demo&&bars>=thresholds.MIN_TO_RUN,canRunWalkForward:false,meaningfulSample:false,etaRun:null,etaMeaningful:null};
  });
  return {thresholds,mints,limitations:['Count thresholds are descriptive, not research acceptance.','Legacy rows lack verified source and pair; bucket_ms may be receipt, historical candle, or synthetic time and does not distinguish observation from receipt.','No real market evidence, walk-forward readiness or time-to-readiness is inferred.']};
}
