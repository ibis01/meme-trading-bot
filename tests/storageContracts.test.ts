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
 * BOOKED_LEGACY ledger-evidence parity guard through an injected
 * legacy-ledger witness — the in-memory twin of the durable PostgreSQL
 * boundary (migration 022's trigger + the Postgres store's EXISTS guard).
 *
 * MB-00B-R3 (migration 023): the authorization is IDENTITY-BOUND — the
 * witness receives the execution's signature alongside its trade request
 * and authorizes only an EXACT signature match (the in-memory twin of
 * migration 023's executions_booked_legacy_identity trigger; the seeding
 * hook records the (trade request, signature) pair exactly the way the
 * Postgres factory materializes the LEGACY fill row's signature).
 */
defineExecutionStoreContract('in-memory', async () => {
  const legacyLedger = new Map<string, string | null>();
  const store = new InMemoryExecutionStore({
    // MB-00B-R4 (R4-06): the identity-aware witness shape — the in-memory
    // twin of the durable migration-023/024 authorization predicate. The
    // seeding hook records the (trade request, signature) pair exactly the
    // way the Postgres factory materializes the REGISTERED LEGACY fill row's
    // signature; the positive bind is an exact signature match over the
    // full whitespace set.
    hasLegacyFillForExecution: async ({ tradeRequestId, txSignature }) => {
      const recorded = legacyLedger.get(tradeRequestId);
      if (recorded === undefined) return false;
      // Identity bind: the recorded signature must be usable and must
      // EXACTLY match the classifying execution's signature (migration 023).
      return (
        recorded !== null &&
        recorded !== '' &&
        txSignature != null &&
        txSignature !== '' &&
        recorded === txSignature
      );
    },
  });
  return {
    store,
    seedLegacyLedgerEvidence: async (tradeRequestId: string, signature?: string | null) => {
      legacyLedger.set(tradeRequestId, signature ?? null);
    },
  };
});
