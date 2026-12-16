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
 * ── MB-00B-R1 corrections ────────────────────────────────────────────────────
 *
 * B-04 — the raw token delta is preserved SIGNED. BUY requires a positive
 *   delta, SELL a negative one; the absolute booked quantity is derived
 *   only AFTER the direction validation. Contradictory token movement is a
 *   typed rejection even when the SOL side is internally consistent.
 *
 * B-10 — every RPC numeric balance is validated as a finite non-negative
 *   SAFE integer before BigInt conversion (pre/post balances, fee, parsed
 *   transfer lamports). Unsafe numbers are rejected — never treated as
 *   exact evidence after silent rounding.
 *
 * ── MB-00B-R2 corrections (independent financial acceptance closure) ─────
 *
 * B-05-R — NO rent heuristics. The unique-deficit / unique-surplus balance
 *   heuristics are REMOVED as authoritative attribution. Every created or
 *   closed account is attributed ONLY from verified instruction evidence
 *   (parsed System createAccount / ATA create / token closeAccount — outer
 *   or inner), and the ACTUAL RENT COMPONENT is established independently:
 *   the createAccount `lamports` field for System-created accounts, or the
 *   balance residual (post − net transfer inflow) for ATA-created accounts.
 *   Wrapped-SOL principal (parsed transfers) is explicitly distinguished
 *   from refundable rent. An account whose SOL movement is not explained by
 *   transfer + rent evidence is typed-refused — being referenced by a swap
 *   instruction is NOT proof that its movement is trade consideration.
 *
 * B-06-R — token balance entries are bound to ACCOUNT INDEXES, mint, owner,
 *   decimals and account lifecycle. A present token balance array with no
 *   matching entry does NOT establish a verified zero balance: zero
 *   substitution requires affirmative lifecycle evidence (a creation
 *   instruction for the entry's account pre-side, a parsed closeAccount
 *   post-side). Missing ownership, malformed indexes, duplicate/conflicting
 *   entries and inconsistent decimals are rejected. Absent accounts and
 *   incomplete metadata stay distinct.
 *
 * B-02-R — INDEPENDENT economic verification. The signed wallet equation
 *   can never validate a consideration derived from itself, so trade
 *   consideration is established from INDEPENDENT transaction evidence: the
 *   parsed System transfers (outer or inner) between wallet-side accounts
 *   (the wallet plus wallet-funded accounts created in this transaction)
 *   and swap-program accounts. The signed wallet equation then serves as a
 *   separate CONSISTENCY check over independently attributed components,
 *   and the global balance-conservation identity (Σpost = Σpre − fee) is
 *   restored as a structural integrity check. Unsupported attribution
 *   returns a typed unresolved result and never mutates accounting state.
 *
 * ── Supported transaction structures (B-02-R documentation) ──────────────
 *
 * The derivation accepts jsonParsed `getTransaction` responses in which
 * EVERY lamport movement on every non-wallet account is explained by one
 * of exactly three evidence channels (outer OR inner instructions):
 *
 *   1. parsed System `transfer` instructions (verified source, destination
 *      and lamports) — the SOL leg of the trade (wallet-side ↔ swap
 *      accounts), attributed other flows (wallet ↔ non-trade peers) and
 *      swap plumbing;
 *   2. parsed System `createAccount`/`createAccountWithSeed` (verified
 *      funder and rent-exempt lamports) or ATA-program create instructions
 *      (verified payer) — account creation funding and its rent component;
 *   3. parsed SPL token `closeAccount` (verified destination) — rent
 *      release.
 *
 * The wallet-side temporary wrapped-SOL pattern is supported: a wallet-
 * funded account created and closed inside the transaction nets zero rent,
 * its principal flows are transfer-evidenced, and its rent component is
 * derived from the createAccount lamports — principal and rent never
 * merge. Versioned transactions are supported via meta.loadedAddresses
 * (merged in RPC order: static keys, writable, readonly). Any structure
 * that carries an unexplained lamport movement, an unparsable wallet-
 * involved transfer, or a trade SOL leg without transfer evidence is
 * rejected with a typed error before any accounting state can change.
 *
 * Fee attribution (docs/audits/MB-00B §6, R2 §B-02-R):
 *   walletDelta   = postBalances[wallet] − preBalances[wallet]  (SIGNED,
 *                   includes the fee burn — it is real paid SOL)
 *   fee           = meta.fee (network + priority)
 *   rent          = wallet-attributed created − released rent (SIGNED)
 *   other         = attributed non-trade wallet SOL movements (SIGNED)
 *   consideration = INDEPENDENT transfer evidence (see above), then
 *                   cross-checked against
 *   walletDelta   = (BUY ? −consideration : +consideration) − fee − rent + other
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
  programId?: string;
  uiTokenAmount?: { amount?: string; decimals?: number; uiAmount?: number | null };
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
    /** Inner instructions (CPIs) — jsonParsed parses System transfers inside them too. */
    innerInstructions?: Array<{ instructions?: DerivableInstruction[] }>;
    /** ALT-loaded addresses for versioned transactions (writable then readonly). */
    loadedAddresses?: {
      writable?: Array<string | { pubkey: string }>;
      readonly?: Array<string | { pubkey: string }>;
    };
  } | null;
  transaction?: {
    message?: {
      accountKeys?: Array<string | { pubkey: string }>;
      instructions?: DerivableInstruction[];
    };
  };
}

// ── known program ids (attribution taxonomy) ─────────────────────────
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

// ── B-05-R: per-account attribution model (instruction evidence ONLY) ────

type AccountLifecycle = 'unchanged' | 'created' | 'closed' | 'modified';
type AccountRole =
  | 'wallet'
  | 'trade'              // SOL leg of the swap (transfer-evidenced)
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
  /** Established rent component of this account (created or released). */
  rentComponent: bigint;
  /** Net SOL flow through parsed transfers touching this account. */
  transferFlow: bigint;
}

/** Verified create-account evidence (B-05-R): identity, funder, rent. */
interface CreateEvidence {
  address: string;
  funder: string;
  /** System createAccount `lamports` (the rent-exempt funding) when VERIFIED. */
  rentLamports: bigint | null;
  kind: 'system' | 'ata';
}

/** Verified close-account evidence: the rent release recipient. */
interface CloseEvidence {
  address: string;
  recipient: string;
}

/** Verified parsed System transfer (outer or inner). */
interface VerifiedTransfer {
  source: string;
  destination: string;
  amount: bigint;
}

interface ExactBalanceEvidence {
  walletIdx: number;
  walletDelta: bigint;       // signed
  feeLamports: bigint;       // ≥ 0
  rentLamports: bigint;      // signed, wallet-attributed only (created − released)
  otherFlowLamports: bigint; // signed, attributed non-trade WALLET movements
  effectiveKeys: string[];
  transfers: VerifiedTransfer[];
  createEvidence: Map<string, CreateEvidence>;
  closeEvidence: Map<string, CloseEvidence>;
  tradeAccounts: Set<string>;
  /** Accounts funded by the wallet (created in this tx) — wallet-side for B-02-R. */
  walletSideAccounts: Set<string>;
  attribution: AccountAttribution[];
}

/**
 * Shared exact balance evidence (B-05-R / B-02-R). Every lamport movement
 * on every account must be explained by verified instruction evidence
 * (parsed transfers, create funding, close releases); anything unexplained
 * fails the derivation with a typed unresolved-evidence error — nothing is
 * silently absorbed into the trade flow.
 */
function buildExactBalanceEvidence(
  tx: DerivableTransaction | null,
  walletAddress: string,
): ExactBalanceEvidence | { error: string } {
  if (!tx || !tx.meta) return { error: 'VERIFY_TX_UNAVAILABLE' };
  if (tx.meta.err) return { error: 'ONCHAIN_FAILED_VERIFY' };

  const rawKeys = tx.transaction?.message?.accountKeys ?? [];
  const preBalances = tx.meta.preBalances;
  const postBalances = tx.meta.postBalances;
  const fee = tx.meta.fee;
  if (
    !preBalances ||
    !postBalances ||
    preBalances.length !== postBalances.length ||
    typeof fee !== 'number' ||
    !Number.isSafeInteger(fee) ||
    fee < 0
  ) {
    return { error: 'VERIFY_BALANCES_MISSING' };
  }

  // B-05-R ("loaded addresses"): versioned transactions carry ALT-loaded
  // keys beyond the static accountKeys. The RPC orders the full key list as
  // static keys + writable + readonly — merge when the lengths disagree.
  const loaded = tx.meta.loadedAddresses;
  const effectiveKeys: string[] = rawKeys.map(keyAddress);
  if (
    loaded &&
    (loaded.writable?.length || loaded.readonly?.length) &&
    effectiveKeys.length !== preBalances.length
  ) {
    for (const k of [...(loaded.writable ?? []), ...(loaded.readonly ?? [])]) {
      effectiveKeys.push(keyAddress(k));
    }
  }
  if (
    effectiveKeys.length !== preBalances.length ||
    preBalances.length !== postBalances.length
  ) {
    return { error: 'VERIFY_BALANCES_MISSING' };
  }

  const walletIdx = effectiveKeys.indexOf(walletAddress);
  if (walletIdx < 0) return { error: 'VERIFY_WALLET_NOT_IN_TX' };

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

  // B-02-R: GLOBAL BALANCE-CONSERVATION — restored structural integrity
  // check. Lamports are conserved within a transaction except for the fee
  // burn: Σpost − Σpre = −fee must hold EXACTLY for well-formed balance
  // arrays. An array that violates conservation is not exact evidence.
  let sumPre = 0n;
  let sumPost = 0n;
  for (let i = 0; i < pre.length; i++) {
    sumPre += pre[i];
    sumPost += post[i];
  }
  if (sumPost - sumPre !== -BigInt(fee)) {
    return { error: 'VERIFY_BALANCES_INCONSISTENT' };
  }

  // ── instruction evidence: outer + inner (B-05-R) ──────────────────────
  const outer = tx.transaction?.message?.instructions ?? [];
  const inner: DerivableInstruction[] = [];
  if (Array.isArray(tx.meta.innerInstructions)) {
    for (const bundle of tx.meta.innerInstructions) {
      if (bundle && Array.isArray(bundle.instructions)) inner.push(...bundle.instructions);
    }
  }
  const instructions = [...outer, ...inner];

  // Trade accounts: referenced by non-system/token/ATA programs (the swap
  // programs own their vaults and intermediate accounts).
  const tradeAccounts = new Set<string>();
  for (const ixn of instructions) {
    const pid = ixn.programId;
    if (pid && !TOKEN_PROGRAMS.has(pid) && pid !== SYSTEM_PROGRAM && pid !== ATA_PROGRAM) {
      for (const a of instructionAddresses(ixn)) tradeAccounts.add(a);
    }
  }

  // ── verified instruction evidence collection ──────────────────────────
  const createEvidence = new Map<string, CreateEvidence>();
  const closeEvidence = new Map<string, CloseEvidence>();
  const transfers: VerifiedTransfer[] = [];
  const inKeys = (addr: string): boolean => effectiveKeys.includes(addr);

  for (const ixn of instructions) {
    const pid = ixn.programId ?? '';
    const type = ixn.parsed?.type;

    // (2) account creation evidence — System createAccount / ATA create.
    const isSystemCreate =
      pid === SYSTEM_PROGRAM && (type === 'createAccount' || type === 'createAccountWithSeed');
    const isAtaCreate = pid === ATA_PROGRAM;
    if (isSystemCreate || isAtaCreate) {
      // The CREATED account: parsed `destination` (System) / `account` or
      // `associatedToken` (ATA), else the raw account layout
      // [funder/payer, newAccount, owner, mint, ...].
      const created =
        infoAddress(ixn, ['destination', 'account', 'associatedToken']) ??
        keyAddress((ixn.accounts ?? [])[1] ?? '');
      const funder =
        infoAddress(ixn, ['source', 'from', 'payer']) ??
        keyAddress((ixn.accounts ?? [])[0] ?? '');
      if (!created || !funder || !inKeys(created) || !inKeys(funder)) {
        return { error: 'RENT_ATTRIBUTION_UNRESOLVED:malformed-create-instruction' };
      }
      const rentLamports = isSystemCreate ? infoLamports(ixn) : null;
      const existing = createEvidence.get(created);
      if (existing) {
        // Two creation claims for one account — ambiguous structure.
        return { error: `RENT_ATTRIBUTION_UNRESOLVED:conflicting-create:${created}` };
      }
      createEvidence.set(created, { address: created, funder, rentLamports, kind: isSystemCreate ? 'system' : 'ata' });
      continue;
    }

    // (3) close evidence — only a VERIFIED parsed closeAccount is recipient
    // evidence; a raw token-program instruction cannot be told apart from a
    // transfer without parsing its data — never guessed (B-05).
    if (TOKEN_PROGRAMS.has(pid) && type === 'closeAccount') {
      const closed =
        infoAddress(ixn, ['account']) ?? keyAddress((ixn.accounts ?? [])[0] ?? '');
      const recipient =
        infoAddress(ixn, ['destination']) ?? keyAddress((ixn.accounts ?? [])[1] ?? '');
      if (!closed || !recipient || !inKeys(closed) || !inKeys(recipient)) {
        return { error: 'RENT_ATTRIBUTION_UNRESOLVED:malformed-close-instruction' };
      }
      if (closeEvidence.has(closed)) {
        return { error: `RENT_ATTRIBUTION_UNRESOLVED:conflicting-close:${closed}` };
      }
      closeEvidence.set(closed, { address: closed, recipient });
      continue;
    }

    // (1) parsed System transfer evidence — the only VERIFIED non-trade SOL
    // transfer channel (outer or inner).
    if (pid === SYSTEM_PROGRAM && type === 'transfer') {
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
      // Transfer endpoints MUST be transaction accounts (they carry balances).
      if (!inKeys(source) || !inKeys(destination)) {
        return { error: 'RENT_ATTRIBUTION_UNRESOLVED:transfer-endpoint-unknown' };
      }
      transfers.push({ source, destination, amount });
    }
  }

  // Net parsed-transfer flow per account (Σin − Σout).
  const netTransferFlow = new Map<string, bigint>();
  for (const t of transfers) {
    netTransferFlow.set(t.source, (netTransferFlow.get(t.source) ?? 0n) - t.amount);
    netTransferFlow.set(t.destination, (netTransferFlow.get(t.destination) ?? 0n) + t.amount);
  }

  // Wallet-side accounts (B-02-R): the wallet plus accounts created in this
  // transaction with VERIFIED wallet funding (the temp wrapped-SOL pattern).
  const walletSideAccounts = new Set<string>([walletAddress]);
  for (const ev of createEvidence.values()) {
    if (ev.funder === walletAddress) walletSideAccounts.add(ev.address);
  }

  // Rent participants: external funders / recipients of create/close evidence.
  const rentParticipants = new Set<string>();
  for (const ev of createEvidence.values()) {
    if (ev.funder !== walletAddress) rentParticipants.add(ev.funder);
  }
  for (const ev of closeEvidence.values()) {
    if (ev.recipient !== walletAddress) rentParticipants.add(ev.recipient);
  }

  // ── per-account attribution — instruction evidence ONLY ───────────────
  const attribution: AccountAttribution[] = [];
  let rent = 0n;

  for (let i = 0; i < effectiveKeys.length; i++) {
    if (i === walletIdx) continue;
    const delta = post[i] - pre[i];
    const address = effectiveKeys[i];
    const flow = netTransferFlow.get(address) ?? 0n;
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
      attribution.push({ address, lifecycle, role: 'unchanged', delta, rentComponent: 0n, transferFlow: flow });
      continue;
    }

    if (lifecycle === 'created') {
      // B-05-R: the unique-deficit balance heuristic is REMOVED. Without
      // verified creation instruction evidence the funder is UNKNOWABLE —
      // typed refusal, nothing inferred.
      const ev = createEvidence.get(address);
      if (!ev) return { error: `RENT_ATTRIBUTION_UNRESOLVED:created:${address}` };
      // The ACTUAL rent component: the verified createAccount lamports when
      // present (System); otherwise the balance residual post − net inflow
      // (ATA program does not publish the rent in parsed info).
      let rentComponent: bigint;
      if (ev.rentLamports !== null) {
        rentComponent = ev.rentLamports;
        // Consistency: balance = created rent + net transfer flow.
        if (delta !== rentComponent + flow) {
          return { error: `RENT_ATTRIBUTION_UNRESOLVED:created-balance-conflict:${address}` };
        }
      } else {
        rentComponent = post[i] - flow;
        if (rentComponent < 0n) {
          // The balance cannot cover the attributed principal — the
          // economic nature of the balance is not establishable.
          return { error: `RENT_ATTRIBUTION_UNRESOLVED:created-rent-indeterminate:${address}` };
        }
      }
      if (ev.funder === walletAddress) {
        rent += rentComponent; // created → wallet-paid refundable rent
        attribution.push({ address, lifecycle, role: 'wallet-rent', delta, rentComponent, transferFlow: flow });
      } else {
        attribution.push({ address, lifecycle, role: 'external-rent', delta, rentComponent, transferFlow: flow });
      }
      continue;
    }

    if (lifecycle === 'closed') {
      // B-05-R: the unique-surplus heuristic is REMOVED. A closed account
      // needs a verified closeAccount recipient (outer or inner).
      const ev = closeEvidence.get(address);
      if (!ev) return { error: `RENT_ATTRIBUTION_UNRESOLVED:closed:${address}` };
      // Released rent = pre-balance minus what transfers moved out during
      // the transaction — the actual refundable rent, never the principal
      // that flowed through the account.
      const rentComponent = pre[i] - flow;
      if (rentComponent < 0n) {
        return { error: `RENT_ATTRIBUTION_UNRESOLVED:closed-rent-indeterminate:${address}` };
      }
      if (ev.recipient === walletAddress) {
        rent -= rentComponent; // closed → rent released back to the wallet
        attribution.push({ address, lifecycle, role: 'wallet-rent', delta, rentComponent, transferFlow: flow });
      } else {
        attribution.push({ address, lifecycle, role: 'external-rent', delta, rentComponent, transferFlow: flow });
      }
      continue;
    }

    // modified (lifecycle 'modified' — delta ≠ 0): every lamport of the
    // movement must be EXPLAINED by verified evidence:
    //   delta = netTransferFlow − Σ lamports funded by this account
    //                                      + Σ pre-balances of accounts
    //                                        closed with this account as
    //                                        recipient.
    // B-05-R: being referenced by a swap instruction is NOT proof that an
    // unexplained movement is trade consideration — unexplained movement is
    // a typed refusal.
    let explained = flow;
    for (const ev of createEvidence.values()) {
      if (ev.funder === address && ev.rentLamports !== null) explained -= ev.rentLamports;
    }
    for (const cl of closeEvidence.values()) {
      if (cl.recipient === address) {
        const idx = effectiveKeys.indexOf(cl.address);
        if (idx >= 0) explained += pre[idx];
      }
    }
    if (delta !== explained) {
      return { error: `RENT_ATTRIBUTION_UNRESOLVED:unexplained:${address}` };
    }
    const role: AccountRole = tradeAccounts.has(address)
      ? 'trade'
      : rentParticipants.has(address)
        ? 'external-rent'
        : 'transfer';
    attribution.push({ address, lifecycle, role, delta, rentComponent: 0n, transferFlow: flow });
  }

  return {
    walletIdx,
    walletDelta: post[walletIdx] - pre[walletIdx],
    feeLamports: BigInt(fee),
    rentLamports: rent,
    otherFlowLamports: 0n, // filled by the consideration pass (B-02-R)
    effectiveKeys,
    transfers,
    createEvidence,
    closeEvidence,
    tradeAccounts,
    walletSideAccounts,
    attribution,
  };
}

// ── B-02-R: consideration from INDEPENDENT transfer evidence ─────────────

/**
 * Establishes the trade consideration from parsed System transfers between
 * wallet-side accounts and swap-program accounts — evidence that does NOT
 * depend on the wallet-delta equation, so the equation can serve as a
 * separate consistency check. Also classifies the wallet's non-trade
 * transfers as the attributed other flow.
 *
 * Returns typed unresolved evidence when no transfer corroborates a trade
 * SOL leg at all — a consideration derived from the equation alone can
 * never be self-validated (B-02-R).
 */
function establishConsideration(
  evidence: ExactBalanceEvidence,
  isBuy: boolean,
): { consideration: bigint; other: bigint } | { error: string } {
  let flowOut = 0n; // wallet-side → swap accounts
  let flowIn = 0n;  // swap accounts → wallet-side
  let other = 0n;

  for (const t of evidence.transfers) {
    const sourceIsWalletSide = evidence.walletSideAccounts.has(t.source);
    const destIsWalletSide = evidence.walletSideAccounts.has(t.destination);
    const sourceIsTrade = evidence.tradeAccounts.has(t.source);
    const destIsTrade = evidence.tradeAccounts.has(t.destination);

    if (sourceIsWalletSide && destIsWalletSide) {
      // Internal funding of a wallet-owned account (temp wSOL pattern) —
      // neither trade consideration nor an attributed external flow.
      continue;
    }
    if (sourceIsWalletSide && destIsTrade) {
      flowOut += t.amount;
      continue;
    }
    if (destIsWalletSide && sourceIsTrade) {
      flowIn += t.amount;
      continue;
    }
    if (sourceIsWalletSide || destIsWalletSide) {
      // Non-trade peer transfer — attributed other flow (wallet perspective).
      if (sourceIsWalletSide) other -= t.amount;
      else other += t.amount;
      continue;
    }
    // Neither endpoint is wallet-side: swap plumbing between program
    // accounts or third-party movement — explained per-account above, never
    // wallet consideration.
    continue;
  }

  const net = flowOut - flowIn; // BUY: wallet-side pays; SELL: wallet-side receives
  if (net === 0n) {
    // No transfer corroborates a trade SOL leg at all — the consideration
    // cannot be established from independent evidence (typed unresolved,
    // B-02-R). The wallet equation alone is never sufficient.
    return { error: 'CONSIDERATION_EVIDENCE_UNRESOLVED' };
  }
  if (isBuy ? net < 0n : net > 0n) {
    // Transfer evidence contradicts the claimed trade direction.
    return { error: 'CONSIDERATION_DIRECTION_CONFLICT' };
  }
  return { consideration: isBuy ? net : -net, other };
}

// ── B-06-R: index-bound token evidence with lifecycle-gated zero ─────────

/**
 * SIGNED token delta for (mint, wallet). Entries are bound to ACCOUNT
 * INDEXES (resolved against the effective key list), mint, owner and
 * decimals; duplicates and conflicts are rejected. Zero substitution for a
 * missing entry requires affirmative lifecycle evidence:
 *   • pre-side absence → a VERIFIED creation instruction for the entry's
 *     account in this transaction (System createAccount or ATA create);
 *   • post-side absence → a VERIFIED parsed closeAccount for the account.
 * A present array with no matching entry is NOT automatically a verified
 * zero balance (B-06-R).
 */
function extractSignedTokenDelta(
  tx: DerivableTransaction | null,
  tokenMint: string,
  walletAddress: string,
  expectedDecimals: number,
  evidence: ExactBalanceEvidence,
): { ok: true; signedDelta: bigint } | { ok: false; error: string } {
  const meta = tx?.meta;
  const preList = meta?.preTokenBalances;
  const postList = meta?.postTokenBalances;
  if (preList === undefined || preList === null || postList === undefined || postList === null) {
    return { ok: false, error: 'VERIFY_TOKEN_BALANCES_MISSING' };
  }

  const keyCount = evidence.effectiveKeys.length;

  /**
   * B-06-R: parse one boundary's token balance list with FULL binding —
   * every entry is bound to its account index (resolved against the
   * effective key list), mint, owner, decimals and amount. Malformed
   * indexes, missing ownership, malformed raw quantities, out-of-range
   * decimals and duplicate entries are distinct typed refusals.
   */
  const parseBoundary = (
    list: TokenBalance[],
  ): { ok: true; matching: Array<{ address: string; amount: bigint; decimals: number | undefined }> } | { ok: false; error: string } => {
    const seenIndexes = new Set<number>();
    const matching: Array<{ address: string; amount: bigint; decimals: number | undefined }> = [];
    for (const t of list) {
      const idx = t.accountIndex;
      if (typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0 || idx >= keyCount) {
        return { ok: false, error: 'VERIFY_TOKEN_BALANCE_MALFORMED' };
      }
      // B-06-R: duplicate entries for one account index are ambiguous —
      // conflicting or identical, they are never summed.
      if (seenIndexes.has(idx)) {
        return { ok: false, error: 'VERIFY_TOKEN_BALANCE_DUPLICATE' };
      }
      seenIndexes.add(idx);
      // B-06-R: missing ownership evidence is rejected — an unowned entry
      // cannot prove whose balance it describes.
      if (typeof t.owner !== 'string' || t.owner.length === 0) {
        return { ok: false, error: 'VERIFY_TOKEN_BALANCE_MALFORMED' };
      }
      if (typeof t.mint !== 'string' || t.mint.length === 0) {
        return { ok: false, error: 'VERIFY_TOKEN_BALANCE_MALFORMED' };
      }
      const raw = t.uiTokenAmount?.amount;
      if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
        return { ok: false, error: 'VERIFY_TOKEN_BALANCE_MALFORMED' };
      }
      const decimals = t.uiTokenAmount?.decimals;
      if (decimals !== undefined && (!Number.isInteger(decimals) || decimals < 0 || decimals > 30)) {
        return { ok: false, error: 'VERIFY_TOKEN_BALANCE_MALFORMED' };
      }
      if (t.mint !== tokenMint || t.owner !== walletAddress) continue;
      // B-06-R: inconsistent decimal metadata on a matching entry — the
      // mint's unit scale must agree with the chain-derived decimals.
      if (decimals !== undefined && decimals !== expectedDecimals) {
        return { ok: false, error: 'VERIFY_TOKEN_BALANCE_MALFORMED' };
      }
      matching.push({ address: evidence.effectiveKeys[idx], amount: BigInt(raw), decimals });
    }
    return { ok: true, matching };
  };

  const preParsed = parseBoundary(preList);
  if (!preParsed.ok) return preParsed;
  const postParsed = parseBoundary(postList);
  if (!postParsed.ok) return postParsed;

  let preSum = 0n;
  for (const e of preParsed.matching) preSum += e.amount;
  let postSum = 0n;
  for (const e of postParsed.matching) postSum += e.amount;

  // B-06-R: zero substitution requires affirmative lifecycle evidence.
  //   pre-side absence  → a VERIFIED creation instruction for EVERY post
  //                       entry's account in this transaction;
  //   post-side absence → a VERIFIED parsed closeAccount for EVERY pre
  //                       entry's account.
  // A present array with no matching entry is NOT automatically a verified
  // zero balance, and neither boundary observing the (wallet, mint) pair is
  // never a zero either (regression: false acquisitions from incomplete
  // pre-transaction metadata).
  if (preParsed.matching.length === 0 && postParsed.matching.length > 0) {
    for (const e of postParsed.matching) {
      if (!evidence.createEvidence.has(e.address)) {
        return { ok: false, error: 'VERIFY_TOKEN_ACCOUNT_UNEVIDENCED' };
      }
    }
  }
  if (postParsed.matching.length === 0 && preParsed.matching.length > 0) {
    for (const e of preParsed.matching) {
      if (!evidence.closeEvidence.has(e.address)) {
        return { ok: false, error: 'VERIFY_TOKEN_ACCOUNT_UNEVIDENCED' };
      }
    }
  }
  if (preParsed.matching.length === 0 && postParsed.matching.length === 0) {
    return { ok: false, error: 'VERIFY_TOKEN_ACCOUNT_UNEVIDENCED' };
  }

  return { ok: true, signedDelta: postSum - preSum };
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

  const decimalsInt = Math.trunc(decimals);
  if (!Number.isInteger(decimals) || decimalsInt < 0 || decimalsInt > 30) {
    return { ok: false, error: 'VERIFY_DECIMALS_UNAVAILABLE' };
  }

  // B-04: signed token delta FIRST — direction must agree with the trade
  // side before any absolute quantity is derived.
  const tokenDelta = extractSignedTokenDelta(tx, tokenMint, walletAddress, decimalsInt, evidence);
  if (!tokenDelta.ok) return tokenDelta;
  if (tokenDelta.signedDelta === 0n) {
    return { ok: false, error: 'TOKEN_DELTA_ZERO' };
  }
  if (isBuy ? tokenDelta.signedDelta < 0n : tokenDelta.signedDelta > 0n) {
    return { ok: false, error: 'TOKEN_DIRECTION_CONFLICT' };
  }
  const tokenQuantityRaw = (isBuy ? tokenDelta.signedDelta : -tokenDelta.signedDelta).toString();

  // B-02-R: consideration is established from INDEPENDENT transfer evidence
  // (parsed System transfers between wallet-side and swap accounts) — never
  // from the wallet-delta equation itself. The equation below then serves
  // as a separate consistency check over independently attributed
  // components.
  const considerationResult = establishConsideration(evidence, isBuy);
  if ('error' in considerationResult) return { ok: false, error: considerationResult.error };
  const consideration = considerationResult.consideration;
  const other = considerationResult.other;

  // B-02-R: the signed balance equation as a SEPARATE consistency check.
  // Every term is independently evidenced (wallet delta from balances, fee
  // from meta, rent from instruction evidence, other and consideration from
  // parsed transfers); a mismatch means an unattributed wallet SOL movement
  // exists — typed refusal, nothing inferred.
  const expectedWalletDelta = (isBuy ? -1n : 1n) * consideration - evidence.feeLamports - evidence.rentLamports + other;
  if (evidence.walletDelta !== expectedWalletDelta) {
    return { ok: false, error: 'ATTRIBUTION_INCONSISTENT' };
  }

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
    otherAttributedNetFlowLamports: other.toString(),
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
