import {
  deriveExactFillFromTransaction,
  DerivableTransaction,
  DerivableInstruction,
} from '../../src/execution/fillDerivation';

/**
 * MB-00B-R3 — derivation adversarial regression suite (findings 1 + 2).
 *
 * FINDING 1 — PER-ACCOUNT token validation across BOTH boundaries:
 *   • the false-acquisition regression is PINNED: a genuine acquisition is
 *     exactly 10 units; an omitted unrelated existing balance is a typed
 *     REFUSAL (never silently zero-substituted); per-boundary summation can
 *     NEVER derive the 1,010-unit false acquisition again.
 *   • multiple token accounts of one (mint, wallet) pair sum PER ACCOUNT;
 *   • account disappearance requires closeAccount evidence; account
 *     creation requires creation evidence;
 *   • cross-boundary conflicts (ownership, mint, decimals, MOVED ACCOUNT
 *     INDEX) are malformed evidence.
 *
 * FINDING 2 — route-bound economic attribution:
 *   • consideration transfers must execute inside (or against) a route
 *     invocation whose own accounts or INDEXED CPI subtree reference the
 *     traded mint's token accounts;
 *   • an arbitrary non-system program reference is INSUFFICIENT;
 *   • UNINDEXED inner-instruction bundles cannot be assigned to a route;
 *   • genuine sanitized Jupiter/Solana shapes are supported, including the
 *     wrapped-SOL lifecycle (temporary account creation, SOL top-up,
 *     SyncNative, SPL token movement, closeAccount, rent refund) with
 *     wrapped-SOL PRINCIPAL distinguished from refundable RENT;
 *   • unexplained SOL movement is a typed refusal.
 *
 * All fixtures are realistic sanitized transaction structures: balance
 * arrays satisfy conservation exactly (Σpost − Σpre = −fee), parsed System
 * transfers carry the trade SOL leg, and swap programs identify their
 * accounts.
 */

const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const AGGREGATOR = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'; // sanitized aggregator id
const SWAP_PROGRAM = 'Route111111111111111111111111111111111111111';

const WALLET = 'Wallet1111111111111111111111111111111111111';
const POOL = 'Pool111111111111111111111111111111111111111111';
const MAIN = 'MainAta111111111111111111111111111111111111111';
const AUX = 'AuxAta1111111111111111111111111111111111111111';
const ACCT_A = 'AcctA11111111111111111111111111111111111111111';
const ACCT_B = 'AcctB11111111111111111111111111111111111111111';
const MINT = 'Mint11111111111111111111111111111111111111111';
const NATIVE_MINT = 'So11111111111111111111111111111111111111112';
const TEMP_WSOL = 'TempWsol11111111111111111111111111111111111';
const PRE_WSOL = 'PreWsol111111111111111111111111111111111111';
const POOL_AUTH = 'PoolAuth111111111111111111111111111111111111';
const VAULT = 'Vault1111111111111111111111111111111111111111';

const FEE = 5_000;
const RENT = 2_039_280; // rent-exempt minimum for a token account
const DECIMALS = 6;

const BUY_OPTS = { walletAddress: WALLET, tokenMint: MINT, isBuy: true, decimals: DECIMALS };
const SELL_OPTS = { walletAddress: WALLET, tokenMint: MINT, isBuy: false, decimals: DECIMALS };

// ── fixture builder (full control over indexes and bundles) ──────────────

interface TokenSpec {
  address: string;
  owner: string;
  mint: string;
  pre?: { amount: string; accountIndex: number; decimals?: number } | null;
  post?: { amount: string; accountIndex: number; decimals?: number } | null;
}

interface AccountSpec {
  address: string;
  pre: number;
  post: number;
  /** Loaded address (versioned tx): appended AFTER the static keys. */
  loaded?: boolean;
}

interface BundleSpec {
  /** Outer-instruction index this bundle is bound to; omit = UNINDEXED. */
  index?: number;
  instructions: DerivableInstruction[];
}

interface Fixture {
  accounts: AccountSpec[];
  tokens?: TokenSpec[];
  instructions?: DerivableInstruction[];
  bundles?: BundleSpec[];
  fee?: number;
}

function buildTx(f: Fixture): DerivableTransaction {
  const staticAccounts = f.accounts.filter((a) => !a.loaded);
  const loadedAccounts = f.accounts.filter((a) => a.loaded);
  const fee = f.fee ?? FEE;
  const tokens = f.tokens ?? [];
  const pre = tokens
    .filter((t) => t.pre !== null && t.pre !== undefined)
    .map((t) => ({
      accountIndex: t.pre!.accountIndex,
      mint: t.mint,
      owner: t.owner,
      uiTokenAmount: { amount: t.pre!.amount, ...(t.pre!.decimals !== undefined ? { decimals: t.pre!.decimals } : {}) },
    }));
  const post = tokens
    .filter((t) => t.post !== null && t.post !== undefined)
    .map((t) => ({
      accountIndex: t.post!.accountIndex,
      mint: t.mint,
      owner: t.owner,
      uiTokenAmount: { amount: t.post!.amount, ...(t.post!.decimals !== undefined ? { decimals: t.post!.decimals } : {}) },
    }));
  return {
    meta: {
      err: null,
      fee,
      preBalances: f.accounts.map((a) => a.pre),
      postBalances: f.accounts.map((a) => a.post),
      preTokenBalances: pre,
      postTokenBalances: post,
      ...(f.bundles !== undefined
        ? { innerInstructions: f.bundles.map((b) => ({ ...(b.index !== undefined ? { index: b.index } : {}), instructions: b.instructions })) }
        : {}),
      ...(loadedAccounts.length > 0
        ? { loadedAddresses: { writable: loadedAccounts.map((a) => ({ pubkey: a.address })) } }
        : {}),
    },
    transaction: {
      message: {
        accountKeys: staticAccounts.map((a) => a.address),
        ...(f.instructions !== undefined ? { instructions: f.instructions } : {}),
      },
    },
  } as DerivableTransaction;
}

// ── instruction helpers ────────────────────────────────────────────────

function parsedTransfer(from: string, to: string, lamports: number): DerivableInstruction {
  return {
    programId: SYSTEM_PROGRAM,
    parsed: { type: 'transfer', info: { source: from, destination: to, lamports } },
  };
}

function systemCreateAccount(source: string, destination: string, lamports: number): DerivableInstruction {
  return {
    programId: SYSTEM_PROGRAM,
    parsed: { type: 'createAccount', info: { source, destination, lamports } },
  };
}

function closeAccount(account: string, destination: string): DerivableInstruction {
  return {
    programId: TOKEN_PROGRAM,
    parsed: { type: 'closeAccount', info: { account, destination, owner: WALLET } },
  };
}

function syncNative(account: string): DerivableInstruction {
  // Parsed SPL SyncNative (wrapped-SOL conversion).
  return {
    programId: TOKEN_PROGRAM,
    parsed: { type: 'syncNative', info: { account } },
  };
}

/** SPL token transfer inside the route's CPI subtree (unparsed raw layout). */
function tokenTransfer(from: string, to: string, auth: string): DerivableInstruction {
  return { programId: TOKEN_PROGRAM, accounts: [from, to, auth] };
}

// ── FINDING 1: per-account token validation across both boundaries ───────

describe('MB-00B-R3 finding 1 — the pinned false-acquisition regression (10 vs 1,010 units)', () => {
  it('a GENUINE acquisition derives exactly 10 units (created account + pre-existing account present at both boundaries)', () => {
    // BUY 10 units into the NEWLY CREATED account B; the wallet's unrelated
    // pre-existing account A (1,000 units, untouched) is listed at BOTH
    // boundaries. Conservation: wallet pays consideration + fee + B's rent;
    // B gains the rent; A is unchanged; the pool gains the consideration.
    const C = 50_000_000;
    const tx = buildTx({
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - C - FEE - RENT },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + C },
        { address: ACCT_A, pre: RENT, post: RENT },
        { address: ACCT_B, pre: 0, post: RENT },
      ],
      tokens: [
        { address: ACCT_A, owner: WALLET, mint: MINT, pre: { amount: '1000', accountIndex: 2, decimals: DECIMALS }, post: { amount: '1000', accountIndex: 2, decimals: DECIMALS } },
        { address: ACCT_B, owner: WALLET, mint: MINT, pre: null, post: { amount: '10', accountIndex: 3, decimals: DECIMALS } },
      ],
      instructions: [{ programId: SWAP_PROGRAM, accounts: [WALLET, POOL, ACCT_B] }, systemCreateAccount(WALLET, ACCT_B, RENT)],
      bundles: [{ index: 0, instructions: [parsedTransfer(WALLET, POOL, C)] }],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tokenQuantityRaw).toBe('10'); // the GENUINE acquisition — never 1,010
    expect(r.tokenDeltaRaw).toBe('10');
    expect(r.considerationLamports).toBe(String(C));
    expect(r.rentLamports).toBe(String(RENT)); // the created account's actual rent component
    expect(r.walletDeltaLamports).toBe(String(-(C + FEE + RENT)));
  });

  it('an OMITTED unrelated existing balance is a typed REFUSAL — never silently zero-substituted', () => {
    // Same transaction, but the post-boundary metadata OMITS the untouched
    // pre-existing account A (an incomplete list, not a verified closure).
    // The per-account rule: A is observed pre-side only, with NO closeAccount
    // evidence → typed refusal. Nothing is fabricated from the omission.
    const C = 50_000_000;
    const tx = buildTx({
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - C - FEE - RENT },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + C },
        { address: ACCT_A, pre: RENT, post: RENT },
        { address: ACCT_B, pre: 0, post: RENT },
      ],
      tokens: [
        { address: ACCT_A, owner: WALLET, mint: MINT, pre: { amount: '1000', accountIndex: 2, decimals: DECIMALS }, post: null },
        { address: ACCT_B, owner: WALLET, mint: MINT, pre: null, post: { amount: '10', accountIndex: 3, decimals: DECIMALS } },
      ],
      instructions: [{ programId: SWAP_PROGRAM, accounts: [WALLET, POOL, ACCT_B] }, systemCreateAccount(WALLET, ACCT_B, RENT)],
      bundles: [{ index: 0, instructions: [parsedTransfer(WALLET, POOL, C)] }],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('VERIFY_TOKEN_ACCOUNT_UNEVIDENCED');
  });

  it('the per-boundary SUMMATION shape can NEVER derive the 1,010-unit false acquisition', () => {
    // The R2 bug shape: pre shows wallet account A with 10 units, post shows
    // a DIFFERENT wallet account B with 1,010 units — neither created nor
    // closed. Σpost − Σpre = +1,000 (the false acquisition). The per-account
    // rule refuses BOTH sides (no lifecycle evidence for either account).
    const tx = buildTx({
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - FEE },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 },
        { address: ACCT_A, pre: RENT, post: RENT },
        { address: ACCT_B, pre: RENT, post: RENT },
      ],
      tokens: [
        { address: ACCT_A, owner: WALLET, mint: MINT, pre: { amount: '10', accountIndex: 2, decimals: DECIMALS }, post: null },
        { address: ACCT_B, owner: WALLET, mint: MINT, pre: null, post: { amount: '1010', accountIndex: 3, decimals: DECIMALS } },
      ],
      instructions: [{ programId: SWAP_PROGRAM, accounts: [WALLET, POOL, ACCT_A, ACCT_B] }],
      bundles: [],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('VERIFY_TOKEN_ACCOUNT_UNEVIDENCED');
  });
});

describe('MB-00B-R3 finding 1 — multiple token accounts of one (mint, wallet) pair', () => {
  it('deltas are summed PER ACCOUNT (an intra-wallet transfer nets against the acquisition)', () => {
    // BUY: MAIN acquires 120 units; 20 units are moved OUT of the wallet's
    // AUX account into the pool (a partial additional sale from AUX).
    // Per-account deltas: MAIN +120, AUX −20 → signed delta +100.
    const C = 60_000_000;
    const tx = buildTx({
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - C - FEE },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + C },
        { address: MAIN, pre: RENT, post: RENT },
        { address: AUX, pre: RENT, post: RENT },
      ],
      tokens: [
        { address: MAIN, owner: WALLET, mint: MINT, pre: { amount: '100', accountIndex: 2, decimals: DECIMALS }, post: { amount: '220', accountIndex: 2, decimals: DECIMALS } },
        { address: AUX, owner: WALLET, mint: MINT, pre: { amount: '50', accountIndex: 3, decimals: DECIMALS }, post: { amount: '30', accountIndex: 3, decimals: DECIMALS } },
      ],
      instructions: [{ programId: SWAP_PROGRAM, accounts: [WALLET, POOL, MAIN, AUX] }],
      bundles: [{ index: 0, instructions: [parsedTransfer(WALLET, POOL, C)] }],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tokenDeltaRaw).toBe('100');
    expect(r.tokenQuantityRaw).toBe('100');
    expect(r.considerationLamports).toBe(String(C));
    expect(r.rentLamports).toBe('0');
  });

  it('one account disappearing WITH closeAccount evidence nets against the other account (disappearance handled)', () => {
    // SELL: AUX closes (50 units sold out of it, rent released to the wallet
    // via closeAccount) while MAIN (untouched) stays put. Per-account deltas:
    // MAIN 0, AUX −50 → signed delta −50.
    const C = 30_000_000;
    const tx = buildTx({
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 + C - FEE + RENT },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 - C },
        { address: MAIN, pre: RENT, post: RENT },
        { address: AUX, pre: RENT, post: 0 },
      ],
      tokens: [
        { address: MAIN, owner: WALLET, mint: MINT, pre: { amount: '100', accountIndex: 2, decimals: DECIMALS }, post: { amount: '100', accountIndex: 2, decimals: DECIMALS } },
        { address: AUX, owner: WALLET, mint: MINT, pre: { amount: '50', accountIndex: 3, decimals: DECIMALS }, post: null },
      ],
      instructions: [{ programId: SWAP_PROGRAM, accounts: [WALLET, POOL, MAIN, AUX] }, closeAccount(AUX, WALLET)],
      bundles: [{ index: 0, instructions: [parsedTransfer(POOL, WALLET, C)] }],
    });
    const r = deriveExactFillFromTransaction(tx, SELL_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tokenDeltaRaw).toBe('-50');
    expect(r.tokenQuantityRaw).toBe('50');
    expect(r.considerationLamports).toBe(String(C));
    expect(r.rentLamports).toBe(String(-RENT)); // released rent is a NEGATIVE rent component
    expect(r.walletDeltaLamports).toBe(String(C - FEE + RENT));
  });
});

describe('MB-00B-R3 finding 1 — cross-boundary consistency conflicts', () => {
  const baseAccounts = (): AccountSpec[] => [
    { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - FEE },
    { address: MAIN, pre: RENT, post: RENT },
  ];

  it('a MOVED ACCOUNT INDEX (same address bound to two indexes) is rejected — never summed', () => {
    // The same resolved address occupying TWO different account indexes in
    // one boundary is ambiguous evidence: which binding describes the
    // account's balances is unknowable — a typed refusal, never a sum.
    const tx = buildTx({
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - FEE },
        { address: MAIN, pre: RENT, post: RENT },
        { address: AUX, pre: RENT, post: RENT },
      ],
      tokens: [
        // MAIN listed at ITS index (1) AND at AUX's index (2) in the pre list.
        { address: MAIN, owner: WALLET, mint: MINT, pre: { amount: '100', accountIndex: 1, decimals: DECIMALS }, post: { amount: '100', accountIndex: 1, decimals: DECIMALS } },
        { address: AUX, owner: WALLET, mint: MINT, pre: { amount: '100', accountIndex: 2, decimals: DECIMALS }, post: { amount: '100', accountIndex: 2, decimals: DECIMALS } },
      ],
      instructions: [{ programId: SWAP_PROGRAM, accounts: [WALLET, MAIN, AUX] }],
      bundles: [],
    });
    // Duplicate the MAIN binding under a second index in the PRE boundary.
    (tx.meta!.preTokenBalances as Array<Record<string, unknown>>).push({
      accountIndex: 2,
      mint: MINT,
      owner: WALLET,
      uiTokenAmount: { amount: '100', decimals: DECIMALS },
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('VERIFY_TOKEN_BALANCE_DUPLICATE');
  });

  it('a token entry whose account index does not resolve in the account list is malformed evidence', () => {
    const tx = buildTx({
      accounts: baseAccounts(),
      tokens: [
        {
          address: MAIN,
          owner: WALLET,
          mint: MINT,
          pre: { amount: '100', accountIndex: 1, decimals: DECIMALS },
          post: { amount: '100', accountIndex: 2, decimals: DECIMALS }, // index 2 does not resolve → malformed
        },
      ],
      instructions: [{ programId: SWAP_PROGRAM, accounts: [WALLET, MAIN] }],
      bundles: [],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('VERIFY_TOKEN_BALANCE_MALFORMED');
  });

  it('conflicting OWNERSHIP across boundaries is malformed evidence', () => {
    const tx = buildTx({
      accounts: baseAccounts(),
      tokens: [
        { address: MAIN, owner: WALLET, mint: MINT, pre: { amount: '100', accountIndex: 1, decimals: DECIMALS }, post: { amount: '100', accountIndex: 1, decimals: DECIMALS } },
      ],
      instructions: [{ programId: SWAP_PROGRAM, accounts: [WALLET, MAIN] }],
      bundles: [],
    });
    // Tamper the POST owner directly (the builder binds owners per spec, so
    // build the raw tx and mutate one boundary's owner).
    (tx.meta!.postTokenBalances as Array<{ owner: string }>)[0].owner = 'SomeoneElse1111111111111111111111111111111111';
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('VERIFY_TOKEN_BALANCE_MALFORMED');
  });

  it('conflicting MINT across boundaries is malformed evidence', () => {
    const tx = buildTx({
      accounts: baseAccounts(),
      tokens: [
        { address: MAIN, owner: WALLET, mint: MINT, pre: { amount: '100', accountIndex: 1, decimals: DECIMALS }, post: { amount: '100', accountIndex: 1, decimals: DECIMALS } },
      ],
      instructions: [{ programId: SWAP_PROGRAM, accounts: [WALLET, MAIN] }],
      bundles: [],
    });
    (tx.meta!.postTokenBalances as Array<{ mint: string }>)[0].mint = 'OtherMint111111111111111111111111111111111111';
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('VERIFY_TOKEN_BALANCE_MALFORMED');
  });

  it('DISAGREEING decimals across boundaries are malformed evidence (both-defined rule)', () => {
    const tx = buildTx({
      accounts: baseAccounts(),
      tokens: [
        { address: MAIN, owner: WALLET, mint: MINT, pre: { amount: '100', accountIndex: 1, decimals: 6 }, post: { amount: '100', accountIndex: 1, decimals: 9 } },
      ],
      instructions: [{ programId: SWAP_PROGRAM, accounts: [WALLET, MAIN] }],
      bundles: [],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('VERIFY_TOKEN_BALANCE_MALFORMED');
  });
});

// ── FINDING 2: route-bound economic attribution ──────────────────────────

describe('MB-00B-R3 finding 2 — route-bound consideration', () => {
  it('an AGGREGATOR route with an INDEXED CPI subtree referencing the traded token accounts is sufficient', () => {
    // The aggregator's own accounts do NOT include the trade token account;
    // its indexed CPI subtree (a pool invocation carrying the token account
    // and the System transfer) does. Route eligibility comes from the subtree.
    const C = 40_000_000;
    const tx = buildTx({
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - C - FEE },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + C },
        { address: MAIN, pre: RENT, post: RENT },
        { address: POOL_AUTH, pre: 100_000_000, post: 100_000_000 },
        { address: VAULT, pre: 1_000_000_000, post: 1_000_000_000 },
        { address: AGGREGATOR, pre: 0, post: 0 },
      ],
      tokens: [
        { address: MAIN, owner: WALLET, mint: MINT, pre: { amount: '0', accountIndex: 2, decimals: DECIMALS }, post: { amount: '100', accountIndex: 2, decimals: DECIMALS } },
      ],
      instructions: [{ programId: AGGREGATOR, accounts: [WALLET, POOL_AUTH] }],
      bundles: [
        {
          index: 0,
          instructions: [
            { programId: SWAP_PROGRAM, accounts: [POOL_AUTH, VAULT, MAIN] },
            parsedTransfer(WALLET, POOL, C),
          ],
        },
      ],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.considerationLamports).toBe(String(C));
    expect(r.tokenQuantityRaw).toBe('100');
  });

  it('an ARBITRARY non-system program reference WITHOUT traded-token accounts is INSUFFICIENT', () => {
    // The wallet → pool System transfer exists, but no route invocation
    // references the traded mint's token accounts — the transfer is an
    // attributed OTHER flow, never a trade leg → consideration unresolved.
    const C = 40_000_000;
    const tx = buildTx({
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - C - FEE },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + C },
        { address: MAIN, pre: RENT, post: RENT },
      ],
      tokens: [
        { address: MAIN, owner: WALLET, mint: MINT, pre: { amount: '0', accountIndex: 2, decimals: DECIMALS }, post: { amount: '100', accountIndex: 2, decimals: DECIMALS } },
      ],
      instructions: [{ programId: 'RandomProg111111111111111111111111111111111111', accounts: [WALLET, POOL] }],
      bundles: [{ index: 0, instructions: [parsedTransfer(WALLET, POOL, C)] }],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('CONSIDERATION_EVIDENCE_UNRESOLVED');
  });

  it('UNINDEXED inner instructions cannot be assigned to a route — no route eligibility, no trade leg', () => {
    // The route-eligible instruction (referencing MAIN) and the trade SOL
    // transfer both sit in a bundle WITHOUT an index — such bundles cannot
    // be bound to a route invocation, so the route never becomes eligible
    // and the transfer is an attributed other flow → typed refusal.
    const C = 40_000_000;
    const tx = buildTx({
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - C - FEE },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + C },
        { address: MAIN, pre: RENT, post: RENT },
      ],
      tokens: [
        { address: MAIN, owner: WALLET, mint: MINT, pre: { amount: '0', accountIndex: 2, decimals: DECIMALS }, post: { amount: '100', accountIndex: 2, decimals: DECIMALS } },
      ],
      instructions: [{ programId: AGGREGATOR, accounts: [WALLET, POOL] }],
      bundles: [
        // NO index — unassignable.
        { instructions: [{ programId: SWAP_PROGRAM, accounts: [WALLET, POOL, MAIN] }, parsedTransfer(WALLET, POOL, C)] },
      ],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('CONSIDERATION_EVIDENCE_UNRESOLVED');
  });
});

describe('MB-00B-R3 finding 2 — wrapped-SOL lifecycle (Jupiter-style sanitized fixture)', () => {
  it('temp wSOL: creation → top-up → SyncNative → token movement → closeAccount → rent refund; PRINCIPAL vs RENT separated', () => {
    // A realistic BUY executed through a temporary wrapped-SOL account:
    //   1. System createAccount funds TEMP_WSOL with its RENT (wallet pays);
    //   2. the wallet tops the temp account up with fresh SOL;
    //   3. SyncNative converts the native balance into wrapped principal;
    //   4. the temp account pays the pool the trade consideration;
    //   5. closeAccount releases the REMAINING balance (rent + unused
    //      principal) back to the wallet.
    // The temp account nets zero lamports; the wallet's cost is exactly
    // consideration + fee; the RENT round-trips and is NEVER rent-attributed
    // (created − released) — principal and rent stay separated.
    const C = 45_000_000;
    const topup = 60_000_000;
    const tx = buildTx({
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - FEE - C },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + C },
        { address: TEMP_WSOL, pre: 0, post: 0 },
        { address: MAIN, pre: RENT, post: RENT },
        { address: POOL_AUTH, pre: 100_000_000, post: 100_000_000 },
        { address: VAULT, pre: 1_000_000_000, post: 1_000_000_000 },
        { address: AGGREGATOR, pre: 0, post: 0 },
      ],
      tokens: [
        // MAIN is the wallet's trade ATA: 100 → 200 units (the acquisition).
        { address: MAIN, owner: WALLET, mint: MINT, pre: { amount: '100', accountIndex: 3, decimals: DECIMALS }, post: { amount: '200', accountIndex: 3, decimals: DECIMALS } },
        // The temp wSOL account never exists at a boundary snapshot (created
        // AND closed inside the transaction) — its movement is SOL-evidenced.
      ],
      instructions: [
        { programId: AGGREGATOR, accounts: [WALLET, POOL_AUTH] },
        systemCreateAccount(WALLET, TEMP_WSOL, RENT),
        closeAccount(TEMP_WSOL, WALLET),
      ],
      bundles: [
        {
          index: 0,
          instructions: [
            parsedTransfer(WALLET, TEMP_WSOL, topup), // fresh SOL top-up (internal funding)
            syncNative(TEMP_WSOL), // native → wrapped principal
            { programId: SWAP_PROGRAM, accounts: [POOL_AUTH, VAULT, TEMP_WSOL, MAIN] }, // route subtree references the traded token account
            parsedTransfer(TEMP_WSOL, POOL, C), // the trade SOL leg (wrapped principal)
          ],
        },
      ],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // The wrapped-SOL principal paid the pool — the consideration.
    expect(r.considerationLamports).toBe(String(C));
    // The temp account's rent round-trips: created − released = 0. The
    // wallet's trade-ATA rent is unchanged. NO rent leaks into the fill.
    expect(r.rentLamports).toBe('0');
    // The wallet's exact SOL delta: −consideration − fee (the top-up and the
    // release cancel inside the wallet's own funding loop).
    expect(r.walletDeltaLamports).toBe(String(-(C + FEE)));
    // The genuine acquisition is 100 units.
    expect(r.tokenQuantityRaw).toBe('100');
    expect(r.otherAttributedNetFlowLamports).toBe('0');
  });

  it('PRINCIPAL committed from PRE-EXISTING wrapped storage is an explicit other flow — never absorbed', () => {
    // The wallet's PRE-EXISTING wSOL account funds the trade: the draw comes
    // out of PRE-WRAPPED principal (it never crossed the wallet's liquid
    // balance in this transaction). The wallet pays only the fee; the draw
    // is carried as an explicit attributed other flow so the cost basis
    // includes it.
    const draw = 45_000_000;
    const tx = buildTx({
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - FEE },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + draw },
        { address: PRE_WSOL, pre: draw + RENT, post: RENT },
        { address: MAIN, pre: RENT, post: RENT },
        { address: POOL_AUTH, pre: 100_000_000, post: 100_000_000 },
        { address: VAULT, pre: 1_000_000_000, post: 1_000_000_000 },
        { address: AGGREGATOR, pre: 0, post: 0 },
      ],
      tokens: [
        // The pre-wrapped storage: native-mint token account owned by the
        // wallet — its wrapped balance drops by exactly the drawn principal.
        { address: PRE_WSOL, owner: WALLET, mint: NATIVE_MINT, pre: { amount: String(draw + RENT), accountIndex: 2, decimals: 9 }, post: { amount: String(RENT), accountIndex: 2, decimals: 9 } },
        { address: MAIN, owner: WALLET, mint: MINT, pre: { amount: '100', accountIndex: 3, decimals: DECIMALS }, post: { amount: '200', accountIndex: 3, decimals: DECIMALS } },
      ],
      instructions: [{ programId: AGGREGATOR, accounts: [WALLET, POOL_AUTH] }],
      bundles: [
        {
          index: 0,
          instructions: [
            { programId: SWAP_PROGRAM, accounts: [POOL_AUTH, VAULT, PRE_WSOL, MAIN] },
            tokenTransfer(PRE_WSOL, VAULT, POOL_AUTH), // the wrapped principal moves to the pool vault
            parsedTransfer(PRE_WSOL, POOL, draw), // the SOL leg from pre-wrapped storage
          ],
        },
      ],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.considerationLamports).toBe(String(draw));
    // The pre-wrapped draw is an explicit OTHER flow: consideration + other
    // = the total principal committed to the trade.
    expect(r.otherAttributedNetFlowLamports).toBe(String(draw));
    // The wallet's liquid balance moved only by the fee.
    expect(r.walletDeltaLamports).toBe(String(-FEE));
    expect(r.tokenQuantityRaw).toBe('100');
  });

  it('UNEXPLAINED SOL movement (the pool gains consideration with NO transfer evidence) is a typed refusal', () => {
    // Conservation holds, the route is eligible — but the pool's SOL gain is
    // not explained by any parsed transfer. Being referenced by the route is
    // NOT proof of trade consideration: the movement is unattributable.
    const C = 45_000_000;
    const tx = buildTx({
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - FEE - C },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + C },
        { address: MAIN, pre: RENT, post: RENT },
        { address: POOL_AUTH, pre: 100_000_000, post: 100_000_000 },
        { address: AGGREGATOR, pre: 0, post: 0 },
      ],
      tokens: [
        { address: MAIN, owner: WALLET, mint: MINT, pre: { amount: '100', accountIndex: 2, decimals: DECIMALS }, post: { amount: '200', accountIndex: 2, decimals: DECIMALS } },
      ],
      instructions: [{ programId: AGGREGATOR, accounts: [WALLET, POOL_AUTH, MAIN] }],
      bundles: [{ index: 0, instructions: [{ programId: SWAP_PROGRAM, accounts: [POOL_AUTH, MAIN] }] }],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatch(/^RENT_ATTRIBUTION_UNRESOLVED:unexplained:/);
  });
});
