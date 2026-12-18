import { randomUUID } from 'crypto';
import { TradeProposal, RiskDecision } from '../../src/risk/types';
import { ProposalStore, StoredProposal } from '../../src/state/proposals';
import {
  ExecutionStore,
  StoredExecution,
  ExecutionFillEvidence,
  BookingEvidenceConflictError,
} from '../../src/state/executions';

/**
 * MB-00A §7: the storage CONTRACT suite. The same assertions run against the
 * in-memory stores (unit) and the PostgreSQL stores (integration) so the two
 * implementations cannot drift apart ("PostgreSQL and in-memory storage
 * contract consistency").
 *
 * Postgres factories must provide an isolated/cleaned store per test; the
 * in-memory factories simply construct fresh instances.
 */

export const mkSecurity = (mint: string) => ({
  tokenMint: mint,
  mintAuthorityDisabled: true,
  freezeAuthorityDisabled: true,
  top10HolderPercent: 20,
  devWalletPercent: 2,
  liquidityUsd: 100_000,
  sellabilityConfirmed: true,
  fetchedAt: Date.now(),
  source: 'mock' as const,
});

export const mkBuyProposal = (mint = 'mint-buy'): TradeProposal => ({
  tokenMint: mint,
  side: 'BUY',
  amountSol: 0.05,
  expectedSlippageBps: 100,
  expectedPriceImpactBps: 150,
  quoteFetchedAt: Date.now(),
  security: mkSecurity(mint),
});

export const mkSellProposal = (mint = 'mint-sell', sellPercentBps = 10_000): TradeProposal => ({
  tokenMint: mint,
  side: 'SELL',
  amountSol: undefined,
  sellPercentBps,
  expectedSlippageBps: 100,
  expectedPriceImpactBps: 150,
  quoteFetchedAt: Date.now(),
  security: mkSecurity(mint),
});

const mkDecision = (allowed = true): RiskDecision =>
  allowed ? { allowed: true } : { allowed: false, reason: 'TEST' };

export interface ProposalStoreFixture {
  store: ProposalStore;
  /**
   * Backends whose schema carries a cross-store FK (trade_proposals.signal_id
   * → signals.id) materialize the referenced signal row here. Referential
   * plumbing only — the sizing/status contract assertions are unchanged.
   */
  ensureSignalRef?: (signalId: string) => Promise<void>;
  dispose?: () => Promise<void>;
}

export interface ExecutionStoreFixture {
  store: ExecutionStore;
  /**
   * Backends whose schema carries a cross-store FK (executions.proposal_id →
   * trade_proposals.id) materialize the referenced proposal row here. The
   * contract itself is store-local; this hook only satisfies referential
   * plumbing so the SAME assertions run on every backend.
   */
  ensureProposalRef?: (proposalId: string, tradeRequestId: string) => Promise<void>;
  /**
   * MB-00B-R3 (migration 022): BOOKED_LEGACY is reserved for the accepted
   * classification paths — a LEGACY-provenance ledger fill for the
   * execution's trade request is the database-observable authorization
   * token. Tests that exercise the markLegacyBooked contract seed this
   * precondition through the backend-specific hook (the durable PostgreSQL
   * boundary refuses the classification without it; the in-memory backend
   * consults its injected legacy-ledger witness). The contract assertions
   * themselves are unchanged.
   */
  seedLegacyLedgerEvidence?: (tradeRequestId: string, signature: string | null) => Promise<void>;
  /**
   * MB-00B-R4 (migration 024): whether the backend can construct LEGACY
   * ledger evidence AT ALL. The durable boundary CLOSES the historical
   * LEGACY class — new position_fills rows are CANONICAL-only and the
   * one-time registry attestation cannot grow — so a postgres fixture
   * CANNOT seed legacy evidence through any legitimate write; the legacy
   * POSITIVE-classification contract is exercised against a real migration
   * sequence in tests/integration/mb00bR4FinancialIntegrity.test.ts (the
   * upgrade scratch database). The refusal tests still run on both
   * backends (an unauthorized classification writes nothing).
   */
  legacyEvidenceSupported?: boolean;
  /**
   * MB-00B-R4 (migration 024): materialize the CANONICAL ledger fill that
   * agrees with the booking evidence — the fill/execution agreement the
   * durable boundary requires for the INITIAL canonical booking stamp.
   * Backends with a database-level agreement trigger (postgres) implement
   * this so the store-contract tests exercise the REAL booking shape; the
   * in-memory backend has no database trigger and leaves it undefined.
   */
  seedCanonicalLedgerFill?: (e: StoredExecution, evidence: ExecutionFillEvidence) => Promise<void>;
  dispose?: () => Promise<void>;
}

export function defineProposalStoreContract(
  backend: string,
  make: () => Promise<ProposalStoreFixture>,
): void {
  describe(`ProposalStore contract [${backend}] (MB-00A §7)`, () => {
    let fixture: ProposalStoreFixture;

    beforeEach(async () => {
      fixture = await make();
    });

    afterEach(async () => {
      await fixture.dispose?.();
    });

    /** Materialize the signal row the proposal references (FK plumbing). */
    const saveProp = async (p: StoredProposal): Promise<void> => {
      await fixture.ensureSignalRef?.(p.signalId);
      await fixture.store.save(p);
    };

    it('persists and round-trips a valid BUY proposal (positive SOL, no sell pct)', async () => {
      const id = randomUUID();
      const p: StoredProposal = {
        id,
        tradeRequestId: `tr:${id}`,
        signalId: randomUUID(),
        proposal: mkBuyProposal(),
        decision: mkDecision(),
        status: 'APPROVED',
        createdAt: Date.now(),
      };
      await saveProp(p);

      const byRequest = await fixture.store.getByRequestId(p.tradeRequestId);
      expect(byRequest).not.toBeNull();
      expect(byRequest!.id).toBe(id);
      expect(byRequest!.proposal.side).toBe('BUY');
      expect(byRequest!.proposal.amountSol).toBeCloseTo(0.05, 12);
      expect(byRequest!.proposal.sellPercentBps).toBeUndefined();
      expect(byRequest!.status).toBe('APPROVED');

      // MB-00A: lookup by ID (the reconciliation runner's requirement).
      const byId = await fixture.store.getById(id);
      expect(byId).not.toBeNull();
      expect(byId!.tradeRequestId).toBe(p.tradeRequestId);
      expect(byId!.proposal.side).toBe('BUY');
      expect(byId!.proposal.amountSol).toBeCloseTo(0.05, 12);
      expect(byId!.proposal.sellPercentBps).toBeUndefined();
    });

    it('persists and round-trips a valid SELL proposal (NULL SOL, integer bps)', async () => {
      const id = randomUUID();
      const p: StoredProposal = {
        id,
        tradeRequestId: `tr:${id}`,
        signalId: randomUUID(),
        proposal: mkSellProposal('mint-sell', 5_000),
        decision: mkDecision(),
        status: 'APPROVED',
        createdAt: Date.now(),
      };
      await saveProp(p);

      const loaded = await fixture.store.getById(id);
      expect(loaded).not.toBeNull();
      expect(loaded!.proposal.side).toBe('SELL');
      // MB-00A: a SELL never carries an SOL amount — absence, not zero.
      expect(loaded!.proposal.amountSol).toBeUndefined();
      expect(loaded!.proposal.sellPercentBps).toBe(5_000);
      expect(Number.isInteger(loaded!.proposal.sellPercentBps)).toBe(true);
    });

    it('rejects a BUY proposal with a sell fraction (contradictory sizing)', async () => {
      const bad: TradeProposal = {
        ...mkBuyProposal(),
        sellPercentBps: 5_000,
      };
      await expect(
        saveProp({
          id: randomUUID(),
          tradeRequestId: `tr:${randomUUID()}`,
          signalId: randomUUID(),
          proposal: bad,
          decision: mkDecision(),
          status: 'REJECTED',
          createdAt: Date.now(),
        }),
      ).rejects.toThrow(/PROPOSAL_SIZING_INVALID/);
    });

    it('rejects a SELL proposal carrying an SOL amount (contradictory sizing)', async () => {
      const bad: TradeProposal = {
        ...mkSellProposal(),
        amountSol: 0.02,
      };
      await expect(
        saveProp({
          id: randomUUID(),
          tradeRequestId: `tr:${randomUUID()}`,
          signalId: randomUUID(),
          proposal: bad,
          decision: mkDecision(),
          status: 'REJECTED',
          createdAt: Date.now(),
        }),
      ).rejects.toThrow(/PROPOSAL_SIZING_INVALID/);
    });

    it('rejects a zero-SOL BUY (zero is never a sizing instruction)', async () => {
      const bad: TradeProposal = { ...mkBuyProposal(), amountSol: 0 };
      await expect(
        saveProp({
          id: randomUUID(),
          tradeRequestId: `tr:${randomUUID()}`,
          signalId: randomUUID(),
          proposal: bad,
          decision: mkDecision(),
          status: 'REJECTED',
          createdAt: Date.now(),
        }),
      ).rejects.toThrow(/INVALID_AMOUNT_SOL/);
    });

    it('rejects a SELL with an out-of-range fraction', async () => {
      for (const bps of [0, -1, 10_001, 2.5]) {
        const bad: TradeProposal = { ...mkSellProposal(), sellPercentBps: bps };
        await expect(
          saveProp({
            id: randomUUID(),
            tradeRequestId: `tr:${randomUUID()}`,
            signalId: randomUUID(),
            proposal: bad,
            decision: mkDecision(),
            status: 'REJECTED',
            createdAt: Date.now(),
          }),
        ).rejects.toThrow(/INVALID_SELL_PERCENT_BPS/);
      }
    });

    it('returns an explicit absence result for a missing lookup', async () => {
      expect(await fixture.store.getById(randomUUID())).toBeNull();
      expect(await fixture.store.getByRequestId(`missing:${randomUUID()}`)).toBeNull();
    });

    it('updateStatus mutates only the status', async () => {
      const id = randomUUID();
      await saveProp({
        id,
        tradeRequestId: `tr:${id}`,
        signalId: randomUUID(),
        proposal: mkBuyProposal(),
        decision: mkDecision(),
        status: 'APPROVED',
        createdAt: Date.now(),
      });
      await fixture.store.updateStatus(id, 'EXECUTED');
      const loaded = await fixture.store.getById(id);
      expect(loaded!.status).toBe('EXECUTED');
      expect(loaded!.decision.allowed).toBe(true);
    });
  });
}

/**
 * MB-00B-R2 (B-13): a canonical booking carries EVERY authoritative field —
 * the store contract (and migration 019's database boundary) refuses partial
 * canonical evidence, so the fixture mirrors exactly what the canonical
 * bookkeeper writes (buildExecutionEvidence): BUY of 0.05 SOL trade
 * consideration for 100 tokens (6 decimals → 100000000 base units), zero
 * fee/rent, signed wallet delta.
 */
export const BOOKED_BUY_EVIDENCE: ExecutionFillEvidence = {
  filledAmountSol: '0.05',
  filledTokenAmount: '100',
  filledTokenAmountRaw: '100000000',
  fillSide: 'BUY',
  filledLamports: '50000000',
  feeLamports: '0',
  tokenDecimals: 6,
  considerationLamports: '50000000',
  rentLamports: '0',
  walletDeltaLamports: '-50000000',
  otherFlowLamports: '0',
  tokenDeltaRaw: '100000000',
};

export function defineExecutionStoreContract(
  backend: string,
  make: () => Promise<ExecutionStoreFixture>,
): void {
  describe(`ExecutionStore contract [${backend}] (MB-00A §7)`, () => {
    let fixture: ExecutionStoreFixture;

    beforeEach(async () => {
      fixture = await make();
    });

    afterEach(async () => {
      await fixture.dispose?.();
    });

    const exec = (o: Partial<StoredExecution> = {}): StoredExecution => ({
      id: o.id ?? randomUUID(),
      proposalId: o.proposalId ?? randomUUID(),
      tradeRequestId: o.tradeRequestId ?? `tr:${randomUUID()}`,
      txSignature: o.txSignature ?? `sig:${randomUUID()}`,
      status: o.status ?? 'SUBMITTED',
      error: o.error,
      executedAt: o.executedAt ?? Date.now(),
      bookedAt: o.bookedAt,
      bookingState: o.bookingState,
      fillEvidence: o.fillEvidence,
    });

    /** Materialize the proposal row the execution references (FK plumbing). */
    const saveExec = async (e: StoredExecution): Promise<void> => {
      await fixture.ensureProposalRef?.(e.proposalId, e.tradeRequestId);
      await fixture.store.save(e);
    };

    it('saves and retrieves by requestId, signature and id', async () => {
      const e = exec();
      await saveExec(e);
      expect((await fixture.store.getByRequestId(e.tradeRequestId))!.id).toBe(e.id);
      expect((await fixture.store.getBySignature(e.txSignature!))!.id).toBe(e.id);
      expect((await fixture.store.getById(e.id))!.id).toBe(e.id);
      expect(await fixture.store.getById(randomUUID())).toBeNull();
    });

    it('listPendingBookings returns CONFIRMED unbooked rows in deterministic, bounded order', async () => {
      const base = Date.now() - 60_000;
      const e1 = exec({ status: 'CONFIRMED', executedAt: base + 2_000 });
      const e2 = exec({ status: 'CONFIRMED', executedAt: base + 1_000 });
      const e3 = exec({ status: 'CONFIRMED', executedAt: base + 3_000 });
      await saveExec(e3);
      await saveExec(e1);
      await saveExec(e2);

      const pending = await fixture.store.listPendingBookings(10);
      expect(pending.map((x) => x.id)).toEqual([e2.id, e1.id, e3.id]); // executed_at ASC

      const bounded = await fixture.store.listPendingBookings(2);
      expect(bounded.map((x) => x.id)).toEqual([e2.id, e1.id]);

      // SUBMITTED / UNKNOWN rows are NOT pending bookings.
      await saveExec(exec({ status: 'SUBMITTED' }));
      await saveExec(exec({ status: 'UNKNOWN' }));
      expect((await fixture.store.listPendingBookings(10)).map((x) => x.id)).toEqual([
        e2.id, e1.id, e3.id,
      ]);
    });

    it('excludes previously booked executions from the repair queue', async () => {
      const e = exec({ status: 'CONFIRMED' });
      await saveExec(e);
      expect(await fixture.store.listPendingBookings(10)).toHaveLength(1);

      // MB-00B-R4 (migration 024): the initial canonical booking stamp
      // requires its agreeing CANONICAL ledger fill — the REAL booking shape.
      await fixture.seedCanonicalLedgerFill?.(e, BOOKED_BUY_EVIDENCE);
      await fixture.store.markBooked(e.id, BOOKED_BUY_EVIDENCE, Date.now());
      const pending = await fixture.store.listPendingBookings(10);
      expect(pending).toHaveLength(0); // verified booked → never re-booked
    });

    it('excludes classified rows (BOOKED_LEGACY, UNKNOWN quarantine) from the repair queue', async () => {
      // MB-00B-R4 (migration 024): the durable LEGACY class is CLOSED — a
      // postgres fixture cannot construct legacy evidence through any
      // legitimate write, so the classification-positive variant of this
      // contract runs only where legacy evidence is constructible; the
      // durable positive path is exercised against a real migration
      // sequence in the R4 suite (upgrade scratch database).
      if (fixture.legacyEvidenceSupported === false) return;
      const legacy = exec({ status: 'CONFIRMED' });
      // UNKNOWN is the quarantine classification migration 016 stamps onto
      // unverifiable historical rows; stores must surface it only through
      // listBookingQuarantine and never through the repair queue.
      const unknown = exec({ status: 'CONFIRMED', bookingState: 'UNKNOWN' });
      await saveExec(legacy);
      await saveExec(unknown);

      // MB-00B-R3 (migration 022): the classification is authorized by its
      // LEGACY ledger evidence — the fixture models the real precondition.
      await fixture.seedLegacyLedgerEvidence?.(legacy.tradeRequestId, legacy.txSignature ?? null);
      await fixture.store.markLegacyBooked(legacy.id);
      const quarantined = await fixture.store.listBookingQuarantine(10);
      expect(quarantined.map((x) => x.id)).toContain(unknown.id);
      expect(quarantined.map((x) => x.id)).not.toContain(legacy.id);

      // Neither may ever appear as pending booking work.
      const pending = await fixture.store.listPendingBookings(10);
      expect(pending.map((x) => x.id)).not.toContain(legacy.id);
      expect(pending.map((x) => x.id)).not.toContain(unknown.id);
    });

    it('markBooked persists fill evidence verbatim (round trip)', async () => {
      const e = exec({ status: 'CONFIRMED' });
      await saveExec(e);
      const bookedAt = Date.now();
      // MB-00B-R4 (migration 024): the canonical stamp requires its fill.
      await fixture.seedCanonicalLedgerFill?.(e, BOOKED_BUY_EVIDENCE);
      await fixture.store.markBooked(e.id, BOOKED_BUY_EVIDENCE, bookedAt);

      const loaded = (await fixture.store.getById(e.id))!;
      expect(loaded).not.toBeNull();
      expect(loaded.status).toBe('CONFIRMED');
      expect(loaded.bookingState).toBe('BOOKED');
      expect(loaded.bookedAt).not.toBeNull();
      expect(loaded.fillEvidence).toEqual(BOOKED_BUY_EVIDENCE);
    });

    it('markBooked identical replay is idempotent — evidence and timestamp unchanged (A-02)', async () => {
      const e = exec({ status: 'CONFIRMED' });
      await saveExec(e);
      const bookedAt = Date.now() - 5_000;
      // MB-00B-R4 (migration 024): the canonical stamp requires its fill.
      await fixture.seedCanonicalLedgerFill?.(e, BOOKED_BUY_EVIDENCE);
      await fixture.store.markBooked(e.id, BOOKED_BUY_EVIDENCE, bookedAt);
      const afterFirst = (await fixture.store.getById(e.id))!;

      // The SAME replay (same evidence, same claim) must resolve without
      // error and must not move any recorded value.
      // MB-00B-R4 (R4-03): the typed convergence — an identical replay is
      // explicitly ALREADY_BOOKED (persisted state verified), never a
      // silent void.
      await expect(
        fixture.store.markBooked(e.id, BOOKED_BUY_EVIDENCE, bookedAt),
      ).resolves.toEqual({ kind: 'ALREADY_BOOKED' });
      await expect(
        fixture.store.markBooked(e.id, BOOKED_BUY_EVIDENCE, Date.now()),
      ).resolves.toEqual({ kind: 'ALREADY_BOOKED' }); // fresh wall-clock claim ≠ contradiction

      const afterReplay = (await fixture.store.getById(e.id))!;
      expect(afterReplay.fillEvidence).toEqual(BOOKED_BUY_EVIDENCE);
      expect(afterReplay.bookedAt).toBe(afterFirst.bookedAt); // original preserved
      expect(afterReplay.bookingState).toBe('BOOKED');
    });

    it('markBooked contradictory replay throws a typed conflict and preserves the original evidence (A-02)', async () => {
      const e = exec({ status: 'CONFIRMED' });
      await saveExec(e);
      const first = Date.now() - 5_000;
      // MB-00B-R4 (migration 024): the canonical stamp requires its fill.
      await fixture.seedCanonicalLedgerFill?.(e, BOOKED_BUY_EVIDENCE);
      await fixture.store.markBooked(e.id, BOOKED_BUY_EVIDENCE, first);

      // A DIFFERENT fill claims the same execution: different SOL amount,
      // different token amount, different side. Must reject with the typed
      // error — never silently overwrite, never silently accept.
      const contradictory: ExecutionFillEvidence = {
        filledAmountSol: '999',
        filledTokenAmount: '999',
        filledTokenAmountRaw: '999999999',
        fillSide: 'SELL',
      };
      await expect(fixture.store.markBooked(e.id, contradictory, Date.now())).rejects.toThrow(
        BookingEvidenceConflictError,
      );

      const loaded = (await fixture.store.getById(e.id))!;
      expect(loaded.bookedAt).toBe(first); // original timestamp preserved
      expect(loaded.fillEvidence).toEqual(BOOKED_BUY_EVIDENCE); // original evidence verbatim
      expect(loaded.bookingState).toBe('BOOKED');

      // The typed error identifies the conflicting fields with recorded vs
      // replayed values (diagnosability without leaking evidence).
      let caught: unknown;
      try {
        await fixture.store.markBooked(e.id, contradictory, Date.now());
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BookingEvidenceConflictError);
      const fields = (caught as BookingEvidenceConflictError).conflicts.map((c) => c.field);
      expect([...fields].sort()).toEqual(
        ['filledAmountSol', 'filledTokenAmount', 'filledTokenAmountRaw', 'fillSide'].sort(),
      );
      expect((caught as BookingEvidenceConflictError).executionId).toBe(e.id);
      expect((caught as Error).message).toMatch(/^BOOKING_EVIDENCE_CONFLICT/);
    });

    it('markBooked: absence of a raw quantity in the replay is NOT a contradiction (A-02)', async () => {
      const e = exec({ status: 'CONFIRMED' });
      await saveExec(e);
      // MB-00B-R4 (migration 024): the canonical stamp requires its fill.
      await fixture.seedCanonicalLedgerFill?.(e, BOOKED_BUY_EVIDENCE);
      await fixture.store.markBooked(e.id, BOOKED_BUY_EVIDENCE, Date.now());

      // A replay that derives less information (no raw quantity) contradicts
      // nothing — the recorded raw value survives via COALESCE.
      await expect(
        fixture.store.markBooked(
          e.id,
          {
            filledAmountSol: '0.05',
            filledTokenAmount: '100',
            fillSide: 'BUY',
          },
          Date.now(),
        ),
      ).resolves.toEqual({ kind: 'ALREADY_BOOKED' }); // less information, not a contradiction

      const loaded = (await fixture.store.getById(e.id))!;
      expect(loaded.fillEvidence).toEqual(BOOKED_BUY_EVIDENCE); // raw kept verbatim
    });

    it('markBooked on an unknown execution is a no-op, not an error (A-02)', async () => {
      // A well-formed id that does not exist (the Postgres id column is UUID,
      // so the id must at least be castable — the contract under test is the
      // missing-row no-op, not identifier validation).
      // MB-00B-R4 (R4-03): a missing target is an explicit UNRESOLVED —
      // never a false success.
      await expect(
        fixture.store.markBooked(randomUUID(), BOOKED_BUY_EVIDENCE, Date.now()),
      ).resolves.toEqual({ kind: 'UNRESOLVED', reason: 'EXECUTION_NOT_FOUND' });
    });

    it('markLegacyBooked classifies WITHOUT fabricating a booking timestamp', async () => {
      // MB-00B-R4 (migration 024): durable positive classification requires
      // a REGISTERED legacy fill — constructible only through the real
      // migration sequence (the R4 upgrade suite). See the note above.
      if (fixture.legacyEvidenceSupported === false) return;
      const e = exec({ status: 'CONFIRMED' });
      await saveExec(e);
      // MB-00B-R3 (migration 022): the classification is authorized by its
      // LEGACY ledger evidence — the fixture models the real precondition
      // (a legacy fill for this trade request, as the canonical bookkeeper
      // verifies before its LEDGER verdict). The contract assertions are
      // unchanged: classification only, no fabricated timestamp/evidence.
      await fixture.seedLegacyLedgerEvidence?.(e.tradeRequestId, e.txSignature ?? null);
      await fixture.store.markLegacyBooked(e.id);
      const loaded = (await fixture.store.getById(e.id))!;
      expect(loaded.bookingState).toBe('BOOKED_LEGACY');
      expect(loaded.bookedAt ?? null).toBeNull(); // no fabricated timestamp
      expect(loaded.fillEvidence ?? null).toBeNull(); // no fabricated evidence
    });

    it('markLegacyBooked without ledger evidence is refused — no unauthorized legacy classification (migration 022)', async () => {
      const e = exec({ status: 'CONFIRMED' });
      await saveExec(e);
      // NO seedLegacyLedgerEvidence call: the row carries no legacy fill.
      await fixture.store.markLegacyBooked(e.id);
      const loaded = (await fixture.store.getById(e.id))!;
      // The classification is refused at the persistence boundary — the row
      // stays unclassified (the durable PostgreSQL trigger refuses with
      // 23514; the Postgres store's EXISTS guard and the in-memory witness
      // write nothing).
      expect(loaded.bookingState ?? null).toBeNull();
      expect(loaded.bookedAt ?? null).toBeNull();
    });

    it('markLegacyBooked with a MISMATCHED ledger signature is refused — the authorization is identity-bound (migration 023)', async () => {
      const e = exec({ status: 'CONFIRMED' });
      await saveExec(e);
      // A legacy fill exists FOR THE TRADE REQUEST but carries a DIFFERENT
      // signature than the classifying execution — migration 023 requires a
      // POSITIVE identity bind (exact signature match when both sides carry
      // one); a trade-request match alone is not evidence.
      await fixture.seedLegacyLedgerEvidence?.(e.tradeRequestId, `other:${randomUUID()}`);
      await fixture.store.markLegacyBooked(e.id);
      const loaded = (await fixture.store.getById(e.id))!;
      expect(loaded.bookingState ?? null).toBeNull(); // refused — zero rows written
      expect(loaded.bookedAt ?? null).toBeNull();
    });

    it('markLegacyBooked with an ANONYMOUS ledger fill (no signature) is refused (migration 023)', async () => {
      const e = exec({ status: 'CONFIRMED' });
      await saveExec(e);
      // A historical legacy fill with NO identity evidence (null signature,
      // no execution reference) authorizes only the one-time migration-
      // classified grandfathered rows — never a new non-grandfathered row.
      await fixture.seedLegacyLedgerEvidence?.(e.tradeRequestId, null);
      await fixture.store.markLegacyBooked(e.id);
      const loaded = (await fixture.store.getById(e.id))!;
      expect(loaded.bookingState ?? null).toBeNull(); // refused — zero rows written
      expect(loaded.bookedAt ?? null).toBeNull();
    });

    it('markBooked / markLegacyBooked never mutate a quarantined UNKNOWN row', async () => {
      const e = exec({ status: 'CONFIRMED', bookingState: 'UNKNOWN' });
      await saveExec(e);

      // Even CONTRADICTORY evidence must be a silent no-op on a quarantined
      // row: the quarantine check precedes conflict detection — an attempt
      // to book a quarantined row is neither an error nor a write (A-02).
      await fixture.store.markBooked(e.id, BOOKED_BUY_EVIDENCE, Date.now());
      await fixture.store.markBooked(
        e.id,
        { filledAmountSol: '999', filledTokenAmount: '999', fillSide: 'SELL' },
        Date.now(),
      );
      await fixture.store.markLegacyBooked(e.id);

      const loaded = (await fixture.store.getById(e.id))!;
      expect(loaded.bookingState).toBe('UNKNOWN'); // quarantine preserved
      expect(loaded.bookedAt ?? null).toBeNull(); // no evidence attached
      expect(loaded.fillEvidence ?? null).toBeNull();
    });

    it('listUnresolved returns SUBMITTED/UNKNOWN rows bounded, oldest first', async () => {
      const base = Date.now() - 60_000;
      const a = exec({ status: 'SUBMITTED', executedAt: base + 1_000 });
      const b = exec({ status: 'UNKNOWN', executedAt: base + 2_000 });
      const c = exec({ status: 'SUBMITTED', executedAt: base + 3_000 });
      await saveExec(c);
      await saveExec(b);
      await saveExec(a);
      const rows = await fixture.store.listUnresolved(2);
      expect(rows.map((x) => x.id)).toEqual([a.id, b.id]);
    });
  });
}
