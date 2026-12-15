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

defineExecutionStoreContract('in-memory', async () => ({
  store: new InMemoryExecutionStore(),
}));
