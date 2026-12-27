import { appendFictionalCommand, FictionalAccount, FictionalCommand, replayFictionalLedger } from './fictionalLedger';

/** In-memory test fixture adapter; synchronous read/validate/append is atomic
 * within one JS isolate. Neither adapter participates in production stores. */
export class FictionalMemoryStore {
  private readonly account: FictionalAccount;
  private journal: FictionalCommand[]=[];
  constructor(account:FictionalAccount) {
    this.account={...account};
    replayFictionalLedger(this.account,[]);
  }
  async append(command:FictionalCommand) {
    const next=appendFictionalCommand(this.account,this.journal,command);
    this.journal=next.journal.map(c=>({...c}));
    return {receipt:next.receipt,appended:next.appended};
  }
  async read() { return replayFictionalLedger(this.account,this.journal); }
}
