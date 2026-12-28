/** Memory-only fixture store; mutation is synchronous within a single isolate. */
import {FictionalAccount,FictionalCommand,replayFictionalLedger} from './fictionalLedger';
import {FictionalProvenanceStore,PreparedFictionalProvenance,appendProvenanceCommand,
  sameFictionalProvenanceAccount,verifyStoredProvenance,verifyProvenanceJournal} from './fictionalProvenanceManifest';

export class FictionalProvenanceMemoryStore implements FictionalProvenanceStore {
  private readonly account:FictionalAccount;
  private bound:{canonical:string;digest:string}|null=null;
  private journal:FictionalCommand[]=[];
  constructor(account:FictionalAccount){
    this.account={...account};replayFictionalLedger(this.account,[]);
  }
  async bindManifest(prepared:PreparedFictionalProvenance) {
    const verified=verifyStoredProvenance(prepared.canonical,prepared.digest);
    if(!sameFictionalProvenanceAccount(this.account,verified.manifest.account)||
      (this.bound&&(this.bound.digest!==verified.digest||this.bound.canonical!==verified.canonical))||
      (!this.bound&&this.journal.length!==0)) throw new Error('FICTIONAL_MANIFEST_REFUSED:MANIFEST_CONFLICT');
    verifyProvenanceJournal(verified,this.account,this.journal);
    this.bound={canonical:verified.canonical,digest:verified.digest};
  }
  private verified(){
    if(!this.bound)throw new Error('FICTIONAL_MANIFEST_REFUSED:MANIFEST_REQUIRED');
    return verifyStoredProvenance(this.bound.canonical,this.bound.digest);
  }
  async read(){return verifyProvenanceJournal(this.verified(),this.account,this.journal);}
  async append(command:FictionalCommand){
    const result=appendProvenanceCommand(this.verified(),this.account,this.journal,command);
    this.journal=result.journal.map(c=>({...c}));
    return {receipt:result.receipt,appended:result.appended};
  }
}
