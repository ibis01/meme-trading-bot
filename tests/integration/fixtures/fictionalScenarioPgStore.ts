/** Scratch-only manifest persistence adapter; never imported by production. */
import { Pool, PoolClient } from 'pg';
import { FictionalAccount, FictionalCommand } from '../../../src/simulation/fictionalLedger';
import { FictionalScenarioStore, PreparedFictionalManifest, prepareFictionalManifest } from '../../../src/simulation/fictionalScenario';
import { FictionalPostgresFixtureStore } from './fictionalPostgresStore';

export class FictionalScenarioPgStore implements FictionalScenarioStore {
  private readonly ledger:FictionalPostgresFixtureStore;
  private bound=false;
  constructor(private readonly pool:Pool,private readonly accountId:string) {
    this.ledger=new FictionalPostgresFixtureStore(pool,accountId);
  }
  private async assertScratch(c:Pool|PoolClient) {
    const db=(await c.query<{name:string}>('SELECT current_database() AS name')).rows[0]?.name;
    if(!db?.startsWith('mb00d_fixture_scenario_')) throw new Error('FIXTURE_SCENARIO_DATABASE_REQUIRED');
  }
  async initialize(account:FictionalAccount) {
    await this.assertScratch(this.pool);
    await this.ledger.initialize(account);
    await this.pool.query(`CREATE TABLE IF NOT EXISTS fictional_scenario_manifests(
      account_id text PRIMARY KEY REFERENCES fictional_journals(id), canonical text NOT NULL,
      digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$')
    )`);
    // Immutable at the scratch database boundary too, not just by convention
    // in the adapter. The entire scratch database is dropped after the test.
    await this.pool.query(`CREATE OR REPLACE FUNCTION refuse_fixture_manifest_rewrite() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE_MANIFEST_IMMUTABLE'; END; $$`);
    await this.pool.query(`DO $$ BEGIN IF NOT EXISTS (
      SELECT 1 FROM pg_trigger WHERE tgname='fixture_manifest_immutable'
        AND tgrelid='fictional_scenario_manifests'::regclass
    ) THEN CREATE TRIGGER fixture_manifest_immutable BEFORE UPDATE OR DELETE
      ON fictional_scenario_manifests FOR EACH ROW EXECUTE FUNCTION refuse_fixture_manifest_rewrite();
    END IF; END; $$`);
  }
  async bindManifest(prepared:PreparedFictionalManifest) {
    this.bound=false;
    const verified=prepareFictionalManifest(prepared.manifest);
    if(verified.canonical!==prepared.canonical||verified.digest!==prepared.digest) throw new Error('FICTIONAL_SCENARIO_REFUSED:MANIFEST_CONFLICT');
    const c=await this.pool.connect();
    try {
      await this.assertScratch(c);
      await c.query('BEGIN');
      // Serialize first manifest binding with any append to this account.
      const row=(await c.query<{account:FictionalAccount;journal:FictionalCommand[]}>(
        'SELECT account,journal FROM fictional_journals WHERE id=$1 FOR UPDATE',[this.accountId])).rows[0];
      const expected=prepared.manifest.account;
      if(!row||row.account.id!==expected.id||row.account.initialCash!==expected.initialCash||
        row.account.maxPositionCost!==expected.maxPositionCost||row.account.maxPositions!==expected.maxPositions)
        throw new Error('FICTIONAL_SCENARIO_REFUSED:MANIFEST_CONFLICT');
      const existing=(await c.query<{canonical:string;digest:string}>(
        'SELECT canonical,digest FROM fictional_scenario_manifests WHERE account_id=$1',[this.accountId])).rows[0];
      if(existing) {
        if(existing.canonical!==prepared.canonical||existing.digest!==prepared.digest) throw new Error('FICTIONAL_SCENARIO_REFUSED:MANIFEST_CONFLICT');
      } else {
        // Never falsely attribute an existing unbound journal to a manifest.
        if(row.journal.length!==0) throw new Error('FICTIONAL_SCENARIO_REFUSED:MANIFEST_CONFLICT');
        const inserted=await c.query('INSERT INTO fictional_scenario_manifests(account_id,canonical,digest) VALUES($1,$2,$3)',[this.accountId,prepared.canonical,prepared.digest]);
        if(inserted.rowCount!==1)throw new Error('FIXTURE_MANIFEST_NOT_PERSISTED');
      }
      await c.query('COMMIT');
      this.bound=true;
    } catch(error) {
      await c.query('ROLLBACK');throw error;
    } finally {c.release();}
  }
  async append(command:FictionalCommand,fault?:'after-write') {
    if(!this.bound) throw new Error('FIXTURE_MANIFEST_REQUIRED');
    return this.ledger.append(command,fault);
  }
  async read() {return this.ledger.read();}
}
