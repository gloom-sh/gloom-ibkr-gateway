/**
 * Pure IBKR security-type and routing helpers with no `@stoqey/ib` runtime
 * import, so UI modules bundled for the browser entry can share the exact same
 * SMART vs native-exchange rules as the Bun gateway service.
 */

export function normalizeIbkrSecType(secType?: string | null): string | undefined {
  const normalized = secType?.trim().toUpperCase();
  if (!normalized) return undefined;
  if (normalized === "ETF" || normalized === "STOCK" || normalized === "EQUITY") return "STK";
  if (normalized === "FUTURE" || normalized === "FUTURES") return "FUT";
  if (normalized === "OPTION" || normalized === "OPTIONS") return "OPT";
  if (normalized === "INDEX") return "IND";
  if (normalized === "FX" || normalized === "FOREX" || normalized === "CURRENCY") return "CASH";
  return normalized;
}

/**
 * IBKR security types that SMART routing rejects and that must target their
 * native exchange instead. Every other secType (including stocks, ETFs,
 * options in any currency, CFDs, bonds, warrants, funds, and commodities)
 * keeps SMART routing.
 */
const NATIVE_EXCHANGE_SEC_TYPES = new Set([
  "FUT",
  "FOP",
  "CONTFUT",
  "IND",
  "CASH",
  "CRYPTO",
]);

export function usesSmartRouting(secType?: string | null): boolean {
  const normalized = normalizeIbkrSecType(secType);
  return !normalized || !NATIVE_EXCHANGE_SEC_TYPES.has(normalized);
}

export function nonSmartExchange(value?: string | null): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.toUpperCase() === "SMART") return undefined;
  return trimmed;
}

export function firstNonSmartExchange(validExchanges?: string | null): string | undefined {
  return validExchanges
    ?.split(",")
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0 && entry.toUpperCase() !== "SMART");
}

export interface ParsedIbkrExpiry {
  /** IBKR-accepted contract expiry formatted as `yyyyMMdd` or `yyyyMM`. */
  date: string;
  /** Optional expiry time stripped from a raw IBKR contract-details field (e.g. `13:00:00`). */
  time?: string;
  /** Optional time zone stripped from a raw IBKR contract-details field (e.g. `MET`). */
  timeZone?: string;
}

const COMPACT_DATE_EXPIRY_RE = /^(\d{4})(\d{2})(\d{2})(?:(?:\s+(.*))|(?:[-T](\d{2}:\d{2}(?::\d{2})?.*)))?$/;
const SEPARATED_DATE_EXPIRY_RE = /^(\d{4})[-/](\d{2})[-/](\d{2})(?:(?:\s+(.*))|(?:[-T](\d{2}:\d{2}(?::\d{2})?.*)))?$/;
const COMPACT_MONTH_EXPIRY_RE = /^(\d{4})(\d{2})(?:(?:\s+(.*))|(?:[-T](\d{2}:\d{2}(?::\d{2})?.*)))?$/;
const SEPARATED_MONTH_EXPIRY_RE = /^(\d{4})[-/](\d{2})(?:\s+(.*))?$/;
const EXPIRY_TIME_PREFIX_RE = /^(\d{2}:\d{2}(?::\d{2})?)(?:\s*(.*))?$/;

function isValidCalendarDate(year: number, month: number, day?: number): boolean {
  if (month < 1 || month > 12) return false;
  if (day === undefined) return true;
  if (day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year
    && check.getUTCMonth() === month - 1
    && check.getUTCDate() === day
  );
}

function parseExpirySuffix(rawSuffix?: string): Pick<ParsedIbkrExpiry, "time" | "timeZone"> {
  const trimmed = rawSuffix?.trim();
  if (!trimmed) return {};
  const timeMatch = EXPIRY_TIME_PREFIX_RE.exec(trimmed);
  if (timeMatch) {
    const time = timeMatch[1];
    const timeZone = timeMatch[2]?.trim() || undefined;
    return { time, ...(timeZone ? { timeZone } : {}) };
  }
  return { timeZone: trimmed };
}

/**
 * Parses an IBKR `lastTradeDateOrContractMonth` value into the `yyyyMMdd` or
 * `yyyyMM` string accepted by TWS/Gateway requests, splitting off any trailing
 * expiry time or time zone (such as `"20261218 13:00:00 MET"`).
 */
export function parseIbkrExpiry(raw?: string | null): ParsedIbkrExpiry | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;

  const dateMatch = COMPACT_DATE_EXPIRY_RE.exec(trimmed) ?? SEPARATED_DATE_EXPIRY_RE.exec(trimmed);
  if (dateMatch) {
    const [, year, month, day, spaceSuffix, timeSuffix] = dateMatch;
    if (!isValidCalendarDate(Number(year), Number(month), Number(day))) {
      return undefined;
    }
    return {
      date: `${year}${month}${day}`,
      ...parseExpirySuffix(spaceSuffix ?? timeSuffix),
    };
  }

  const monthMatch = COMPACT_MONTH_EXPIRY_RE.exec(trimmed) ?? SEPARATED_MONTH_EXPIRY_RE.exec(trimmed);
  if (monthMatch) {
    const [, year, month, spaceSuffix, timeSuffix] = monthMatch;
    if (!isValidCalendarDate(Number(year), Number(month))) {
      return undefined;
    }
    return {
      date: `${year}${month}`,
      ...parseExpirySuffix(spaceSuffix ?? timeSuffix),
    };
  }

  return undefined;
}

/**
 * Normalizes an IBKR `lastTradeDateOrContractMonth` value to `yyyyMMdd` or
 * `yyyyMM`, or `undefined` when empty or invalid.
 */
export function normalizeIbkrExpiry(raw?: string | null): string | undefined {
  return parseIbkrExpiry(raw)?.date;
}

/**
 * Validates and normalizes an explicit IBKR contract expiry. Empty or absent
 * values return `undefined`; a non-empty value that cannot be parsed as a
 * valid `yyyyMM` or `yyyyMMdd` date throws so callers never silently turn an
 * explicit invalid expiry into an expiry-less wildcard lookup.
 */
export function assertValidIbkrExpiry(raw?: string | null): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const normalized = normalizeIbkrExpiry(trimmed);
  if (!normalized) {
    throw new Error(
      `Invalid IBKR contract expiry "${trimmed}". Expected yyyyMM or yyyyMMdd.`,
    );
  }
  return normalized;
}
