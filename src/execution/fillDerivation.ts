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
 * Fee attribution (docs/audits/MB-00B §6):
 *   walletDelta   = postBalances[wallet] − preBalances[wallet]
 *                 (= tradeFlow − fee − rentCreated + rentReleased — the
 *                  fee and rent effects are ALREADY inside the delta)
 *   fee           = meta.fee (network + priority)
 *   rent          = rentCreated − rentReleased  (signed; refundable — never
 *                   part of cost basis; parked in accounts created pre==0 →
 *                   post>0, released pre>0 → post==0; temp wSOL wrappers and
 *                   pool vaults are excluded by the pre/post pattern)
 *   tradeFlow     = walletDelta + fee + rent   (SOL to/from the swap itself)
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
      /** EXACT raw base units of the token delta (bigint-precise). */
      tokenAmountRaw: string;
    }
  | { ok: false; error: string };

/**
 * MB-00B canonical exact result — every authoritative amount is an integer
 * serialized as a decimal string (rent is signed). Display floats are
 * derived strictly for legacy presentation interfaces.
 */
export type DeriveExactFillResult =
  | {
      ok: true;
      /** Trade-only SOL (excludes fee and rent). Lamports, decimal string, ≥ 0. */
      considerationLamports: string;
      /** Network + priority fee. Lamports, decimal string, ≥ 0. */
      feeLamports: string;
      /** Refundable rent balance change (created − released). SIGNED decimal string. */
      rentLamports: string;
      /** Total wallet SOL delta magnitude for this tx. Lamports, decimal string, ≥ 0. */
      filledLamports: string;
      /** EXACT token base units delta. Decimal digit string. */
      tokenQuantityRaw: string;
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
    };
  };
}

interface ExactBalanceCore {
  walletIdx: number;
  walletDelta: bigint;
  feeLamports: bigint;
  rentLamports: bigint; // signed: created − released
}

/**
 * Shared exact balance core: wallet index, integer wallet delta, integer fee,
 * signed rent. Rent: accounts CREATED by this tx (pre===0, post>0) are
 * rent locked; accounts CLOSED (pre>0, post===0) release rent back.
 */
function extractExactBalances(
  tx: DerivableTransaction | null,
  walletAddress: string,
): ExactBalanceCore | { error: string } {
  if (!tx || !tx.meta) return { error: 'VERIFY_TX_UNAVAILABLE' };
  if (tx.meta.err) return { error: 'ONCHAIN_FAILED_VERIFY' };

  const keys = tx.transaction?.message?.accountKeys ?? [];
  const walletIdx = keys.findIndex((k) =>
    typeof k === 'string' ? k === walletAddress : k.pubkey === walletAddress,
  );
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
  let rent = 0n;
  for (let i = 0; i < preBalances.length; i++) {
    if (i === walletIdx) continue;
    if (preBalances[i] === 0 && postBalances[i] > 0) rent += BigInt(postBalances[i]); // created → locked
    if (preBalances[i] > 0 && postBalances[i] === 0) rent -= BigInt(preBalances[i]); // closed → released
  }
  const walletDelta = BigInt(postBalances[walletIdx]) - BigInt(preBalances[walletIdx]);
  return { walletIdx, walletDelta, feeLamports: BigInt(fee), rentLamports: rent };
}

/** Shared exact token-delta sum: bigint over raw unit strings, per mint+owner. */
function extractExactTokenDelta(
  tx: DerivableTransaction | null,
  tokenMint: string,
  walletAddress: string,
): { ok: true; absRaw: bigint } | { ok: false; error: string } {
  const sumFor = (list: TokenBalance[] | undefined): bigint | null => {
    if (list === undefined || list === null) return null;
    let sum = 0n;
    let seen = false;
    for (const t of list) {
      if (t.mint === tokenMint && t.owner === walletAddress) {
        seen = true;
        const amt = t.uiTokenAmount?.amount ?? '0';
        if (!/^\d+$/.test(amt)) return null; // malformed raw amount
        sum += BigInt(amt);
      }
    }
    return seen ? sum : null;
  };
  const meta = tx?.meta;
  const preRaw = sumFor(meta?.preTokenBalances);
  const postRaw = sumFor(meta?.postTokenBalances);
  if (preRaw === null && postRaw === null) {
    return { ok: false, error: 'VERIFY_TOKEN_BALANCES_MISSING' };
  }
  const rawDelta = (postRaw ?? 0n) - (preRaw ?? 0n);
  const absRaw = rawDelta < 0n ? -rawDelta : rawDelta;
  if (absRaw === 0n) {
    return { ok: false, error: 'UNUSABLE_FILL_AMOUNTS' };
  }
  return { ok: true, absRaw };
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

  const core = extractExactBalances(tx, walletAddress);
  if ('error' in core) return { ok: false, error: core.error };

  const fee = core.feeLamports;
  const rent = core.rentLamports; // signed
  const tradeFlow = core.walletDelta + fee + rent;
  // BUY: the wallet paid (tradeFlow < 0) → consideration = −tradeFlow.
  // SELL: the wallet received (tradeFlow > 0) → consideration = tradeFlow.
  const signedConsideration = isBuy ? -tradeFlow : tradeFlow;
  if (signedConsideration <= 0n) {
    return { ok: false, error: 'UNUSABLE_FILL_AMOUNTS' };
  }
  const absWalletDelta =
    core.walletDelta < 0n ? -core.walletDelta : core.walletDelta;
  if (absWalletDelta === 0n) {
    return { ok: false, error: 'UNUSABLE_FILL_AMOUNTS' };
  }

  const tokenDelta = extractExactTokenDelta(tx, tokenMint, walletAddress);
  if (!tokenDelta.ok) return tokenDelta;

  const decimalsInt = Math.trunc(decimals);
  if (!Number.isInteger(decimals) || decimalsInt < 0 || decimalsInt > 30) {
    return { ok: false, error: 'VERIFY_DECIMALS_UNAVAILABLE' };
  }

  const consideration = signedConsideration;
  const tokenQuantityRaw = tokenDelta.absRaw.toString();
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
    feeLamports: fee.toString(),
    rentLamports: rent.toString(), // signed decimal string
    filledLamports: absWalletDelta.toString(),
    tokenQuantityRaw,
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
