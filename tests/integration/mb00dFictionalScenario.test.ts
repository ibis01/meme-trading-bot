import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { FictionalPaperStep } from '../../src/simulation/fictionalPaperStep';
import { FictionalScenarioManifest, prepareFictionalManifest, runFictionalScenario } from '../../src/simulation/fictionalScenario';
import { FictionalScenarioMemoryStore } from '../../src/simulation/fictionalScenarioMemory';
import { FictionalScenarioPgStore } from './fixtures/fictionalScenarioPgStore';
import { FictionalPostgresFixtureStore } from './fixtures/fictionalPostgresStore';
import { localFixtureUrl } from './fixtures/fictionalLoadHarness';

const describeIf=process.env.INTEGRATION==='1'?describe:describe.skip;
const spec={id:'fixture-account',initialCash:'10000',maxPositionCost:'3000',maxPositions:2};
const buy:FictionalPaperStep={id:'fixture-buy',symbol:'fixture-symbol',direction:'acquire',units:'10',atTick:1,maxQuoteAgeTicks:1,feeBps:25,slippageBps:50,
  quote:{source:'synthetic-fixture',fixtureId:'fixture-quote-a',symbol:'fixture-symbol',observedTick:1,cashNumerator:'100',unitsDenominator:'1'}};
const sell:FictionalPaperStep={...buy,id:'fixture-sell',direction:'dispose',atTick:2,quote:{...buy.quote!,fixtureId:'fixture-quote-b',observedTick:2,cashNumerator:'120'}};
const manifest:FictionalScenarioManifest={schemaVersion:1,source:'synthetic-fixture',id:'fixture-scenario',account:spec,steps:[buy,sell]};

describeIf('fictional bounded manifest, scratch PostgreSQL',()=>{
  it('persists exact manifest, stops unknown after rollback, resumes after reopen, rejects changed or previously unbound data',async()=>{
    const adminUrl=localFixtureUrl(process.env.ADMIN_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/postgres','postgres');
    const testUrl=localFixtureUrl(process.env.TEST_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/meme_bot_test','meme_bot_test');
    const db='mb00d_fixture_scenario_'+randomUUID().replace(/-/g,'');
    testUrl.pathname='/'+db;
    const admin=new Pool({connectionString:adminUrl.toString(),max:1,connectionTimeoutMillis:3000,query_timeout:5000});
    const options={connectionString:testUrl.toString(),max:2,connectionTimeoutMillis:3000,query_timeout:5000,statement_timeout:4000,lock_timeout:3000};
    let pool:Pool|undefined,created=false;
    try {
      await admin.query('CREATE DATABASE '+db);created=true;
      pool=new Pool(options);
      let fixture=new FictionalScenarioPgStore(pool,spec.id);
      await fixture.initialize(spec);
      const wrapper={bindManifest:fixture.bindManifest.bind(fixture),read:fixture.read.bind(fixture),append:(cmd:Parameters<typeof fixture.append>[0])=>fixture.append(cmd,cmd.kind==='settle'?'after-write':undefined)};
      const stopped=await runFictionalScenario(wrapper,manifest,2);
      expect(stopped).toMatchObject({status:'UNKNOWN',attemptedSteps:1,completedSteps:0,pendingStepId:buy.id,nextTick:1});
      const pending=await fixture.read();
      expect(pending.receipts).toHaveLength(1);
      const prepared=prepareFictionalManifest(manifest);
      expect((await pool.query('SELECT canonical,digest FROM fictional_scenario_manifests WHERE account_id=$1',[spec.id])).rows[0]).toEqual({canonical:prepared.canonical,digest:prepared.digest});
      await expect(pool.query('UPDATE fictional_scenario_manifests SET canonical=$2 WHERE account_id=$1',[spec.id,'forged'])).rejects.toThrow('FIXTURE_MANIFEST_IMMUTABLE');
      await expect(pool.query('DELETE FROM fictional_scenario_manifests WHERE account_id=$1',[spec.id])).rejects.toThrow('FIXTURE_MANIFEST_IMMUTABLE');
      await pool.end();pool=undefined;
      pool=new Pool(options);fixture=new FictionalScenarioPgStore(pool,spec.id);
      expect(await fixture.read()).toEqual(pending);
      const changed={...manifest,steps:[buy,{...sell,feeBps:26}]};
      expect(await runFictionalScenario(fixture,changed,2)).toMatchObject({status:'BLOCKED',reason:'MANIFEST_CONFLICT',attemptedSteps:0});
      expect(await fixture.read()).toEqual(pending);
      expect(await runFictionalScenario(fixture,manifest,1)).toMatchObject({status:'PAUSED_BOUND',attemptedSteps:1,completedSteps:1,nextTick:2});
      await pool.end();pool=undefined;
      pool=new Pool(options);fixture=new FictionalScenarioPgStore(pool,spec.id);
      expect(await runFictionalScenario(fixture,manifest,1)).toMatchObject({status:'COMPLETE',attemptedSteps:1,completedSteps:2,nextTick:null});
      const memory=new FictionalScenarioMemoryStore(spec);
      await runFictionalScenario(memory,manifest,2);
      expect(await fixture.read()).toEqual(await memory.read());
      expect((await fixture.read()).receipts).toHaveLength(4);
      expect(await runFictionalScenario(fixture,manifest,2)).toMatchObject({status:'COMPLETE',attemptedSteps:0,completedSteps:2});
      // A separate fixture account with an existing unbound receipt cannot
      // be retroactively represented as this scenario's manifest.
      const orphanSpec={...spec,id:'fixture-unbound-account'};
      const direct=new FictionalPostgresFixtureStore(pool,orphanSpec.id);
      await direct.initialize(orphanSpec);
      await direct.append({id:'fixture-unrelated',kind:'reserve-cash',reservation:'fixture-unrelated-res',symbol:'fixture-symbol',cash:'1'});
      const orphanBefore=await direct.read();
      const orphan=new FictionalScenarioPgStore(pool,orphanSpec.id);
      expect(await runFictionalScenario(orphan,{...manifest,account:orphanSpec},1)).toMatchObject({status:'BLOCKED',reason:'MANIFEST_CONFLICT',attemptedSteps:0});
      expect(await direct.read()).toEqual(orphanBefore);
    } finally {
      await pool?.end();
      if(created) await admin.query('DROP DATABASE '+db);
      await admin.end();
    }
  });
});
