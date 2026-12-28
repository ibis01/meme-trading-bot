/** Scratch PostgreSQL only. Never imported by the production application. */
import {Pool,PoolClient} from 'pg';
import {FictionalAccount,FictionalCommand,replayFictionalLedger} from '../../../src/simulation/fictionalLedger';
import {FictionalProvenanceStore,PreparedFictionalProvenance,appendProvenanceCommand,
  sameFictionalProvenanceAccount,verifyStoredProvenance,verifyProvenanceJournal,FictionalProvenanceControl,verifyProvenanceControl,requireActiveProvenanceControl,startProvenanceControl,stopProvenanceControl} from '../../../src/simulation/fictionalProvenanceManifest';

export class FictionalProvenancePgStore implements FictionalProvenanceStore {
  constructor(private readonly pool:Pool,private readonly accountId:string){}
  private async assertScratch(c:Pool|PoolClient){
    const name=(await c.query<{name:string}>('SELECT current_database() AS name')).rows[0]?.name;
    if(!name||!/^mb00d_fixture_provenance_[0-9a-f]{32}$/.test(name))throw new Error('FIXTURE_PROVENANCE_DATABASE_REQUIRED');
  }
  async initialize(account:FictionalAccount){
    await this.assertScratch(this.pool);
    if(account.id!==this.accountId)throw new Error('FIXTURE_ACCOUNT_CONFLICT');
    replayFictionalLedger(account,[]);
    await this.pool.query(`CREATE TABLE IF NOT EXISTS fictional_provenance_journals(
      account_id text PRIMARY KEY CHECK(account_id ~ '^fixture-'),account jsonb NOT NULL,
      journal jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(journal)='array')
    )`);
    await this.pool.query(`CREATE TABLE IF NOT EXISTS fictional_provenance_manifests(
      account_id text PRIMARY KEY REFERENCES fictional_provenance_journals(account_id),
      canonical text NOT NULL,digest text NOT NULL CHECK(digest ~ '^[0-9a-f]{64}$')
    )`);
    await this.pool.query(`CREATE OR REPLACE FUNCTION refuse_provenance_manifest_rewrite() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE_PROVENANCE_IMMUTABLE'; END; $$`);
    await this.pool.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_trigger
      WHERE tgname='provenance_manifest_immutable' AND tgrelid='fictional_provenance_manifests'::regclass)
      THEN CREATE TRIGGER provenance_manifest_immutable BEFORE UPDATE OR DELETE
        ON fictional_provenance_manifests FOR EACH ROW EXECUTE FUNCTION refuse_provenance_manifest_rewrite();
      END IF; END; $$`);
    await this.pool.query(`CREATE TABLE IF NOT EXISTS fictional_provenance_controls(
      account_id text PRIMARY KEY REFERENCES fictional_provenance_manifests(account_id),
      manifest_digest text NOT NULL CHECK(manifest_digest ~ '^[0-9a-f]{64}$'),
      state text NOT NULL CHECK(state IN ('NOT_STARTED','ACTIVE','STOPPED'))
    )`);
    await this.pool.query(`CREATE OR REPLACE FUNCTION refuse_provenance_control_rewrite() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        IF TG_OP='DELETE' THEN RAISE EXCEPTION 'FIXTURE_CONTROL_IMMUTABLE'; END IF;
        IF OLD.account_id<>NEW.account_id OR OLD.manifest_digest<>NEW.manifest_digest THEN
          RAISE EXCEPTION 'FIXTURE_CONTROL_IMMUTABLE'; END IF;
        IF NOT ((OLD.state='NOT_STARTED' AND NEW.state IN ('ACTIVE','STOPPED')) OR
          (OLD.state='ACTIVE' AND NEW.state='STOPPED')) THEN RAISE EXCEPTION 'FIXTURE_CONTROL_TRANSITION'; END IF;
        RETURN NEW;
      END; $$`);
    await this.pool.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_trigger
      WHERE tgname='provenance_control_immutable' AND tgrelid='fictional_provenance_controls'::regclass)
      THEN CREATE TRIGGER provenance_control_immutable BEFORE UPDATE OR DELETE
        ON fictional_provenance_controls FOR EACH ROW EXECUTE FUNCTION refuse_provenance_control_rewrite();
      END IF; END; $$`);
    await this.pool.query('INSERT INTO fictional_provenance_journals(account_id,account) VALUES($1,$2::jsonb) ON CONFLICT DO NOTHING',
      [this.accountId,JSON.stringify(account)]);
    const row=(await this.pool.query<{account:unknown}>('SELECT account FROM fictional_provenance_journals WHERE account_id=$1',[this.accountId])).rows[0];
    if(!row||!sameFictionalProvenanceAccount(row.account,account))throw new Error('FIXTURE_ACCOUNT_CONFLICT');
  }
  private async transaction<T>(work:(c:PoolClient)=>Promise<T>):Promise<T>{
    const c=await this.pool.connect();
    try{
      await this.assertScratch(c);await c.query('BEGIN');
      const result=await work(c);await c.query('COMMIT');return result;
    }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
  }
  private async locked(c:PoolClient) {
    const row=(await c.query<{account:FictionalAccount;journal:FictionalCommand[]}>(
      'SELECT account,journal FROM fictional_provenance_journals WHERE account_id=$1 FOR UPDATE',[this.accountId])).rows[0];
    if(!row)throw new Error('FIXTURE_ACCOUNT_NOT_FOUND');
    const manifest=(await c.query<{canonical:string;digest:string}>(
      'SELECT canonical,digest FROM fictional_provenance_manifests WHERE account_id=$1',[this.accountId])).rows[0];
    const control=(await c.query<FictionalProvenanceControl>(
      'SELECT manifest_digest AS "manifestDigest",state FROM fictional_provenance_controls WHERE account_id=$1',[this.accountId])).rows[0];
    return {row,manifest,control};
  }
  async bindManifest(prepared:PreparedFictionalProvenance) {
    const verified=verifyStoredProvenance(prepared.canonical,prepared.digest);
    await this.transaction(async c=>{
      const {row,manifest,control}=await this.locked(c);
      if(!sameFictionalProvenanceAccount(row.account,verified.manifest.account)||
        (manifest&&(manifest.canonical!==verified.canonical||manifest.digest!==verified.digest))||
        (!manifest&&row.journal.length!==0))throw new Error('FICTIONAL_MANIFEST_REFUSED:MANIFEST_CONFLICT');
      verifyProvenanceJournal(verified,row.account,row.journal);
      if(!manifest){
        const inserted=await c.query('INSERT INTO fictional_provenance_manifests(account_id,canonical,digest) VALUES($1,$2,$3)',
          [this.accountId,verified.canonical,verified.digest]);
        if(inserted.rowCount!==1)throw new Error('FIXTURE_MANIFEST_NOT_PERSISTED');
        const initialized=await c.query("INSERT INTO fictional_provenance_controls(account_id,manifest_digest,state) VALUES($1,$2,'NOT_STARTED')",
          [this.accountId,verified.digest]);
        if(initialized.rowCount!==1)throw new Error('FIXTURE_CONTROL_NOT_PERSISTED');
      } else verifyProvenanceControl(control,verified.digest);
    });
  }
  async read(){
    return this.transaction(async c=>{
      const {row,manifest}=await this.locked(c);
      if(!manifest)throw new Error('FICTIONAL_MANIFEST_REFUSED:MANIFEST_REQUIRED');
      return verifyProvenanceJournal(verifyStoredProvenance(manifest.canonical,manifest.digest),row.account,row.journal);
    });
  }
  async control(){return this.transaction(async c=>{
    const {manifest,control}=await this.locked(c);
    if(!manifest)throw new Error('FICTIONAL_MANIFEST_REFUSED:MANIFEST_REQUIRED');
    return verifyProvenanceControl(control,verifyStoredProvenance(manifest.canonical,manifest.digest).digest);
  });}
  async start(expectedDigest:string){return this.transaction(async c=>{
    const {row,manifest,control}=await this.locked(c);
    if(!manifest)throw new Error('FICTIONAL_MANIFEST_REFUSED:MANIFEST_REQUIRED');
    const p=verifyStoredProvenance(manifest.canonical,manifest.digest);
    verifyProvenanceControl(control,p.digest);
    const next=startProvenanceControl(control,expectedDigest,verifyProvenanceJournal(p,row.account,row.journal).receipts.length);
    const write=await c.query("UPDATE fictional_provenance_controls SET state='ACTIVE' WHERE account_id=$1 AND state='NOT_STARTED'",[this.accountId]);
    if(write.rowCount!==1)throw new Error('FIXTURE_CONTROL_NOT_PERSISTED');
    return next;
  });}
  async stop(expectedDigest:string,fault?:'after-write'){return this.transaction(async c=>{
    const {row,manifest,control}=await this.locked(c);
    if(!manifest)throw new Error('FICTIONAL_MANIFEST_REFUSED:MANIFEST_REQUIRED');
    const p=verifyStoredProvenance(manifest.canonical,manifest.digest);
    verifyProvenanceJournal(p,row.account,row.journal);
    const previous=verifyProvenanceControl(control,p.digest),next=stopProvenanceControl(previous,expectedDigest);
    if(previous.state!=='STOPPED'){
      const write=await c.query("UPDATE fictional_provenance_controls SET state='STOPPED' WHERE account_id=$1 AND state=$2",[this.accountId,previous.state]);
      if(write.rowCount!==1)throw new Error('FIXTURE_CONTROL_NOT_PERSISTED');
    }
    if(fault==='after-write')throw new Error('FIXTURE_CONTROL_FAULT');
    return next;
  });}
  async append(command:FictionalCommand,fault?:'after-write'){
    return this.transaction(async c=>{
      const {row,manifest,control}=await this.locked(c);
      if(!manifest)throw new Error('FICTIONAL_MANIFEST_REFUSED:MANIFEST_REQUIRED');
      const p=verifyStoredProvenance(manifest.canonical,manifest.digest);requireActiveProvenanceControl(control,p.digest);
      const next=appendProvenanceCommand(p,row.account,row.journal,command);
      if(next.appended){
        const updated=await c.query('UPDATE fictional_provenance_journals SET journal=$2::jsonb WHERE account_id=$1',
          [this.accountId,JSON.stringify(next.journal)]);
        if(updated.rowCount!==1)throw new Error('FIXTURE_WRITE_NOT_PERSISTED');
      }
      if(fault==='after-write')throw new Error('FIXTURE_FAULT_AFTER_WRITE');
      return {receipt:next.receipt,appended:next.appended};
    });
  }
}
