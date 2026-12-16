import {
  deriveExactFillFromTransaction,
  DerivableTransaction,
  DerivableInstruction,
} from '../../src/execution/fillDerivation';

/**
 * MB-00B-R2 — derivation-level evidence integrity regression suite
 * (independent financial acceptance closure):
 *
 *   B-02-R — consideration established from INDEPENDENT parsed-transfer
 *            evidence; the signed wallet equation is a separate consistency
 *            check; the global balance-conservation identity is restored.
 *   B-04   — signed token delta preserved; direction validated before the
 *            absolute booked quantity is derived (R1-accepted, unchanged).
 *   B-05-R — rent attribution from instruction evidence ONLY (the
 *            unique-deficit/unique-surplus heuristics are REMOVED); actual
 *            rent components established independently; wrapped-SOL
 *            principal distinguished from refundable rent; unexplained
 *            account movements rejected.
 *   B-06-R — token entries bound to account indexes, mint, owner, decimals
 *            and lifecycle; zero substitution requires affirmative
 *            lifecycle evidence; duplicate/malformed/inconsistent entries
 *            rejected (false-acquisition regression included).
 *   B-10   — safe-integer boundary validation before any BigInt conversion
 *            (R1-accepted, unchanged).
 *
 * All fixtures are REALISTIC sanitized transaction structures: the trade
 * SOL leg is evidenced by parsed System transfers (inner CPI), the balance
 * arrays satisfy conservation exactly (Σpost − Σpre = −fee), and swap
 * programs identify their accounts.
 */

const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const SWAP_PROGRAM = 'Route111111111111111111111111111111111111111';

const WALLET = 'Wallet1111111111111111111111111111111111111';
const POOL = 'Pool111111111111111111111111111111111111111111';
const ATA = 'Ata111111111111111111111111111111111111111111';
const MINT = 'Mint11111111111111111111111111111111111111111';
const UNRELATED = 'Unrelated11111111111111111111111111111111111';
const EXTERNAL_FUNDER = 'ExtFunder1111111111111111111111111111111111';
const TRANSFER_PEER = 'TransferPeer1111111111111111111111111111111';
const TEMP_WSOL = 'TempWsol11111111111111111111111111111111111';

const FEE = 5_000;
const RENT = 2_039_280; // rent-exempt minimum for a token account

interface MockAccount {
  address: string;
  pre: number;
  post: number;
}

interface MockTokenEntry {
  address: string;
  owner: string;
  pre: number | string | null; // null = verified account absence at that boundary
  post: number | string | null;
  mint?: string;
  decimals?: number;
  /** Explicit index for ALT-loaded accounts (not present in the static keys). */
  accountIndex?: number;
}

interface MockTxSpec {
  accounts: MockAccount[];
  fee?: number;
  tokens?: MockTokenEntry[];
  instructions?: DerivableInstruction[];
  /** CPI instructions — parsed System transfers inside them ARE evidence. */
  innerInstructions?: DerivableInstruction[];
  /** Simulate a versioned transaction's ALT-loaded addresses. */
  loadedAddresses?: Array<string>;
}

function txEntry(e: MockTokenEntry, side: 'pre' | 'post', accounts: MockAccount[]) {
  const raw = e[side];
  if (raw === null) return null;
  const idx = e.accountIndex ?? accounts.findIndex((a) => a.address === e.address);
  if (idx < 0) throw new Error(`fixture error: token account ${e.address} not in accountKeys`);
  return {
    accountIndex: idx,
    mint: e.mint ?? MINT,
    owner: e.owner,
    uiTokenAmount: {
      amount: String(raw),
      ...(e.decimals !== undefined ? { decimals: e.decimals } : {}),
    },
  };
}

/**
 * Builds a DerivableTransaction. Token entries with `null` at a boundary are
 * OMITTED from that boundary's array (the RPC lists only extant token
 * accounts); the ARRAY itself always exists (missing metadata is a distinct
 * B-06 case tested separately).
 */
function mockTx(spec: MockTxSpec, over: Partial<DerivableTransaction['meta']> = {}): DerivableTransaction {
  const fee = spec.fee ?? FEE;
  const tokens = spec.tokens ?? [];
  const accounts = spec.accounts;
  const pre = tokens.map((t) => txEntry(t, 'pre', accounts)).filter((t) => t !== null);
  const post = tokens.map((t) => txEntry(t, 'post', accounts)).filter((t) => t !== null);
  const loaded = spec.loadedAddresses;
  return {
    meta: {
      err: null,
      fee,
      preBalances: [...accounts.map((a) => a.pre), ...(loaded ?? []).map(() => RENT)],
      postBalances: [...accounts.map((a) => a.post), ...(loaded ?? []).map(() => RENT)],
      preTokenBalances: pre,
      postTokenBalances: post,
      ...(spec.innerInstructions !== undefined ? { innerInstructions: spec.innerInstructions.map((i) => ({ instructions: [i] })) } : {}),
      ...(loaded !== undefined
        ? { loadedAddresses: { writable: loaded.map((a) => ({ pubkey: a })) } }
        : {}),
      ...over,
    },
    transaction: {
      message: {
        accountKeys: spec.accounts.map((a) => a.address),
        ...(spec.instructions !== undefined ? { instructions: spec.instructions } : {}),
      },
    },
  } as DerivableTransaction;
}

function parsedSwap(extra: string[] = []): DerivableInstruction {
  return { programId: SWAP_PROGRAM, accounts: [WALLET, POOL, ATA, ...extra] };
}

function parsedTransfer(from: string, to: string, lamports: number): DerivableInstruction {
  return {
    programId: SYSTEM_PROGRAM,
    parsed: { type: 'transfer', info: { source: from, destination: to, lamports } },
  };
}

function ataCreate(payer: string, ataAddress: string): DerivableInstruction {
  // Raw ATA-program layout: [payer, associatedToken, owner, mint, ...].
  return { programId: ATA_PROGRAM, accounts: [payer, ataAddress, payer, MINT] };
}

function systemCreateAccount(source: string, destination: string, lamports: number): DerivableInstruction {
  return {
    programId: SYSTEM_PROGRAM,
    parsed: { type: 'createAccount', info: { source, destination, lamports } },
  };
}

function closeAccount(account: string, destination: string): DerivableInstruction {
  // Parsed SPL closeAccount.
  return {
    programId: TOKEN_PROGRAM,
    parsed: { type: 'closeAccount', info: { account, destination, owner: WALLET } },
  };
}

const BUY_OPTS = { walletAddress: WALLET, tokenMint: MINT, isBuy: true, decimals: 6 };
const SELL_OPTS = { walletAddress: WALLET, tokenMint: MINT, isBuy: false, decimals: 6 };

/**
 * Realistic BUY: the trade SOL leg is a parsed inner System transfer
 * wallet → pool (the pool GAINS the consideration — conservation exact),
 * the pool is referenced by the swap program (trade account).
 */
function buySpec(opts: {
  consideration: number;
  rent?: number; // created token account rent funded by the wallet
  ataCreated?: boolean;
}): MockTxSpec {
  const rent = opts.rent ?? 0;
  const walletPost = 1_000_000_000 - opts.consideration - FEE - rent;
  const ata = opts.ataCreated === false
    ? { address: ATA, pre: RENT, post: RENT }
    : { address: ATA, pre: 0, post: rent };
  return {
    accounts: [
      { address: WALLET, pre: 1_000_000_000, post: walletPost },
      { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + opts.consideration },
      ata,
    ],
    tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
    instructions: opts.ataCreated === false
      ? [parsedSwap()]
      : [parsedSwap(), ataCreate(WALLET, ATA)],
    innerInstructions: [parsedTransfer(WALLET, POOL, opts.consideration)],
  };
}

/** Realistic SELL: the pool pays out via a parsed inner transfer. */
function sellSpec(opts: {
  consideration: number;
  rentReleased?: number; // token account closed, rent released TO the wallet
  ataClosed?: boolean;
}): MockTxSpec {
  // A closed trade ATA releases its rent back to the wallet (closeAccount
  // destination = wallet) — the balances must reflect that refund.
  const release = opts.rentReleased ?? (opts.ataClosed === false ? 0 : RENT);
  const walletPost = 1_000_000_000 + opts.consideration - FEE + release;
  const closing = opts.ataClosed === false
    ? { address: ATA, pre: RENT, post: RENT }
    : { address: ATA, pre: RENT, post: 0 };
  return {
    accounts: [
      { address: WALLET, pre: 1_000_000_000, post: walletPost },
      { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 - opts.consideration },
      closing,
    ],
    tokens: [
      { address: ATA, owner: WALLET, pre: 100_000_000, post: opts.ataClosed === false ? 100_000_000 : null },
    ],
    instructions: opts.ataClosed === false
      ? [parsedSwap()]
      : [parsedSwap(), closeAccount(ATA, WALLET)],
    innerInstructions: [parsedTransfer(POOL, WALLET, opts.consideration)],
  };
}

// ── B-02-R: independent consideration evidence + restored conservation ───

describe('B-02-R — independent economic verification of consideration', () => {
  it('BUY with wallet-funded ATA creation: consideration from TRANSFER evidence, rent excluded, signed delta preserved', () => {
    const spec = buySpec({ consideration: 50_000_000, rent: RENT });
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.considerationLamports).toBe('50000000'); // the transfer amount — independent evidence
    expect(r.feeLamports).toBe('5000');
    expect(r.rentLamports).toBe('2039280'); // wallet-funded created rent (signed +)
    expect(r.walletDeltaLamports).toBe('-52044280'); // −C − fee − rent, SIGNED
    expect(r.otherAttributedNetFlowLamports).toBe('0');
    // The signed balance equation holds EXACTLY (separate consistency check):
    expect(BigInt(r.walletDeltaLamports)).toBe(
      -BigInt(r.considerationLamports) - BigInt(r.feeLamports) - BigInt(r.rentLamports) + BigInt(r.otherAttributedNetFlowLamports),
    );
  });

  it('SELL with wallet-directed rent release: rent enters the equation with its sign', () => {
    const spec = sellSpec({ consideration: 42_000_000, rentReleased: RENT });
    const r = deriveExactFillFromTransaction(mockTx(spec), SELL_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.considerationLamports).toBe('42000000');
    expect(r.rentLamports).toBe('-2039280'); // released → wallet-directed (signed −)
    expect(r.walletDeltaLamports).toBe('44034280'); // +C − fee + release = 44_034_280
  });

  it('a ZERO wallet delta is valid evidence when the equation verifies (no fabricated magnitude)', () => {
    // SELL consideration 5000, fee 2000, rent created 3000 → delta = 0.
    const accounts = [
      { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 }, // net zero
      { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 - 5000 },
      { address: ATA, pre: 0, post: 3000 }, // created, wallet-funded
    ];
    const tx = mockTx({
      accounts,
      fee: 2000,
      tokens: [{ address: ATA, owner: WALLET, pre: 100_000_000, post: 0 }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
      innerInstructions: [parsedTransfer(POOL, WALLET, 5000)],
    });
    const r = deriveExactFillFromTransaction(tx, SELL_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.walletDeltaLamports).toBe('0');
    expect(r.considerationLamports).toBe('5000');
    expect(r.rentLamports).toBe('3000');
  });

  it('a NEGATIVE wallet delta is valid SELL evidence when rent outweighs the proceeds', () => {
    // SELL consideration 10_000_000, fee 5_000, rent created 12_000_000:
    // walletDelta = 10_000_000 − 5_000 − 12_000_000 = −2_005_000.
    const accounts = [
      { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - 2_005_000 },
      { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 - 10_000_000 },
      { address: ATA, pre: 0, post: 12_000_000 }, // created, wallet-funded
    ];
    const tx = mockTx({
      accounts,
      tokens: [{ address: ATA, owner: WALLET, pre: 100_000_000, post: 0 }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
      innerInstructions: [parsedTransfer(POOL, WALLET, 10_000_000)],
    });
    const r = deriveExactFillFromTransaction(tx, SELL_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.walletDeltaLamports).toBe('-2005000');
    expect(r.considerationLamports).toBe('10000000');
    expect(r.rentLamports).toBe('12000000');
  });

  it('RESTORED integrity check: balance arrays violating conservation (Σpost − Σpre ≠ −fee) are refused', () => {
    // The route "loses" the consideration from thin air — structurally
    // impossible evidence, rejected BEFORE any amount is derived.
    const spec = buySpec({ consideration: 50_000_000, rent: RENT });
    const tx = mockTx(spec);
    // Pool post balance loses its +C gain (the wallet's SOL vanishes).
    (tx.meta as { postBalances: number[] }).postBalances[1] = 500_000_000_000;
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_BALANCES_INCONSISTENT');
  });

  it('NO transfer evidence for the trade SOL leg → typed CONSIDERATION_EVIDENCE_UNRESOLVED (the equation alone is never sufficient)', () => {
    // Every account movement IS explained (the pool's SOL came from a
    // third-party peer, not the wallet) — but no transfer corroborates a
    // WALLET trade leg, so the consideration cannot be established from
    // independent evidence (B-02-R). The wallet equation alone is never
    // sufficient.
    const spec: MockTxSpec = {
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - FEE - RENT },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 },
        { address: ATA, pre: 0, post: RENT }, // wallet-funded ATA
        { address: TRANSFER_PEER, pre: 2_000_000_000, post: 2_000_000_000 - 50_000_000 },
      ],
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
      innerInstructions: [parsedTransfer(TRANSFER_PEER, POOL, 50_000_000)], // NOT wallet-side
    };
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('CONSIDERATION_EVIDENCE_UNRESOLVED');
  });

  it('transfer evidence contradicting the trade direction → CONSIDERATION_DIRECTION_CONFLICT', () => {
    // A "SELL" whose transfer evidence shows the wallet PAYING the pool —
    // structurally valid, economically contradictory.
    const spec: MockTxSpec = {
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - 42_000_000 - FEE },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 42_000_000 },
        { address: ATA, pre: RENT, post: RENT },
      ],
      tokens: [{ address: ATA, owner: WALLET, pre: 190_000_000, post: 100_000_000 }], // SELL token direction
      instructions: [parsedSwap()],
      innerInstructions: [parsedTransfer(WALLET, POOL, 42_000_000)], // wallet PAYS on a "SELL"
    };
    const r = deriveExactFillFromTransaction(mockTx(spec), SELL_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('CONSIDERATION_DIRECTION_CONFLICT');
  });

  it('derivation output and the signed equation agree for both sides (the bookkeeper re-validates)', () => {
    for (const [spec, opts, side] of [
      [buySpec({ consideration: 30_000_000, rent: RENT }), BUY_OPTS, 'BUY'],
      [sellSpec({ consideration: 40_000_000, rentReleased: RENT }), SELL_OPTS, 'SELL'],
    ] as Array<[MockTxSpec, typeof BUY_OPTS, 'BUY' | 'SELL']>) {
      const r = deriveExactFillFromTransaction(mockTx(spec), opts);
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      const expected =
        (side === 'BUY' ? -1n : 1n) * BigInt(r.considerationLamports) -
        BigInt(r.feeLamports) -
        BigInt(r.rentLamports) +
        BigInt(r.otherAttributedNetFlowLamports);
      expect(BigInt(r.walletDeltaLamports)).toBe(expected);
    }
  });
});

// ── B-04: signed token delta + direction validation ──────────────────────

describe('B-04 — token movement direction', () => {
  it('preserves the SIGNED token delta and derives the magnitude only after direction validation', () => {
    const spec = buySpec({ consideration: 50_000_000 });
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tokenDeltaRaw).toBe('100000000'); // positive for BUY
    expect(r.tokenQuantityRaw).toBe('100000000');

    const sell = sellSpec({ consideration: 42_000_000 });
    const rs = deriveExactFillFromTransaction(mockTx(sell), SELL_OPTS);
    expect(rs.ok).toBe(true);
    if (!rs.ok) return;
    expect(rs.tokenDeltaRaw).toBe('-100000000'); // NEGATIVE for SELL
    expect(rs.tokenQuantityRaw).toBe('100000000'); // magnitude only
  });

  it('contradictory token movement with otherwise-valid SOL-side evidence → TOKEN_DIRECTION_CONFLICT', () => {
    // A "SELL" whose SOL side is perfectly consistent but whose wallet
    // token balance INCREASED — the token movement contradicts the side.
    const accounts = [
      { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 + 42_000_000 - FEE },
      { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 - 42_000_000 },
      { address: ATA, pre: RENT, post: RENT },
    ];
    const tx = mockTx({
      accounts,
      tokens: [{ address: ATA, owner: WALLET, pre: 50_000_000, post: 150_000_000 }], // +100M on a "SELL"
      instructions: [parsedSwap()],
      innerInstructions: [parsedTransfer(POOL, WALLET, 42_000_000)],
    });
    const r = deriveExactFillFromTransaction(tx, SELL_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('TOKEN_DIRECTION_CONFLICT');
  });

  it('a BUY whose wallet token balance DECREASED → TOKEN_DIRECTION_CONFLICT', () => {
    const accounts = [
      { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - 50_000_000 - FEE },
      { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 },
      { address: ATA, pre: RENT, post: RENT },
    ];
    const tx = mockTx({
      accounts,
      tokens: [{ address: ATA, owner: WALLET, pre: 100_000_000, post: 10_000_000 }], // negative on a BUY
      instructions: [parsedSwap()],
      innerInstructions: [parsedTransfer(WALLET, POOL, 50_000_000)],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('TOKEN_DIRECTION_CONFLICT');
  });

  it('zero token movement → TOKEN_DELTA_ZERO (distinct from a direction conflict)', () => {
    const accounts = [
      { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - FEE },
      { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 },
      { address: ATA, pre: RENT, post: RENT },
    ];
    const tx = mockTx({
      accounts,
      tokens: [{ address: ATA, owner: WALLET, pre: 100_000_000, post: 100_000_000 }],
      instructions: [parsedSwap()],
      innerInstructions: [],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('TOKEN_DELTA_ZERO');
  });
});

// ── B-05-R: rent attribution from instruction evidence ONLY ──────────────

describe('B-05-R — rent attribution (heuristics removed)', () => {
  it('wallet-funded token account creation attributes the rent to the WALLET', () => {
    const spec = buySpec({ consideration: 50_000_000, rent: RENT });
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rentLamports).toBe('2039280');
    expect(r.considerationLamports).toBe('50000000'); // rent NOT in consideration
  });

  it('wallet-directed rent release (closeAccount destination = wallet) attributes the release to the WALLET', () => {
    const spec = sellSpec({ consideration: 42_000_000, rentReleased: RENT });
    const r = deriveExactFillFromTransaction(mockTx(spec), SELL_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rentLamports).toBe('-2039280');
    expect(r.considerationLamports).toBe('42000000');
  });

  it('the ACTUAL rent component comes from the createAccount lamports — wallet-funded principal never becomes rent', () => {
    // Temp wSOL: created by System createAccount (lamports = RENT), funded
    // with 50M principal via transfer, principal moves to the pool via the
    // swap, account closed back to the wallet (rent returns). The rent
    // contribution nets ZERO and the principal NEVER enters rentLamports.
    const spec: MockTxSpec = {
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - 50_000_000 - FEE - RENT },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 },
        { address: ATA, pre: 0, post: RENT }, // trade ATA (wallet-funded)
        { address: TEMP_WSOL, pre: 0, post: 0 }, // created + closed in-tx
      ],
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [
        parsedSwap([TEMP_WSOL]),
        ataCreate(WALLET, ATA),
        systemCreateAccount(WALLET, TEMP_WSOL, RENT), // the ACTUAL rent: 2_039_280
        closeAccount(TEMP_WSOL, WALLET),
      ],
      innerInstructions: [
        parsedTransfer(WALLET, TEMP_WSOL, 50_000_000), // principal funding (internal)
        parsedTransfer(TEMP_WSOL, POOL, 50_000_000), // the trade SOL leg
      ],
    };
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // ONLY the trade ATA rent — the temp wSOL nets zero (created − released),
    // and the 50M wrapped-SOL PRINCIPAL is never classified as rent.
    expect(r.rentLamports).toBe('2039280');
    expect(r.considerationLamports).toBe('50000000');
    // wallet pays C + fee + its ATA rent; the temp wSOL rent returns at close
    expect(r.walletDeltaLamports).toBe('-52044280');
    expect(r.otherAttributedNetFlowLamports).toBe('0');
  });

  it('UNRELATED account creation funded by a THIRD PARTY is NOT wallet rent (funder established from createAccount evidence)', () => {
    const unrelatedRent = 1_000_000;
    const spec: MockTxSpec = {
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - 50_000_000 - FEE - RENT },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 },
        { address: ATA, pre: 0, post: RENT }, // wallet-funded trade ATA
        { address: UNRELATED, pre: 0, post: unrelatedRent }, // unrelated creation
        { address: EXTERNAL_FUNDER, pre: 2_000_000_000, post: 2_000_000_000 - unrelatedRent },
      ],
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [
        parsedSwap(),
        ataCreate(WALLET, ATA),
        systemCreateAccount(EXTERNAL_FUNDER, UNRELATED, unrelatedRent),
      ],
      innerInstructions: [parsedTransfer(WALLET, POOL, 50_000_000)],
    };
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rentLamports).toBe('2039280'); // ONLY the wallet-funded trade ATA
    expect(r.considerationLamports).toBe('50000000'); // unrelated rent excluded
    expect(r.otherAttributedNetFlowLamports).toBe('0'); // it never touched the wallet
  });

  it('UNRELATED account closure releasing rent to a THIRD PARTY is NOT wallet rent', () => {
    const spec: MockTxSpec = {
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 + 42_000_000 - FEE + RENT },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 - 42_000_000 },
        { address: ATA, pre: RENT, post: 0 }, // trade ATA closed, release → wallet
        { address: UNRELATED, pre: 1_000_000, post: 0 }, // unrelated closure
        { address: EXTERNAL_FUNDER, pre: 2_000_000_000, post: 2_000_000_000 + 1_000_000 },
      ],
      tokens: [{ address: ATA, owner: WALLET, pre: 100_000_000, post: null }],
      instructions: [
        parsedSwap(),
        closeAccount(ATA, WALLET),
        {
          programId: TOKEN_PROGRAM,
          parsed: { type: 'closeAccount', info: { account: UNRELATED, destination: EXTERNAL_FUNDER, owner: EXTERNAL_FUNDER } },
        },
      ],
      innerInstructions: [parsedTransfer(POOL, WALLET, 42_000_000)],
    };
    const r = deriveExactFillFromTransaction(mockTx(spec), SELL_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rentLamports).toBe('-2039280'); // ONLY the wallet-directed release
    expect(r.considerationLamports).toBe('42000000');
    expect(r.otherAttributedNetFlowLamports).toBe('0'); // the unrelated release never touched the wallet
  });

  it('HEURISTIC REMOVED: a created account with NO create-instruction evidence is refused — even when the wallet is the unique deficit', () => {
    // Under the R1 policy the unique-deficit balance heuristic inferred
    // wallet funding here; B-05-R removes that inference entirely.
    const spec: MockTxSpec = {
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - 50_000_000 - FEE - RENT },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 },
        { address: ATA, pre: 0, post: RENT }, // created — funded by WHOM? NO evidence.
      ],
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [parsedSwap()],
      innerInstructions: [parsedTransfer(WALLET, POOL, 50_000_000)],
    };
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe(`RENT_ATTRIBUTION_UNRESOLVED:created:${ATA}`);
  });

  it('HEURISTIC REMOVED: ambiguous funding (two deficit candidates, no instruction evidence) → typed unresolved result', () => {
    const spec: MockTxSpec = {
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - 50_000_000 - FEE },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 },
        { address: ATA, pre: 0, post: RENT }, // created — funded by WHOM?
        { address: UNRELATED, pre: 2_000_000_000, post: 2_000_000_000 - RENT }, // also a deficit
      ],
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [parsedSwap()],
      innerInstructions: [parsedTransfer(WALLET, POOL, 50_000_000)],
    };
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toMatch(/^RENT_ATTRIBUTION_UNRESOLVED:created:/);
  });

  it('UNEXPLAINED swap-account movement is rejected — a swap reference is NOT proof of trade consideration', () => {
    // The pool gains 50M but NO parsed transfer explains it: under B-05-R
    // the movement is unattributable → typed refusal (the R1 derivation
    // silently absorbed it into the trade flow).
    const spec: MockTxSpec = {
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - 50_000_000 - FEE - RENT - 1_000_000 },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 }, // UNEXPLAINED
        { address: ATA, pre: 0, post: RENT },
        { address: TRANSFER_PEER, pre: 5_000_000_000, post: 5_000_000_000 + 1_000_000 },
      ],
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
      innerInstructions: [parsedTransfer(WALLET, TRANSFER_PEER, 1_000_000)], // explains only the peer
    };
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe(`RENT_ATTRIBUTION_UNRESOLVED:unexplained:${POOL}`);
  });

  it('a wallet-involved transfer with UNVERIFIABLE amount evidence → typed unresolved result', () => {
    const spec: MockTxSpec = {
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - 50_000_000 - FEE - RENT - 1_000_000 },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 },
        { address: ATA, pre: 0, post: RENT },
        { address: TRANSFER_PEER, pre: 5_000_000_000, post: 5_000_000_000 + 1_000_000 },
      ],
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [
        parsedSwap(),
        ataCreate(WALLET, ATA),
        { programId: SYSTEM_PROGRAM, parsed: null }, // opaque system instruction
      ],
      innerInstructions: [parsedTransfer(WALLET, POOL, 50_000_000)],
    };
    // No parsed transfer evidence for the peer's SOL movement — the peer's
    // balance change is unattributable.
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toMatch(/^RENT_ATTRIBUTION_UNRESOLVED/);
  });

  it('ADDITIONAL transfers: a non-trade System transfer is attributed as other flow and excluded from consideration', () => {
    // The wallet also sends 1_000_000 lamports to an unrelated peer during
    // the tx. The equation must separate it from the trade consideration.
    const transfer = 1_000_000;
    const spec: MockTxSpec = {
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - 50_000_000 - FEE - RENT - transfer },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 },
        { address: ATA, pre: 0, post: RENT },
        { address: TRANSFER_PEER, pre: 5_000_000_000, post: 5_000_000_000 + transfer },
      ],
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
      innerInstructions: [
        parsedTransfer(WALLET, POOL, 50_000_000),
        parsedTransfer(WALLET, TRANSFER_PEER, transfer),
      ],
    };
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.otherAttributedNetFlowLamports).toBe('-1000000'); // OUT of the wallet
    expect(r.considerationLamports).toBe('50000000'); // trade transfer only
    // Equation: walletDelta = −C − fee − rent + other.
    expect(BigInt(r.walletDeltaLamports)).toBe(
      -BigInt(r.considerationLamports) - BigInt(r.feeLamports) - BigInt(r.rentLamports) + BigInt(r.otherAttributedNetFlowLamports),
    );
  });

  it('versioned transactions: ALT-loaded addresses merge in RPC order and bind balances and token indexes (B-05-R)', () => {
    // accountKeys = [WALLET, POOL]; the trade ATA arrives via the ALT.
    const spec: MockTxSpec = {
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - 50_000_000 - FEE - RENT },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 },
      ],
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000, accountIndex: 2 }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
      innerInstructions: [parsedTransfer(WALLET, POOL, 50_000_000)],
      loadedAddresses: [ATA],
    };
    const tx = mockTx(spec);
    // The loaded trade ATA is CREATED in this transaction: its lamport slot
    // goes 0 → RENT (the wallet funded it), not RENT → RENT.
    (tx.meta as { preBalances: number[] }).preBalances[2] = 0;
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.considerationLamports).toBe('50000000');
    expect(r.rentLamports).toBe('2039280');
    expect(r.tokenQuantityRaw).toBe('100000000');
  });
});

// ── B-06-R: index-bound token evidence with lifecycle-gated zero ─────────

describe('B-06-R — distinct missing / zero / malformed / unevidenced representations', () => {
  // ATA pre-existing (pre = post = RENT): the wallet pays only C + fee —
  // conservation exact.
  const goodAccounts = [
    { address: WALLET, pre: 1_000_000_000, post: 949_995_000 },
    { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 },
    { address: ATA, pre: RENT, post: RENT },
  ];
  const goodAccountsCreated = [
    { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - 50_000_000 - FEE - RENT },
    { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 },
    { address: ATA, pre: 0, post: RENT }, // created in-tx (needs create evidence)
  ];

  it('a WHOLLY missing preTokenBalances array is MISSING metadata — never coalesced into zero', () => {
    const tx = mockTx({
      accounts: goodAccountsCreated,
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
      innerInstructions: [parsedTransfer(WALLET, POOL, 50_000_000)],
    });
    (tx.meta as { preTokenBalances?: unknown }).preTokenBalances = undefined;
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_TOKEN_BALANCES_MISSING');
  });

  it('a WHOLLY missing postTokenBalances array is MISSING metadata', () => {
    const tx = mockTx({
      accounts: goodAccountsCreated,
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
      innerInstructions: [parsedTransfer(WALLET, POOL, 50_000_000)],
    });
    (tx.meta as { postTokenBalances?: unknown }).postTokenBalances = undefined;
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_TOKEN_BALANCES_MISSING');
  });

  it('a malformed raw token quantity is MALFORMED — never zero, never rounded', () => {
    const tx = mockTx({
      accounts: goodAccountsCreated,
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: '12.5' }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
      innerInstructions: [parsedTransfer(WALLET, POOL, 50_000_000)],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_TOKEN_BALANCE_MALFORMED');
  });

  it('VALID account creation: verified absence in a PRESENT pre-array substitutes zero legitimately (lifecycle evidence)', () => {
    const spec = buySpec({ consideration: 50_000_000, rent: RENT });
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tokenQuantityRaw).toBe('100000000');
  });

  it('VALID account closure: verified absence in a PRESENT post-array substitutes zero legitimately (closeAccount evidence)', () => {
    const spec = sellSpec({ consideration: 42_000_000, rentReleased: RENT });
    const r = deriveExactFillFromTransaction(mockTx(spec), SELL_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tokenQuantityRaw).toBe('100000000');
    expect(r.tokenDeltaRaw).toBe('-100000000');
  });

  it('REGRESSION (false acquisition): a present pre-array with NO matching entry and NO creation evidence refuses — incomplete metadata never fabricates a fill', () => {
    // The wallet's token account EXISTED before the trade (holding 90M),
    // but the pre-transaction metadata is incomplete and omits it. Under
    // the previous policy the missing entry substituted zero → the whole
    // post balance (190M) was "acquired" in this trade. B-06-R refuses.
    const accounts = [
      { address: WALLET, pre: 1_000_000_000, post: 949_995_000 },
      { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 },
      { address: ATA, pre: RENT, post: RENT }, // account existed pre-tx
    ];
    const tx = mockTx({
      accounts,
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 190_000_000 }], // pre OMITTED
      instructions: [parsedSwap()], // NO creation instruction
      innerInstructions: [parsedTransfer(WALLET, POOL, 50_000_000)],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_TOKEN_ACCOUNT_UNEVIDENCED');
  });

  it('a present array with NO matching entry at either boundary is UNEVIDENCED — never a verified zero', () => {
    const tx = mockTx({
      accounts: goodAccounts, // ATA pre-existing — attribution clean
      tokens: [],
      instructions: [parsedSwap()],
      innerInstructions: [parsedTransfer(WALLET, POOL, 50_000_000)],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_TOKEN_ACCOUNT_UNEVIDENCED');
  });

  it('post-side absence without closeAccount evidence refuses (an account vanishing from metadata is not a verified closure)', () => {
    const accounts = [
      { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 + 42_000_000 - FEE },
      { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 - 42_000_000 },
      { address: ATA, pre: RENT, post: RENT }, // account still extant
    ];
    const tx = mockTx({
      accounts,
      tokens: [{ address: ATA, owner: WALLET, pre: 100_000_000, post: null }], // post OMITTED
      instructions: [parsedSwap()], // NO closeAccount instruction
      innerInstructions: [parsedTransfer(POOL, WALLET, 42_000_000)],
    });
    const r = deriveExactFillFromTransaction(tx, SELL_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_TOKEN_ACCOUNT_UNEVIDENCED');
  });

  it('DUPLICATE entries for one account index are rejected — never summed', () => {
    const tx = mockTx({
      accounts: goodAccounts,
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
      innerInstructions: [parsedTransfer(WALLET, POOL, 50_000_000)],
    });
    (tx.meta as { postTokenBalances: unknown[] }).postTokenBalances = [
      { accountIndex: 2, mint: MINT, owner: WALLET, uiTokenAmount: { amount: '100000000' } },
      { accountIndex: 2, mint: MINT, owner: WALLET, uiTokenAmount: { amount: '90000000' } }, // conflicting duplicate
    ];
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_TOKEN_BALANCE_DUPLICATE');
  });

  it('missing ownership evidence is rejected', () => {
    const tx = mockTx({
      accounts: goodAccounts,
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
      innerInstructions: [parsedTransfer(WALLET, POOL, 50_000_000)],
    });
    (tx.meta as { postTokenBalances: Array<Record<string, unknown>> }).postTokenBalances[0] = {
      accountIndex: 2,
      mint: MINT,
      // owner omitted
      uiTokenAmount: { amount: '100000000' },
    };
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_TOKEN_BALANCE_MALFORMED');
  });

  it('a malformed accountIndex (beyond the key list) is rejected — entries bind to transaction accounts', () => {
    const tx = mockTx({
      accounts: goodAccounts,
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
      innerInstructions: [parsedTransfer(WALLET, POOL, 50_000_000)],
    });
    (tx.meta as { postTokenBalances: Array<Record<string, unknown>> }).postTokenBalances[0] = {
      accountIndex: 99,
      mint: MINT,
      owner: WALLET,
      uiTokenAmount: { amount: '100000000' },
    };
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_TOKEN_BALANCE_MALFORMED');
  });

  it('inconsistent decimal metadata on a matching entry is rejected', () => {
    const tx = mockTx({
      accounts: goodAccounts,
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
      innerInstructions: [parsedTransfer(WALLET, POOL, 50_000_000)],
    });
    (tx.meta as { postTokenBalances: Array<Record<string, unknown>> }).postTokenBalances[0] = {
      accountIndex: 2,
      mint: MINT,
      owner: WALLET,
      uiTokenAmount: { amount: '100000000', decimals: 8 }, // chain says 6
    };
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_TOKEN_BALANCE_MALFORMED');
  });

  it('SOL balance metadata missing (preBalances undefined) → VERIFY_BALANCES_MISSING', () => {
    const tx = mockTx(buySpec({ consideration: 50_000_000 }));
    (tx.meta as { preBalances?: unknown }).preBalances = undefined;
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_BALANCES_MISSING');
  });
});

// ── B-10: numeric input boundaries ────────────────────────────────────────

describe('B-10 — safe-integer numeric boundary validation', () => {
  const MAX_SAFE = Number.MAX_SAFE_INTEGER; // 2^53 − 1

  it('accepts balances AT the MAX_SAFE_INTEGER boundary (exact)', () => {
    const c = 50_000_000;
    const spec: MockTxSpec = {
      accounts: [
        { address: WALLET, pre: MAX_SAFE, post: MAX_SAFE - c - FEE - RENT },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + c },
        { address: ATA, pre: 0, post: RENT },
      ],
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
      innerInstructions: [parsedTransfer(WALLET, POOL, c)],
    };
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.walletDeltaLamports).toBe(String(-(c + FEE + RENT)));
    expect(r.considerationLamports).toBe('50000000');
  });

  it.each([
    ['a rounded UNSAFE balance (2^53)', MAX_SAFE + 1],
    ['a fractional balance', 1_000_000.5],
    ['a negative balance', -1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('rejects %s → VERIFY_BALANCES_MALFORMED (never treated as exact evidence)', (_label, unsafe) => {
    const spec = buySpec({ consideration: 50_000_000, rent: RENT });
    const tx = mockTx(spec);
    (tx.meta as { preBalances: number[] }).preBalances[0] = unsafe as number;
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_BALANCES_MALFORMED');
  });

  it('rejects an UNSAFE post balance (2^53) the same way', () => {
    const spec = buySpec({ consideration: 50_000_000, rent: RENT });
    const tx = mockTx(spec);
    (tx.meta as { postBalances: number[] }).postBalances[2] = Number.MAX_SAFE_INTEGER + 1;
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_BALANCES_MALFORMED');
  });

  it('rejects an UNSAFE fee', () => {
    const spec = buySpec({ consideration: 50_000_000, rent: RENT });
    const tx = mockTx(spec, { fee: Number.MAX_SAFE_INTEGER + 1 });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_BALANCES_MISSING');
  });

  it('rejects array-length and index inconsistencies', () => {
    const spec = buySpec({ consideration: 50_000_000, rent: RENT });
    const tx = mockTx(spec);
    (tx.meta as { postBalances: number[] }).postBalances = tx.meta!.postBalances!.slice(0, 2);
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_BALANCES_MISSING');
  });
});
