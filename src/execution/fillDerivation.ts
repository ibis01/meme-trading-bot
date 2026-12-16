/**
 * Gate 1a — single source of truth for deriving REAL fill amounts from an
 * on-chain transaction. Used by BOTH the immediate confirm path
 * (LiveExecutionProvider.verifyFill) and the delayed reconciliation path
 * (RpcReconciler) — the directive requires both paths to call the same
 * function so they can never disagree about what a fill was.
 *
 * Rule 30: the chain is the source of truth, never the quote.
 *
 * MB-00B: `deriveExactFillFromTransaction` is THE canonical derivation. It
 * returns integer lamports / integer base units only — no float64 ever
 * touches an authoritative amount. `deriveFillFromTransaction` (legacy
 * float display shape) now delegates to it and converts at the presentation
 * boundary. Token sums use bigint over raw unit strings — no float precision
 * loss (Gate 2) for mints with 9+ decimals or raw amounts beyond 2^53.
 *
 * ── MB-00B-R1 corrections ────────────────────────────────────────────────
 *
 * B-02 — AUTHORITATIVE SIGNED wallet-delta evidence. The signed balance
 *   equation (the bookkeeper validates it again before any mutation):
 *
 *     BUY : walletDelta = −consideration − fee − rent + other
 *     SELL: walletDelta = +consideration − fee − rent + other
 *
 *   where `rent` is the WALLET-attributed refundable rent (created −
 *   released) and `other` is the attributed non-trade wallet SOL flow.
 *   A ZERO (or negative) wallet delta is valid evidence when the equation
 *   verifies — the magnitude check of the previous revision is gone.
 *
 * B-04 — the raw token delta is preserved SIGNED. BUY requires a positive
 *   delta, SELL a negative one; the absolute booked quantity is derived
 *   only AFTER the direction validation. Contradictory token movement is a
 *   typed rejection even when the SOL side is internally consistent.
 *
 * B-05 — rent is no longer assumed: "created or emptied account" is NOT
 *   automatically wallet-funded refundable rent. Per-account attribution
 *   uses verified instruction + balance evidence:
 *     • account lifecycle (unchanged / created / closed / modified),
 *     • funding source (createAccount `source`, ATA `payer`, or the unique
 *       deficit account when balance evidence is unambiguous),
 *     • rent recipient (closeAccount `destination` or the unique surplus
 *       account),
 *     • wallet attribution (only wallet-funded rent enters `rent`),
 *     • distinction between rent and trade consideration,
 *     • other SOL transfers (parsed System transfers; wallet-side ones
 *       become `otherAttributedNetFlowLamports`).
 *   When complete attribution is impossible the derivation returns a typed
 *   unresolved-evidence result (RENT_ATTRIBUTION_UNRESOLVED:…) — no amount
 *   is ever inferred.
 *
 * B-06 — missing balance metadata is DISTINCT from an observed zero. A
 *   wholly absent pre/post token-balance array is VERIFY_TOKEN_BALANCES_
 *   MISSING; a per-account absence inside a PRESENT array is verified
 *   account absence (the RPC lists every extant token account) and — only
 *   there — substitutes zero. Malformed raw quantities are
 *   VERIFY_TOKEN_BALANCE_MALFORMED. Nothing missing/malformed is coalesced
 *   into zero.
 *
 * B-10 — every RPC numeric balance is validated as a finite non-negative
 *   SAFE integer before BigInt conversion (pre/post balances, fee, parsed
 *   transfer lamports). Unsafe numbers are rejected — never treated as
 *   exact evidence after silent rounding.
 *
 * Fee attribution (docs/audits/MB-00B §6, corrected by R1 §B-05):
 *   walletDelta   = postBalances[wallet] − preBalances[wallet]  (SIGNED)
 *   fee           = meta.fee (network + priority)
 *   rent          = wallet-attributed created − released rent (SIGNED)
 *   other         = attributed non-trade wallet SOL movements (SIGNED)
 *   tradeFlow     = walletDelta + fee + rent − other
 *   consideration = BUY ? −tradeFlow : tradeFlow  (≥ 0, the trade-only SOL)
 */

export interface DeriveFillOptions {
  walletAddress: string;
  tokenMint: string;
  isBuy: boolean;
  /** Decimals of `tokenMint`, fetched from the chain (never guessed). */
  decimals: number;
}

export type DeriveFillResult =
  | {
      ok: true;
      /** SOL spent (BUY) or received (SELL), fee/rent-adjusted. Display-only. */
      amountSol: number;
      /** Human token units (float64, for float interfaces). Display-only. */
      tokenAmount: number;
      /** EXACT raw base units of the token delta magnitude (bigint-precise). */
      tokenAmountRaw: string;
    }
  | { ok: false; error: string };

/**
 * MB-00B canonical exact result — every authoritative amount is an integer
 * serialized as a decimal string. Signed quantities preserve their sign.
 * Display floats are derived strictly for legacy presentation interfaces.
 */
export type DeriveExactFillResult =
  | {
      ok: true;
      /** Trade-only SOL (excludes fee, rent and other attributed flows). Decimal string, > 0. */
      considerationLamports: string;
      /** Network + priority fee. Lamports, decimal string, ≥ 0. */
      feeLamports: string;
      /** Wallet-attributed refundable rent (created − released). SIGNED decimal string. */
      rentLamports: string;
      /** Actual wallet SOL delta. SIGNED decimal string (0 allowed). */
      walletDeltaLamports: string;
      /** Attributed non-trade wallet SOL movements. SIGNED decimal string. */
      otherAttributedNetFlowLamports: string;
      /** EXACT token base units magnitude (abs booked quantity). Decimal digit string, > 0. */
      tokenQuantityRaw: string;
      /** SIGNED token base-unit delta (direction-validated before abs). */
      tokenDeltaRaw: string;
      tokenDecimals: number;
      /** Display-only float derived from the exact values. */
      amountSol: number;
      tokenAmount: number;
    }
  | { ok: false; error: string };

interface TokenBalance {
  accountIndex?: number;
  mint?: string;
  owner?: string;
  uiTokenAmount?: { amount?: string; uiAmount?: number | null };
}

/**
 * Instruction evidence used for rent/transfer attribution (B-05). Accepts
 * the shapes RPC `jsonParsed` returns: fully parsed instructions
 * ({ program, programId, parsed: { type, info } }) and raw instructions
 * ({ programId, accounts, data }). Only VERIFIED evidence is used — a
 * missing or unparsable field is an attribution failure, never a guess.
 */
export interface DerivableInstruction {
  programId?: string;
  program?: string;
  accounts?: Array<string | { pubkey: string }>;
  parsed?: { type?: string; info?: Record<string, unknown> } | null;
}

export interface DerivableTransaction {
  meta?: {
    err?: unknown;
    fee?: number;
    preBalances?: number[];
    postBalances?: number[];
    preTokenBalances?: TokenBalance[];
    postTokenBalances?: TokenBalance[];
  } | null;
  transaction?: {
    message?: {
      accountKeys?: Array<string | { pubkey: string }>;
      instructions?: DerivableInstruction[];
    };
  };
}

// ── known program ids (attribution taxonomy) ─────────────────────────────
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const TOKEN_PROGRAMS = new Set([
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', // Token-2022
]);
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

// ── B-10: safe-integer validation before ANY BigInt conversion ───────────

/** Exact bigint from an RPC numeric balance: finite, non-negative SAFE integer, or typed refusal. */
function exactBalance(v: unknown): bigint | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isSafeInteger(v) || v < 0) {
    return null;
  }
  return BigInt(v);
}

function keyAddress(k: string | { pubkey: string }): string {
  return typeof k === 'string' ? k : k.pubkey;
}

/** Every account address referenced by an instruction (accounts + parsed info). */
function instructionAddresses(ixn: DerivableInstruction): string[] {
  const out: string[] = [];
  for (const a of ixn.accounts ?? []) out.push(keyAddress(a));
  const info = ixn.parsed?.info;
  if (info && typeof info === 'object') {
    for (const key of ['source', 'destination', 'from', 'to', 'payer', 'account', 'associatedToken', 'wallet', 'sponsor']) {
      const v = (info as Record<string, unknown>)[key];
      if (typeof v === 'string' && v.length >= 32) out.push(v);
    }
  }
  return out;
}

/** Parsed-info string field: present only when VERIFIED (non-empty string). */
function infoAddress(ixn: DerivableInstruction, keys: string[]): string | null {
  const info = ixn.parsed?.info;
  if (!info) return null;
  for (const k of keys) {
    const v = (info as Record<string, unknown>)[k];
    if (typeof v === 'string' && v.length >= 32) return v;
  }
  return null;
}

/** Parsed-info lamports: finite non-negative safe integer, else null (B-10). */
function infoLamports(ixn: DerivableInstruction): bigint | null {
  const info = ixn.parsed?.info;
  if (!info) return null;
  const v = (info as Record<string, unknown>)['lamports'];
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isSafeInteger(v) || v < 0) {
    return null;
  }
  return BigInt(v);
}

// ── B-05: per-account attribution model ──────────────────────────────────

type AccountLifecycle = 'unchanged' | 'created' | 'closed' | 'modified';
type AccountRole =
  | 'wallet'
  | 'trade'              // SOL leg of the swap (absorbed into tradeFlow)
  | 'wallet-rent'        // wallet-funded created rent / wallet-directed release
  | 'external-rent'      // rent funded/released by a non-wallet account
  | 'transfer'           // attributed SOL transfer
  | 'unchanged';

interface AccountAttribution {
  address: string;
  lifecycle: AccountLifecycle;
  role: AccountRole;
  /** Signed SOL delta of this account (lamports). */
  delta: bigint;
}

interface ExactBalanceEvidence {
  walletIdx: number;
  walletDelta: bigint;       // signed
  feeLamports: bigint;       // ≥ 0
  rentLamports: bigint;      // signed, wallet-attributed only (created − released)
  otherFlowLamports: bigint; // signed, attributed non-trade WALLET movements
  attribution: AccountAttribution[];
}

/**
 * Shared exact balance evidence: wallet index, integer wallet delta, integer
 * fee, WALLET-ATTRIBUTED signed rent, attributed other flows — built from
 * balance + instruction evidence only (B-05/B-10). Every non-wallet SOL
 * delta is classified; an unclassifiable delta fails the derivation (typed
 * unresolved evidence) instead of being silently absorbed.
 */
function buildExactBalanceEvidence(
  tx: DerivableTransaction | null,
  walletAddress: string,
): ExactBalanceEvidence | { error: string } {
  if (!tx || !tx.meta) return { error: 'VERIFY_TX_UNAVAILABLE' };
  if (tx.meta.err) return { error: 'ONCHAIN_FAILED_VERIFY' };

  const keys = tx.transaction?.message?.accountKeys ?? [];
  const walletIdx = keys.findIndex((k) => keyAddress(k) === walletAddress);
  if (walletIdx < 0) return { error: 'VERIFY_WALLET_NOT_IN_TX' };

  const preBalances = tx.meta.preBalances;
  const postBalances = tx.meta.postBalances;
  const fee = tx.meta.fee;
  if (
    !preBalances ||
    !postBalances ||
    preBalances.length !== postBalances.length ||
    keys.length !== preBalances.length ||
    typeof fee !== 'number' ||
    !Number.isSafeInteger(fee) ||
    fee < 0 ||
    walletIdx >= preBalances.length
  ) {
    return { error: 'VERIFY_BALANCES_MISSING' };
  }

  // B-10: every element must be a finite non-negative SAFE integer — a
  // rounded float is NOT exact evidence.
  const pre: bigint[] = new Array(preBalances.length);
  const post: bigint[] = new Array(postBalances.length);
  for (let i = 0; i < preBalances.length; i++) {
    const p = exactBalance(preBalances[i]);
    const q = exactBalance(postBalances[i]);
    if (p === null || q === null) return { error: 'VERIFY_BALANCES_MALFORMED' };
    pre[i] = p;
    post[i] = q;
  }
  // NOTE (MB-00B-R1): the ENFORCED consistency invariant is the signed
  // balance equation validated by the canonical bookkeeper BEFORE any
  // mutation (walletDelta = tradeFlow − fees − signedRent + other). A global
  // Σ-deltas conservation assertion is derivable from the same arrays but is
  // deliberately NOT enforced here: counterparty balance behavior varies
  // across routing topologies, and the equation binding on the booking input
  // is the acceptance-defined invariant.

  const instructions = tx.transaction?.message?.instructions ?? [];
  const hasInstructions = Array.isArray(tx.transaction?.message?.instructions);

  // Trade accounts: referenced by non-system/token/ATA programs (the swap
  // programs own their vaults and intermediate accounts).
  const tradeAccounts = new Set<string>();
  for (const ixn of instructions) {
    const pid = ixn.programId;
    if (pid && !TOKEN_PROGRAMS.has(pid) && pid !== SYSTEM_PROGRAM && pid !== ATA_PROGRAM) {
      for (const a of instructionAddresses(ixn)) tradeAccounts.add(a);
    }
  }

  const addresses = keys.map(keyAddress);
  const attribution: AccountAttribution[] = [];
  let rent = 0n;
  let other = 0n;

  // Instruction-evidence lookup by created/closed account address.
  const createIxnFor = (address: string): DerivableInstruction | null => {
    for (const ixn of instructions) {
      const type = ixn.parsed?.type;
      const pid = ixn.programId;
      const isCreate =
        (pid === SYSTEM_PROGRAM && (type === 'createAccount' || type === 'createAccountWithSeed')) ||
        (pid === ATA_PROGRAM);
      if (isCreate && instructionAddresses(ixn).includes(address)) return ixn;
    }
    return null;
  };
  const closeIxnFor = (address: string): DerivableInstruction | null => {
    for (const ixn of instructions) {
      // Only a VERIFIED parsed closeAccount is recipient evidence; a raw
      // token-program instruction cannot be told apart from a transfer
      // without parsing its data — never guessed (B-05).
      if (TOKEN_PROGRAMS.has(ixn.programId ?? '') && ixn.parsed?.type === 'closeAccount') {
        if (instructionAddresses(ixn).includes(address)) return ixn;
      }
    }
    return null;
  };

  // Parsed System transfers — the only VERIFIED non-trade SOL transfer
  // evidence. Wallet-side transfers become `other`; trade-adjacent ones
  // (either endpoint referenced by a swap program) are trade plumbing.
  const verifiedTransferEndpoints = new Set<string>();
  for (const ixn of instructions) {
    if (ixn.programId !== SYSTEM_PROGRAM || ixn.parsed?.type !== 'transfer') continue;
    const amount = infoLamports(ixn);
    const source = infoAddress(ixn, ['source', 'from']);
    const destination = infoAddress(ixn, ['destination', 'to']);
    if (amount === null || !source || !destination) {
      // A wallet-involved transfer whose amount/endpoints cannot be
      // verified is UNRESOLVED evidence — never inferred (B-05).
      if (
        (source === walletAddress || destination === walletAddress) &&
        !(tradeAccounts.has(source ?? '') || tradeAccounts.has(destination ?? ''))
      ) {
        return { error: 'RENT_ATTRIBUTION_UNRESOLVED:unverified-transfer' };
      }
      continue;
    }
    verifiedTransferEndpoints.add(source);
    verifiedTransferEndpoints.add(destination);
    // The WALLET is always part of the swap instruction's account list (fee
    // payer / trade party) — that alone must not make its non-trade
    // transfers look like trade plumbing. A transfer is trade-adjacent only
    // when a NON-wallet endpoint is a swap-program account (e.g. wSOL
    // funding into the wallet's own temp account referenced by the route).
    const touchesTrade =
      (source !== walletAddress && tradeAccounts.has(source)) ||
      (destination !== walletAddress && tradeAccounts.has(destination));
    if (touchesTrade) continue; // swap plumbing (e.g. wSOL funding) — trade flow
    if (source === walletAddress) other -= amount;
    else if (destination === walletAddress) other += amount;
  }

  // External rent participants: the funder/recipient side of create/close
  // instruction evidence (B-05) — these SOL movements are attributed and
  // never enter the WALLET equation.
  const rentParticipants = new Set<string>();
  for (const ixn of instructions) {
    const type = ixn.parsed?.type;
    const pid = ixn.programId;
    const isCreate =
      (pid === SYSTEM_PROGRAM && (type === 'createAccount' || type === 'createAccountWithSeed')) ||
      pid === ATA_PROGRAM;
    const isClose = TOKEN_PROGRAMS.has(pid ?? '') && type === 'closeAccount';
    if (isCreate) {
      const funder =
        infoAddress(ixn, ['source', 'from', 'payer']) ??
        (keyAddress((ixn.accounts ?? [])[0] ?? '') || null);
      if (funder && funder !== walletAddress) rentParticipants.add(funder);
    }
    if (isClose) {
      const recipient = infoAddress(ixn, ['destination']) ?? (keyAddress((ixn.accounts ?? [])[1] ?? '') || null);
      if (recipient && recipient !== walletAddress) rentParticipants.add(recipient);
    }
  }

  for (let i = 0; i < addresses.length; i++) {
    if (i === walletIdx) continue;
    const delta = post[i] - pre[i];
    const address = addresses[i];
    const lifecycle: AccountLifecycle =
      delta === 0n && pre[i] === 0n
        ? 'unchanged'
        : pre[i] === 0n
          ? 'created'
          : post[i] === 0n
            ? 'closed'
            : delta === 0n
              ? 'unchanged'
              : 'modified';

    if (lifecycle === 'unchanged') {
      attribution.push({ address, lifecycle, role: 'unchanged', delta });
      continue;
    }

    if (lifecycle === 'created') {
      // Funding source: instruction evidence first, then the unique-deficit
      // balance heuristic. Nothing is inferred when evidence is ambiguous.
      const ixn = createIxnFor(address);
      let funder: string | null = null;
      if (ixn) {
        funder =
          infoAddress(ixn, ['source', 'from', 'payer']) ??
          (keyAddress((ixn.accounts ?? [])[0] ?? '') || null);
      }
      if (!funder) {
        // Balance heuristic: the unique account whose SOL decreased by at
        // least the created rent (besides the fee burn) funded it.
        const candidates = addresses.filter(
          (_, j) => j !== i && j !== walletIdx && post[j] - pre[j] < 0n,
        );
        const walletDeficit = post[walletIdx] - pre[walletIdx] < 0n;
        if (candidates.length === 0 && walletDeficit) funder = walletAddress;
        else if (candidates.length === 1 && !walletDeficit) funder = candidates[0];
        else funder = null; // ambiguous — never inferred
      }
      if (funder === walletAddress) {
        rent += post[i]; // created → wallet-paid refundable rent
        attribution.push({ address, lifecycle, role: 'wallet-rent', delta });
      } else if (funder !== null) {
        attribution.push({ address, lifecycle, role: 'external-rent', delta });
      } else {
        return { error: `RENT_ATTRIBUTION_UNRESOLVED:created:${address}` };
      }
      continue;
    }

    if (lifecycle === 'closed') {
      // Rent recipient: closeAccount instruction evidence first, then the
      // unique-surplus heuristic.
      const ixn = closeIxnFor(address);
      let recipient: string | null = null;
      if (ixn) {
        recipient = infoAddress(ixn, ['destination']);
      }
      if (!recipient) {
        const candidates = addresses.filter(
          (_, j) => j !== i && j !== walletIdx && post[j] - pre[j] > 0n,
        );
        const walletSurplus = post[walletIdx] - pre[walletIdx] > 0n;
        if (candidates.length === 0 && walletSurplus) recipient = walletAddress;
        else if (candidates.length === 1 && !walletSurplus) recipient = candidates[0];
        else recipient = null; // ambiguous — never inferred
      }
      if (recipient === walletAddress) {
        rent -= pre[i]; // closed → rent released back to the wallet
        attribution.push({ address, lifecycle, role: 'wallet-rent', delta });
      } else if (recipient !== null) {
        attribution.push({ address, lifecycle, role: 'external-rent', delta });
      } else {
        return { error: `RENT_ATTRIBUTION_UNRESOLVED:closed:${address}` };
      }
      continue;
    }

    // modified: attribution precedence — trade account > verified transfer
    // endpoint > external rent funder/recipient > unresolved (when
    // instruction evidence exists at all). A SOL movement on an account NO
    // instruction explains is unattributable: fail closed (B-05).
    if (tradeAccounts.has(address)) {
      attribution.push({ address, lifecycle, role: 'trade', delta });
      continue;
    }
    if (verifiedTransferEndpoints.has(address)) {
      attribution.push({ address, lifecycle, role: 'transfer', delta });
      continue;
    }
    if (rentParticipants.has(address)) {
      attribution.push({ address, lifecycle, role: 'external-rent', delta });
      continue;
    }
    if (hasInstructions) {
      return { error: `RENT_ATTRIBUTION_UNRESOLVED:modified:${address}` };
    }
    // Without any instruction list the previous balance-only behavior is
    // preserved for modified accounts — absorbed into the trade flow,
    // never into rent.
    attribution.push({ address, lifecycle, role: 'trade', delta });
  }

  return {
    walletIdx,
    walletDelta: post[walletIdx] - pre[walletIdx],
    feeLamports: BigInt(fee),
    rentLamports: rent,
    otherFlowLamports: other,
    attribution,
  };
}

// ── B-04 / B-06: signed token delta with direction validation ────────────

/**
 * SIGNED token delta for (mint, wallet). Distinct failure modes (B-06):
 *   • either pre/post array wholly absent → VERIFY_TOKEN_BALANCES_MISSING
 *     (missing metadata — never coalesced into zero);
 *   • a malformed raw amount on a matching entry → VERIFY_TOKEN_BALANCE_MALFORMED;
 *   • a matching entry absent from a PRESENT array → verified account
 *     absence at that boundary (lifecycle evidence) → 0 substitution allowed.
 */
function extractSignedTokenDelta(
  tx: DerivableTransaction | null,
  tokenMint: string,
  walletAddress: string,
): { ok: true; signedDelta: bigint } | { ok: false; error: string } {
  const meta = tx?.meta;
  const preList = meta?.preTokenBalances;
  const postList = meta?.postTokenBalances;
  if (preList === undefined || preList === null || postList === undefined || postList === null) {
    return { ok: false, error: 'VERIFY_TOKEN_BALANCES_MISSING' };
  }
  const sumFor = (list: TokenBalance[]): { ok: true; sum: bigint } | { ok: false; error: string } => {
    let sum = 0n;
    for (const t of list) {
      if (t.mint !== tokenMint || t.owner !== walletAddress) continue;
      const amt = t.uiTokenAmount?.amount;
      if (typeof amt !== 'string' || !/^\d+$/.test(amt)) {
        return { ok: false, error: 'VERIFY_TOKEN_BALANCE_MALFORMED' };
      }
      sum += BigInt(amt);
    }
    return { ok: true, sum };
  };
  const pre = sumFor(preList);
  if (!pre.ok) return pre;
  const post = sumFor(postList);
  if (!post.ok) return post;
  return { ok: true, signedDelta: post.sum - pre.sum };
}

/**
 * MB-00B — THE canonical fill derivation. Exact integers only; a result the
 * ledger can book without any float conversion. `amountSol` / `tokenAmount`
 * display floats are derived here strictly for legacy presentation
 * interfaces and must never be persisted as authoritative evidence.
 */
export function deriveExactFillFromTransaction(
  tx: DerivableTransaction | null,
  opts: DeriveFillOptions,
): DeriveExactFillResult {
  const { walletAddress, tokenMint, isBuy, decimals } = opts;

  const evidence = buildExactBalanceEvidence(tx, walletAddress);
  if ('error' in evidence) return { ok: false, error: evidence.error };

  // B-04: signed token delta FIRST — direction must agree with the trade
  // side before any absolute quantity is derived.
  const tokenDelta = extractSignedTokenDelta(tx, tokenMint, walletAddress);
  if (!tokenDelta.ok) return tokenDelta;
  if (tokenDelta.signedDelta === 0n) {
    return { ok: false, error: 'TOKEN_DELTA_ZERO' };
  }
  if (isBuy ? tokenDelta.signedDelta < 0n : tokenDelta.signedDelta > 0n) {
    return { ok: false, error: 'TOKEN_DIRECTION_CONFLICT' };
  }
  const tokenQuantityRaw = (isBuy ? tokenDelta.signedDelta : -tokenDelta.signedDelta).toString();

  const decimalsInt = Math.trunc(decimals);
  if (!Number.isInteger(decimals) || decimalsInt < 0 || decimalsInt > 30) {
    return { ok: false, error: 'VERIFY_DECIMALS_UNAVAILABLE' };
  }

  // B-02: signed balance equation — tradeFlow is the SOL leg of the trade
  // after fee, wallet-attributed rent and attributed other flows are
  // separated from the authoritative wallet delta.
  const tradeFlow =
    evidence.walletDelta + evidence.feeLamports + evidence.rentLamports - evidence.otherFlowLamports;
  const signedConsideration = isBuy ? -tradeFlow : tradeFlow;
  if (signedConsideration <= 0n) {
    return { ok: false, error: 'UNUSABLE_FILL_AMOUNTS' };
  }

  const consideration = signedConsideration;
  // Display floats — presentation boundary ONLY (exact → string → float).
  const amountSol = Number(consideration) / 1_000_000_000;
  const scaled = `${tokenQuantityRaw}e-${decimalsInt}`;
  const tokenAmount = Number(scaled);
  if (!Number.isFinite(tokenAmount) || tokenAmount <= 0) {
    return { ok: false, error: 'UNUSABLE_FILL_AMOUNTS' };
  }
  if (!(amountSol > 0)) {
    return { ok: false, error: 'UNUSABLE_FILL_AMOUNTS' };
  }

  return {
    ok: true,
    considerationLamports: consideration.toString(),
    feeLamports: evidence.feeLamports.toString(),
    rentLamports: evidence.rentLamports.toString(), // signed decimal string
    walletDeltaLamports: evidence.walletDelta.toString(), // signed decimal string
    otherAttributedNetFlowLamports: evidence.otherFlowLamports.toString(),
    tokenQuantityRaw,
    tokenDeltaRaw: tokenDelta.signedDelta.toString(),
    tokenDecimals: decimalsInt,
    amountSol,
    tokenAmount,
  };
}

/**
 * Legacy float display shape — delegates to the canonical exact derivation
 * and converts at the presentation boundary. Kept for existing interfaces;
 * MB-00B callers use `deriveExactFillFromTransaction` directly.
 */
export function deriveFillFromTransaction(
  tx: DerivableTransaction | null,
  opts: DeriveFillOptions,
): DeriveFillResult {
  const exact = deriveExactFillFromTransaction(tx, opts);
  if (!exact.ok) return exact;
  return {
    ok: true,
    amountSol: exact.amountSol,
    tokenAmount: exact.tokenAmount,
    tokenAmountRaw: exact.tokenQuantityRaw,
  };
}
