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
 * ── MB-00B-R3 corrections (independent acceptance corrections) ───────────
 *
 * FINDING 1 — PER-ACCOUNT token validation across BOTH boundaries. The
 *   R2 shape summed (mint, owner) amounts PER BOUNDARY (Σpost − Σpre), so
 *   a pre list showing one wallet account with 10 units and a post list
 *   showing a DIFFERENT wallet account with 1,010 units — neither created
 *   nor closed in the transaction — derived a false +1,000 acquisition
 *   from incomplete pre-transaction metadata. The delta is now computed
 *   PER TOKEN ACCOUNT (resolved through its account index against the
 *   effective key list, consistent across both boundaries): every account
 *   observed on only one boundary without affirmative lifecycle evidence
 *   (a verified creation instruction pre-side, a verified parsed
 *   closeAccount post-side) is a typed refusal — never a zero, never a
 *   sum. Ownership, mint and decimals must agree for the same account
 *   across both boundaries; conflicts (including a different account
 *   index for the same address) are malformed evidence.
 *
 * FINDING 2 — consideration is bound to VERIFIED SWAP-ROUTE evidence.
 *   An arbitrary program reference is INSUFFICIENT: a non-system program
 *   invocation qualifies as swap-route evidence ONLY when it (or its CPI
 *   subtree) references the traded mint's own token accounts — a program
 *   that never touches the traded token cannot be the route that moved it.
 *   Consideration transfers must additionally be route-bound: a parsed
 *   System transfer counts as a trade leg only when it executes inside a
 *   route invocation's CPI tree or its counterparty is referenced by one —
 *   every other wallet-involved transfer is an attributed OTHER flow.
 *   PRE-EXISTING wallet-owned wrapped-SOL accounts (native-mint token
 *   accounts) are wallet-side principal storage: actual wrapped-SOL
 *   principal movement is supported (top-ups are internal funding; route-
 *   bound legs carry the full trade SOL), and principal committed from
 *   pre-wrapped storage is attributed as an explicit other flow — never
 *   silently absorbed. The refundable rent of a CLOSED account is its
 *   balance at close (pre + net transfer flow) minus the inflows already
 *   attributed through classified transfers — rent and principal never
 *   merge, and a release never double-counts consideration that arrived
 *   by transfer during the transaction.
 *
 * ── Supported transaction structures (B-02-R documentation) ──────────────
 *
 * The derivation accepts jsonParsed `getTransaction` responses in which
 * EVERY lamport movement on every non-wallet account is explained by one
 * of exactly three evidence channels (outer OR inner instructions):
 *
 *   1. parsed System `transfer` instructions (verified source, destination
 *      and lamports) — the SOL leg of the trade (wallet-side ↔ route-
 *      bound swap accounts), attributed other flows (wallet ↔ non-trade
 *      peers) and swap plumbing;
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
 * merge. A PRE-EXISTING wallet wrapped-SOL account is equally supported:
 * top-ups are internal funding, route-bound legs carry the trade SOL, and
 * the close releases only the account's rent (plus principal already
 * attributed through classified transfers). Versioned transactions are
 * supported via meta.loadedAddresses (merged in RPC order: static keys,
 * writable, readonly). Any structure that carries an unexplained lamport
 * movement, an unparsable wallet-involved transfer, or a trade SOL leg
 * without route-bound transfer evidence is rejected with a typed error
 * before any accounting state can change.
 *
 * Fee attribution (docs/audits/MB-00B §6, R2 §B-02-R, R3 §finding 2):
 *   walletDelta   = postBalances[wallet] − preBalances[wallet]  (SIGNED,
 *                   includes the fee burn — it is real paid SOL)
 *   fee           = meta.fee (network + priority)
 *   rent          = wallet-attributed created − released rent (SIGNED)
 *   other         = attributed non-trade wallet SOL movements (SIGNED),
 *                   including pre-wrapped principal committed to the trade
 *   consideration = INDEPENDENT route-bound transfer evidence, then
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
    /**
     * Inner instructions (CPIs) — jsonParsed parses System transfers inside
     * them too. `index` is the OUTER instruction the bundle belongs to; the
     * CPI-containment evidence (R3 finding 2) relies on it when present.
     */
    innerInstructions?: Array<{ index?: number; instructions?: DerivableInstruction[] }>;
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

// ── known program ids (attribution taxonomy) ─────────────────────────────
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const NATIVE_SOL_MINT = 'So11111111111111111111111111111111111111112';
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
  | 'trade'              // route-bound swap-route account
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

// ── R3 finding 2: transfer classification (route-bound evidence) ─────────

/**
 * How one verified parsed transfer is attributed, from INSTRUCTION-LINKED
 * evidence only:
 *   internal  — wallet-side → wallet-side (funding of a wallet-owned
 *               account, incl. wrapped-SOL top-ups): never consideration.
 *   trade-out — wallet-side → route-bound swap account (the paid SOL leg).
 *   trade-in  — route-bound swap account → wallet-side (the received leg).
 *   other     — exactly one endpoint wallet-side, neither trade: an
 *               attributed non-trade wallet movement.
 *   plumbing  — neither endpoint wallet-side: swap internals / third-party
 *               movement, explained per-account, never wallet consideration.
 *
 * A transfer is route-bound ONLY when it executes inside a swap-route
 * invocation's CPI tree or its counterparty is referenced by one (R3
 * finding 2: arbitrary program references are insufficient). A non-system
 * program invocation qualifies as swap-route evidence only when it (or its
 * CPI subtree) references the traded mint's own token accounts.
 */
type TransferRole = 'internal' | 'trade-out' | 'trade-in' | 'other' | 'plumbing';

interface ClassifiedTransfer {
  source: string;
  destination: string;
  amount: bigint;
  role: TransferRole;
  /** For role 'other': the SIGNED amount from the wallet's perspective. */
  walletSigned: bigint;
}

interface ExactBalanceEvidence {
  walletIdx: number;
  walletDelta: bigint;       // signed
  feeLamports: bigint;       // ≥ 0
  rentLamports: bigint;      // signed, wallet-attributed only (created − released)
  otherFlowLamports: bigint; // signed, attributed non-trade WALLET movements
  effectiveKeys: string[];
  transfers: VerifiedTransfer[];
  /** Transfers with their route-bound classification (R3 finding 2). */
  classifiedTransfers: ClassifiedTransfer[];
  createEvidence: Map<string, CreateEvidence>;
  closeEvidence: Map<string, CloseEvidence>;
  tradeAccounts: Set<string>;
  /** Accounts funded by the wallet (created in this tx) — wallet-side for B-02-R. */
  walletSideAccounts: Set<string>;
  /** Pre-wrapped principal committed to the trade from wallet-owned native-mint
   *  accounts that existed BEFORE the transaction (R3 finding 2). */
  preWrappedCommitted: bigint;
  /** Attributed transfer inflows per destination account (trade-in / other):
   *  excluded from a closed account's refundable rent so a release never
   *  double-counts value that arrived by transfer (R3 finding 2). */
  attributedInflows: Map<string, bigint>;
  attribution: AccountAttribution[];
}

/**
 * Shared exact balance evidence (B-05-R / B-02-R / R3 findings 1–2). Every
 * lamport movement on every account must be explained by verified
 * instruction evidence (parsed transfers, create funding, close releases);
 * anything unexplained fails the derivation with a typed unresolved-
 * evidence error — nothing is silently absorbed into the trade flow.
 */
function buildExactBalanceEvidence(
  tx: DerivableTransaction | null,
  walletAddress: string,
  tokenMint: string,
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
  const innerBundles = Array.isArray(tx.meta.innerInstructions) ? tx.meta.innerInstructions : [];
  const inner: DerivableInstruction[] = [];
  for (const bundle of innerBundles) {
    if (bundle && Array.isArray(bundle.instructions)) inner.push(...bundle.instructions);
  }
  const instructions = [...outer, ...inner];

  // ── R3 finding 2: swap-route eligibility ──────────────────────────────
  // The traded mint's own token accounts (any owner) as observed by the
  // chain's token balance lists. A program invocation is swap-route
  // evidence only when it (or its CPI subtree) references one of them —
  // a route that never touches the traded token's accounts cannot be the
  // route that moved the token (arbitrary program references are not
  // sufficient).
  const resolveIndex = (idx: unknown): string | null => {
    if (typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0 || idx >= effectiveKeys.length) {
      return null;
    }
    return effectiveKeys[idx];
  };
  const tradedMintAccounts = new Set<string>();
  for (const list of [tx.meta.preTokenBalances, tx.meta.postTokenBalances]) {
    if (!Array.isArray(list)) continue;
    for (const t of list) {
      if (t?.mint !== tokenMint) continue;
      const addr = resolveIndex(t.accountIndex);
      if (addr) tradedMintAccounts.add(addr);
    }
  }

  // Swap-route invocations: OUTER non-system/token/ATA program calls, with
  // the full referenced set of their own CPI subtree (inner bundles whose
  // `index` points at the outer instruction). Bundles WITHOUT an index
  // cannot be bound to a specific invocation — they still contribute their
  // instructions to the evidence channels below, but never to a route
  // subtree: attributing arbitrary inner endpoints to a route invocation
  // would let unrelated wallet transfers masquerade as trade legs (R3
  // finding 2).
  interface RouteInvocation {
    addresses: Set<string>;
    subtreeAddresses: Set<string>;
  }
  const routeInvocations: RouteInvocation[] = [];
  const bundleByIndex = new Map<number, DerivableInstruction[]>();
  for (const bundle of innerBundles) {
    if (!bundle || !Array.isArray(bundle.instructions)) continue;
    if (typeof bundle.index === 'number' && Number.isSafeInteger(bundle.index) && bundle.index >= 0) {
      const arr = bundleByIndex.get(bundle.index) ?? [];
      arr.push(...bundle.instructions);
      bundleByIndex.set(bundle.index, arr);
    }
  }
  for (let i = 0; i < outer.length; i++) {
    const ixn = outer[i];
    const pid = ixn?.programId;
    if (!pid || TOKEN_PROGRAMS.has(pid) || pid === SYSTEM_PROGRAM || pid === ATA_PROGRAM) continue;
    const own = new Set<string>(instructionAddresses(ixn));
    const subtree = new Set<string>(own);
    for (const innerIxn of bundleByIndex.get(i) ?? []) {
      for (const a of instructionAddresses(innerIxn)) subtree.add(a);
    }
    routeInvocations.push({ addresses: own, subtreeAddresses: subtree });
  }
  const tradeAccounts = new Set<string>();
  for (const inv of routeInvocations) {
    // R3 finding 2: route eligibility requires traded-mint token evidence
    // in the invocation's own accounts or its CPI subtree.
    let eligible = false;
    for (const a of inv.subtreeAddresses) {
      if (tradedMintAccounts.has(a)) {
        eligible = true;
        break;
      }
    }
    if (!eligible) continue;
    for (const a of inv.subtreeAddresses) tradeAccounts.add(a);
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

  // Wallet-side accounts (B-02-R + R3 finding 2): the wallet, accounts
  // created in this transaction with VERIFIED wallet funding (the temp
  // wrapped-SOL pattern), and wallet-owned PRE-EXISTING native-mint token
  // accounts — wrapped-SOL principal storage whose movement is real
  // principal, evidenced by parsed transfers.
  const walletSideAccounts = new Set<string>([walletAddress]);
  for (const ev of createEvidence.values()) {
    if (ev.funder === walletAddress) walletSideAccounts.add(ev.address);
  }
  for (const list of [tx.meta.preTokenBalances, tx.meta.postTokenBalances]) {
    if (!Array.isArray(list)) continue;
    for (const t of list) {
      if (t?.mint !== NATIVE_SOL_MINT || t.owner !== walletAddress) continue;
      const addr = resolveIndex(t.accountIndex);
      if (addr) walletSideAccounts.add(addr);
    }
  }

  // Rent participants: external funders / recipients of create/close evidence.
  const rentParticipants = new Set<string>();
  for (const ev of createEvidence.values()) {
    if (ev.funder !== walletAddress) rentParticipants.add(ev.funder);
  }
  for (const ev of closeEvidence.values()) {
    if (ev.recipient !== walletAddress) rentParticipants.add(ev.recipient);
  }

  // ── R3 finding 2: transfer classification (route-bound, before
  //    per-account attribution so rent excludes already-attributed inflows)
  const classifiedTransfers: ClassifiedTransfer[] = [];
  let other = 0n;
  const attributedInflows = new Map<string, bigint>();
  /** Gross parsed-transfer inflows per account (for the pre-wrapped draw). */
  const grossInflow = new Map<string, bigint>();
  /** Trade-out totals per source account (for the pre-wrapped draw). */
  const tradeOutBySource = new Map<string, bigint>();
  const noteInflow = (dest: string, amount: bigint): void => {
    attributedInflows.set(dest, (attributedInflows.get(dest) ?? 0n) + amount);
    grossInflow.set(dest, (grossInflow.get(dest) ?? 0n) + amount);
  };

  for (const t of transfers) {
    const sourceIsWalletSide = walletSideAccounts.has(t.source);
    const destIsWalletSide = walletSideAccounts.has(t.destination);
    const sourceIsTrade = tradeAccounts.has(t.source);
    const destIsTrade = tradeAccounts.has(t.destination);

    if (sourceIsWalletSide && destIsWalletSide) {
      // Internal funding of a wallet-owned account (temp/pre-existing wSOL
      // pattern) — neither trade consideration nor an attributed external
      // flow. The funded principal reaches the wallet again through the
      // close release, so this inflow is NOT excluded from the release's
      // rent component (only trade-in / other inflows are — they were
      // already attributed through their own transfer).
      grossInflow.set(t.destination, (grossInflow.get(t.destination) ?? 0n) + t.amount);
      classifiedTransfers.push({ ...t, role: 'internal', walletSigned: 0n });
      continue;
    }
    if (sourceIsWalletSide && destIsTrade) {
      // R3 finding 2: the trade SOL leg paid FROM a wallet-side account.
      tradeOutBySource.set(t.source, (tradeOutBySource.get(t.source) ?? 0n) + t.amount);
      classifiedTransfers.push({ ...t, role: 'trade-out', walletSigned: -t.amount });
      continue;
    }
    if (destIsWalletSide && sourceIsTrade) {
      noteInflow(t.destination, t.amount);
      classifiedTransfers.push({ ...t, role: 'trade-in', walletSigned: t.amount });
      continue;
    }
    if (sourceIsWalletSide || destIsWalletSide) {
      // Non-trade peer transfer — attributed other flow (wallet perspective).
      const signed = sourceIsWalletSide ? -t.amount : t.amount;
      other += signed;
      if (destIsWalletSide) noteInflow(t.destination, t.amount);
      classifiedTransfers.push({ ...t, role: 'other', walletSigned: signed });
      continue;
    }
    // Neither endpoint is wallet-side: swap plumbing between program
    // accounts or third-party movement — explained per-account above, never
    // wallet consideration.
    classifiedTransfers.push({ ...t, role: 'plumbing', walletSigned: 0n });
  }

  // R3 finding 2: pre-wrapped principal committed to the trade. For every
  // wallet-owned wrapped-SOL account that EXISTED BEFORE the transaction
  // (never created here, never the wallet itself), the trade draw on its
  // PRE-EXISTING principal is its trade-out minus what the transaction
  // itself transferred in — fresh top-ups are NOT pre-wrapped principal.
  // This amount is an explicit attributed other flow: it left the wallet's
  // wrapped storage into the trade, and the cost basis must carry it — but
  // it never crossed the wallet's liquid balance in THIS transaction.
  let preWrappedCommitted = 0n;
  for (const [source, tradedOut] of tradeOutBySource) {
    if (source === walletAddress || createEvidence.has(source)) continue;
    if (!walletSideAccounts.has(source)) continue;
    const drawn = tradedOut - (grossInflow.get(source) ?? 0n);
    if (drawn > 0n) preWrappedCommitted += drawn;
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
      // R3 finding 2: the amount released to the recipient is the account's
      // balance at close — pre-balance plus the NET parsed-transfer flow
      // (pre + Σin − Σout). MINUS the inflows already attributed through
      // classified transfers (trade-in / other): that value reached the
      // wallet through the classified transfer, never through the release —
      // counting it twice would corrupt the signed balance equation.
      // Rent and principal never merge: principal flows are transfer-
      // evidenced; only the unattributed residual is refundable rent.
      const release = pre[i] + flow;
      const attributed = attributedInflows.get(address) ?? 0n;
      const rentComponent = release - attributed;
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
    //                                      + Σ releases of accounts closed
    //                                        with this account as recipient
    //                                        (the FULL balance at close:
    //                                        pre + net transfer flow).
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
        if (idx >= 0) explained += pre[idx] + (netTransferFlow.get(cl.address) ?? 0n);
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
    otherFlowLamports: other + preWrappedCommitted, // classified (B-02-R / R3 finding 2)
    effectiveKeys,
    transfers,
    classifiedTransfers,
    createEvidence,
    closeEvidence,
    tradeAccounts,
    walletSideAccounts,
    preWrappedCommitted,
    attributedInflows,
    attribution,
  };
}

// ── B-06-R + R3 finding 1: index/account-bound token evidence ────────────

interface ParsedTokenEntry {
  address: string;
  accountIndex: number;
  mint: string;
  owner: string;
  amount: bigint;
  decimals: number | undefined;
}

/**
 * SIGNED token delta for (mint, wallet) — computed PER TOKEN ACCOUNT across
 * BOTH transaction boundaries (R3 finding 1).
 *
 * Entries are bound to ACCOUNT INDEXES (resolved against the effective key
 * list), mint, owner and decimals; duplicates and conflicts are rejected.
 * For every token account observed in BOTH boundaries, ownership, mint,
 * decimals and the account index must agree — conflicting ownership,
 * inconsistent mint/decimals or a moved index is malformed evidence. The
 * delta of each account is post − pre for accounts observed on both sides;
 * an account observed on only ONE side without affirmative lifecycle
 * evidence is a typed refusal:
 *   • post-side-only → a VERIFIED creation instruction for that account in
 *     this transaction (System createAccount or ATA create);
 *   • pre-side-only → a VERIFIED parsed closeAccount for that account.
 * Summing per boundary (Σpost − Σpre) is PROHIBITED — a pre list showing
 * one wallet account and a post list showing another must never derive a
 * false acquisition from incomplete metadata (regression: the 10-unit vs
 * 1,010-unit false acquisition).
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
   * decimals and duplicate entries (same index OR the same resolved
   * address under different indexes) are distinct typed refusals.
   */
  const parseBoundary = (
    list: TokenBalance[],
  ): { ok: true; entries: Map<string, ParsedTokenEntry> } | { ok: false; error: string } => {
    const seenIndexes = new Set<number>();
    const byAddress = new Map<string, ParsedTokenEntry>();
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
      const address = evidence.effectiveKeys[idx];
      // R3 finding 1: the same resolved address under TWO different indexes
      // in one boundary is ambiguous evidence — never summed.
      const existing = byAddress.get(address);
      if (existing) {
        return { ok: false, error: 'VERIFY_TOKEN_BALANCE_DUPLICATE' };
      }
      byAddress.set(address, {
        address,
        accountIndex: idx,
        mint: t.mint,
        owner: t.owner,
        amount: BigInt(raw),
        decimals,
      });
    }
    return { ok: true, entries: byAddress };
  };

  const preParsed = parseBoundary(preList);
  if (!preParsed.ok) return preParsed;
  const postParsed = parseBoundary(postList);
  if (!postParsed.ok) return postParsed;

  // R3 finding 1: cross-boundary consistency — the same token account must
  // describe itself identically on both sides: same index in the account
  // list, same mint, same owner and the same decimals (both-defined rule:
  // a boundary that cannot derive decimals is less information, not a
  // conflict, but a DISAGREEING pair is malformed).
  for (const [address, preEntry] of preParsed.entries) {
    const postEntry = postParsed.entries.get(address);
    if (!postEntry) continue;
    if (
      preEntry.accountIndex !== postEntry.accountIndex ||
      preEntry.mint !== postEntry.mint ||
      preEntry.owner !== postEntry.owner
    ) {
      return { ok: false, error: 'VERIFY_TOKEN_BALANCE_MALFORMED' };
    }
    if (
      preEntry.decimals !== undefined &&
      postEntry.decimals !== undefined &&
      preEntry.decimals !== postEntry.decimals
    ) {
      return { ok: false, error: 'VERIFY_TOKEN_BALANCE_MALFORMED' };
    }
  }

  // Per-account signed delta for (mint, wallet) entries — lifecycle-gated.
  let signedDelta = 0n;
  let observedPair = false;
  for (const [address, postEntry] of postParsed.entries) {
    if (postEntry.mint !== tokenMint || postEntry.owner !== walletAddress) continue;
    // B-06-R: inconsistent decimal metadata on a matching entry — the
    // mint's unit scale must agree with the chain-derived decimals.
    if (postEntry.decimals !== undefined && postEntry.decimals !== expectedDecimals) {
      return { ok: false, error: 'VERIFY_TOKEN_BALANCE_MALFORMED' };
    }
    const preEntry = preParsed.entries.get(address);
    if (preEntry) {
      if (preEntry.decimals !== undefined && preEntry.decimals !== expectedDecimals) {
        return { ok: false, error: 'VERIFY_TOKEN_BALANCE_MALFORMED' };
      }
      observedPair = true;
      signedDelta += postEntry.amount - preEntry.amount;
    } else {
      // Post-side-only account: a verified zero pre-balance requires
      // affirmative lifecycle evidence — a VERIFIED creation instruction
      // for THIS account. Absence from the pre list is NOT a zero.
      if (!evidence.createEvidence.has(address)) {
        return { ok: false, error: 'VERIFY_TOKEN_ACCOUNT_UNEVIDENCED' };
      }
      observedPair = true;
      signedDelta += postEntry.amount;
    }
  }
  for (const [address, preEntry] of preParsed.entries) {
    if (preEntry.mint !== tokenMint || preEntry.owner !== walletAddress) continue;
    if (preEntry.decimals !== undefined && preEntry.decimals !== expectedDecimals) {
      return { ok: false, error: 'VERIFY_TOKEN_BALANCE_MALFORMED' };
    }
    if (postParsed.entries.has(address)) continue; // handled above
    // Pre-side-only account: a verified zero post-balance requires a
    // VERIFIED parsed closeAccount for THIS account.
    if (!evidence.closeEvidence.has(address)) {
      return { ok: false, error: 'VERIFY_TOKEN_ACCOUNT_UNEVIDENCED' };
    }
    observedPair = true;
    signedDelta -= preEntry.amount;
  }

  // Neither boundary observes the (wallet, mint) pair at all — no signed
  // token delta is derivable (B-06-R: never a verified zero).
  if (!observedPair) {
    return { ok: false, error: 'VERIFY_TOKEN_ACCOUNT_UNEVIDENCED' };
  }

  return { ok: true, signedDelta };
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

  const evidence = buildExactBalanceEvidence(tx, walletAddress, tokenMint);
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

  // B-02-R + R3 finding 2: consideration is established from INDEPENDENT,
  // ROUTE-BOUND transfer evidence (parsed System transfers between
  // wallet-side accounts and swap-route accounts whose invocation actually
  // references the traded mint's token accounts) — never from the
  // wallet-delta equation itself. The equation below then serves as a
  // separate consistency check over independently attributed components.
  const considerationResult = establishConsideration(evidence, isBuy);
  if ('error' in considerationResult) return { ok: false, error: considerationResult.error };
  const consideration = considerationResult.consideration;
  const other = considerationResult.other;

  // B-02-R: the signed balance equation as a SEPARATE consistency check.
  // Every term is independently evidenced (wallet delta from balances, fee
  // from meta, rent from instruction evidence, other and consideration from
  // classified parsed transfers); a mismatch means an unattributed wallet
  // SOL movement exists — typed refusal, nothing inferred.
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

// ── B-02-R + R3 finding 2: route-bound consideration ─────────────────────

/**
 * Establishes the trade consideration from the CLASSIFIED parsed System
 * transfers: trade legs are exactly the transfers bound to swap-route
 * evidence (route invocation's CPI subtree or route-referenced
 * counterparties). The other flow is the classified non-trade wallet
 * movements plus pre-wrapped principal committed to the trade — evidence
 * that does NOT depend on the wallet-delta equation, so the equation can
 * serve as a separate consistency check.
 *
 * Returns typed unresolved evidence when no route-bound transfer
 * corroborates a trade SOL leg at all — a consideration derived from the
 * equation alone can never be self-validated (B-02-R).
 */
function establishConsideration(
  evidence: ExactBalanceEvidence,
  isBuy: boolean,
): { consideration: bigint; other: bigint } | { error: string } {
  let flowOut = 0n; // wallet-side → route-bound swap accounts
  let flowIn = 0n;  // route-bound swap accounts → wallet-side
  let other = 0n;

  for (const t of evidence.classifiedTransfers) {
    if (t.role === 'trade-out') flowOut += t.amount;
    else if (t.role === 'trade-in') flowIn += t.amount;
    else if (t.role === 'other') other += t.walletSigned;
    // internal / plumbing: never consideration, never other.
  }

  const net = flowOut - flowIn; // BUY: wallet-side pays; SELL: wallet-side receives
  if (net === 0n) {
    // No route-bound transfer corroborates a trade SOL leg at all — the
    // consideration cannot be established from independent evidence (typed
    // unresolved, B-02-R). The wallet equation alone is never sufficient,
    // and an arbitrary program reference is not route evidence.
    return { error: 'CONSIDERATION_EVIDENCE_UNRESOLVED' };
  }
  if (isBuy ? net < 0n : net > 0n) {
    // Transfer evidence contradicts the claimed trade direction.
    return { error: 'CONSIDERATION_DIRECTION_CONFLICT' };
  }
  // R3 finding 2: pre-wrapped principal committed to the trade is part of
  // the attributed other flow (it was already inside the wallet's wrapped
  // storage before the transaction — it never crossed the wallet's liquid
  // balance, but the trade consumed it and the cost basis must carry it).
  return { consideration: isBuy ? net : -net, other: other + evidence.preWrappedCommitted };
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
