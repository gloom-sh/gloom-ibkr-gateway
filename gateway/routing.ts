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
