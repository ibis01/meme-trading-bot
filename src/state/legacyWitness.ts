import type { InMemoryPositionLedger } from './positions/inMemoryLedger';
import type { InMemoryProposalStore } from './proposals';
import type { LegacyLedgerWitness } from './executions';

/**
 * MB-00B-R4 (R4-06): the identity-aware legacy-ledger witness for the
 * in-memory backend — derived from the SAME stores the durable boundary
 * verifies against (the position ledger's fills + the proposal store). It
 * applies the FULL migration-023/024 predicate: a positive identity bind
 * (execution_id match or exact signature match over the full whitespace
 * set) and ZERO contradictions (execution_id, signature, token mint vs the
 * proposal, side vs the proposal and the row's own fill_side) against a
 * LEGACY-provenance ledger fill. A trade-request match alone authorizes
 * nothing.
 *
 * The durable boundary additionally requires the one-time migration
 * registry attestation (mb00b_r4_legacy_fill_registry); the in-memory
 * ledger IS the attested historical set for its backend — the documented
 * intentional difference (audit §12-R4).
 *
 * This factory is the ONLY production wiring of the witness: both
 * composition roots (paper bootstrap and production bootstrap's authorized
 * in-memory mode) derive it from their own stores, so the trusted-caller
 * exception (a store classifying without any ledger visibility) is gone.
 */
export function inMemoryLegacyLedgerWitness(
  positions: Pick<InMemoryPositionLedger, 'findFillByTradeRequestId'>,
  proposals: Pick<InMemoryProposalStore, 'getById'>,
): LegacyLedgerWitness {
  return {
    async hasLegacyFillForExecution(q) {
      const f = positions.findFillByTradeRequestId(q.tradeRequestId);
      if (!f || f.bookingProvenance !== 'LEGACY') return false;
      // POSITIVE identity bind — at least one required:
      const executionBind = f.executionId !== undefined && f.executionId === q.executionId;
      const signatureBind =
        f.signature !== undefined &&
        f.signature.trim() !== '' &&
        q.txSignature !== null &&
        q.txSignature !== undefined &&
        q.txSignature.trim() !== '' &&
        f.signature === q.txSignature;
      if (!executionBind && !signatureBind) return false;
      // ZERO contradictions:
      if (f.executionId !== undefined && f.executionId !== q.executionId) return false;
      if (
        f.signature !== undefined &&
        f.signature.trim() !== '' &&
        q.txSignature !== null &&
        q.txSignature !== undefined &&
        q.txSignature.trim() !== '' &&
        f.signature !== q.txSignature
      ) {
        return false;
      }
      const proposal = await proposals.getById(q.proposalId);
      if (!proposal) return false;
      if (f.tokenMint !== undefined && f.tokenMint !== proposal.proposal.tokenMint) return false;
      if (f.side !== proposal.proposal.side) return false;
      if (q.fillSide !== null && f.side !== q.fillSide) return false;
      return true;
    },
  };
}
