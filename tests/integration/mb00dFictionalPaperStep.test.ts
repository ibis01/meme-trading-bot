import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { FictionalAccount } from '../../src/simulation/fictionalLedger';
import { FictionalMemoryStore } from '../../src/simulation/fictionalMemoryStore';
import { FictionalPaperStep, runFictionalPaperStep } from '../../src/simulation/fictionalPaperStep';
import { FictionalPostgresFixtureStore } from './fixtures/fictionalPostgresStore';
import { localFixtureUrl } from './fixtures/fictionalLoadHarness';

const describeIf=process.env.INTEGRATION==='1'?describe:describe.skip;
const spec:FictionalAccount={id:'fixture-account',initialCash:'10000',maxPositionCost:'3000',maxPositions:2};
const acquire:FictionalPaperStep={
  id:'fixture-acquire',symbol:'fixture-symbol',direction:'acquire',units:'10',atTick:1,maxQuoteAgeTicks:1,
  feeBps:25,slippageBps:50,quote:{source:'synthetic-fixture',fixtureId:'fixture-price-a',symbol:'fixture-symbol',observedTick:1,cashNumerator:'100',unitsDenominator:'1'},
};
const dispose:FictionalPaperStep={...acquire,id:'fixture-dispose',direction:'dispose',atTick:2,quote:{...acquire.quote!,fixtureId:'fixture-price-b',observedTick:2,cashNumerator:'120'}};

describeIf('fictional paper step scratch PostgreSQL',()=>{
  it('reopens pending reserve after injected settlement rollback, rejects changed evidence, resumes original and preserves exact parity',async()=>{
    const adminUrl=localFixtureUrl(process.env.ADMIN_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/postgres','postgres');
    const testUrl=localFixtureUrl(process.env.TEST_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/meme_bot_test','meme_bot_test');
    const db='mb00d_fixture_step_'+randomUUID().replace(/-/g,'');
    testUrl.pathname='/'+db;
    const admin=new Pool({connectionString:adminUrl.toString(),max:1,connectionTimeoutMillis:3000,query_timeout:5000});
    const options={connectionString:testUrl.toString(),max:2,connectionTimeoutMillis:3000,query_timeout:5000,statement_timeout:4000,lock_timeout:3000};
    let pool:Pool|undefined,created=false;
    try {
      await admin.query('CREATE DATABASE '+db);created=true;
      pool=new Pool(options);
      let fixture=new FictionalPostgresFixtureStore(pool,spec.id);
      await fixture.initialize(spec);
      await expect(runFictionalPaperStep({append:cmd=>fixture.append(cmd,cmd.kind==='settle'?'after-write':undefined)},acquire)).rejects.toThrow('FIXTURE_FAULT_AFTER_WRITE');
      const pending=await fixture.read();
      expect(pending.receipts).toHaveLength(1);
      expect(pending.snapshot).toMatchObject({cash:'10000',reservedCash:'1008',freeCash:'8992'});
      await pool.end();pool=undefined;
      pool=new Pool(options);fixture=new FictionalPostgresFixtureStore(pool,spec.id);
      expect(await fixture.read()).toEqual(pending);
      await expect(runFictionalPaperStep(fixture,{...acquire,quote:{...acquire.quote!,cashNumerator:'101'}})).rejects.toThrow('RESERVATION_EXISTS');
      expect(await fixture.read()).toEqual(pending);
      const resumed=await runFictionalPaperStep(fixture,acquire);
      expect(resumed.reserved.appended).toBe(false);expect(resumed.settled.appended).toBe(true);
      // Two competing fixture consumers execute the identical disposal step.
      const other=new FictionalPostgresFixtureStore(pool,spec.id);
      const pair=await Promise.all([runFictionalPaperStep(fixture,dispose),runFictionalPaperStep(other,dispose)]);
      expect(pair[0]?.reserved.receipt).toEqual(pair[1]?.reserved.receipt);
      expect(pair[0]?.settled.receipt).toEqual(pair[1]?.settled.receipt);
      expect(pair.filter(x=>x.reserved.appended)).toHaveLength(1);
      expect(pair.filter(x=>x.settled.appended)).toHaveLength(1);
      const memory=new FictionalMemoryStore(spec);
      await runFictionalPaperStep(memory,acquire);await runFictionalPaperStep(memory,dispose);
      const final=await fixture.read();
      expect(final).toEqual(await memory.read());
      expect(final.receipts).toHaveLength(4);
      expect(final.snapshot).toMatchObject({cash:'10183',realizedResult:'183',reservedCash:'0',cumulativeFees:'6',positions:[{units:'0',cost:'0'}]});
    } finally {
      await pool?.end();
      if(created) await admin.query('DROP DATABASE '+db);
      await admin.end();
    }
  });
});
