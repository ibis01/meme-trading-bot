import {
  AddressLookupTableAccount,
  Keypair,
  PublicKey,
  VersionedTransaction,
  VersionedMessage,
} from '@solana/web3.js';
import bs58 from 'bs58';
import { createHash } from 'crypto';
import { config } from '../config';
import { ExecutionProvider, ExecutionRequest, ExecutionOutcome } from './types';
import { JupiterClient, SOL_MINT, JupiterError } from './jupiter';
import { SolanaRpcClient } from '../data/solanaRpc';
import {
  validateSwapTxShape,
  SwapInstruction,
} from './txGuard';
import { deriveExactFillFromTransaction, DerivableTransaction } from './fillDerivation';
import { exactLamportsFromDisplay } from '../financial/exact';
import { logger } from '../utils/logger';
import { TransactionAttemptStore } from '../state/txAttempts';

/**
 * Rule 11 live execution pipeline:
 *   QUOTE → VALIDATE → (BUILD+SIGN) → SIMULATE → CHECK RISK (executor) →
 *   SIGN → SUBMIT → CONFIRM → VERIFY STATE.
 *
 * Four-state mapping (Rule 24 — src/execution/types.ts):
 *   FAILED    — definitive pre-submit failure (quote, build, simulate, send
 *               rejected by RPC) or the tx landed and failed on-chain. The
 *               lock stays held; a retry would be a NEW submission.
 *   UNKNOWN   — ambiguous state: network error mid-submit, or a confirmed tx
 *               whose fill amounts could not be verified. Lock stays held,
 *               reconciliation resolves it later. NEVER auto-retry.
 *   SUBMITTED — in flight, not yet confirmed within the confirm window.
 *               Reconcile later.
 *   CONFIRMED — verified on-chain with REAL fill amounts derived from the
 *               transaction's balance deltas (never the quote — Rule 30:
 *               the chain is the source of truth, not the router).
 *
 * Rule 12: the wallet key is parsed once at construction, used only to sign,
 * and NEVER logged, serialized, or persisted anywhere.
 */

export interface LiveExecutionProviderDeps {
  jupiter: JupiterClient;
  rpc: SolanaRpcClient;
  wallet: Keypair;
  /** Quote staleness budget (Rule 11: never submit a stale quote). */
  maxQuoteAgeMs: number;
  confirmTimeoutMs: number;
  confirmPollMs: number;
  commitment?: 'processed' | 'confirmed' | 'finalized';
  /** Injectable clock/sleep for deterministic tests. */
  now?: () => number;
  sleepImpl?: (ms: number) => Promise<void>;
  /**
   * MB-00C: the durable pre-broadcast attempt ledger. REQUIRED for live
   * broadcast (assertEnabled refuses a live provider without it): the
   * provider records MESSAGE_BUILT → SIGNED → BROADCAST_STARTED →
   * SIGNATURE_RETURNED into it — BROADCAST_STARTED is persisted BEFORE the
   * send call and a failed persistence REFUSES the send, so a lower phase
   * provably never broadcast and a restart resumes with the same identity.
   * Signed material is never persisted (Rule 12) — only the sha256 of the
   * UNSIGNED message and the returned signature.
   */
  attempts?: TransactionAttemptStore;
}

export class LiveExecutionProvider implements ExecutionProvider {
  readonly name = 'live';
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly decimalsCache = new Map<string, number>();

  constructor(private readonly deps: LiveExecutionProviderDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleepImpl ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  assertEnabled(): void {
    if (config.TRADING_MODE !== 'live') {
      throw new Error('LIVE_PROVIDER_REQUIRES_TRADING_MODE_LIVE');
    }
    if (!config.WALLET_PRIVATE_KEY) {
      throw new Error('LIVE_PROVIDER_MISSING_WALLET_PRIVATE_KEY');
    }
    // MB-00C (fail-closed): a live broadcast may NEVER run without the
    // durable pre-broadcast attempt ledger — a broadcast without a durable
    // identity is an unrecoverable blind spot after any crash. The
    // composition roots always wire it; its absence is a misconfigured
    // composition and refuses every broadcast.
    if (!this.deps.attempts) {
      throw new Error('LIVE_BROADCAST_ATTEMPT_LEDGER_REQUIRED');
    }
    // MB-00C-R1 (C-05 item 10, fail-closed): a live broadcast may NEVER run
    // on a NON-DURABLE attempt ledger — an in-memory identity would evaporate
    // on restart and re-open the MB-00C blind spot.
    if (this.deps.attempts.durable !== true) {
      throw new Error('LIVE_BROADCAST_ATTEMPT_LEDGER_NOT_DURABLE');
    }
  }

  /** MB-00C: the PUBLIC wallet identity for the attempt ledger (never a secret). */
  publicIdentity(): string {
    return this.deps.wallet.publicKey.toBase58();
  }

  async execute(req: ExecutionRequest): Promise<ExecutionOutcome> {
    let broadcastSignature: string | null = null;
    const fail = (status: 'FAILED' | 'UNKNOWN' | 'SUBMITTED', error: string): ExecutionOutcome => ({
      txSignature: broadcastSignature ?? '',
      filledAmountSol: 0,
      filledTokenAmount: 0,
      filledPriceUsd: 0,
      status,
      error,
    });

    // ── Stage 1: QUOTE (fresh, exact-in) ────────────────────────────────
    const isBuy = req.side === 'BUY';
    const inputMint = isBuy ? SOL_MINT : req.tokenMint;
    const outputMint = isBuy ? req.tokenMint : SOL_MINT;

    let amountRaw: string;
    let tokenDecimals: number | null = null;
    if (isBuy) {
      // MB-00A: BUY sizing is mandatory and must be a finite positive SOL
      // amount (the sizing contract is re-checked here, fail closed).
      // MB-00B: EXACT lamports or reject — the SOL amount is converted via
      // exact decimal-string arithmetic, never float multiplication; a
      // value finer than one lamport is rejected instead of rounded.
      const amountSol = req.amountSol;
      if (amountSol === undefined || !Number.isFinite(amountSol) || amountSol <= 0) {
        logger.error({ event: 'LIVE_EXECUTION_FAILED', tradeRequestId: req.tradeRequestId, reason: 'UNSAFE_SOL_AMOUNT', amountSol }, 'Unsafe SOL amount for BUY');
        return fail('FAILED', 'UNSAFE_SOL_AMOUNT');
      }
      const lamportsExact = exactLamportsFromDisplay(amountSol);
      if (lamportsExact === null) {
        logger.error({ event: 'LIVE_EXECUTION_FAILED', tradeRequestId: req.tradeRequestId, reason: 'UNSAFE_SOL_AMOUNT', amountSol }, 'SOL amount not exactly representable in lamports for BUY');
        return fail('FAILED', 'UNSAFE_SOL_AMOUNT');
      }
      amountRaw = lamportsExact.toString();
    } else {
      // SELL: raw units. MB-00B: the executor supplies EXACT base units
      // (tokenAmountRaw, computed by integer bps arithmetic from the
      // authoritative position) — they are preferred and never re-derived
      // through float multiplication. The legacy float tokenAmount is
      // converted exact-or-reject (finer than one base unit is rejected,
      // never rounded). Decimals come from the chain (never guessed).
      if (!req.tokenAmountRaw && (!req.tokenAmount || !(req.tokenAmount > 0))) {
        return fail('FAILED', 'SELL_NO_TOKEN_AMOUNT');
      }
      tokenDecimals = await this.getTokenDecimals(req.tokenMint);
      if (tokenDecimals === null) {
        return fail('FAILED', 'TOKEN_DECIMALS_UNAVAILABLE');
      }
      if (req.tokenAmountRaw !== undefined) {
        if (!/^\d+$/.test(req.tokenAmountRaw) || BigInt(req.tokenAmountRaw) <= 0n) {
          logger.error(
            { event: 'LIVE_EXECUTION_FAILED', tradeRequestId: req.tradeRequestId, reason: 'UNSAFE_TOKEN_RAW_AMOUNT', tokenAmountRaw: req.tokenAmountRaw, decimals: tokenDecimals },
            'Unsafe raw token amount for SELL',
          );
          return fail('FAILED', 'UNSAFE_TOKEN_RAW_AMOUNT');
        }
        amountRaw = req.tokenAmountRaw;
      } else {
        const converted = exactTokenUnitsFromDisplayString(
          req.tokenAmount!.toString(),
          tokenDecimals,
        );
        if (converted === null || converted <= 0n) {
          logger.error(
            { event: 'LIVE_EXECUTION_FAILED', tradeRequestId: req.tradeRequestId, reason: 'UNSAFE_TOKEN_RAW_AMOUNT', tokenAmount: req.tokenAmount, decimals: tokenDecimals },
            'Token amount not exactly representable in base units for SELL',
          );
          return fail('FAILED', 'UNSAFE_TOKEN_RAW_AMOUNT');
        }
        amountRaw = converted.toString();
      }
    }

    let quote;
    const quoteFetchedAt = this.now();
    try {
      quote = await this.deps.jupiter.getQuote({
        inputMint,
        outputMint,
        amountRaw,
        slippageBps: req.maxSlippageBps,
      });
    } catch (err) {
      const reason = err instanceof JupiterError ? `JUPITER_QUOTE_FAILED:${err.message}` : `JUPITER_QUOTE_FAILED:${String(err)}`;
      logger.error({ event: 'LIVE_EXECUTION_FAILED', tradeRequestId: req.tradeRequestId, reason }, 'Jupiter quote failed');
      return fail('FAILED', reason);
    }

    // ── Stage 2: VALIDATE (price impact + freshness) ───────────────────
    // Audit fix #1 (CRITICAL, fail closed): missing or malformed price-impact
    // evidence can NEVER pass the gate. The old code coerced absent data to
    // 0 bps and let unparseable values (null) through — a corrupted or
    // hostile quote silently bypassed the capital-protection gate.
    const impactBps = parsePriceImpactBps(quote.priceImpactPct);
    if (impactBps === null) {
      logger.warn(
        { event: 'LIVE_EXECUTION_FAILED', tradeRequestId: req.tradeRequestId, reason: 'PRICE_IMPACT_UNAVAILABLE', raw: quote.priceImpactPct },
        'Quote price impact missing/malformed — failing closed pre-submit',
      );
      return fail('FAILED', 'PRICE_IMPACT_UNAVAILABLE');
    }
    if (impactBps > req.maxPriceImpactBps) {
      logger.warn(
        { event: 'LIVE_EXECUTION_FAILED', tradeRequestId: req.tradeRequestId, reason: 'PRICE_IMPACT_EXCEEDED', impactBps, maxPriceImpactBps: req.maxPriceImpactBps },
        'Quote price impact exceeds the gate — rejecting pre-submit',
      );
      return fail('FAILED', `PRICE_IMPACT_EXCEEDED:${impactBps}bps`);
    }

    // ── Stage 3: BUILD (Jupiter /swap) + SIGN ──────────────────────────
    let swapTx;
    try {
      swapTx = await this.deps.jupiter.getSwap({
        quote,
        userPublicKey: this.deps.wallet.publicKey.toBase58(),
      });
    } catch (err) {
      const reason = err instanceof JupiterError ? `JUPITER_SWAP_BUILD_FAILED:${err.message}` : `JUPITER_SWAP_BUILD_FAILED:${String(err)}`;
      logger.error({ event: 'LIVE_EXECUTION_FAILED', tradeRequestId: req.tradeRequestId, reason }, 'Jupiter swap build failed');
      return fail('FAILED', reason);
    }

    let signedTxB64: string;
    /** MB-00C-R1 (C-04): the locally derived signature of the signed tx. */
    let localSignature: string | null = null;
    try {
      const tx = VersionedTransaction.deserialize(Buffer.from(swapTx.swapTransaction, 'base64'));

      // ── Stage 3.5: TX GUARD (audit fix #2, CRITICAL — fail closed).
      // The transaction is UNTRUSTED INPUT. Validate programs, signers, fee
      // payer and token-account instructions BEFORE the key touches it.
      const guard = await this.guardSwapTransaction(tx);
      if (!guard.ok) {
        logger.error(
          { event: 'LIVE_EXECUTION_FAILED', tradeRequestId: req.tradeRequestId, reason: 'TX_GUARD_REJECTED', detail: guard.reason },
          'Swap transaction failed the instruction guard — refusing to sign',
        );
        return fail('FAILED', `TX_GUARD_REJECTED:${guard.reason}`);
      }

      // ── MB-00C Stage 3.6: durable MESSAGE_BUILT identity — the sha256 of
      // the UNSIGNED message binds the attempt to the exact payload before
      // the key ever touches it. A failed persistence REFUSES to proceed
      // (pre-broadcast: nothing was sent, the refusal is safe).
      const builtReason = await this.recordAttemptProgressionById(req, 'MESSAGE_BUILT', {
        messageHash: createHash('sha256')
          .update(Buffer.from(tx.message.serialize()))
          .digest('hex'),
      });
      if (builtReason !== null) {
        return fail('FAILED', builtReason);
      }

      tx.sign([this.deps.wallet]);

      // ── MB-00C-R1 Stage 3.7 (C-04): extract and durably bind the LOCAL
      // transaction signature BEFORE the broadcast authorization. A locally
      // signed transaction is NOT proof that a broadcast occurred — but its
      // signature IS the recovery identifier when the process crashes before
      // the RPC reply. The expected signer is validated against the wallet
      // identity; the signed material itself is NEVER logged, serialized or
      // persisted anywhere (Rule 12) — only the PUBLIC signature and the
      // recent blockhash validity metadata.
      const anyMsg = tx.message as unknown as { staticAccountKeys?: PublicKey[]; accountKeys?: PublicKey[] };
      const signerKey = anyMsg.staticAccountKeys?.[0]?.toBase58() ?? anyMsg.accountKeys?.[0]?.toBase58();
      if (!signerKey || signerKey !== this.deps.wallet.publicKey.toBase58()) {
        logger.error(
          { event: 'LIVE_EXECUTION_FAILED', tradeRequestId: req.tradeRequestId, reason: 'EXPECTED_SIGNER_MISMATCH' },
          'The signed transaction fee payer does not match the wallet identity — refusing (fail closed)',
        );
        return fail('FAILED', 'EXPECTED_SIGNER_MISMATCH');
      }
      // VersionedTransaction.signatures is the raw signature byte array
      // aligned with the message's static account keys — index 0 is the fee
      // payer (validated against the wallet identity above).
      const localSigBytes: Uint8Array | null = tx.signatures[0] ?? null;
      if (!localSigBytes || localSigBytes.length === 0 || localSigBytes.every((b: number) => b === 0)) {
        logger.error(
          { event: 'LIVE_EXECUTION_FAILED', tradeRequestId: req.tradeRequestId, reason: 'LOCAL_SIGNATURE_UNAVAILABLE' },
          'The locally derived transaction signature is unavailable/placeholder — refusing to broadcast an identity-less transaction',
        );
        return fail('FAILED', 'LOCAL_SIGNATURE_UNAVAILABLE');
      }
      localSignature = bs58.encode(localSigBytes);
      const recentBlockhash = tx.message.recentBlockhash;

      // ── MB-00C-R1 Stage 3.8: durable SIGNED progression with the LOCAL
      // signature evidence (set-once) + the recent blockhash. A failed
      // persistence REFUSES to proceed (pre-broadcast: nothing was sent).
      const signedReason = await this.recordAttemptProgressionById(req, 'SIGNED', {
        signature: localSignature,
        recentBlockhash,
      });
      if (signedReason !== null) {
        return fail('FAILED', signedReason);
      }

      signedTxB64 = Buffer.from(tx.serialize()).toString('base64');
    } catch (err) {
      logger.error({ event: 'LIVE_EXECUTION_FAILED', tradeRequestId: req.tradeRequestId, reason: 'TX_DESERIALIZE_OR_SIGN_FAILED', err }, 'Failed to deserialize/sign the swap transaction');
      return fail('FAILED', 'TX_DESERIALIZE_OR_SIGN_FAILED');
    }

    // Quote staleness gate (Rule 11): if building took longer than the budget,
    // the quote is stale — reject before any simulation/submit.
    if (this.now() - quoteFetchedAt > this.deps.maxQuoteAgeMs) {
      return fail('FAILED', 'QUOTE_STALE');
    }

    // ── Stage 4: SIMULATE (mandatory, Rule 11) ───────────────────────
    const sim = await this.deps.rpc.simulateTransaction(signedTxB64);
    if (sim === null) {
      // RPC unreachable — we cannot prove the tx would fail, and we have not
      // submitted. Definitive enough: refuse to submit on an unverifiable tx.
      return fail('FAILED', 'SIMULATION_UNAVAILABLE');
    }
    if (sim.err !== null && sim.err !== undefined) {
      logger.warn(
        { event: 'LIVE_EXECUTION_FAILED', tradeRequestId: req.tradeRequestId, reason: 'SIMULATION_REJECTED', simErr: sim.err },
        'Simulation rejected the transaction pre-submit',
      );
      return fail('FAILED', `SIMULATION_REJECTED:${JSON.stringify(sim.err).slice(0, 200)}`);
    }

    // ── Stage 4.5: FINAL FRESHNESS RECHECK (audit fix #6). Simulation can
    // burn most of the staleness budget; the submit decision uses the
    // freshest possible age so an expired quote is NEVER broadcast.
    if (this.now() - quoteFetchedAt > this.deps.maxQuoteAgeMs) {
      logger.warn(
        { event: 'LIVE_EXECUTION_FAILED', tradeRequestId: req.tradeRequestId, reason: 'QUOTE_STALE_AT_SUBMIT' },
        'Quote expired during simulation — refusing to submit a stale quote',
      );
      return fail('FAILED', 'QUOTE_STALE_AT_SUBMIT');
    }

    // ── Stage 5: SUBMIT ──────────────────────────────────────────────
    // MB-00C-R1 (C-01): the EXCLUSIVE, ATOMIC broadcast authorization. When
    // the durable attempt ledger is wired, the send happens ONLY after a
    // WINNING claimBroadcast compare-and-set bound to the exact immutable
    // attempt id AND the exact local signature — the authority is NEVER
    // resolved by looking up the latest tradeRequestId, a duplicate
    // transition never grants another authorization, and terminal / released
    // / quarantined / stale / mismatched attempts refuse BEFORE the RPC.
    if (this.deps.attempts) {
      if (!req.attemptId || localSignature === null) {
        logger.error(
          { event: 'ATTEMPT_IDENTITY_REQUIRED', tradeRequestId: req.tradeRequestId },
          'The attempt ledger is wired but the ExecutionRequest carries no attemptId — the broadcast authority cannot be bound (MB-00C-R1 C-01)',
        );
        return fail('FAILED', 'ATTEMPT_IDENTITY_REQUIRED');
      }
      const claim = await this.deps.attempts.claimBroadcast(req.attemptId, localSignature, Date.now());
      if (!claim.granted) {
        logger.error(
          {
            event: 'BROADCAST_CLAIM_REFUSED',
            tradeRequestId: req.tradeRequestId,
            attemptId: req.attemptId,
            reason: claim.refusalReason,
          },
          'Broadcast authorization REFUSED — this worker did not win the exclusive claim (no RPC call issued; MB-00C-R1 C-01)',
        );
        const claimedPhase = claim.attempt?.phase;
        if (claimedPhase && ['BROADCAST_STARTED','SIGNATURE_RETURNED','AMBIGUOUS','QUARANTINED'].includes(claimedPhase)) {
          broadcastSignature = claim.attempt?.signature ?? null;
          return fail('UNKNOWN', `BROADCAST_CLAIM_REFUSED:${claim.refusalReason ?? 'UNAVAILABLE'}`);
        }
        return fail('FAILED', `BROADCAST_CLAIM_REFUSED:${claim.refusalReason ?? 'UNAVAILABLE'}`);
      }
    }

    // MB-00C-R1 (C-02): the send returns a DISCRIMINATED outcome — never a
    // nullable maybe-failed. Gateway failures, disconnects, malformed
    // responses and uncertain provider errors are AMBIGUOUS (the submission
    // may have landed): UNKNOWN, never a fabricated FAILED, never assumed
    // zero fees. Only documented authoritative node rejections are definitive.
    // A winning claim means the signed identity is authoritative even when
    // the RPC response is lost. Never return a blank post-claim signature.
    broadcastSignature = localSignature;
    const sendOutcome = await this.deps.rpc.sendTransactionOutcome(signedTxB64, { skipPreflight: true, maxRetries: 0 });
    if (sendOutcome.kind === 'DEFINITIVELY_REJECTED') {
      logger.warn(
        {
          event: 'LIVE_EXECUTION_FAILED',
          tradeRequestId: req.tradeRequestId,
          reason: 'SEND_REJECTED_BY_RPC',
          detail: sendOutcome.reason,
          evidence: sendOutcome.evidence,
        },
        'RPC authoritatively rejected the submission (documented evidence carried)',
      );
      return fail('UNKNOWN', `SEND_REJECTED_UNVERIFIED:${sendOutcome.reason}`);
    }
    if (sendOutcome.kind === 'AMBIGUOUS') {
      logger.error(
        {
          event: 'EXECUTION_UNKNOWN',
          tradeRequestId: req.tradeRequestId,
          reason: sendOutcome.reason,
          evidence: sendOutcome.evidence,
        },
        'Send outcome AMBIGUOUS — the submission may have landed; exposure protection retained, automatic replacement prohibited (MB-00C-R1 C-02)',
      );
      return fail('UNKNOWN', `SEND_OUTCOME_AMBIGUOUS:${sendOutcome.reason}`);
    }
    const signature = sendOutcome.signature;

    // MB-00C-R1 (C-04): the RPC-returned signature MUST equal the locally
    // derived signature. A mismatch means two identities claim one attempt —
    // the attempt is quarantined and the outcome stays ambiguous (the local
    // signature may still be the landed one).
    if (localSignature !== null && signature !== localSignature) {
      logger.error(
        {
          event: 'SIGNATURE_MISMATCH_LOCAL_VS_RPC',
          tradeRequestId: req.tradeRequestId,
          attemptId: req.attemptId,
        },
        'The RPC-returned signature differs from the locally derived signature — quarantining the attempt and returning UNKNOWN (never a fabricated FAILED)',
      );
      if (this.deps.attempts && req.attemptId) {
        try {
          await this.deps.attempts.quarantineAttempt(req.attemptId, 'SIGNATURE_MISMATCH_LOCAL_VS_RPC', Date.now());
        } catch (qErr) {
          logger.error({ event: 'ATTEMPT_QUARANTINE_FAILED', attemptId: req.attemptId, err: qErr }, 'Failed to quarantine the mismatched-signature attempt — the contradiction stays an unresolved obligation');
        }
      }
      return fail('UNKNOWN', 'SIGNATURE_MISMATCH_LOCAL_VS_RPC');
    }

    // MB-00C-R1 (C-04): the returned signature equals the locally derived one
    // (verified above) — the SIGNATURE_RETURNED progression is an idempotent
    // bind of the SAME value. Best-effort: the transaction is already on the
    // network — a persistence failure here cannot be refused, it is logged
    // and healed by the executor's binding + the recovery pass.
    if (this.deps.attempts && req.attemptId) {
      const signatureReason = await this.recordAttemptProgressionById(req, 'SIGNATURE_RETURNED', { signature });
      if (signatureReason !== null) {
        logger.error(
          {
            event: 'ATTEMPT_SIGNATURE_PERSIST_FAILED',
            tradeRequestId: req.tradeRequestId,
            signature,
            reason: signatureReason,
          },
          'The returned signature could not be persisted on the attempt — the execution binding and the recovery pass converge the identity; the LOCAL signature is already durable (MB-00C-R1 C-04)',
        );
      }
    }

    // ── Stage 6: CONFIRM (bounded polling) ───────────────────────────
    const deadline = this.now() + this.deps.confirmTimeoutMs;
    const commitment = this.deps.commitment ?? 'confirmed';
    while (this.now() < deadline) {
      await this.sleep(this.deps.confirmPollMs);
      const statuses = await this.deps.rpc.getSignatureStatuses([signature]);
      if (statuses === null) continue; // transient RPC error — keep polling
      const st = statuses[0];
      if (st === null) continue; // not yet seen — keep polling
      if (statusRank(st.confirmationStatus) < statusRank(commitment)) continue;
      if (st.err !== null && st.err !== undefined) {
        // Landed and failed on-chain. Definitive: FAILED (lock retained).
        // MB-00B-R2 (B-14): the failed transaction still paid its fee —
        // best-effort fetch of the failed tx's meta.fee so the exact
        // expense can be recorded immutably (unavailable fee = no record,
        // never an estimate).
        let failedFeeLamports: string | undefined;
        let verifiedFailedAtMs: number | undefined;
        try {
          const failedTx = (await this.deps.rpc.getTransaction(signature, {
            encoding: 'jsonParsed',
            commitment: this.deps.commitment ?? 'confirmed',
            maxSupportedTransactionVersion: 1,
          })) as LiveTransaction | null;
          if (failedTx?.meta && typeof failedTx.meta.fee === 'number' && Number.isSafeInteger(failedTx.meta.fee) && failedTx.meta.fee >= 0) {
            failedFeeLamports = String(failedTx.meta.fee);
            // MB-00B-R3 (finding 3): blockTime is the TOP-LEVEL field of the
            // getTransaction response — never meta.blockTime (which does not
            // exist). When the RPC supplies no blockTime the uncertainty is
            // PRESERVED: verifiedFailedAtMs stays absent and the observation
            // time is NEVER labeled as chain-verified time.
            const blockTime = failedTx.blockTime;
            if (typeof blockTime === 'number' && Number.isFinite(blockTime) && blockTime > 0) {
              verifiedFailedAtMs = blockTime * 1000;
            }
          }
        } catch {
          // Fee evidence unavailable — the expense is simply not recorded.
        }
        logger.warn(
          { event: 'LIVE_EXECUTION_FAILED', tradeRequestId: req.tradeRequestId, reason: 'ONCHAIN_FAILED', signature, err: st.err },
          'Transaction landed but failed on-chain',
        );
        return {
          ...fail('FAILED', `ONCHAIN_FAILED:${JSON.stringify(st.err).slice(0, 200)}`),
          txSignature: signature,
          ...(failedFeeLamports !== undefined ? { failedFeeLamports, verifiedFailedAtMs } : {}),
        };
      }
      const rank = statusRank(st.confirmationStatus);
      if (rank >= statusRank(commitment)) {
        // ── Stage 7: VERIFY STATE (derive REAL fills from the chain) ───
        return await this.verifyFill(req, signature, isBuy, tokenDecimals, fail);
      }
      // processed but not confirmed yet — keep polling
    }

    logger.warn(
      { event: 'EXECUTION_SUBMITTED', tradeRequestId: req.tradeRequestId, signature },
      'Confirm window elapsed — reconciler will resolve',
    );
    return {
      txSignature: signature,
      filledAmountSol: 0,
      filledTokenAmount: 0,
      filledPriceUsd: 0,
      status: 'SUBMITTED',
    };
  }

  private async verifyFill(
    req: ExecutionRequest,
    signature: string,
    isBuy: boolean,
    tokenDecimals: number | null,
    fail: (status: 'FAILED' | 'UNKNOWN' | 'SUBMITTED', error: string) => ExecutionOutcome,
  ): Promise<ExecutionOutcome> {
    const tx = (await this.deps.rpc.getTransaction(signature, {
      encoding: 'jsonParsed',
      commitment: this.deps.commitment ?? 'confirmed',
      maxSupportedTransactionVersion: 1,
    })) as LiveTransaction | null;

    if (!tx || !tx.meta) {
      // Confirmed by status but the tx body is unavailable (lagging RPC).
      // Without real fill amounts we must NOT book anything (Rule 30).
      return fail('UNKNOWN', 'VERIFY_TX_UNAVAILABLE');
    }
    if (tx.meta.err) {
      // MB-00B-R2 (B-14): verified exact fee expense of the failed
      // transaction (meta.fee), attached to the FAILED outcome so the
      // executor can record it immutably — no position is ever created for
      // a failed trade. MB-00B-R3 (finding 3): the chain-verified failure
      // time comes ONLY from the TOP-LEVEL blockTime field; absent stays
      // absent (the observation time is never labeled chain-verified).
      const failedFeeLamports =
        typeof tx.meta.fee === 'number' && Number.isSafeInteger(tx.meta.fee) && tx.meta.fee >= 0
          ? String(tx.meta.fee)
          : undefined;
      const blockTime = tx.blockTime;
      const verifiedFailedAtMs =
        typeof blockTime === 'number' && Number.isFinite(blockTime) && blockTime > 0
          ? blockTime * 1000
          : undefined;
      return {
        ...fail('FAILED', 'ONCHAIN_FAILED_VERIFY'),
        txSignature: signature,
        ...(failedFeeLamports !== undefined
          ? {
              failedFeeLamports,
              ...(verifiedFailedAtMs !== undefined ? { verifiedFailedAtMs } : {}),
            }
          : {}),
      };
    }

    const walletAddress = this.deps.wallet.publicKey.toBase58();
    const keys = tx.transaction?.message?.accountKeys ?? [];
    const walletIdx = keys.findIndex((k) =>
      typeof k === 'string' ? k === walletAddress : k.pubkey === walletAddress,
    );
    if (walletIdx < 0) {
      return fail('UNKNOWN', 'VERIFY_WALLET_NOT_IN_TX');
    }

    // ── SOL/token fill accounting — MB-00B EXACT derivation ─────
    // The canonical exact derivation (shared with the delayed
    // reconciliation path) produces integer lamports and integer base
    // units: consideration (trade-only SOL), fee, rent, token raw — no
    // float ever touches an authoritative amount. The float fields below
    // are display-only conversions of the exact values.
    const decimals = tokenDecimals ?? (await this.getTokenDecimals(req.tokenMint));
    if (decimals === null) {
      return fail('UNKNOWN', 'VERIFY_DECIMALS_UNAVAILABLE');
    }
    const exact = deriveExactFillFromTransaction(tx as DerivableTransaction, {
      walletAddress,
      tokenMint: req.tokenMint,
      isBuy,
      decimals,
    });
    if (!exact.ok) {
      // Every derivation refusal keeps the execution unresolved — never a
      // bare CONFIRMED without bookable exact amounts (fail-closed).
      logger.error(
        { event: 'EXECUTION_UNKNOWN', tradeRequestId: req.tradeRequestId, signature, error: exact.error },
        'Verified tx could not yield exact fill amounts — NOT booking a fabricated position',
      );
      return fail('UNKNOWN', exact.error);
    }

    logger.info(
      { event: 'LIVE_EXECUTION_CONFIRMED', tradeRequestId: req.tradeRequestId, signature, filledAmountSol: exact.amountSol, filledTokenAmount: exact.tokenAmount, considerationLamports: exact.considerationLamports, tokenQuantityRaw: exact.tokenQuantityRaw },
      'Live execution confirmed and verified on-chain (exact amounts)',
    );
    // MB-00B-R1 (B-08) + MB-00B-R3 (finding 3): chain-verified execution
    // time comes from the TOP-LEVEL blockTime field of the getTransaction
    // response (never meta.blockTime — that field does not exist; reading
    // it silently discarded the chain's verified time). Absent stays
    // absent (never fabricated, never the observation time).
    const blockTime = tx.blockTime;
    return {
      txSignature: signature,
      filledAmountSol: exact.amountSol,
      filledTokenAmount: exact.tokenAmount,
      filledPriceUsd: 0,
      status: 'CONFIRMED',
      considerationLamports: exact.considerationLamports,
      feeLamports: exact.feeLamports,
      rentLamports: exact.rentLamports,
      walletDeltaLamports: exact.walletDeltaLamports,
      otherAttributedNetFlowLamports: exact.otherAttributedNetFlowLamports,
      tokenQuantityRaw: exact.tokenQuantityRaw,
      tokenDeltaRaw: exact.tokenDeltaRaw,
      tokenDecimals: exact.tokenDecimals,
      ...(typeof blockTime === 'number' && Number.isFinite(blockTime) && blockTime > 0
        ? { verifiedExecutedAtMs: blockTime * 1000 }
        : {}),
    };
  }

  /**
   * MB-00C-R1 (C-01): records one lifecycle progression on the EXACT attempt
   * id carried by the ExecutionRequest — broadcast authority is NEVER
   * resolved by looking up the latest tradeRequestId (a stale worker can
   * never touch a replacement attempt's row). Returns a fail-closed refusal
   * reason, or null on success. Unwired ledger = the pre-MB-00C behavior
   * (null) — but a WIRED ledger without the executor's PREPARED row is a
   * contract violation and refuses the broadcast step
   * (ATTEMPT_IDENTITY_MISSING).
   */
  private async recordAttemptProgressionById(
    req: ExecutionRequest,
    phase: 'MESSAGE_BUILT' | 'SIGNED' | 'SIGNATURE_RETURNED',
    payload?: { messageHash?: string; signature?: string; recentBlockhash?: string },
  ): Promise<string | null> {
    if (!this.deps.attempts) return null;
    if (!req.attemptId) {
      logger.error(
        { event: 'ATTEMPT_IDENTITY_MISSING', tradeRequestId: req.tradeRequestId, phase },
        'The attempt ledger is wired but the ExecutionRequest carries no attemptId — refusing the progression (the executor must prepare the attempt and pass its id)',
      );
      return 'ATTEMPT_IDENTITY_MISSING';
    }
    try {
      await this.deps.attempts.recordProgression(req.attemptId, phase, payload, Date.now());
      return null;
    } catch (err) {
      logger.error(
        { event: 'ATTEMPT_PROGRESSION_FAILED', tradeRequestId: req.tradeRequestId, attemptId: req.attemptId, phase, err },
        'Attempt progression persistence failed — refusing to advance the broadcast (fail closed; the attempt identity stays resumable)',
      );
      return 'ATTEMPT_LEDGER_UNAVAILABLE';
    }
  }

  /**
   * Stage 3.5 — resolves ALT-loaded keys and validates the ENTIRE transaction
   * against the swap whitelist (audit fix #2, CRITICAL). Any failure —
   * including an unavailable or malformed lookup table — fails closed
   * BEFORE the wallet key ever touches the transaction.
   */
  private async guardSwapTransaction(
    tx: VersionedTransaction,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const msg: VersionedMessage = tx.message;

    // Resolve every address lookup table the message references. Without
    // them, loaded accounts are invisible and the guard would be blind.
    const altMap = new Map<string, AddressLookupTableAccount>();
    const lookups =
      (msg as { addressTableLookups?: Array<{ accountKey: PublicKey }> })
        .addressTableLookups ?? [];
    for (const lk of lookups) {
      const key = lk.accountKey.toBase58();
      const raw = await this.deps.rpc.getAddressLookupTable(key);
      if (!raw) {
        return { ok: false, reason: `LOOKUP_TABLE_UNAVAILABLE:${key}` };
      }
      try {
        const state = AddressLookupTableAccount.deserialize(
          Buffer.from(raw.data, 'base64'),
        );
        altMap.set(key, new AddressLookupTableAccount({ key: lk.accountKey, state }));
      } catch {
        return { ok: false, reason: `LOOKUP_TABLE_MALFORMED:${key}` };
      }
    }

    // Full resolved key list + compiled instructions. Rebuilt here per the
    // wire protocol (static keys, then each lookup's referenced writable and
    // readonly addresses IN WIRE ORDER) instead of relying on
    // message.getAccountKeys — whose lookup-table argument shape has churned
    // across web3.js versions.
    interface CompiledIxn {
      programIdIndex: number;
      accountKeyIndexes: number[];
      data: Uint8Array;
    }
    const anyMsg = msg as unknown as {
      header: { numRequiredSignatures: number };
      staticAccountKeys?: PublicKey[];
      accountKeys?: PublicKey[];
      addressTableLookups?: Array<{
        accountKey: PublicKey;
        writableIndexes: number[];
        readonlyIndexes: number[];
      }>;
      compiledInstructions?: CompiledIxn[];
      instructions?: CompiledIxn[];
    };
    const isV0 = Array.isArray(anyMsg.staticAccountKeys);
    const staticSource: PublicKey[] = isV0
      ? anyMsg.staticAccountKeys ?? []
      : anyMsg.accountKeys ?? [];
    const keys: string[] = staticSource.map((k) => k.toBase58());
    if (isV0) {
      for (const lookup of anyMsg.addressTableLookups ?? []) {
        const lkKey = lookup.accountKey.toBase58();
        const table = altMap.get(lkKey);
        if (!table) {
          return { ok: false, reason: `LOOKUP_TABLE_UNAVAILABLE:${lkKey}` };
        }
        const addresses = table.state.addresses;
        for (const idx of [...lookup.writableIndexes, ...lookup.readonlyIndexes]) {
          if (!Number.isInteger(idx) || idx < 0 || idx >= addresses.length) {
            return { ok: false, reason: `LOOKUP_TABLE_INDEX_OUT_OF_BOUNDS:${lkKey}:${idx}` };
          }
          keys.push(addresses[idx].toBase58());
        }
      }
    }
    const compiled: CompiledIxn[] = (
      isV0 ? anyMsg.compiledInstructions : anyMsg.instructions
    ) ?? [];

    // Index sanity first — a bad index must fail closed, not alias.
    const instructions: SwapInstruction[] = [];
    for (const c of compiled) {
      if (c.programIdIndex < 0 || c.programIdIndex >= keys.length) {
        return { ok: false, reason: `ACCOUNT_INDEX_OUT_OF_BOUNDS:${c.programIdIndex}` };
      }
      for (const a of c.accountKeyIndexes) {
        if (a < 0 || a >= keys.length) {
          return { ok: false, reason: `ACCOUNT_INDEX_OUT_OF_BOUNDS:${a}` };
        }
      }
      instructions.push({
        programId: keys[c.programIdIndex],
        accounts: c.accountKeyIndexes,
        data: c.data,
      });
    }

    return validateSwapTxShape({
      walletAddress: this.deps.wallet.publicKey.toBase58(),
      keys,
      numRequiredSignatures: anyMsg.header.numRequiredSignatures,
      instructions,
    });
  }

  private async getTokenDecimals(mint: string): Promise<number | null> {
    const cached = this.decimalsCache.get(mint);
    if (cached !== undefined) return cached;
    const supply = await this.deps.rpc.getTokenSupply(mint);
    if (!supply || !Number.isInteger(supply.decimals)) return null;
    this.decimalsCache.set(mint, supply.decimals);
    return supply.decimals;
  }
}

/**
 * Parses the trading wallet key from config. Accepts base58 (Phantom-style
 * export) or a JSON byte array. Rule 12: the raw key must never appear in
 * logs; this function throws (never logs its input) on invalid keys.
 */
export function parseWalletKey(raw: string): Keypair {
  let secret: Uint8Array;
  if (raw.trimStart().startsWith('[')) {
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr) || !arr.every((n) => typeof n === 'number')) {
      throw new Error('WALLET_PRIVATE_KEY_INVALID_JSON_ARRAY');
    }
    secret = new Uint8Array(arr as number[]);
  } else {
    secret = bs58.decode(raw.trim());
  }
  if (secret.length !== 64) {
    throw new Error('WALLET_PRIVATE_KEY_INVALID_LENGTH');
  }
  return Keypair.fromSecretKey(secret);
}

// ── helpers ─────────────────────────────────────────────────────────

/**
 * Parses the quote's priceImpactPct (a decimal fraction string, "0.005" =
 * 0.5%). Strict (audit fix #1): absent/empty/unparseable → null, which the
 * caller treats as FAIL-CLOSED. Adverse impact is the absolute value — a
 * negative number is a price improvement, not a pass.
 */
function parsePriceImpactBps(raw: string): number | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (s === '') return null; // "not computed" is NOT evidence of safety
  const f = Number(s);
  if (!Number.isFinite(f)) return null; // "NaN"/junk → no evidence
  return Math.round(Math.abs(f) * 10_000);
}

function statusRank(s: string | null): number {
  if (s === 'processed') return 1;
  if (s === 'confirmed') return 2;
  if (s === 'finalized') return 3;
  return 0;
}

/**
 * Exact human-decimal-string → base-units conversion for the legacy float
 * fallback (no float multiplication). Returns null when the value is finer
 * than one base unit — callers reject, they never round.
 */
function exactTokenUnitsFromDisplayString(s: string, decimals: number): bigint | null {
  const str = s.trim();
  if (!/^\d*\.?\d+$/.test(str) || str === '' || str === '.') return null;
  const dot = str.indexOf('.');
  const fracLen = dot === -1 ? 0 : str.length - dot - 1;
  if (fracLen > decimals) return null;
  const digits = str.replace('.', '');
  return BigInt(digits) * 10n ** BigInt(decimals - fracLen);
}

interface TokenBalance {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount?: { amount?: string };
}

interface LiveTransaction {
  /** MB-00B-R3 (finding 3): blockTime is the TOP-LEVEL response field. */
  blockTime?: number | null;
  meta?: {
    err?: unknown;
    /** Total tx fee in lamports (base + priority). Required for fill math. */
    fee?: number;
    preBalances?: number[];
    postBalances?: number[];
    preTokenBalances?: TokenBalance[];
    postTokenBalances?: TokenBalance[];
  } | null;
  transaction?: {
    message?: {
      accountKeys?: Array<string | { pubkey: string }>;
      instructions?: import('./fillDerivation').DerivableInstruction[];
    };
  };
}
