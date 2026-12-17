import { InMemoryExecutionStore, BookingEvidenceConflictError, ExecutionFillEvidence } from '../src/state/executions';

const mk = (o = {}) => ({
  id: 'e1', proposalId: 'p1', tradeRequestId: 'tr_1',
  txSignature: 'sig_1', status: 'CONFIRMED' as const, executedAt: Date.now(), ...o,
});

describe('ExecutionStore (Rule 24)', () => {
  it('refuses duplicate tx signatures', async () => {
    const s = new InMemoryExecutionStore();
    await s.save(mk({ id: 'e1', tradeRequestId: 'tr_1', txSignature: 'sig_x' }));
    await s.save(mk({ id: 'e2', tradeRequestId: 'tr_2', txSignature: 'sig_x' }));
    expect(await s.getByRequestId('tr_2')).toBeNull();
    expect(await s.getByRequestId('tr_1')).not.toBeNull();
  });

  it('allows different signatures', async () => {
    const s = new InMemoryExecutionStore();
    await s.save(mk({ id: 'e1', tradeRequestId: 'tr_1', txSignature: 'sig_a' }));
    await s.save(mk({ id: 'e2', tradeRequestId: 'tr_2', txSignature: 'sig_b' }));
    expect(await s.getBySignature('sig_a')).not.toBeNull();
    expect(await s.getBySignature('sig_b')).not.toBeNull();
  });

  it('updateStatus mutates only status', async () => {
    const s = new InMemoryExecutionStore();
    await s.save(mk());
    await s.updateStatus('e1', 'FAILED', 'boom');
    const loaded = await s.getByRequestId('tr_1');
    expect(loaded!.status).toBe('FAILED');
    expect(loaded!.error).toBe('boom');
  });
});

/**
 * MB-00B-R3 FINAL BLOCKER (migration 021 parity): the in-memory backend
 * matches the durable PostgreSQL contract — a canonical BOOKED stamp requires
 * COMPLETE fill evidence (migration 020), a NON-EMPTY transaction signature,
 * execution/proposal identity and a finite booking timestamp (migration 021's
 * canonical-booked-identity database trigger). Nothing in either backend can
 * assign the grandfathered classification: the in-memory backend has no
 * grandfathered rows at all, and no production write path ever sets the flag
 * (audited: only migration 020's guarded SQL backfill does).
 */
describe('InMemory markBooked canonical identity (migration 021 parity)', () => {
  const COMPLETE_EVIDENCE: ExecutionFillEvidence = {
    filledAmountSol: '0.05',
    filledTokenAmount: '100',
    filledTokenAmountRaw: '100000000',
    fillSide: 'BUY',
    filledLamports: '50000000',
    feeLamports: '5000',
    tokenDecimals: 6,
    considerationLamports: '50000000',
    rentLamports: '0',
    walletDeltaLamports: '-50005000',
    otherFlowLamports: '0',
    tokenDeltaRaw: '100000000',
  };

  it('refuses a canonical BOOKED stamp on a signature-less execution (typed conflict, nothing mutates)', async () => {
    const s = new InMemoryExecutionStore();
    await s.save(mk({ id: 'e1', txSignature: null }));
    await expect(s.markBooked('e1', COMPLETE_EVIDENCE, Date.now())).rejects.toThrow(
      BookingEvidenceConflictError,
    );
    const row = (await s.getById('e1'))!;
    expect(row.bookingState ?? null).toBeNull();
    expect(row.bookedAt ?? null).toBeNull();
    expect(row.fillEvidence ?? null).toBeNull();
  });

  it('refuses a canonical BOOKED stamp on an EMPTY signature', async () => {
    const s = new InMemoryExecutionStore();
    await s.save(mk({ id: 'e1', txSignature: '' }));
    await expect(s.markBooked('e1', COMPLETE_EVIDENCE, Date.now())).rejects.toThrow(
      BookingEvidenceConflictError,
    );
  });

  it('refuses a canonical BOOKED stamp with a non-finite booking timestamp', async () => {
    const s = new InMemoryExecutionStore();
    await s.save(mk());
    await expect(s.markBooked('e1', COMPLETE_EVIDENCE, NaN)).rejects.toThrow(
      BookingEvidenceConflictError,
    );
    const row = (await s.getById('e1'))!;
    expect(row.bookingState ?? null).toBeNull();
  });

  it('accepts a complete canonical booking with signature + finite timestamp', async () => {
    const s = new InMemoryExecutionStore();
    await s.save(mk({ id: 'e1' }));
    const at = Date.UTC(2026, 11, 15, 12, 0, 0);
    await s.markBooked('e1', COMPLETE_EVIDENCE, at);
    const row = (await s.getById('e1'))!;
    expect(row.bookingState).toBe('BOOKED');
    expect(row.bookedAt).toBe(at);
  });
});
