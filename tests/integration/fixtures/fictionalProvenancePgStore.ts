/** Scratch PostgreSQL only. Never imported by the production application. */
import {Pool,PoolClient} from 'pg';
import {FictionalAccount,FictionalCommand,replayFictionalLedger} from '../../../src/simulation/fictionalLedger';
import {FictionalProvenanceStore,PreparedFictionalProvenance,appendProvenanceCommand,
  sameFictionalProvenanceAccount,verifyStoredProvenance,verifyProvenanceJournal,FictionalProvenanceControl,verifyProvenanceControl,requireActiveProvenanceControl,startProvenanceControl,stopProvenanceControl} from '../../../src/simulation/fictionalProvenanceManifest';

export type FixtureQueueMode='DIRECT'|'LEASED';
type JobState='READY'|'LEASED'|'COMPLETE';
export interface FixtureJob {manifestDigest:string;stepIndex:number;state:JobState;epoch:number;worker:string|null;expiresAtMs:string|null}
const JOB_COLUMNS='manifest_digest AS "manifestDigest",step_index AS "stepIndex",state,epoch,worker,expires_at_ms::text AS "expiresAtMs"';
const WORKER=/^fixture-[a-zA-Z0-9_-]{1,80}$/;
function refuseJob(reason:string):never {throw new Error('FIXTURE_JOB_REFUSED:'+reason);}
function boundedInt(n:unknown,min:number,max:number):n is number {return typeof n==='number'&&Number.isSafeInteger(n)&&n>=min&&n<=max;}
function sameCommand(a:FictionalCommand,b:FictionalCommand){
  const keys=Object.keys(b);return a!==null&&typeof a==='object'&&Object.keys(a).length===keys.length&&keys.every(k=>
    Object.prototype.hasOwnProperty.call(a,k)&&(a as unknown as Record<string,unknown>)[k]===(b as unknown as Record<string,unknown>)[k]);
}
function checkJob(j:FixtureJob,digest:string,index:number):void {
  if(j.manifestDigest!==digest||j.stepIndex!==index||!boundedInt(j.epoch,0,1000000))refuseJob('INVALID_JOB');
  if(j.state==='READY') {if(j.epoch!==0||j.worker!==null||j.expiresAtMs!==null)refuseJob('INVALID_JOB');return;}
  if((j.state!=='LEASED'&&j.state!=='COMPLETE')||j.epoch===0||typeof j.worker!=='string'||!WORKER.test(j.worker)||
    typeof j.expiresAtMs!=='string'||!/^\d+$/.test(j.expiresAtMs)||!boundedInt(Number(j.expiresAtMs),1,Number.MAX_SAFE_INTEGER))refuseJob('INVALID_JOB');
}

export class FictionalProvenancePgStore implements FictionalProvenanceStore {
  constructor(private readonly pool:Pool,private readonly accountId:string){}
  private async assertScratch(c:Pool|PoolClient){
    const name=(await c.query<{name:string}>('SELECT current_database() AS name')).rows[0]?.name;
    if(!name||!/^mb00d_fixture_provenance_[0-9a-f]{32}$/.test(name))throw new Error('FIXTURE_PROVENANCE_DATABASE_REQUIRED');
  }
  async initialize(account:FictionalAccount,mode:FixtureQueueMode='DIRECT'){
    if(mode!=='DIRECT'&&mode!=='LEASED')refuseJob('MODE');
    await this.assertScratch(this.pool);
    if(account.id!==this.accountId)throw new Error('FIXTURE_ACCOUNT_CONFLICT');
    replayFictionalLedger(account,[]);
    await this.pool.query(`CREATE TABLE IF NOT EXISTS fictional_provenance_journals(
      account_id text PRIMARY KEY CHECK(account_id ~ '^fixture-'),account jsonb NOT NULL,
      mode text NOT NULL CHECK(mode IN ('DIRECT','LEASED')),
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
    await this.pool.query(`CREATE OR REPLACE FUNCTION refuse_provenance_mode_rewrite() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN IF OLD.mode<>NEW.mode THEN RAISE EXCEPTION 'FIXTURE_JOB_MODE_IMMUTABLE'; END IF; RETURN NEW; END; $$`);
    await this.pool.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='provenance_mode_immutable'
      AND tgrelid='fictional_provenance_journals'::regclass) THEN CREATE TRIGGER provenance_mode_immutable
      BEFORE UPDATE OF mode ON fictional_provenance_journals FOR EACH ROW EXECUTE FUNCTION refuse_provenance_mode_rewrite(); END IF; END; $$`);
    await this.pool.query(`CREATE TABLE IF NOT EXISTS fictional_provenance_jobs(
      account_id text NOT NULL REFERENCES fictional_provenance_journals(account_id),
      manifest_digest text NOT NULL CHECK(manifest_digest ~ '^[0-9a-f]{64}$'),
      step_index integer NOT NULL CHECK(step_index BETWEEN 0 AND 31),
      state text NOT NULL CHECK(state IN ('READY','LEASED','COMPLETE')),
      epoch integer NOT NULL CHECK(epoch BETWEEN 0 AND 1000000),worker text,expires_at_ms bigint,
      CHECK ((state='READY' AND epoch=0 AND worker IS NULL AND expires_at_ms IS NULL) OR
        (state IN ('LEASED','COMPLETE') AND epoch>0 AND worker ~ '^fixture-[a-zA-Z0-9_-]{1,80}$' AND worker IS NOT NULL AND expires_at_ms>0 AND expires_at_ms IS NOT NULL)),
      PRIMARY KEY(account_id,manifest_digest,step_index)
    )`);
    await this.pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS provenance_one_pending_job ON fictional_provenance_jobs(account_id) WHERE state IN ('READY','LEASED')`);
    // Preserve the epoch even before the first reserve. Re-enqueue after a
    // deleted lease would otherwise resurrect a previously issued token.
    await this.pool.query(`CREATE OR REPLACE FUNCTION guard_provenance_job_transition() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        IF TG_OP IN ('DELETE','TRUNCATE') THEN RAISE EXCEPTION 'FIXTURE_JOB_IMMUTABLE'; END IF;
        IF TG_OP='INSERT' THEN
          IF NEW.state<>'READY' OR NEW.epoch<>0 THEN RAISE EXCEPTION 'FIXTURE_JOB_TRANSITION'; END IF;
          RETURN NEW;
        END IF;
        IF OLD.account_id<>NEW.account_id OR OLD.manifest_digest<>NEW.manifest_digest OR OLD.step_index<>NEW.step_index THEN
          RAISE EXCEPTION 'FIXTURE_JOB_IMMUTABLE'; END IF;
        IF OLD.state='READY' AND NEW.state='LEASED' AND NEW.epoch=OLD.epoch+1 THEN RETURN NEW; END IF;
        IF OLD.state='LEASED' AND NEW.state='LEASED' AND NEW.epoch=OLD.epoch+1 AND
          OLD.expires_at_ms<=floor(extract(epoch FROM clock_timestamp())*1000)::bigint THEN RETURN NEW; END IF;
        IF OLD.state='LEASED' AND NEW.state='COMPLETE' AND NEW.epoch=OLD.epoch AND
          NEW.worker IS NOT DISTINCT FROM OLD.worker AND NEW.expires_at_ms IS NOT DISTINCT FROM OLD.expires_at_ms THEN RETURN NEW; END IF;
        RAISE EXCEPTION 'FIXTURE_JOB_TRANSITION'; END; $$`);
    await this.pool.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='provenance_job_immutable'
      AND tgrelid='fictional_provenance_jobs'::regclass) THEN CREATE TRIGGER provenance_job_immutable
      BEFORE INSERT OR UPDATE OR DELETE ON fictional_provenance_jobs FOR EACH ROW EXECUTE FUNCTION guard_provenance_job_transition(); END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='provenance_job_no_truncate' AND tgrelid='fictional_provenance_jobs'::regclass)
      THEN CREATE TRIGGER provenance_job_no_truncate BEFORE TRUNCATE ON fictional_provenance_jobs FOR EACH STATEMENT
      EXECUTE FUNCTION guard_provenance_job_transition(); END IF; END; $$`);
    await this.pool.query('INSERT INTO fictional_provenance_journals(account_id,account,mode) VALUES($1,$2::jsonb,$3) ON CONFLICT DO NOTHING',
      [this.accountId,JSON.stringify(account),mode]);
    const row=(await this.pool.query<{account:unknown;mode:unknown}>('SELECT account,mode FROM fictional_provenance_journals WHERE account_id=$1',[this.accountId])).rows[0];
    if(!row||!sameFictionalProvenanceAccount(row.account,account))throw new Error('FIXTURE_ACCOUNT_CONFLICT');
    if(row.mode!==mode)refuseJob('MODE_CONFLICT');
  }
  private async transaction<T>(work:(c:PoolClient)=>Promise<T>):Promise<T>{
    const c=await this.pool.connect();
    try{
      await this.assertScratch(c);await c.query('BEGIN');
      const result=await work(c);await c.query('COMMIT');return result;
    }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
  }
  private async locked(c:PoolClient) {
    const row=(await c.query<{account:FictionalAccount;journal:FictionalCommand[];mode:FixtureQueueMode}>(
      'SELECT account,journal,mode FROM fictional_provenance_journals WHERE account_id=$1 FOR UPDATE',[this.accountId])).rows[0];
    if(!row)throw new Error('FIXTURE_ACCOUNT_NOT_FOUND');
    if(row.mode!=='DIRECT'&&row.mode!=='LEASED')refuseJob('MODE');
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
      if(row.mode!=='DIRECT')refuseJob('LEASE_REQUIRED');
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
  /** All job mutations serialize on the same journal row as STOP. The DB clock
   * is read only after that lock, so queue wait counts against lease validity. */
  private async leaseContext(c:PoolClient,digest:string,active=true) {
    const {row,manifest,control}=await this.locked(c);
    if(row.mode!=='LEASED')refuseJob('MODE');
    if(!manifest)refuseJob('MANIFEST_REQUIRED');
    const p=verifyStoredProvenance(manifest.canonical,manifest.digest);
    if(p.digest!==digest)refuseJob('MANIFEST_DIGEST');
    const checkedControl=active?requireActiveProvenanceControl(control,p.digest):verifyProvenanceControl(control,p.digest);
    const replay=verifyProvenanceJournal(p,row.account,row.journal),prefix=replay.receipts.length;
    const jobs=(await c.query<FixtureJob>(`SELECT ${JOB_COLUMNS} FROM fictional_provenance_jobs WHERE account_id=$1 ORDER BY step_index`,[this.accountId])).rows;
    // The exact history has one COMPLETE row per settled step, followed by at
    // most one pending row. Missing, foreign or fabricated rows fail closed.
    const completed=Math.floor(prefix/2);
    if(jobs.length<completed||jobs.length>completed+1||(prefix%2===1&&jobs.length!==completed+1))refuseJob('JOB_HISTORY');
    for(let i=0;i<jobs.length;i++){
      const j=jobs[i]!;checkJob(j,digest,i);
      if(i>=p.evidence.length||(i<completed)!==(j.state==='COMPLETE')||(prefix%2===1&&i===completed&&j.state==='READY'))refuseJob('JOB_HISTORY');
    }
    return {row,p,prefix,jobs,control:checkedControl,replay};
  }
  private async now(c:PoolClient):Promise<number>{
    const raw=(await c.query<{now_ms:string}>('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint::text AS now_ms')).rows[0]?.now_ms;
    if(typeof raw!=='string'||!/^\d+$/.test(raw)||!boundedInt(Number(raw),1,Number.MAX_SAFE_INTEGER-5000))refuseJob('CLOCK');
    return Number(raw);
  }
  async readJobs(digest:string){return this.transaction(async c=>(await this.leaseContext(c,digest,false)).jobs);}
  /** Status is one lock-coherent read of the immutable manifest, current control,
   * journal prefix and durable job history. It neither starts nor reclaims work. */
  async readLeaseState(digest:string){return this.transaction(async c=>{
    const {control,replay,jobs,prefix}=await this.leaseContext(c,digest,false);return {control,replay,jobs,count:prefix};
  });}
  async enqueue(digest:string,index:number){return this.transaction(async c=>{
    const {p,prefix,jobs}=await this.leaseContext(c,digest);
    if(!boundedInt(index,0,p.evidence.length-1))refuseJob('STEP');
    const old=jobs[index];if(old)return old;
    if(prefix!==2*index||index!==jobs.length)refuseJob('STEP');
    const result=await c.query<FixtureJob>(`INSERT INTO fictional_provenance_jobs(account_id,manifest_digest,step_index,state,epoch)
      VALUES($1,$2,$3,'READY',0) RETURNING ${JOB_COLUMNS}`,[this.accountId,digest,index]);
    if(result.rowCount!==1||!result.rows[0])refuseJob('WRITE');
    return result.rows[0];
  });}
  async claim(digest:string,index:number,worker:string,leaseMs:number,expected?:{epoch:number;prefix:number}){return this.transaction(async c=>{
    const {p,prefix,jobs}=await this.leaseContext(c,digest);
    if(!boundedInt(index,0,p.evidence.length-1)||typeof worker!=='string'||!WORKER.test(worker)||!boundedInt(leaseMs,1,5000))refuseJob('CLAIM_INPUT');
    const job=jobs[index];if(!job||job.state==='COMPLETE'||(prefix!==2*index&&prefix!==2*index+1))refuseJob('STEP');
    // Bind an explicitly offered child task to the exact current receipt prefix
    // and epoch atomically, not merely to an advisory pre-read.
    if(expected!==undefined&&(!expected||!boundedInt(expected.epoch,0,1000000)||!boundedInt(expected.prefix,0,64)||
      expected.epoch!==job.epoch||expected.prefix!==prefix))refuseJob('FENCE');
    const now=await this.now(c);
    if(job.state==='LEASED'&&now<Number(job.expiresAtMs))refuseJob('BUSY');
    if(job.epoch>=1000000)refuseJob('EPOCH_BOUND');
    const next=await c.query<FixtureJob>(`UPDATE fictional_provenance_jobs SET state='LEASED',epoch=epoch+1,worker=$4,expires_at_ms=$5
      WHERE account_id=$1 AND manifest_digest=$2 AND step_index=$3 AND epoch=$6 AND state=$7 RETURNING ${JOB_COLUMNS}`,
      [this.accountId,digest,index,worker,now+leaseMs,job.epoch,job.state]);
    if(next.rowCount!==1||!next.rows[0])refuseJob('WRITE');return next.rows[0];
  });}
  async appendLeased(digest:string,index:number,worker:string,epoch:number,command:FictionalCommand,fault?:'after-write'){
    return this.transaction(async c=>{
      const {row,p,prefix,jobs}=await this.leaseContext(c,digest);
      if(!boundedInt(index,0,p.evidence.length-1)||typeof worker!=='string'||!WORKER.test(worker)||!boundedInt(epoch,1,1000000))refuseJob('LEASE_INPUT');
      const job=jobs[index];
      if(!job||job.state!=='LEASED'||job.worker!==worker||job.epoch!==epoch)refuseJob('FENCE');
      if(await this.now(c)>=Number(job.expiresAtMs))refuseJob('EXPIRED');
      if(prefix!==2*index&&prefix!==2*index+1)refuseJob('STEP');
      const plan=p.evidence[index]!.plan, reserve=sameCommand(command,plan.reservation),settle=sameCommand(command,plan.settlement);
      if(!reserve&&!(settle&&prefix===2*index+1))refuseJob('COMMAND');
      const next=appendProvenanceCommand(p,row.account,row.journal,command);
      if(next.appended){
        const updated=await c.query('UPDATE fictional_provenance_journals SET journal=$2::jsonb WHERE account_id=$1',[this.accountId,JSON.stringify(next.journal)]);
        if(updated.rowCount!==1)refuseJob('WRITE');
        if(settle){
          const done=await c.query(`UPDATE fictional_provenance_jobs SET state='COMPLETE' WHERE account_id=$1 AND manifest_digest=$2
            AND step_index=$3 AND state='LEASED' AND epoch=$4 AND worker=$5`,[this.accountId,digest,index,epoch,worker]);
          if(done.rowCount!==1)refuseJob('WRITE');
        }
      }
      if(fault==='after-write')throw new Error('FIXTURE_JOB_FAULT');
      return {receipt:next.receipt,appended:next.appended};
    });
  }

}
