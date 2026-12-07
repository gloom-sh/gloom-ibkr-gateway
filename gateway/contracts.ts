import {
  OptionType,
  SecType,
  type Contract,
  type ContractDescription,
  type ContractDetails,
} from "@stoqey/ib";
import type { BrokerContractRef, InstrumentSearchResult } from "gloomberb/types/instrument";
import {
  assertValidIbkrExpiry,
  firstNonSmartExchange,
  nonSmartExchange,
  normalizeIbkrExpiry,
  normalizeIbkrSecType,
  parseIbkrExpiry,
  usesSmartRouting,
  type ParsedIbkrExpiry,
} from "./routing";

export {
  assertValidIbkrExpiry,
  firstNonSmartExchange,
  nonSmartExchange,
  normalizeIbkrExpiry,
  normalizeIbkrSecType,
  parseIbkrExpiry,
  usesSmartRouting,
  type ParsedIbkrExpiry,
} from "./routing";

export interface FuturesTradingClassAlias {
  symbol: string;
  tradingClass: string;
}

/**
 * Common futures trading classes whose IBKR underlying `symbol` differs from
 * the `tradingClass` traders search by (for example EUREX DAX futures use
 * `symbol: "DAX"` with trading classes `FDAX`, `FDXM`, and `FDXS`).
 */
export const FUTURES_TRADING_CLASS_ALIASES: Readonly<Record<string, FuturesTradingClassAlias>> = {
  // EUREX equity index futures
  FDAX: { symbol: "DAX", tradingClass: "FDAX" },
  FDXM: { symbol: "DAX", tradingClass: "FDXM" },
  FDXS: { symbol: "DAX", tradingClass: "FDXS" },
  FESX: { symbol: "ESTX50", tradingClass: "FESX" },
  FSXE: { symbol: "ESTX50", tradingClass: "FSXE" },
  FSMI: { symbol: "SMI", tradingClass: "FSMI" },
  FVS: { symbol: "V2TX", tradingClass: "FVS" },
  // EUREX fixed income futures
  FGBL: { symbol: "GBL", tradingClass: "FGBL" },
  FGBM: { symbol: "GBM", tradingClass: "FGBM" },
  FGBS: { symbol: "GBS", tradingClass: "FGBS" },
  FGBX: { symbol: "GBX", tradingClass: "FGBX" },
  FOAT: { symbol: "OAT", tradingClass: "FOAT" },
  FBTP: { symbol: "BTP", tradingClass: "FBTP" },
  // Euronext index futures
  FCE: { symbol: "CAC40", tradingClass: "FCE" },
};

const MONTH_NAMES = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

const MONTH_NAME_TO_NUMBER: Readonly<Record<string, string>> = {
  JAN: "01",
  FEB: "02",
  MAR: "03",
  APR: "04",
  MAY: "05",
  JUN: "06",
  JUL: "07",
  AUG: "08",
  SEP: "09",
  OCT: "10",
  NOV: "11",
  DEC: "12",
};

const OCC_OPTION_LOCAL_SYMBOL_RE = /^\S+\s+\d{6}[CP]\d{8}$/i;
const SPACED_FUTURES_DATE_RE = /^([A-Z0-9]{1,10})\s+(\d{6,8})(?:\s+[A-Z0-9]{1,4})?$/i;
const SPACED_FUTURES_MONTH_RE = /^([A-Z0-9]{1,10})\s+(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s+(\d{2}|\d{4})$/i;
const COMPACT_FUTURES_LOCAL_SYMBOL_RE = /^([A-Z0-9]{1,5})([FGHJKMNQUVXZ])((?:2\d|3\d)|\d)$/i;
const SHORT_SHARE_CLASS_RE = /^[A-Z0-9]{1,5}\s+[A-Z]$/i;

function normalizeMatchSymbol(value: string): string {
  return value.trim().replace(/\s+/g, " ").toUpperCase();
}

export function isFuturesLocalSymbol(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return false;
  if (SPACED_FUTURES_DATE_RE.test(trimmed) || SPACED_FUTURES_MONTH_RE.test(trimmed)) {
    return true;
  }
  const compact = COMPACT_FUTURES_LOCAL_SYMBOL_RE.exec(trimmed);
  return compact != null && /[A-Z]/i.test(compact[1]!);
}

export function formatContractExpiryLabel(raw?: string | null): string | undefined {
  const normalized = normalizeIbkrExpiry(raw);
  const match = /^(\d{4})(\d{2})/.exec(normalized ?? "");
  if (!match) return undefined;
  const monthIndex = Number(match[2]) - 1;
  const monthName = MONTH_NAMES[monthIndex];
  if (!monthName) return undefined;
  return `${monthName} ${match[1]}`;
}

export function formatContractDisplayName(detail: ContractDetails, fallbackSymbol: string): string {
  const contract = detail.contract;
  const baseName = detail.longName?.trim()
    || detail.marketName?.trim()
    || contract.description?.trim()
    || contract.symbol?.trim()
    || fallbackSymbol;
  const secType = normalizeIbkrSecType(contract.secType);
  if (secType === SecType.FUT || secType === SecType.FOP) {
    const normalizedExpiry = normalizeIbkrExpiry(contract.lastTradeDateOrContractMonth);
    const expiryLabel = formatContractExpiryLabel(normalizedExpiry);
    const expiryPrefix = normalizedExpiry?.slice(0, 6);
    if (
      expiryLabel
      && !baseName.toLowerCase().includes(expiryLabel.toLowerCase())
      && (!expiryPrefix || !baseName.includes(expiryPrefix))
    ) {
      return `${baseName} (${expiryLabel})`;
    }
  }
  return baseName;
}

/**
 * Ensures an outgoing IBKR `Contract` carries a valid `yyyyMMdd` or `yyyyMM`
 * expiry (or `undefined` when absent), rejecting any explicit invalid expiry.
 */
export function normalizeIbkrContract(contract: Contract): Contract {
  const normalizedExpiry = assertValidIbkrExpiry(contract.lastTradeDateOrContractMonth);
  if (contract.lastTradeDateOrContractMonth === normalizedExpiry) {
    return contract;
  }
  return {
    ...contract,
    lastTradeDateOrContractMonth: normalizedExpiry,
  };
}

/**
 * Normalizes incoming `ContractDetails` so `contract.lastTradeDateOrContractMonth`
 * is always `yyyyMMdd` or `yyyyMM`, moving any trailing time/zone suffix from
 * the raw field into `lastTradeTime` / `timeZoneId` when those fields are absent.
 */
export function normalizeIbkrContractDetails(detail: ContractDetails): ContractDetails {
  const rawExpiry = detail.contract?.lastTradeDateOrContractMonth;
  const parsed = parseIbkrExpiry(rawExpiry);
  const normalizedExpiry = parsed?.date;
  const nextLastTradeTime = detail.lastTradeTime?.trim() || parsed?.time;
  const nextTimeZoneId = detail.timeZoneId?.trim() || parsed?.timeZone;
  if (
    detail.contract?.lastTradeDateOrContractMonth === normalizedExpiry
    && detail.lastTradeTime === nextLastTradeTime
    && detail.timeZoneId === nextTimeZoneId
  ) {
    return detail;
  }
  return {
    ...detail,
    contract: {
      ...detail.contract,
      lastTradeDateOrContractMonth: normalizedExpiry,
    },
    ...(nextLastTradeTime !== undefined ? { lastTradeTime: nextLastTradeTime } : {}),
    ...(nextTimeZoneId !== undefined ? { timeZoneId: nextTimeZoneId } : {}),
  };
}

function validExchangesExcludesSmart(validExchanges?: string | null): boolean {
  const venues = validExchanges
    ?.split(",")
    .map((entry) => entry.trim().toUpperCase())
    .filter(Boolean);
  return !!venues && venues.length > 0 && !venues.includes("SMART");
}

export function toRoutableContract(contract: Contract, validExchanges?: string): Contract {
  const normalizedExpiry = normalizeIbkrExpiry(contract.lastTradeDateOrContractMonth);
  const normalizedContract = contract.lastTradeDateOrContractMonth === normalizedExpiry
    ? contract
    : { ...contract, lastTradeDateOrContractMonth: normalizedExpiry };
  const secType = (normalizeIbkrSecType(normalizedContract.secType) as SecType | undefined) ?? normalizedContract.secType;
  const primaryExch = nonSmartExchange(normalizedContract.primaryExch);
  const directExchange = nonSmartExchange(normalizedContract.exchange);
  const validExchange = firstNonSmartExchange(validExchanges);

  if (!usesSmartRouting(secType)) {
    return {
      ...normalizedContract,
      secType,
      exchange: directExchange ?? primaryExch ?? validExchange,
      primaryExch: undefined,
    };
  }

  // Keep the route IBKR already resolved for SMART-eligible secTypes (for
  // example direct-venue-only listings whose validExchanges exclude SMART).
  const rawExchange = normalizedContract.exchange?.trim();
  const excludesSmart = validExchangesExcludesSmart(validExchanges);
  if (rawExchange) {
    if (rawExchange.toUpperCase() === "SMART") {
      if (excludesSmart) {
        return {
          ...normalizedContract,
          secType,
          exchange: primaryExch ?? validExchange ?? rawExchange,
          primaryExch,
        };
      }
      return {
        ...normalizedContract,
        secType,
        exchange: "SMART",
        primaryExch,
      };
    }
    return {
      ...normalizedContract,
      secType,
      exchange: rawExchange,
      primaryExch,
    };
  }

  if (excludesSmart) {
    return {
      ...normalizedContract,
      secType,
      exchange: primaryExch ?? validExchange,
      primaryExch,
    };
  }

  return {
    ...normalizedContract,
    secType,
    exchange: "SMART",
    primaryExch,
  };
}

export function buildInstrumentSearchKey(result: InstrumentSearchResult): string {
  const conId = result.brokerContract?.conId;
  if (typeof conId === "number" && Number.isFinite(conId) && conId > 0) {
    return `conid:${conId}`;
  }
  const expiry = normalizeIbkrExpiry(result.brokerContract?.lastTradeDateOrContractMonth) ?? "";
  return `${result.symbol.toUpperCase()}|${result.exchange.toUpperCase()}|${result.type.toUpperCase()}|${expiry}`;
}

export function contractToBrokerRef(
  contract: Contract,
  brokerInstanceId: string | undefined,
): BrokerContractRef {
  const secType = normalizeIbkrSecType(contract.secType) ?? contract.secType;
  const strike = contract.strike != null && Number.isFinite(contract.strike) && contract.strike > 0
    ? contract.strike
    : undefined;
  const multiplier = contract.multiplier != null && String(contract.multiplier).trim() !== ""
    ? String(contract.multiplier)
    : undefined;

  return {
    brokerId: "ibkr",
    brokerInstanceId,
    conId: contract.conId,
    symbol: contract.symbol || "",
    localSymbol: contract.localSymbol?.trim() || undefined,
    secType,
    exchange: contract.exchange?.trim() || undefined,
    primaryExchange: nonSmartExchange(contract.primaryExch),
    currency: contract.currency?.trim() || undefined,
    lastTradeDateOrContractMonth: normalizeIbkrExpiry(contract.lastTradeDateOrContractMonth),
    right: contract.right === OptionType.Call ? "C" : contract.right === OptionType.Put ? "P" : undefined,
    strike,
    multiplier,
    tradingClass: contract.tradingClass?.trim() || undefined,
  };
}

export function brokerRefToContract(ref: BrokerContractRef): Contract {
  const secType = (normalizeIbkrSecType(ref.secType) as SecType | undefined) ?? SecType.STK;
  const primaryExch = nonSmartExchange(ref.primaryExchange);
  const directExchange = nonSmartExchange(ref.exchange);
  const smart = usesSmartRouting(secType);
  const parsedMultiplier = ref.multiplier != null && ref.multiplier !== "" ? Number(ref.multiplier) : undefined;
  const multiplier = parsedMultiplier != null && Number.isFinite(parsedMultiplier) && parsedMultiplier > 0
    ? parsedMultiplier
    : undefined;
  const strike = ref.strike != null && Number.isFinite(ref.strike) && ref.strike > 0 ? ref.strike : undefined;

  return {
    conId: ref.conId,
    symbol: ref.symbol,
    localSymbol: ref.localSymbol,
    secType,
    exchange: smart ? "SMART" : (directExchange ?? primaryExch),
    primaryExch: smart ? (primaryExch ?? directExchange) : undefined,
    currency: ref.currency?.trim() || (smart && !ref.conId ? "USD" : undefined),
    lastTradeDateOrContractMonth: assertValidIbkrExpiry(ref.lastTradeDateOrContractMonth),
    right: ref.right === "C" ? OptionType.Call : ref.right === "P" ? OptionType.Put : undefined,
    strike,
    multiplier,
    tradingClass: ref.tradingClass,
  };
}

export function contractDescriptionToSearchResult(
  description: ContractDescription,
  brokerInstanceId: string | undefined,
): InstrumentSearchResult | null {
  const contract = description.contract;
  if (!contract?.symbol) return null;
  const routable = toRoutableContract(contract);
  const listingExchange = nonSmartExchange(contract.primaryExch)
    ?? nonSmartExchange(contract.exchange)
    ?? "";
  return {
    providerId: "ibkr",
    brokerInstanceId,
    symbol: contract.localSymbol || contract.symbol,
    name: contract.description || contract.symbol,
    exchange: listingExchange,
    type: normalizeIbkrSecType(contract.secType) || contract.secType || "",
    currency: contract.currency,
    primaryExchange: nonSmartExchange(contract.primaryExch),
    brokerContract: contractToBrokerRef(routable, brokerInstanceId),
  };
}

export function contractDetailsToSearchResult(
  detail: ContractDetails,
  fallbackSymbol: string,
  brokerInstanceId: string | undefined,
): InstrumentSearchResult {
  const contract = toRoutableContract(detail.contract, detail.validExchanges);
  const symbol = contract.localSymbol || contract.symbol || fallbackSymbol;
  const secType = normalizeIbkrSecType(contract.secType) || contract.secType || "";
  const listingExchange = nonSmartExchange(contract.primaryExch)
    ?? nonSmartExchange(contract.exchange)
    ?? firstNonSmartExchange(detail.validExchanges)
    ?? "";

  const aliases = new Set<string>();
  const addAlias = (value?: string | null) => {
    const trimmed = value?.trim();
    if (!trimmed) return;
    if (normalizeMatchSymbol(trimmed) === normalizeMatchSymbol(symbol)) return;
    aliases.add(trimmed);
  };
  addAlias(contract.symbol);
  if (secType === SecType.FUT || secType === SecType.FOP || secType === SecType.CONTFUT || secType === SecType.OPT) {
    addAlias(contract.tradingClass);
  }

  return {
    providerId: "ibkr",
    brokerInstanceId,
    symbol,
    name: formatContractDisplayName(detail, fallbackSymbol),
    exchange: listingExchange,
    type: secType,
    currency: contract.currency,
    primaryExchange: nonSmartExchange(detail.contract.primaryExch),
    brokerContract: contractToBrokerRef(contract, brokerInstanceId),
    ...(aliases.size > 0 ? { searchAliases: [...aliases] } : {}),
  };
}

export function findExactSymbolMatch(
  results: InstrumentSearchResult[],
  ticker: string,
): InstrumentSearchResult | undefined {
  const exactTicker = ticker.trim().toUpperCase();
  const collapsedTicker = normalizeMatchSymbol(ticker);
  if (!collapsedTicker) return undefined;

  return results.find((result) => {
    const symbol = result.symbol.trim().toUpperCase();
    const localSymbol = result.brokerContract?.localSymbol?.trim().toUpperCase();
    return symbol === exactTicker || localSymbol === exactTicker;
  }) ?? results.find((result) => {
    const symbol = normalizeMatchSymbol(result.symbol);
    const localSymbol = result.brokerContract?.localSymbol
      ? normalizeMatchSymbol(result.brokerContract.localSymbol)
      : "";
    return symbol === collapsedTicker || localSymbol === collapsedTicker;
  });
}

export function buildDirectContractCandidates(query: string): Contract[] {
  const trimmed = query.trim();
  if (!trimmed) return [];

  if (OCC_OPTION_LOCAL_SYMBOL_RE.test(trimmed)) {
    return [
      { localSymbol: trimmed, secType: SecType.OPT, exchange: "SMART" },
      { localSymbol: trimmed, exchange: "SMART" },
    ];
  }

  const spacedDate = SPACED_FUTURES_DATE_RE.exec(trimmed);
  if (spacedDate) {
    const prefix = spacedDate[1]!.toUpperCase();
    const dateToken = spacedDate[2]!;
    const alias = FUTURES_TRADING_CLASS_ALIASES[prefix];
    const candidates: Contract[] = [
      { localSymbol: trimmed, secType: SecType.FUT },
    ];
    if (alias) {
      const normalizedDate = normalizeIbkrExpiry(dateToken);
      candidates.push({
        symbol: alias.symbol,
        tradingClass: alias.tradingClass,
        localSymbol: trimmed,
        secType: SecType.FUT,
      });
      if (normalizedDate) {
        candidates.push({
          symbol: alias.symbol,
          tradingClass: alias.tradingClass,
          lastTradeDateOrContractMonth: normalizedDate,
          secType: SecType.FUT,
        });
      }
    } else {
      candidates.push({
        symbol: prefix,
        localSymbol: trimmed,
        secType: SecType.FUT,
      });
    }
    return candidates;
  }

  const spacedMonth = SPACED_FUTURES_MONTH_RE.exec(trimmed);
  if (spacedMonth) {
    const prefix = spacedMonth[1]!.toUpperCase();
    const monthNumber = MONTH_NAME_TO_NUMBER[spacedMonth[2]!.toUpperCase()]!;
    const rawYear = spacedMonth[3]!;
    const fullYear = rawYear.length === 2 ? `20${rawYear}` : rawYear;
    const contractMonth = `${fullYear}${monthNumber}`;
    const alias = FUTURES_TRADING_CLASS_ALIASES[prefix];
    return [
      { localSymbol: trimmed, secType: SecType.FUT },
      {
        symbol: alias?.symbol ?? prefix,
        ...(alias ? { tradingClass: alias.tradingClass } : {}),
        lastTradeDateOrContractMonth: contractMonth,
        secType: SecType.FUT,
      },
    ];
  }

  const compactFuture = COMPACT_FUTURES_LOCAL_SYMBOL_RE.exec(trimmed);
  if (compactFuture && /[A-Z]/i.test(compactFuture[1]!)) {
    const upper = trimmed.toUpperCase();
    const root = compactFuture[1]!.toUpperCase();
    const alias = FUTURES_TRADING_CLASS_ALIASES[root];
    return [
      { localSymbol: upper, secType: SecType.FUT },
      {
        symbol: alias?.symbol ?? root,
        ...(alias ? { tradingClass: alias.tradingClass } : {}),
        localSymbol: upper,
        secType: SecType.FUT,
      },
      { localSymbol: trimmed, exchange: "SMART" },
    ];
  }

  const upper = trimmed.toUpperCase();
  if (FUTURES_TRADING_CLASS_ALIASES[upper]) {
    // Known futures trading classes (FDAX, FDXM, FDXS, FGBL, ...) expand via
    // the futures chain query rather than a SMART localSymbol lookup.
    return [];
  }

  if (trimmed.includes(" ") && !SHORT_SHARE_CLASS_RE.test(trimmed)) {
    return [];
  }

  return [{ localSymbol: trimmed, exchange: "SMART" }];
}

export function buildFallbackStockContract(ticker: string, exchange: string): Contract {
  const primaryExch = nonSmartExchange(exchange);
  return {
    symbol: ticker,
    exchange: "SMART",
    primaryExch,
    currency: primaryExch ? undefined : "USD",
    secType: SecType.STK,
  };
}
