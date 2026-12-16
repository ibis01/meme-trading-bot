import {
  deriveExactFillFromTransaction,
  DerivableTransaction,
  DerivableInstruction,
} from '../../src/execution/fillDerivation';

/**
 * MB-00B-R1 — derivation-level evidence integrity regression suite:
 *
 *   B-02 — authoritative SIGNED wallet-delta evidence and the signed balance
 *          equation (BUY/SELL, zero delta, negative delta, contradictions).
 *   B-04 — signed token delta preserved; direction validated before the
 *          absolute booked quantity is derived.
 *   B-05 — rent attribution from instruction + balance evidence (lifecycle,
 *          funding source, rent recipient, wallet attribution, rent vs
 *          trade vs other transfers); typed unresolved-evidence results.
 *   B-06 — missing / zero / malformed balance evidence are DISTINCT; zero
 *          substitution only with account-lifecycle evidence.
 *   B-10 — safe-integer boundary validation before any BigInt conversion.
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
}

interface MockTxSpec {
  accounts: MockAccount[];
  fee?: number;
  tokens?: MockTokenEntry[];
  instructions?: DerivableInstruction[];
}

function txEntry(e: MockTokenEntry, side: 'pre' | 'post') {
  const raw = e[side];
  return {
    accountIndex: 0,
    mint: e.mint ?? MINT,
    owner: e.owner,
    uiTokenAmount: { amount: raw === null ? undefined : String(raw) },
  };
}

/**
 * Builds a DerivableTransaction. Token entries with `null` at a boundary are
 * OMITTED from that boundary's array (verified account absence — the RPC
 * lists only extant token accounts); the ARRAY itself always exists (missing
 * metadata is a distinct B-06 case tested separately).
 */
function mockTx(spec: MockTxSpec, over: Partial<DerivableTransaction['meta']> = {}): DerivableTransaction {
  const fee = spec.fee ?? FEE;
  const tokens = spec.tokens ?? [];
  const accounts = spec.accounts;
  return {
    meta: {
      err: null,
      fee,
      preBalances: accounts.map((a) => a.pre),
      postBalances: accounts.map((a) => a.post),
      preTokenBalances: tokens.map((t) => txEntry(t, 'pre')).filter((t) => t.uiTokenAmount.amount !== undefined),
      postTokenBalances: tokens.map((t) => txEntry(t, 'post')).filter((t) => t.uiTokenAmount.amount !== undefined),
      ...over,
    },
    transaction: {
      message: {
        accountKeys: spec.accounts.map((a) => a.address),
        ...(spec.instructions !== undefined ? { instructions: spec.instructions } : {}),
      },
    },
  };
}

/** Balance-solver: computes pool deltas so the fixture is economically exact. */
function buySpec(opts: {
  consideration: number;
  rent?: number; // created token account rent funded by the wallet
  ataCreated?: boolean;
}): MockTxSpec {
  const rent = opts.rent ?? 0;
  const walletPost = 1_000_000_000 - opts.consideration - FEE - rent;
  const poolDelta = opts.consideration;
  const ata = opts.ataCreated === false
    ? { address: ATA, pre: RENT, post: RENT }
    : { address: ATA, pre: 0, post: rent };
  return {
    accounts: [
      { address: WALLET, pre: 1_000_000_000, post: walletPost },
      { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + poolDelta },
      ata,
    ],
    tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
    instructions: opts.ataCreated === false
      ? [parsedSwap()]
      : [parsedSwap(), ataCreate(WALLET, ATA)],
  };
}

function sellSpec(opts: {
  consideration: number;
  rentReleased?: number; // token account closed, rent released TO the wallet
  ataClosed?: boolean;
}): MockTxSpec {
  const release = opts.rentReleased ?? 0;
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
  };
}

function parsedSwap(): DerivableInstruction {
  return {
    programId: SWAP_PROGRAM,
    accounts: [WALLET, POOL, ATA],
  };
}

function ataCreate(payer: string, ataAddress: string): DerivableInstruction {
  // Raw ATA-program layout: [payer, associatedToken, owner, mint, ...].
  return { programId: ATA_PROGRAM, accounts: [payer, ataAddress, payer, MINT] };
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

// ── B-02: signed balance equation and authoritative wallet delta ──────────

describe('B-02 — authoritative signed wallet-delta evidence', () => {
  it('BUY with wallet-funded ATA creation: rent excluded from consideration, signed delta preserved', () => {
    const spec = buySpec({ consideration: 50_000_000, rent: RENT });
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.considerationLamports).toBe('50000000');
    expect(r.feeLamports).toBe('5000');
    expect(r.rentLamports).toBe('2039280'); // wallet-funded created rent (signed +)
    expect(r.walletDeltaLamports).toBe('-52044280'); // −C − fee − rent, SIGNED
    expect(r.otherAttributedNetFlowLamports).toBe('0');
    // The signed balance equation holds EXACTLY:
    expect(BigInt(r.walletDeltaLamports)).toBe(
      -BigInt(r.considerationLamports) - BigInt(r.feeLamports) + BigInt(r.rentLamports) * 0n - BigInt(r.rentLamports) + 0n - BigInt(r.otherAttributedNetFlowLamports) * 0n,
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
    // Pool pays 5000; wallet delta = 5000 − 5000 = 0 with fee 2000 + rent 3000.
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
    });
    const r = deriveExactFillFromTransaction(tx, SELL_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.walletDeltaLamports).toBe('-2005000');
    expect(r.considerationLamports).toBe('10000000');
    expect(r.rentLamports).toBe('12000000');
  });

  it('a fabricated wallet delta contradicts the equation at booking time (the bookkeeper rejects it)', async () => {
    // The derivation always derives FROM the real delta — a fabricated one
    // can only enter through the booking input, where the canonical
    // bookkeeper validates the equation (covered by the booking-contract
    // suite, BOOKING_WALLET_DELTA_CONFLICT). Here we prove the derivation
    // output and the equation agree for both sides.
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
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('TOKEN_DELTA_ZERO');
  });
});

// ── B-05: rent attribution ────────────────────────────────────────────────

describe('B-05 — rent attribution from instruction and balance evidence', () => {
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

  it('UNRELATED account creation funded by a THIRD PARTY is NOT wallet rent', () => {
    // A valid BUY swap + an unrelated account created with rent funded by
    // an external account (createAccount evidence). The rent must stay out
    // of the wallet equation AND out of the consideration.
    const unrelatedRent = 1_000_000;
    const spec: MockTxSpec = {
      accounts: [
        // The wallet pays C + fee + its OWN ATA rent — nothing else.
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
        {
          programId: SYSTEM_PROGRAM,
          parsed: { type: 'createAccount', info: { source: EXTERNAL_FUNDER, destination: UNRELATED, lamports: unrelatedRent } },
        },
      ],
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
        // The wallet receives C − fee + its OWN ATA release — nothing else.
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
    };
    const r = deriveExactFillFromTransaction(mockTx(spec), SELL_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rentLamports).toBe('-2039280'); // ONLY the wallet-directed release
    expect(r.considerationLamports).toBe('42000000');
    expect(r.otherAttributedNetFlowLamports).toBe('0'); // the unrelated release never touched the wallet
  });

  it('TEMPORARY wrapped SOL accounts (created and closed in the same tx) contribute NO rent', () => {
    // A temp wSOL account: pre = 0, post = 0 — created and closed within
    // the transaction; net rent zero. The SOL it held during the swap is
    // trade plumbing (the account is referenced by the swap program).
    const spec: MockTxSpec = {
      accounts: [
        // The wallet pays C + fee + its ATA rent; the wSOL funding transfer
        // IS the trade SOL moving through the temp account.
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - 50_000_000 - FEE - RENT },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 },
        { address: ATA, pre: 0, post: RENT }, // trade ATA (wallet-funded)
        { address: UNRELATED, pre: 0, post: 0 }, // temp wSOL: created + closed in-tx
      ],
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [
        // The swap references the temp account — it is trade plumbing.
        { programId: SWAP_PROGRAM, accounts: [WALLET, POOL, ATA, UNRELATED] },
        ataCreate(WALLET, ATA),
        // System transfer INTO the temp account (wSOL funding) — trade-adjacent.
        {
          programId: SYSTEM_PROGRAM,
          parsed: { type: 'transfer', info: { source: WALLET, destination: UNRELATED, lamports: 50_000_000 } },
        },
      ],
    };
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rentLamports).toBe('2039280');
    // The wSOL funding transfer touches a swap-program account → trade flow,
    // NOT an attributed other-flow.
    expect(r.otherAttributedNetFlowLamports).toBe('0');
    expect(r.considerationLamports).toBe('50000000');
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
      instructions: [
        parsedSwap(),
        ataCreate(WALLET, ATA),
        {
          programId: SYSTEM_PROGRAM,
          parsed: { type: 'transfer', info: { source: WALLET, destination: TRANSFER_PEER, lamports: transfer } },
        },
      ],
    };
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.otherAttributedNetFlowLamports).toBe('-1000000'); // OUT of the wallet
    expect(r.considerationLamports).toBe('50000000'); // transfer excluded
    // Equation: walletDelta = −C − fee − rent + other.
    expect(BigInt(r.walletDeltaLamports)).toBe(
      -BigInt(r.considerationLamports) - BigInt(r.feeLamports) - BigInt(r.rentLamports) + BigInt(r.otherAttributedNetFlowLamports),
    );
  });

  it('a wallet-involved transfer with UNVERIFIABLE amount evidence → typed unresolved result', () => {
    const spec: MockTxSpec = {
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - 50_000_000 - FEE },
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
    };
    // No parsed transfer evidence — the peer's SOL movement is unattributable.
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toMatch(/^RENT_ATTRIBUTION_UNRESOLVED/);
  });

  it('ambiguous funding (two deficit candidates, no instruction evidence) → typed unresolved result; nothing inferred', () => {
    const spec: MockTxSpec = {
      accounts: [
        { address: WALLET, pre: 1_000_000_000, post: 1_000_000_000 - 50_000_000 - FEE },
        { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 },
        { address: ATA, pre: 0, post: RENT }, // created — funded by WHOM?
        { address: UNRELATED, pre: 2_000_000_000, post: 2_000_000_000 - RENT }, // also a deficit
      ],
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [parsedSwap()], // no create evidence for ATA
    };
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toMatch(/^RENT_ATTRIBUTION_UNRESOLVED:created:/);
  });
});

// ── B-06: missing vs zero vs malformed balance evidence ───────────────────

describe('B-06 — distinct missing / zero / malformed representations', () => {
  const goodAccounts = [
    { address: WALLET, pre: 1_000_000_000, post: 949_995_000 },
    { address: POOL, pre: 500_000_000_000, post: 500_000_000_000 + 50_000_000 },
    { address: ATA, pre: 0, post: RENT },
  ];

  it('a WHOLLY missing preTokenBalances array is MISSING metadata — never coalesced into zero', () => {
    const tx = mockTx({
      accounts: goodAccounts,
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
    });
    (tx.meta as { preTokenBalances?: unknown }).preTokenBalances = undefined;
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_TOKEN_BALANCES_MISSING');
  });

  it('a WHOLLY missing postTokenBalances array is MISSING metadata', () => {
    const tx = mockTx({
      accounts: goodAccounts,
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: 100_000_000 }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
    });
    (tx.meta as { postTokenBalances?: unknown }).postTokenBalances = undefined;
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_TOKEN_BALANCES_MISSING');
  });

  it('a malformed raw token quantity is MALFORMED — never zero, never rounded', () => {
    const tx = mockTx({
      accounts: goodAccounts,
      tokens: [{ address: ATA, owner: WALLET, pre: null, post: '12.5' }],
      instructions: [parsedSwap(), ataCreate(WALLET, ATA)],
    });
    const r = deriveExactFillFromTransaction(tx, BUY_OPTS);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('VERIFY_TOKEN_BALANCE_MALFORMED');
  });

  it('VALID account creation: verified absence in a PRESENT pre-array substitutes zero legitimately', () => {
    // The token account did not exist pre-tx (absent entry, array present).
    const spec = buySpec({ consideration: 50_000_000, rent: RENT });
    const r = deriveExactFillFromTransaction(mockTx(spec), BUY_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tokenQuantityRaw).toBe('100000000');
  });

  it('VALID account closure: verified absence in a PRESENT post-array substitutes zero legitimately', () => {
    const spec = sellSpec({ consideration: 42_000_000, rentReleased: RENT });
    const r = deriveExactFillFromTransaction(mockTx(spec), SELL_OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tokenQuantityRaw).toBe('100000000');
    expect(r.tokenDeltaRaw).toBe('-100000000');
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
