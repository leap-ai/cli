const NANO_SCALE = 1_000_000_000n;
const USD_PATTERN = /^\d+(?:\.\d{1,9})?$/;

/**
 * Parse a non-negative USD decimal string (up to 9 fractional digits) into exact BigInt nano-dollars.
 * Rejects negative numbers, scientific notation, NaN, Infinity, whitespace-only, or trailing characters.
 */
export function parseUsdToNano(raw: string | number, label = "USD amount"): bigint {
  const str = typeof raw === "number" ? (Number.isFinite(raw) ? raw.toFixed(9).replace(/\.?0+$/, "") : "") : String(raw).trim();
  if (!str || !USD_PATTERN.test(str)) {
    throw new Error(`Invalid ${label}: "${raw}". Expected a non-negative decimal number such as 0.15 or 2.50.`);
  }
  const [wholePart = "0", fracPart = ""] = str.split(".");
  const paddedFrac = fracPart.padEnd(9, "0");
  return BigInt(wholePart) * NANO_SCALE + BigInt(paddedFrac);
}

/**
 * Format exact BigInt nano-dollars into a human-readable USD decimal string (at least 2 decimal places).
 */
export function formatNanoUsd(nano: bigint): string {
  if (nano < 0n) {
    throw new Error("USD amount cannot be negative.");
  }
  const whole = nano / NANO_SCALE;
  const frac = (nano % NANO_SCALE).toString().padStart(9, "0").replace(/0+$/, "");
  const displayFrac = frac.length < 2 ? frac.padEnd(2, "0") : frac;
  return `${whole.toString()}.${displayFrac}`;
}

export function sumNanoUsd(values: readonly bigint[]): bigint {
  let total = 0n;
  for (const v of values) {
    total += v;
  }
  return total;
}
