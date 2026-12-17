import { InMemoryProposalStore } from '../src/state/proposals';
import { InMemoryExecutionStore } from '../src/state/executions';
import {
  defineProposalStoreContract,
  defineExecutionStoreContract,
} from './helpers/storageContract';

/**
 * MB-00A §7: storage-contract suite against the IN-MEMORY backends (paper
 * mode). The identical suite runs against the PostgreSQL backends in
 * tests/integration/storageIntegrity.test.ts — the two implementations must
 * stay semantically indistinguishable.
 */
defineProposalStoreContract('in-memory', async () => ({
  store: new InMemoryProposalStore(),
}));

/**
 * MB-00B-R3 (migration 022): the in-memory execution store carries the
 * migration-022 BOOKED_LEGACY ledger-evidence parity guard through an
 * injected legacy-ledger witness — the in-memory twin of the durable
 * PostgreSQL boundary (migration 022's trigger + the Postgres store's
 * EXISTS guard). The seeding hook records the precondition exactly the way
 * the Postgres factory materializes the LEGACY fill row.
 */
defineExecutionStoreContract('in-memory', async () => {
  const legacyLedger = new Set<string>();
  const store = new InMemoryExecutionStore({
    hasLegacyFill: (tradeRequestId: string) => legacyLedger.has(tradeRequestId),
  });
  return {
    store,
    seedLegacyLedgerEvidence: async (tradeRequestId: string) => {
      legacyLedger.add(tradeRequestId);
    },
  };
});
