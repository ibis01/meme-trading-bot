import { randomUUID } from 'crypto';
import { ExecutionProvider, ExecutionRequest, ExecutionOutcome } from './types';
import {
  exactLamportsFromDisplay,
  lamports,
  lamportsToDisplaySol,
  tokenDecimals,
  tokenUnits,
  tokenUnitsToDisplayString,
  TokenDecimals,
} from '../financial/exact';

export interface PriceOracle {
  /** Current USD price for a token mint. */
  getPriceUsd(tokenMint: string): Promise<number>;
}

/**
 * Oracle that also knows the SOL/USD price. Optional so existing simple
 * oracles (and test mocks) keep working; the paper provider falls back to
 * `defaultSolPriceUsd` when the oracle cannot supply a live SOL price.
 */
export interface SolAwarePriceOracle extends PriceOracle {
  getSolPriceUsd?(): Promise<number>;
}

/** Deterministic in-memory oracle for tests and paper mode. */
export class StaticPriceOracle implements SolAwarePriceOracle {
  constructor(
    private readonly prices: Record<string, number>,
    private readonly solPriceUsd: number = 100,
  ) {}
  async getPriceUsd(tokenMint: string): Promise<number> {
    return this.prices[tokenMint] ?? 0.001;
  }
  async getSolPriceUsd(): Promise<number> {
    return this.solPriceUsd;
  }
}

/**
 * MB-00B paper-mode token-decimals convention. A paper fill is a SIMULATION
 * (never chain data), so when no decimals resolver is supplied the provider
 * applies this documented default — 6 decimals, the most common SPL mint
 * scale. The convention affects only simulated fill granularity; booking
 * still consumes the EXACT integer base units produced here.
 */
export const PAPER_DEFAULT_TOKEN_DECIMALS = 6;

/**
 * Paper provider: simulates fills against an in-memory paper wallet.
 * Never touches the network.
 *
 * MB-00B exact accounting: the paper wallet holds INTEGER BASE UNITS and
 * produces EXACT outcomes — integer lamports of consideration, integer base
 * units of tokens, zero fee/rent (a simulation has none). Rounding policy
 * (documented, deterministic):
 *   BUY   raw = floor(amountLamports × 10^d / priceNanoLamportsPerToken)
 *   SELL  proceedsLamports = floor(soldRaw × priceNano / 10^d)
 * Both floors keep dust inside the simulation instead of fabricating value.
 * Token pricing itself (priceUsd/solUsd floats) is simulation input — it is
 * converted ONCE into integer nano-lamports-per-token and never multiplied
 * into an authoritative amount afterwards.
 */
export class PaperExecutionProvider implements ExecutionProvider {
  readonly name = 'paper';
  private readonly balances = new Map<string, bigint>();

  constructor(
    private readonly oracle: SolAwarePriceOracle,
    private readonly decimalsFor?: (tokenMint: string) => number | null,
  ) {}

  assertEnabled(): void {
    // Paper is always allowed.
  }

  /** MB-00C: the PUBLIC provider identity for the attempt ledger (no wallet exists in simulation). */
  publicIdentity(): string {
    return 'paper-oracle';
  }

  /** Display-only wallet balance (legacy float interface). */
  paperBalance(tokenMint: string): number {
    const d = this.resolveDecimals(tokenMint);
    return Number(tokenUnitsToDisplayString(tokenUnits(this.balances.get(tokenMint) ?? 0n), d));
  }

  /** Exact wallet balance in base units (MB-00B authoritative view). */
  paperBalanceRaw(tokenMint: string): string {
    return (this.balances.get(tokenMint) ?? 0n).toString();
  }

  private resolveDecimals(tokenMint: string): TokenDecimals {
    const supplied = this.decimalsFor?.(tokenMint);
    const d = supplied ?? PAPER_DEFAULT_TOKEN_DECIMALS;
    return tokenDecimals(d); // throws FINANCIAL_DECIMALS_INVALID on junk
  }

  /** Integer nano-lamports per WHOLE token from the simulation price. */
  private async priceNanoLamportsPerToken(tokenMint: string): Promise<bigint | null> {
    // Precedence preserved from the legacy provider: a missing token price
    // is reported as ORACLE_PRICE_UNAVAILABLE, a missing SOL price as
    // SOL_PRICE_UNAVAILABLE (fail-closed either way).
    const priceUsd = await this.oracle.getPriceUsd(tokenMint);
    if (!priceUsd || priceUsd <= 0) return null;
    const solUsd = (await this.oracle.getSolPriceUsd?.()) ?? 0;
    if (!solUsd || solUsd <= 0) return null;
    const priceSolPerToken = priceUsd / solUsd;
    // Simulation pricing boundary: the ONLY float→integer conversion of the
    // paper price, rounded to nano-SOL granularity (9 decimals of SOL).
    const nano = Math.round(priceSolPerToken * 1_000_000_000);
    if (!Number.isSafeInteger(nano) || nano <= 0) return null;
    return BigInt(nano);
  }

  private fail(
    status: 'FAILED',
    error: string,
    priceUsd: number,
  ): ExecutionOutcome {
    return {
      txSignature: `paper_fail_${randomUUID()}`,
      filledAmountSol: 0,
      filledTokenAmount: 0,
      filledPriceUsd: priceUsd,
      status,
      error,
    };
  }

  async execute(req: ExecutionRequest): Promise<ExecutionOutcome> {
    const priceUsd = await this.oracle.getPriceUsd(req.tokenMint);
    if (!priceUsd || priceUsd <= 0) {
      return this.fail('FAILED', 'ORACLE_PRICE_UNAVAILABLE', priceUsd);
    }
    const solUsd = (await this.oracle.getSolPriceUsd?.()) ?? 0;
    if (!solUsd || solUsd <= 0) {
      return this.fail('FAILED', 'SOL_PRICE_UNAVAILABLE', priceUsd);
    }
    const priceNano = await this.priceNanoLamportsPerToken(req.tokenMint);
    if (priceNano === null) {
      return this.fail('FAILED', 'ORACLE_PRICE_UNAVAILABLE', priceUsd);
    }
    const decimals = this.resolveDecimals(req.tokenMint);
    const scale = 10n ** BigInt(decimals);

    if (req.side === 'BUY') {
      // MB-00A: fail closed — a BUY without a finite positive SOL amount is a
      // contract violation, never an implicit zero-size buy.
      const amountSol = req.amountSol;
      if (amountSol === undefined || !Number.isFinite(amountSol) || amountSol <= 0) {
        return this.fail('FAILED', 'INVALID_AMOUNT_SOL', priceUsd);
      }
      // MB-00B: EXACT lamports or reject — no float multiplication, no
      // silent rounding of the BUY spend.
      const amountLamports = exactLamportsFromDisplay(amountSol);
      if (amountLamports === null) {
        return this.fail('FAILED', 'UNSAFE_SOL_AMOUNT', priceUsd);
      }
      // raw = floor(amountLamports × 10^d / priceNano) — exact integer math.
      const raw = (amountLamports * scale) / priceNano;
      if (raw <= 0n) {
        return this.fail('FAILED', 'UNUSABLE_FILL_AMOUNTS', priceUsd);
      }
      this.balances.set(req.tokenMint, (this.balances.get(req.tokenMint) ?? 0n) + raw);
      return {
        txSignature: `paper_${randomUUID()}`,
        filledAmountSol: lamportsToDisplaySol(amountLamports),
        filledTokenAmount: Number(tokenUnitsToDisplayString(tokenUnits(raw), decimals)),
        filledPriceUsd: priceUsd,
        status: 'CONFIRMED',
        considerationLamports: amountLamports.toString(),
        feeLamports: '0',
        rentLamports: '0',
        // MB-00B-R1 (B-02): authoritative signed wallet-delta evidence. The
        // paper wallet pays exactly the consideration (no fee, no rent, no
        // other flow) — the simulation can state this EXACTLY.
        walletDeltaLamports: (-amountLamports).toString(),
        otherAttributedNetFlowLamports: '0',
        tokenQuantityRaw: raw.toString(),
        // MB-00B-R1 (B-04): signed token delta — a BUY receives tokens.
        tokenDeltaRaw: raw.toString(),
        tokenDecimals: decimals,
        // MB-00B-R2 (B-08-R): the simulation IS the authoritative chain for
        // paper mode — its execution time is chain-verified by construction,
        // so paper bookings never carry accounting-date uncertainty.
        verifiedExecutedAtMs: Date.now(),
      };
    }

    // ── SELL ──
    // Sell the EXACT requested base units (preferring the executor's exact
    // integer sizing), capped at what the simulated wallet actually holds.
    //
    // The cap is load-bearing (audit fix C1): the DB position ledger and this
    // in-memory paper wallet are DIFFERENT ledgers. The wallet resets on bot
    // restarts while positions persist in Postgres, so after a restart the DB
    // can report quantity the simulated wallet no longer holds. Selling more
    // than held would credit phantom SOL proceeds and overstate paper PnL.
    // Do not remove this cap — if paper wallets ever become persistent,
    // revisit it then, deliberately, with tests.
    const held = this.balances.get(req.tokenMint) ?? 0n;
    let requestedRaw: bigint;
    if (req.tokenAmountRaw !== undefined) {
      // Executor-supplied EXACT sizing — validated, never re-derived.
      if (!/^\d+$/.test(req.tokenAmountRaw) || BigInt(req.tokenAmountRaw) <= 0n) {
        return this.fail('FAILED', 'UNSAFE_TOKEN_RAW_AMOUNT', priceUsd);
      }
      requestedRaw = BigInt(req.tokenAmountRaw);
    } else if (req.tokenAmount !== undefined) {
      // Legacy float interface fallback: exact-or-reject conversion.
      const display = req.tokenAmount.toString();
      const converted = exactTokenUnitsFromDisplayString(display, decimals);
      if (converted === null || converted <= 0n) {
        return this.fail('FAILED', 'UNSAFE_TOKEN_RAW_AMOUNT', priceUsd);
      }
      requestedRaw = converted;
    } else {
      requestedRaw = held; // full close of the paper wallet
    }
    const soldRaw = requestedRaw > held ? held : requestedRaw; // documented cap
    if (soldRaw <= 0n) {
      return this.fail('FAILED', 'NO_PAPER_TOKEN_BALANCE', priceUsd);
    }

    // proceedsLamports = floor(soldRaw × priceNano / 10^d) — exact integer.
    const proceedsLamports = (soldRaw * priceNano) / scale;
    if (proceedsLamports <= 0n) {
      return this.fail('FAILED', 'UNUSABLE_FILL_AMOUNTS', priceUsd);
    }
    this.balances.set(req.tokenMint, held - soldRaw);

    return {
      txSignature: `paper_${randomUUID()}`,
      filledAmountSol: lamportsToDisplaySol(lamports(proceedsLamports)),
      filledTokenAmount: Number(tokenUnitsToDisplayString(tokenUnits(soldRaw), decimals)),
      filledPriceUsd: priceUsd,
      status: 'CONFIRMED',
      considerationLamports: proceedsLamports.toString(),
      feeLamports: '0',
      rentLamports: '0',
      // MB-00B-R1 (B-02): authoritative signed wallet-delta evidence — the
      // paper wallet receives exactly the consideration.
      walletDeltaLamports: proceedsLamports.toString(),
      otherAttributedNetFlowLamports: '0',
      tokenQuantityRaw: soldRaw.toString(),
      // MB-00B-R1 (B-04): signed token delta — a SELL pays out tokens.
      tokenDeltaRaw: (-soldRaw).toString(),
      tokenDecimals: decimals,
      // MB-00B-R2 (B-08-R): the simulation IS the authoritative chain for
      // paper mode — its execution time is chain-verified by construction.
      verifiedExecutedAtMs: Date.now(),
    };
  }
}

/**
 * Exact human-decimal-string → base-units conversion for the legacy float
 * fallback (no float multiplication). Returns null when the value is finer
 * than one base unit — callers reject, they never round.
 */
function exactTokenUnitsFromDisplayString(s: string, decimals: TokenDecimals): bigint | null {
  const str = s.trim();
  if (!/^\d*\.?\d+$/.test(str) || str === '' || str === '.') return null;
  const dot = str.indexOf('.');
  const fracLen = dot === -1 ? 0 : str.length - dot - 1;
  if (fracLen > decimals) return null;
  const digits = str.replace('.', '');
  return BigInt(digits) * 10n ** BigInt(decimals - fracLen);
}
