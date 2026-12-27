import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { FictionalAccount, FictionalCommand } from '../../src/simulation/fictionalLedger';
import { FictionalMemoryStore } from '../../src/simulation/fictionalMemoryStore';
import { FictionalPostgresFixtureStore } from './fixtures/fictionalPostgresStore';

const describeIf=process.env.INTEGRATION==='1'?describe:describe.skip;
const account:FictionalAccount={id:'fixture-account',initialCash:'500',maxPositionCost:'400',maxPositions:2};
const reserve=(n:string,symbol='fixture-a',cash='300'):FictionalCommand=>({id:'fixture-reserve-'+n,kind:'reserve-cash',reservation:'fixture-r-'+n,symbol,cash});
const settle=(n:string,cash:string,units:string,fee:string):FictionalCommand=>({id:'fixture-settle-'+n,kind:'settle',reservation:'fixture-r-'+n,cash,units,fee});
const reserveUnits=(n:string,units:string):FictionalCommand=>({id:'fixture-reserve-'+n,kind:'reserve-units',reservation:'fixture-r-'+n,symbol:'fixture-a',units});

describeIf('MB-00D fictional-only PostgreSQL journal',()=>{
  let admin:Pool, pool:Pool, url:string, db:string;
  beforeEach(async()=>{
    const toLoopback=(u:string)=>u.replace(/([/]|@)localhost(?=:|[/]|$)/g,'$1127.0.0.1');
    const adminUrl=toLoopback(process.env.ADMIN_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/postgres');
    const testUrl=toLoopback(process.env.TEST_DATABASE_URL??'postgresql://user:pass@127.0.0.1:5432/meme_bot_test');
    // Tests may use only the local integration service, never external DBs.
    if(new URL(adminUrl).hostname!=='127.0.0.1'||new URL(testUrl).hostname!=='127.0.0.1') throw new Error('LOCAL_FIXTURE_DATABASE_REQUIRED');
    admin=new Pool({connectionString:adminUrl});
    db='mb00d_fixture_'+randomUUID().replace(/-/g,'');
    await admin.query('CREATE DATABASE '+db);
    url=testUrl.replace(/[/][^/]+$/,'/'+db);
    pool=new Pool({connectionString:url});
  });
  afterEach(async()=>{
    await pool?.end();
    if(admin) { if(db) await admin.query('DROP DATABASE IF EXISTS '+db); await admin.end(); }
  });
  it('two separate connections serialize fictional cash reservation; exact duplicate is idempotent and conflicting duplicate refused',async()=>{
    const one=new FictionalPostgresFixtureStore(pool,account.id);
    await one.initialize(account);
    const two=new FictionalPostgresFixtureStore(pool,account.id);
    const results=await Promise.allSettled([one.append(reserve('1')),two.append(reserve('2','fixture-b'))]);
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    const state=await one.read();
    expect(state.snapshot).toMatchObject({cash:'500',reservedCash:'300',freeCash:'200'});
    expect(state.receipts).toHaveLength(1);
    const c=state.receipts[0]!.command;
    expect(await two.append(c)).toEqual({receipt:state.receipts[0],appended:false});
    await expect(two.append({...c,reservation:'fixture-other'})).rejects.toThrow('COMMAND_IDENTITY_CONFLICT');
    expect(await one.read()).toEqual(state);
  });
  it('rolls back fault injection on both boundaries, then durable restart can close prior fictional position with exact parity',async()=>{
    let pg=new FictionalPostgresFixtureStore(pool,account.id);
    const memory=new FictionalMemoryStore(account);
    await pg.initialize(account);
    const initial=await pg.read();
    for(const stage of ['before-write','after-write'] as const) {
      await expect(pg.append(reserve('1'),stage)).rejects.toThrow('FIXTURE_FAULT');
      expect(await pg.read()).toEqual(initial);
    }
    await pg.append(reserve('1')); await memory.append(reserve('1'));
    await pg.append(settle('1','280','28','3')); await memory.append(settle('1','280','28','3'));
    expect(await pg.read()).toEqual(await memory.read());
    await pool.end();
    pool=new Pool({connectionString:url});
    pg=new FictionalPostgresFixtureStore(pool,account.id);
    await pg.initialize(account);
    await expect(pg.initialize({...account,initialCash:'501'})).rejects.toThrow('FIXTURE_ACCOUNT_CONFLICT');
    expect(await pg.read()).toEqual(await memory.read());
    const partial=[reserveUnits('2','10'),settle('2','120','10','2')];
    for(const c of partial) { await pg.append(c); await memory.append(c); }
    const close=[reserveUnits('3','18'),settle('3','150','18','1')];
    for(const c of close) { await pg.append(c); await memory.append(c); }
    expect(await pg.read()).toEqual(await memory.read());
    expect((await pg.read()).snapshot).toMatchObject({cash:'484',realizedResult:'-16',cumulativeFees:'6',positions:[{units:'0',cost:'0',reservedUnits:'0'}]});
  });
  it('concurrent same-symbol reservation and duplicate command preserve all model caps',async()=>{
    const first=new FictionalPostgresFixtureStore(pool,account.id);
    const second=new FictionalPostgresFixtureStore(pool,account.id);
    await first.initialize(account);
    const c=reserve('1','fixture-a','200');
    const duplicates=await Promise.all([first.append(c),second.append(c)]);
    expect(duplicates.filter(d=>d.appended)).toHaveLength(1);
    expect(duplicates[0]?.receipt).toEqual(duplicates[1]?.receipt);
    const batch=await Promise.allSettled([first.append(reserve('2','fixture-a','150')),second.append(reserve('3','fixture-a','150'))]);
    expect(batch.filter(d=>d.status==='fulfilled')).toHaveLength(1);
    expect((await first.read()).snapshot).toMatchObject({reservedCash:'350',freeCash:'150'});
  });
});
