import {
  addLamports,
  addTokenUnits,
  allocateCostBasis,
  exactLamportsFromDisplay,
  exactTokenUnitsFromDisplay,
  isDigitString,
  lamports,
  lamportsToDecimalString,
  lamportsToDisplaySol,
  lamportsToSolString,
  parseLamports,
  parseTokenUnits,
  scaleUnitsByBps,
  subLamports,
  subTokenUnits,
  tokenDecimals,
  tokenUnits,
  tokenUnitsToDecimalString,
  tokenUnitsToDisplayString,
  unrealizedPnlLamports,
  utcAccountingDate,
  ZERO_LAMPORTS,
} from '../../src/financial/exact';

describe('MB-00B exact financial primitives', () => {
  it('branded constructors accept digit strings and bigints only', () => {
    expect(lamports('42000000')).toBe(42000000n);
    expect(tokenUnits('100000000')).toBe(100000000n);
    expect(lamports(0n)).toBe(0n);
    expect(() => lamports('-1')).toThrow(/FINANCIAL_AMOUNT_INVALID/);
    expect(() => tokenUnits('1.5')).toThrow(/FINANCIAL_AMOUNT_INVALID/);
    expect(() => lamports('1e9')).toThrow(/FINANCIAL_AMOUNT_INVALID/); // scientific notation
    expect(() => tokenUnits('')).toThrow(/FINANCIAL_AMOUNT_INVALID/);
    expect(() => tokenUnits(' 12')).toThrow(/FINANCIAL_AMOUNT_INVALID/);
    expect(() => lamports(-3n)).toThrow(/FINANCIAL_AMOUNT_INVALID/);
    expect(isDigitString('0')).toBe(true);
    expect(isDigitString('007')).toBe(true);
    expect(isDigitString('1.0')).toBe(false);
    expect(isDigitString('NaN')).toBe(false);
    expect(isDigitString('Infinity')).toBe(false);
  });

  it('token decimals are validated 0..30, never truncated', () => {
    expect(tokenDecimals(0)).toBe(0);
    expect(tokenDecimals(6)).toBe(6);
    expect(tokenDecimals(9)).toBe(9);
    expect(tokenDecimals(30)).toBe(30);
    expect(() => tokenDecimals(-1)).toThrow(/FINANCIAL_DECIMALS_INVALID/);
    expect(() => tokenDecimals(1.5)).toThrow(/FINANCIAL_DECIMALS_INVALID/);
    expect(() => tokenDecimals(31)).toThrow(/FINANCIAL_DECIMALS_INVALID/);
    expect(() => tokenDecimals(NaN as unknown as number)).toThrow(/FINANCIAL_DECIMALS_INVALID/);
  });

  it('serializes as decimal strings — never scientific notation, lossless round-trip', () => {
    expect(lamportsToDecimalString(lamports('9007199254740993'))).toBe('9007199254740993'); // 2^53 + 1
    expect(tokenUnitsToDecimalString(tokenUnits('123456789012345678901234567890'))).toBe(
      '123456789012345678901234567890',
    );
    expect(parseLamports(lamportsToDecimalString(lamports('999999999999999999999')))).toBe(
      999999999999999999999n,
    );
    expect(parseTokenUnits(tokenUnitsToDecimalString(tokenUnits('100000000')))).toBe(100000000n);
  });

  it('handles quantities far beyond MAX_SAFE_INTEGER without precision loss', () => {
    // 2^53 boundary: a float64 would corrupt 9007199254740993.
    const unsafe = 9007199254740993n;
    expect(addTokenUnits(tokenUnits(unsafe), tokenUnits(1n))).toBe(9007199254740994n);
    // An SPL u64-scale supply: 10^18 base units + 1.
    expect(addTokenUnits(tokenUnits('1000000000000000000'), tokenUnits(1n))).toBe(
      1000000000000000001n,
    );
  });

  it('checked arithmetic refuses underflow (non-negative amounts)', () => {
    expect(subLamports(lamports(10n), lamports(4n))).toBe(6n);
    expect(() => subLamports(lamports(4n), lamports(10n))).toThrow(/FINANCIAL_UNDERFLOW/);
    expect(() => subTokenUnits(tokenUnits(0n), tokenUnits(1n))).toThrow(/FINANCIAL_UNDERFLOW/);
    expect(addLamports(ZERO_LAMPORTS, lamports(5n))).toBe(5n);
  });

  it('cost-basis allocation uses FLOOR and keeps the residual in the position', () => {
    // 80_010_000 × 60/150 = 32_004_000 exactly (golden fixture).
    expect(
      allocateCostBasis(lamports(80010000n), tokenUnits(60000000n), tokenUnits(150000000n)),
    ).toBe(32004000n);
    // Non-divisible: 10_000 × 1/3 → floor 3333, residual 6667 stays behind.
    expect(allocateCostBasis(lamports(10000n), tokenUnits(1n), tokenUnits(3n))).toBe(3333n);
    // Never exceeds the basis; never negative.
    const a = allocateCostBasis(lamports(7n), tokenUnits(6n), tokenUnits(7n));
    expect(a).toBe(6n);
    expect(a >= 0n && a <= 7n).toBe(true);
    expect(() => allocateCostBasis(lamports(100n), tokenUnits(4n), tokenUnits(3n))).toThrow(
      /FINANCIAL_ALLOCATION_OVERSELL/,
    );
    expect(() => allocateCostBasis(lamports(100n), tokenUnits(1n), tokenUnits(0n))).toThrow(
      /FINANCIAL_ALLOCATION_ZERO_HELD/,
    );
  });

  it('bps scaling is exact integer floor (never oversell)', () => {
    expect(scaleUnitsByBps(tokenUnits('100000000'), 10_000)).toBe(100000000n); // full
    expect(scaleUnitsByBps(tokenUnits('100000000'), 5_000)).toBe(50000000n);
    expect(scaleUnitsByBps(tokenUnits('999999'), 5_000)).toBe(499999n); // floor(999999/2)
    expect(scaleUnitsByBps(tokenUnits('100000000'), 1)).toBe(10000n);
    expect(() => scaleUnitsByBps(tokenUnits(1n), 0)).toThrow(/FINANCIAL_BPS_OUT_OF_RANGE/);
    expect(() => scaleUnitsByBps(tokenUnits(1n), 10_001)).toThrow(/FINANCIAL_BPS_OUT_OF_RANGE/);
    expect(() => scaleUnitsByBps(tokenUnits(1n), 1.5)).toThrow(/FINANCIAL_BPS_OUT_OF_RANGE/);
  });

  it('SOL display conversion is exact string math (no float reconstruction)', () => {
    expect(lamportsToSolString(lamports('1500000000'))).toBe('1.5');
    expect(lamportsToSolString(lamports('42000000'))).toBe('0.042');
    expect(lamportsToSolString(lamports('5000'))).toBe('0.000005');
    expect(lamportsToSolString(lamports('0'))).toBe('0');
    expect(lamportsToSolString(lamports('1000000000000000000'))).toBe('1000000000'); // no exponent
  });

  it('exactLamportsFromDisplay: exact-or-reject, never rounds', () => {
    expect(exactLamportsFromDisplay(0.5)).toBe(500000000n);
    expect(exactLamportsFromDisplay(0.05)).toBe(50000000n);
    expect(exactLamportsFromDisplay(1)).toBe(1000000000n);
    // Finer than one lamport → null (rejected, never rounded).
    expect(exactLamportsFromDisplay(0.0000000001)).toBeNull(); // 0.1 lamports
    expect(exactLamportsFromDisplay(-1)).toBeNull();
    expect(exactLamportsFromDisplay(NaN)).toBeNull();
    expect(exactLamportsFromDisplay(Infinity)).toBeNull();
    expect(exactLamportsFromDisplay(0)).toBeNull();
  });

  it('token display conversion: exact string slicing for 0/6/8/9 decimals', () => {
    expect(tokenUnitsToDisplayString(tokenUnits('100000000'), tokenDecimals(6))).toBe('100');
    expect(tokenUnitsToDisplayString(tokenUnits('1'), tokenDecimals(0))).toBe('1');
    expect(tokenUnitsToDisplayString(tokenUnits('150000000'), tokenDecimals(6))).toBe('150');
    expect(tokenUnitsToDisplayString(tokenUnits('99999999'), tokenDecimals(8))).toBe('0.99999999');
    expect(tokenUnitsToDisplayString(tokenUnits('1500000000'), tokenDecimals(9))).toBe('1.5');
    expect(tokenUnitsToDisplayString(tokenUnits('0'), tokenDecimals(6))).toBe('0');
    // Exact reverse conversion.
    expect(exactTokenUnitsFromDisplay('100', tokenDecimals(6))).toBe(100000000n);
    expect(exactTokenUnitsFromDisplay('1.5', tokenDecimals(9))).toBe(1500000000n);
    // Finer than the base unit → null (never rounded).
    expect(exactTokenUnitsFromDisplay('0.0000001', tokenDecimals(6))).toBeNull();
    expect(exactTokenUnitsFromDisplay('1.0000000005', tokenDecimals(9))).toBeNull();
    expect(exactTokenUnitsFromDisplay('-1', tokenDecimals(6))).toBeNull();
  });

  it('UTC accounting date derives from the execution timestamp only', () => {
    // 2026-12-15T23:59:59.999Z and 2026-12-16T00:00:00.000Z — different days.
    expect(utcAccountingDate(Date.UTC(2026, 11, 15, 23, 59, 59, 999))).toBe('2026-12-15');
    expect(utcAccountingDate(Date.UTC(2026, 11, 16, 0, 0, 0, 0))).toBe('2026-12-16');
    // Local-timezone independent: an instant maps to its UTC date.
    expect(utcAccountingDate(0)).toBe('1970-01-01');
    expect(() => utcAccountingDate(-1)).toThrow(/FINANCIAL_TIMESTAMP_INVALID/);
    expect(() => utcAccountingDate(NaN)).toThrow(/FINANCIAL_TIMESTAMP_INVALID/);
  });

  it('unrealized PnL is exact integer math over the mark', () => {
    // 90M units × 1 lamport/unit mark = 90M; basis 48.006M → +41.994M.
    expect(unrealizedPnlLamports(tokenUnits(90000000n), lamports(48006000n), lamports(1n))).toBe(
      90000000n - 48006000n,
    );
    // Mark 0 on a 60M position with 32.004M basis → the FULL basis is the loss.
    expect(unrealizedPnlLamports(tokenUnits(60000000n), lamports(32004000n), lamports(0n))).toBe(
      -32004000n,
    );
    // 150M × 0.5334 = 80.01M → exactly even with the golden-fixture basis.
    expect(unrealizedPnlLamports(tokenUnits(150000000n), lamports(80010000n), lamports(1n))).toBe(
      150000000n - 80010000n,
    );
  });

  it('display float conversion is presentation-only (documented boundary)', () => {
    expect(lamportsToDisplaySol(lamports('42000000'))).toBeCloseTo(0.042, 15);
    // The float is never fed back: parse paths reject floats.
    expect(() => lamports(String(0.042))).toThrow(/FINANCIAL_AMOUNT_INVALID/);
  });
});
