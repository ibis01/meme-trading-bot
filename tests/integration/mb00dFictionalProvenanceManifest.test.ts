import {randomUUID} from 'crypto';
import {Pool} from 'pg';
import {FictionalProvenanceManifest,prepareFictionalProvenanceManifest,runFictionalProvenance} from '../../src/simulation/fictionalProvenanceManifest';
import {FictionalProvenanceMemoryStore} from '../../src/simulation/fictionalProvenanceMemory';
import {FictionalProvenancePgStore} from './fixtures/fictionalProvenancePgStore';
import {localFixtureUrl} from './fixtures/fictionalLoadHarness';

const describeIf=process.env.INTEGRATION==='1'?describe:describe.skip;
const account={id:'fixture-provenance-account',initialCash:'10000',maxPositionCost:'3000',maxPositions:2};
const identity={source:'synthetic-fixture',chain:'fixture-chain',mint:'fixture-mint',pair:'fixture-pair',symbol:'fixture-symbol'} as const;
const buy={identity,status:'ok' as const,nowMs:1000,maxAgeMs:10,step:{id:'fixture-buy',direction:'acquire' as const,units:'10',feeBps:25,slippageBps:50},
  quote:{...identity,id:'fixture-observation-a',observedAtMs:1000,solObservedAtMs:1000,receivedAtMs:1000,tokenDecimals:9,priceUsdPerToken:'100',priceUsdPerSol:'1'}};
const sell={...buy,nowMs:2000,step:{...buy.step,id:'fixture-sell',direction:'dispose' as const},
  quote:{...buy.quote,id:'fixture-observation-b',observedAtMs:2000,solObservedAtMs:2000,receivedAtMs:2000,priceUsdPerToken:'120'}};
const manifest:FictionalProvenanceManifest={schemaVersion:2,source:'synthetic-fixture',id:'fixture-scenario',account,quotaLimit:2,steps:[buy,sell]};
describeIf('scratch PostgreSQL provenance binding and restart',()=>{
  it('serializes conflicting bind and exact duplicate, rolls back fault, and resumes immutable evidence after reopen',async()=>{
    const adminUrl=localFixtureUrl(process.env.ADMIN_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/postgres','postgres');
    const testUrl=localFixtureUrl(process.env.TEST_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/meme_bot_test','meme_bot_test');
    const db='mb00d_fixture_provenance_'+randomUUID().replace(/-/g,'');
    testUrl.pathname='/'+db;
    const admin=new Pool({connectionString:adminUrl.toString(),max:1,connectionTimeoutMillis:3000,query_timeout:5000});
    const options={connectionString:testUrl.toString(),max:3,connectionTimeoutMillis:3000,query_timeout:5000,statement_timeout:4000,lock_timeout:3000};
    let pool:Pool|undefined,created=false;
    try{
      await admin.query('CREATE DATABASE '+db);created=true;pool=new Pool(options);
      let fixture=new FictionalProvenancePgStore(pool,account.id);
      await fixture.initialize(account);
      const prepared=prepareFictionalProvenanceManifest(manifest);
      const first=prepared.evidence[0]!.plan;
      await expect(fixture.append(first.reservation)).rejects.toThrow('MANIFEST_REQUIRED');
      const invalid={...manifest,steps:[buy,{...sell,status:'rate-limited'}]};
      await expect(runFictionalProvenance(fixture,invalid,2)).rejects.toThrow();
      expect((await pool.query('SELECT count(*)::int AS count FROM fictional_provenance_manifests')).rows[0].count).toBe(0);
      const other=new FictionalProvenancePgStore(pool,account.id);
      const changed=prepareFictionalProvenanceManifest({...manifest,id:'fixture-conflict'});
      // One account can bind exactly one manifest, even with concurrent callers.
      const bindings=await Promise.allSettled([fixture.bindManifest(prepared),other.bindManifest(changed)]);
      expect(bindings.filter(r=>r.status==='fulfilled')).toHaveLength(1);
      const stored=(await pool.query('SELECT canonical,digest FROM fictional_provenance_manifests WHERE account_id=$1',[account.id])).rows[0];
      const winner=stored.digest===prepared.digest?prepared:changed;
      expect(stored).toEqual({canonical:winner.canonical,digest:winner.digest});
      const win=winner.manifest;await fixture.start(winner.digest);
      await expect(pool.query('UPDATE fictional_provenance_manifests SET canonical=$2 WHERE account_id=$1',[account.id,'forged'])).rejects.toThrow('FIXTURE_PROVENANCE_IMMUTABLE');
      await expect(pool.query('DELETE FROM fictional_provenance_manifests WHERE account_id=$1',[account.id])).rejects.toThrow('FIXTURE_PROVENANCE_IMMUTABLE');
      const plan=winner.evidence[0]!.plan;
      await expect(fixture.append(plan.settlement)).rejects.toThrow('COMMAND_PREFIX');
      const duplicate=await Promise.all([fixture.append(plan.reservation),other.append(plan.reservation)]);
      expect(duplicate[0]!.receipt).toEqual(duplicate[1]!.receipt);
      expect(duplicate.filter(r=>r.appended)).toHaveLength(1);
      await expect(fixture.append(plan.settlement,'after-write')).rejects.toThrow('FIXTURE_FAULT_AFTER_WRITE');
      const pending=await fixture.read();expect(pending.receipts).toHaveLength(1);
      await pool.end();pool=undefined;pool=new Pool(options);
      fixture=new FictionalProvenancePgStore(pool,account.id);
      expect(await fixture.read()).toEqual(pending);
      const rejected=winner.digest===prepared.digest?changed.manifest:prepared.manifest;
      expect(await runFictionalProvenance(fixture,rejected,2)).toMatchObject({status:'BLOCKED',attemptedSteps:0});
      expect(await runFictionalProvenance(fixture,win,2)).toMatchObject({status:'COMPLETE',completedSteps:2,quotaAfter:{used:2,limit:2}});
      const mem=new FictionalProvenanceMemoryStore(account);await mem.bindManifest(winner);await mem.start(winner.digest);await runFictionalProvenance(mem,win,2);
      expect(await fixture.read()).toEqual(await mem.read());
      await expect(fixture.append({id:'fixture-extra',kind:'cancel',reservation:'fixture-extra-res'})).rejects.toThrow('COMMAND_PREFIX');
      expect((await fixture.read()).receipts).toHaveLength(4);
      expect((await pool.query('SELECT canonical,digest FROM fictional_provenance_manifests WHERE account_id=$1',[account.id])).rows[0]).toEqual(stored);
      // Existing unbound history must never be retroactively attributed.
      const orphanAccount={...account,id:'fixture-orphan'};const orphan=new FictionalProvenancePgStore(pool,orphanAccount.id);await orphan.initialize(orphanAccount);
      await pool.query('UPDATE fictional_provenance_journals SET journal=$2::jsonb WHERE account_id=$1',[orphanAccount.id,JSON.stringify([{id:'fixture-orphan-command',kind:'reserve-cash',reservation:'fixture-orphan-res',symbol:'fixture-symbol',cash:'1'}])]);
      expect(await runFictionalProvenance(orphan,{...manifest,account:orphanAccount},1)).toMatchObject({status:'BLOCKED',attemptedSteps:0});
    } finally {await pool?.end();if(created) await admin.query('DROP DATABASE '+db);await admin.end();}
  });
});
