import { FictionalAccount, FictionalCommand } from './fictionalLedger';
import { FictionalMemoryStore } from './fictionalMemoryStore';
import { FictionalScenarioStore, PreparedFictionalManifest, prepareFictionalManifest } from './fictionalScenario';

/** New, isolated in-memory fixture store. One immutable manifest per account. */
export class FictionalScenarioMemoryStore implements FictionalScenarioStore {
  private readonly ledger:FictionalMemoryStore;
  private readonly account:FictionalAccount;
  private manifestCanonical:string|null=null;
  constructor(account:FictionalAccount) {
    this.account={id:account.id,initialCash:account.initialCash,maxPositionCost:account.maxPositionCost,maxPositions:account.maxPositions};
    this.ledger=new FictionalMemoryStore(this.account);
  }
  async bindManifest(prepared:PreparedFictionalManifest) {
    const verified=prepareFictionalManifest(prepared.manifest);
    if(verified.canonical!==prepared.canonical||verified.digest!==prepared.digest) throw new Error('FICTIONAL_SCENARIO_REFUSED:MANIFEST_CONFLICT');
    if(JSON.stringify(prepared.manifest.account)!==JSON.stringify(this.account) ||
       (this.manifestCanonical!==null&&this.manifestCanonical!==prepared.canonical)) throw new Error('FICTIONAL_SCENARIO_REFUSED:MANIFEST_CONFLICT');
    this.manifestCanonical=prepared.canonical;
  }
  async append(command:FictionalCommand) {
    if(this.manifestCanonical===null) throw new Error('FIXTURE_MANIFEST_REQUIRED');
    return this.ledger.append(command);
  }
  async read() { return this.ledger.read(); }
}
