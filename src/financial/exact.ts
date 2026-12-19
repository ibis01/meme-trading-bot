/**
 * MB-00B — Canonical exact financial primitives.
 *
 * ONE authoritative representation for every financial quantity in the
 * system (docs/audits/MB-00B-exact-financial-accounting.md §3):
 *
 *   SOL amounts       → integer LAMPORTS        (branded bigint)
 *   Token quantities  → integer BASE UNITS      (branded bigint)
 *   Token decimals    → integer 0..30           (validated)
 *
 * Rules enforced here structurally:
 *   • No float64 arithmetic ever touches an authoritative quantity — the
 *     branded bigint types cannot be produced from a `number` without an
 *     explicit, documented conversion helper.
 *   • Integer values serialize as DECIMAL STRINGS across JSON and database
 *     boundaries — never scientific notation, never floats.
 *   • No NaN, no Infinity, no negative unsigned amounts (negative values are
 *     rejected at construction; signed deltas use explicit signed helpers).
 *   • Every division has a named rounding policy — no implicit rounding.
 *
 * Display quantities are DERIVED at presentation boundaries only; they are
 * never an accounting input. Branded types make accidental mixing of
 * lamports, token base units and display quantities a compile error.
 */

/** Token decimals: an integer in [0, 30] (0x2f max scale guard in decimal.ts). */
export type TokenDecimals = number & { readonly __brand: 'TokenDecimals' };

/** Integer lamports (1e-9 SOL). Branded to prevent mixing with token units. */
export type Lamports = bigint & { readonly __brand: 'Lamports' };

/** Integer token base units. Branded to prevent mixing with lamports. */
export type TokenUnits = bigint & { readonly __brand: 'TokenUnits' };

const DIGITS_RE = /^\d+$/;
/** lamports per SOL — the only SOL scale constant in the accounting layer. */
export const LAMPORTS_PER_SOL = 1_000_000_000n;

// ── constructors / validation ───────────────────────────────────────────

/** True for a plain decimal digit string ("0", "42", "100000000") — the only accepted serialization. */
export function isDigitString(s: string): boolean {
  return DIGITS_RE.test(s);
}

/**
 * Constructs branded Lamports from a non-negative integer (bigint or decimal
 * digit string). Throws `FINANCIAL_AMOUNT_INVALID` on negatives, fractions,
 * scientific notation, empty strings or non-string/bigint input.
 */
export function lamports(v: bigint | string): Lamports {
  return asAmount(v, 'Lamports') as Lamports;
}

/**
 * Constructs branded TokenUnits from a non-negative integer (bigint or
 * decimal digit string). Same validation as `lamports`.
 */
export function tokenUnits(v: bigint | string): TokenUnits {
  return asAmount(v, 'TokenUnits') as TokenUnits;
}

/** Validates token decimals: integer 0..30, no truncation. */
export function tokenDecimals(d: number): TokenDecimals {
  if (!Number.isInteger(d) || d < 0 || d > 30) {
    throw new Error(`FINANCIAL_DECIMALS_INVALID(${d})`);
  }
  return d as TokenDecimals;
}

function asAmount(v: bigint | string, kind: string): bigint {
  if (typeof v === 'bigint') {
    if (v < 0n) throw new Error(`FINANCIAL_AMOUNT_INVALID(${kind} negative: ${v})`);
    return v;
  }
  if (typeof v !== 'string' || !DIGITS_RE.test(v)) {
    // Rejects: negatives, fractions, exponents ("1e9"), whitespace, empty,
    // NaN/Infinity text — i.e. every unsafe serialization.
    throw new Error(`FINANCIAL_AMOUNT_INVALID(${kind} not a decimal digit string: ${JSON.stringify(v)})`);
  }
  return BigInt(v);
}

/** Typed zero values (idempotent inserts, no-op days). */
export const ZERO_LAMPORTS = lamports(0n);
export const ZERO_TOKEN_UNITS = tokenUnits(0n);

// ── checked arithmetic (non-negative domain unless marked signed) ───────

export function addLamports(a: Lamports, b: Lamports): Lamports {
  return (a + b) as Lamports;
}
export function subLamports(a: Lamports, b: Lamports): Lamports {
  if (b > a) throw new Error(`FINANCIAL_UNDERFLOW(lamports ${a} - ${b})`);
  return (a - b) as Lamports;
}
export function addTokenUnits(a: TokenUnits, b: TokenUnits): TokenUnits {
  return (a + b) as TokenUnits;
}
export function subTokenUnits(a: TokenUnits, b: TokenUnits): TokenUnits {
  if (b > a) throw new Error(`FINANCIAL_UNDERFLOW(token units ${a} - ${b})`);
  return (a - b) as TokenUnits;
}

/**
 * Exact proportional allocation with the MB-00B rounding policy:
 * FLOOR — the residual (basis − allocated) always stays with the REMAINING
 * position, so allocated ≤ basis and remaining basis never goes negative.
 *
 *   allocated = floor(total * part / whole)
 *
 * `part ≤ whole` must hold (the caller rejects oversells before allocating).
 */
export function allocateCostBasis(
  totalCostBasisLamports: Lamports,
  soldUnits: TokenUnits,
  heldUnits: TokenUnits,
): Lamports {
  if (heldUnits <= 0n) throw new Error('FINANCIAL_ALLOCATION_ZERO_HELD');
  if (soldUnits > heldUnits) {
    throw new Error(
      `FINANCIAL_ALLOCATION_OVERSELL(sold=${soldUnits} held=${heldUnits})`,
    );
  }
  const raw = (totalCostBasisLamports * soldUnits) / heldUnits; // bigint floor division
  return raw as Lamports;
}

/**
 * Scales token units by an integer basis-point fraction using EXACT integer
 * math, rounded DOWN (never oversell). bps ∈ [1, 10000].
 */
export function scaleUnitsByBps(units: TokenUnits, bps: number): TokenUnits {
  if (!Number.isInteger(bps) || bps <= 0 || bps > 10_000) {
    throw new Error(`FINANCIAL_BPS_OUT_OF_RANGE(${bps})`);
  }
  return ((units * BigInt(bps)) / 10_000n) as TokenUnits;
}

// ── serialization (decimal strings — never scientific notation) ─────────

/** Lamports → decimal string ("0", "42000000"). Lossless. */
export function lamportsToDecimalString(v: Lamports): string {
  return v.toString();
}

/** Token units → decimal string. Lossless. */
export function tokenUnitsToDecimalString(v: TokenUnits): string {
  return v.toString();
}

/**
 * Lamports → human SOL decimal string, EXACT (string arithmetic, no float):
 * "1500000000" → "1.5"; trailing zeros trimmed; "0" stays "0".
 * Presentation only — never an accounting input.
 */
export function lamportsToSolString(v: Lamports): string {
  if (v < 0n) throw new Error('FINANCIAL_AMOUNT_INVALID(negative lamports display)');
  const s = v.toString().padStart(10, '0');
  const intPart = s.slice(0, s.length - 9);
  const fracPart = s.slice(s.length - 9).replace(/0+$/, '');
  return fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
}

/**
 * Parses a decimal digit string back into branded Lamports (DB BIGINT /
 * JSON round-trip). Strict: only digit strings accepted.
 */
export function parseLamports(s: string): Lamports {
  return lamports(s);
}

/** Parses a decimal digit string back into branded TokenUnits. Strict. */
export function parseTokenUnits(s: string): TokenUnits {
  return tokenUnits(s);
}

// ── presentation-boundary conversions (float64 — display only) ──────────

/**
 * Lamports → float64 SOL for legacy display interfaces. PRESENTATION ONLY:
 * the result must never be written back into an authoritative field, never
 * multiplied to reconstruct amounts, and never persisted as evidence.
 */
export function lamportsToDisplaySol(v: Lamports): number {
  return Number(v) / 1_000_000_000;
}

/**
 * Integer lamports from a float64 SOL value, EXACT or REJECT: the value must
 * be a finite positive number whose shortest round-trip decimal string
 * represents an exact lamport multiple (no silent rounding). Used for
 * configuration→lamports and legacy-interface ingress only.
 * Returns null when the value is not exactly representable.
 */
export function exactLamportsFromDisplay(sol: number): Lamports | null {
  if (!Number.isFinite(sol) || sol <= 0) return null;
  // Float shortest-round-trip decimal string → exact scale by 1e9 via
  // string arithmetic (no float multiplication).
  const s = sol.toString();
  if (!/^\d*\.?\d+(?:[eE][+-]?\d+)?$/.test(s)) return null;
  const [mant, expRaw] = s.toLowerCase().split('e');
  const exp = expRaw ? Number(expRaw) : 0;
  if (!Number.isSafeInteger(exp)) return null;
  const dot = mant.indexOf('.');
  const fracLen = dot === -1 ? 0 : mant.length - dot - 1;
  let digits = mant.replace('.', '');
  // digits value = int(digits) * 10^(exp - fracLen); lamports = digits * 10^(exp - fracLen + 9)
  const shift = exp - fracLen + 9;
  digits = digits.replace(/^0+(?=\d)/, '');
  if (digits === '') return null;
  if (shift >= 0) return (BigInt(digits) * 10n ** BigInt(shift)) as Lamports;
  const cut = -shift;
  if (cut >= digits.length) return /^0*$/.test(digits) ? (0n as Lamports) : null;
  const keep = digits.slice(0, digits.length - cut);
  const dropped = digits.slice(digits.length - cut);
  if (!/^0*$/.test(dropped)) return null; // finer than one lamport — reject, never round
  return (BigInt(keep || '0')) as Lamports;
}

// ── token display conversion (exact string math) ────────────────────────

/**
 * Token base units → human decimal string for a given decimals value
 * (exact string slicing — the same algorithm as execution/decimal.ts,
 * relocated to the single authoritative module).
 */
export function tokenUnitsToDisplayString(units: TokenUnits, decimals: TokenDecimals): string {
  const raw = units.toString();
  if (decimals === 0) return raw.replace(/^0+(?=\d)/, '') || '0';
  const padded = raw.padStart(decimals + 1, '0');
  const intPart = padded.slice(0, padded.length - decimals);
  const fracPart = padded.slice(padded.length - decimals).replace(/0+$/, '');
  return fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
}

/**
 * Human token decimal string → exact base units, EXACT or REJECT: a value
 * finer than the base unit returns null (callers fail closed, never round).
 * Accepts plain decimal strings only (no floats, no exponents).
 */
export function exactTokenUnitsFromDisplay(s: string, decimals: TokenDecimals): TokenUnits | null {
  const str = s.trim();
  if (!/^\d*\.?\d+$/.test(str) || str === '' || str === '.') return null;
  const dot = str.indexOf('.');
  const fracLen = dot === -1 ? 0 : str.length - dot - 1;
  if (fracLen > decimals) return null; // finer than the base unit — never round
  const digits = str.replace('.', '');
  const shift = decimals - fracLen;
  return (BigInt(digits) * 10n ** BigInt(shift)) as TokenUnits;
}

// ── accounting-date attribution ─────────────────────────────────────────

/**
 * The UTC accounting date (YYYY-MM-DD) of an execution timestamp.
 * MB-00B: realized PnL is attributed to the EXECUTION-time UTC date, never
 * the later booking/repair processing date. Pure string derivation from the
 * epoch-ms timestamp — no timezone-dependent Date formatting.
 */
export function utcAccountingDate(executedAtMs: number): string {
  if (!Number.isFinite(executedAtMs) || executedAtMs < 0) {
    throw new Error(`FINANCIAL_TIMESTAMP_INVALID(${executedAtMs})`);
  }
  return new Date(executedAtMs).toISOString().slice(0, 10);
}

/**
 * MB-00B-R5 (R5-03): shift a UTC accounting date (YYYY-MM-DD) by a whole
 * number of days. Pure UTC arithmetic (UTC has no DST, so fixed 86,400,000 ms
 * steps are exact); the input is strictly validated, never guessed.
 * Used by the day-completeness probe to scope the explicit UNCERTAIN-TIMING
 * window: an uncertain-timing financial event recorded on date D is
 * potentially attributable to D or D+1, so the probe of day X includes
 * uncertain events recorded on [X−1, X] — the same one-day look-back the
 * existing uncertain-SELL policy applies for the risk gate.
 */
export function shiftUtcDate(date: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new Error(`FINANCIAL_DATE_INVALID(${date})`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) {
    throw new Error(`FINANCIAL_DATE_INVALID(${date})`);
  }
  const ms = Date.UTC(y, mo - 1, d) + days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

// ── unrealized PnL (exact, presentation-time) ───────────────────────────

/**
 * Exact unrealized PnL for an open position at a given mark price:
 *
 *   unrealized = quantity × markPrice − remainingCostBasis
 *
 * `markLamportsPerRawUnit` is the current SOL value of ONE token base unit
 * in lamports (integer). The mark is market data supplied by the caller
 * (presentation boundary); the arithmetic here is exact integer math.
 */
export function unrealizedPnlLamports(
  quantityUnits: TokenUnits,
  remainingCostBasisLamports: Lamports,
  markLamportsPerRawUnit: Lamports,
): Lamports {
  const marked = (quantityUnits * markLamportsPerRawUnit) as Lamports;
  return (marked - remainingCostBasisLamports) as Lamports; // signed result is meaningful
}
