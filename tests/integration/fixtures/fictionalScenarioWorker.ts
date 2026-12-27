/** Child-process entrypoint only for scratch fictional fixture tests. */
import { Pool } from 'pg';
import { FictionalScenarioManifest, runFictionalScenario } from '../../../src/simulation/fictionalScenario';
import { FictionalScenarioPgStore } from './fictionalScenarioPgStore';
import { localFixtureUrl } from './fictionalLoadHarness';

interface Request {database:string; testUrl:string; manifest:FictionalScenarioManifest; crashBeforeSettlement:boolean}
process.once('message',async(raw:Request)=>{
  let pool:Pool|undefined;
  try {
    if(!/^mb00d_fixture_scenario_timed_[0-9a-f]{32}$/.test(raw.database)) throw new Error('SCRATCH_DATABASE_REQUIRED');
    const url=localFixtureUrl(raw.testUrl,'meme_bot_test');
    url.pathname='/'+raw.database;
    pool=new Pool({connectionString:url.toString(),max:1,connectionTimeoutMillis:1000,query_timeout:1500,statement_timeout:1000,lock_timeout:1000});
    const fixture=new FictionalScenarioPgStore(pool,raw.manifest.account.id);
    const store={bindManifest:fixture.bindManifest.bind(fixture),read:fixture.read.bind(fixture),append:async(cmd:Parameters<typeof fixture.append>[0])=>{
      // Deliberately terminate this own fictional child AFTER durable reserve
      // was returned and before the settlement is sent to the scratch store.
      if(raw.crashBeforeSettlement&&cmd.kind==='settle')process.exit(77);
      return fixture.append(cmd);
    }};
    const result=await runFictionalScenario(store,raw.manifest,1);
    await pool.end();pool=undefined;
    process.send?.({result},()=>process.disconnect());
  } catch {
    await pool?.end().catch(()=>undefined);
    // Do not expose connection details or pretend success.
    process.send?.({result:null},()=>process.disconnect());
  }
});
