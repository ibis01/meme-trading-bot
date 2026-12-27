import * as fs from 'fs';
import { runFictionalLoad } from './fixtures/fictionalLoadHarness';

const describeIf=process.env.INTEGRATION==='1'?describe:describe.skip;
describeIf('MB-00D isolated fictional load smoke',()=>{
  it('measures bounded concurrent fixture operations and verifies exact rollback/recovery/conservation',async()=>{
    const profile=process.env.MB00D_LOAD_PROFILE==='bounded'?'bounded':'smoke';
    const report=await runFictionalLoad(profile);
    expect(report.invariantFailures).toBe(0);
    expect(report.restart.snapshotMatch).toBe(true);
    expect(report.stages.length).toBe(report.bounds.concurrency.length*2);
    expect(report.totals.byOutcome.unexpected).toBe(0);
    expect(report.totals.commands).toBeLessThanOrEqual(report.bounds.maxCommands);
    // Sanitized output has only fictional aggregate timings; no connection settings.
    // eslint-disable-next-line no-console
    console.log('MB00D_FIXTURE_LOAD_REPORT '+JSON.stringify(report));
    if(process.env.MB00D_LOAD_ARTIFACT==='true') {
      fs.mkdirSync('mb00d-load-artifacts',{recursive:true});
      fs.writeFileSync('mb00d-load-artifacts/fictional-load.json',JSON.stringify(report,null,2)+'\n');
    }
  },120000);
});
