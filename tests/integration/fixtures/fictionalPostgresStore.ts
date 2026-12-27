// MB-00D test-only adapter. No production migration or runtime import.
import { Pool, PoolClient } from 'pg';
import { performance } from 'perf_hooks';
import { appendFictionalCommand, FictionalAccount, FictionalCommand, replayFictionalLedger } from '../../../src/simulation/fictionalLedger';

export interface FixtureAppendTiming { poolWaitMs:number; rowLockRoundTripMs:number|null; journalEntries:number|null }

export class FictionalPostgresFixtureStore {
  constructor(private readonly pool:Pool,private readonly accountId:string) {}
  private async assertScratch(client:Pool|PoolClient) {
    const database=(await client.query<{name:string}>('SELECT current_database() AS name')).rows[0]?.name;
    if(!database?.startsWith('mb00d_fixture_')) throw new Error('FIXTURE_DATABASE_REQUIRED');
  }
  async initialize(account:FictionalAccount) {
    await this.assertScratch(this.pool);
    if(account.id!==this.accountId) throw new Error('FIXTURE_ACCOUNT_CONFLICT');
    replayFictionalLedger(account,[]);
    await this.pool.query(`CREATE TABLE IF NOT EXISTS fictional_journals(
      id text PRIMARY KEY CHECK (id ~ '^fixture-'),
      account jsonb NOT NULL,
      journal jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(journal)='array')
    )`);
    await this.pool.query('INSERT INTO fictional_journals (id,account) VALUES ($1,$2::jsonb) ON CONFLICT DO NOTHING',[account.id,JSON.stringify(account)]);
    const persisted=await this.load();
    if(persisted.account.id!==account.id || persisted.account.initialCash!==account.initialCash ||
       persisted.account.maxPositionCost!==account.maxPositionCost || persisted.account.maxPositions!==account.maxPositions) throw new Error('FIXTURE_ACCOUNT_CONFLICT');
  }
  private async load() {
    await this.assertScratch(this.pool);
    const r=await this.pool.query<{account:FictionalAccount;journal:FictionalCommand[]}>('SELECT account,journal FROM fictional_journals WHERE id=$1',[this.accountId]);
    if(r.rowCount!==1) throw new Error('FIXTURE_ACCOUNT_NOT_FOUND');
    return r.rows[0]!;
  }
  async read() { const row=await this.load(); return replayFictionalLedger(row.account,row.journal); }
  async append(command:FictionalCommand,fault?:'before-write'|'after-write',observe?:(timing:FixtureAppendTiming)=>void) {
    const begin=performance.now();
    const client=await this.pool.connect();
    const timing:FixtureAppendTiming={poolWaitMs:performance.now()-begin,rowLockRoundTripMs:null,journalEntries:null};
    try {
      await this.assertScratch(client);
      await client.query('BEGIN');
      const lockStart=performance.now();
      const r=await client.query<{account:FictionalAccount;journal:FictionalCommand[]}>('SELECT account,journal FROM fictional_journals WHERE id=$1 FOR UPDATE',[this.accountId]);
      timing.rowLockRoundTripMs=performance.now()-lockStart;
      if(r.rowCount!==1) throw new Error('FIXTURE_ACCOUNT_NOT_FOUND');
      const row=r.rows[0]!;
      timing.journalEntries=row.journal.length;
      const next=appendFictionalCommand(row.account,row.journal,command);
      if(fault==='before-write') throw new Error('FIXTURE_FAULT_BEFORE_WRITE');
      if(next.appended) {
        const write=await client.query('UPDATE fictional_journals SET journal=$2::jsonb WHERE id=$1',[this.accountId,JSON.stringify(next.journal)]);
        if(write.rowCount!==1) throw new Error('FIXTURE_WRITE_NOT_PERSISTED');
      }
      if(fault==='after-write') throw new Error('FIXTURE_FAULT_AFTER_WRITE');
      await client.query('COMMIT');
      return {receipt:next.receipt,appended:next.appended};
    } catch(err) {
      await client.query('ROLLBACK');
      throw err;
    } finally { client.release(); observe?.(timing); }
  }
}
