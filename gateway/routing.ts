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
 * IBKR routes stocks, ETFs, and US options through SMART. Futures (FUT),
 * futures options (FOP), continuous futures (CONTFUT), indices (IND), spot FX
 * (CASH), crypto (CRYPTO), non-US options, bonds, and similar contracts must
 * target their native exchange instead.
 */
export function usesSmartRouting(secType?: string | null, currency?: string | null): boolean {
  const normalized = normalizeIbkrSecType(secType);
  if (!normalized || normalized === "STK") return true;
  if (normalized === "OPT") {
    const normalizedCurrency = currency?.trim().toUpperCase();
    return !normalizedCurrency || normalizedCurrency === "USD";
  }
  return false;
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
