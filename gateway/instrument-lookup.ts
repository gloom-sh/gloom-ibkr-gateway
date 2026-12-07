import { SecType, type Contract, type ContractDescription, type ContractDetails, type IBApiNext } from "@stoqey/ib";
import type { BrokerContractRef, InstrumentSearchResult } from "gloomberb/types/instrument";
import {
  brokerRefToContract,
  buildDirectContractCandidates,
  buildFallbackStockContract,
  buildInstrumentSearchKey,
  contractDescriptionToSearchResult,
  contractDetailsToSearchResult,
  findExactSymbolMatch,
  FUTURES_TRADING_CLASS_ALIASES,
  isFuturesLocalSymbol,
  nonSmartExchange,
  normalizeIbkrContract,
  normalizeIbkrContractDetails,
  normalizeIbkrExpiry,
  normalizeIbkrSecType,
  toRoutableContract,
  usesSmartRouting,
} from "./contracts";
import {
  IBKR_DATA_TIMEOUT,
  IBKR_SEARCH_TIMEOUT,
  withTimeout,
} from "./timeouts";

const FUTURES_SEARCH_CACHE_TTL_MS = 5 * 60_000;
const FUTURES_EMPTY_CACHE_TTL_MS = 60_000;
const MAX_DERIVATIVE_EXPANSIONS = 2;
const MAX_EXPIRIES_PER_TRADING_CLASS = 3;
const MAX_EXPIRIES_SINGLE_TRADING_CLASS = 4;
const MAX_FUTURES_SEARCH_RESULTS = 12;

const FUTURES_QUERY_SUFFIX_RE = /\s+(?:futures?|futs?)$/i;
const FUTURES_QUERY_PREFIX_RE = /^(?:futures?|futs?)\s+/i;
const FUTURES_ROOT_TOKEN_RE = /^[A-Z0-9]{2,6}$/;
const FUTURES_QUALIFIED_ROOT_RE = /^[A-Z0-9]{1,8}$/;
const FUTURES_TRADING_CLASS_FALLBACK_RE = /^[A-Z0-9]{2,8}$/;

export interface CachedFuturesSearchEntry {
  expiresAt: number;
  details: ContractDetails[];
}

export interface IbkrInstrumentLookupContext {
  api: IBApiNext;
  instanceId?: string;
  contractDetailsByConId?: Map<number, ContractDetails>;
  futuresSearchCache?: Map<string, CachedFuturesSearchEntry>;
  searchTimeoutMs?: number;
}

interface DirectContractMatchEntry {
  result: InstrumentSearchResult;
  detail: ContractDetails;
}

const inFlightConIdLookups = new WeakMap<
  Map<number, ContractDetails>,
  Map<number, Promise<ContractDetails>>
>();

function cacheContractDetails(
  cache: Map<number, ContractDetails> | undefined,
  detail: ContractDetails | undefined,
): void {
  if (!cache || !detail) return;
  const normalized = normalizeIbkrContractDetails(detail);
  const conId = normalized.contract?.conId;
  if (typeof conId === "number" && Number.isFinite(conId) && conId > 0) {
    cache.set(conId, normalized);
  }
}

function getInFlightConIdMap(
  cache: Map<number, ContractDetails>,
): Map<number, Promise<ContractDetails>> {
  let map = inFlightConIdLookups.get(cache);
  if (!map) {
    map = new Map();
    inFlightConIdLookups.set(cache, map);
  }
  return map;
}

function parseSearchQuery(rawQuery: string): { baseQuery: string; futuresRequested: boolean } {
  const trimmed = rawQuery.trim();
  if (!trimmed) return { baseQuery: "", futuresRequested: false };
  if (/=F$/i.test(trimmed) && trimmed.length > 2) {
    return { baseQuery: trimmed.slice(0, -2).trim(), futuresRequested: true };
  }
  if (FUTURES_QUERY_SUFFIX_RE.test(trimmed)) {
    return { baseQuery: trimmed.replace(FUTURES_QUERY_SUFFIX_RE, "").trim(), futuresRequested: true };
  }
  if (FUTURES_QUERY_PREFIX_RE.test(trimmed)) {
    return { baseQuery: trimmed.replace(FUTURES_QUERY_PREFIX_RE, "").trim(), futuresRequested: true };
  }
  return { baseQuery: trimmed, futuresRequested: false };
}

function buildFuturesCacheKey(query: Contract): string {
  return [
    (query.symbol ?? "").trim().toUpperCase(),
    (query.tradingClass ?? "").trim().toUpperCase(),
    (query.currency ?? "").trim().toUpperCase(),
    (query.exchange ?? "").trim().toUpperCase(),
  ].join("|");
}

function isFutureDetail(detail: ContractDetails): boolean {
  return normalizeIbkrSecType(detail.contract?.secType) === SecType.FUT;
}

function buildFutureDetailIdentity(detail: ContractDetails): string {
  const contract = detail.contract;
  if (typeof contract.conId === "number" && Number.isFinite(contract.conId) && contract.conId > 0) {
    return `conid:${contract.conId}`;
  }
  return [
    (contract.localSymbol ?? "").toUpperCase(),
    (contract.symbol ?? "").toUpperCase(),
    (contract.tradingClass ?? "").toUpperCase(),
    normalizeIbkrExpiry(contract.lastTradeDateOrContractMonth) ?? "",
    (contract.exchange ?? "").toUpperCase(),
  ].join("|");
}

function selectBoundedFuturesDetails(
  details: ContractDetails[],
  preferredTradingClass?: string,
): ContractDetails[] {
  const deduped = new Map<string, ContractDetails>();
  for (const detail of details) {
    if (!isFutureDetail(detail)) continue;
    deduped.set(buildFutureDetailIdentity(detail), detail);
  }

  const byClass = new Map<string, ContractDetails[]>();
  for (const detail of deduped.values()) {
    const classKey = (detail.contract.tradingClass || detail.contract.symbol || "").trim().toUpperCase();
    const list = byClass.get(classKey) ?? [];
    list.push(detail);
    byClass.set(classKey, list);
  }

  const preferredKey = preferredTradingClass?.trim().toUpperCase();
  const sortedClasses = [...byClass.keys()].sort((left, right) => {
    if (preferredKey) {
      if (left === preferredKey && right !== preferredKey) return -1;
      if (right === preferredKey && left !== preferredKey) return 1;
    }
    return left.localeCompare(right);
  });

  const perClassLimit = sortedClasses.length === 1
    ? MAX_EXPIRIES_SINGLE_TRADING_CLASS
    : MAX_EXPIRIES_PER_TRADING_CLASS;

  const grouped = sortedClasses.map((classKey) => {
    const items = byClass.get(classKey)!;
    items.sort((left, right) => {
      const leftExpiry = normalizeIbkrExpiry(left.contract.lastTradeDateOrContractMonth) ?? "99999999";
      const rightExpiry = normalizeIbkrExpiry(right.contract.lastTradeDateOrContractMonth) ?? "99999999";
      if (leftExpiry !== rightExpiry) return leftExpiry.localeCompare(rightExpiry);
      const leftLocal = left.contract.localSymbol || left.contract.symbol || "";
      const rightLocal = right.contract.localSymbol || right.contract.symbol || "";
      return leftLocal.localeCompare(rightLocal);
    });
    return items.slice(0, perClassLimit);
  });

  // Interleave nearest months across trading classes so every class (for
  // example FDAX, FDXM, FDXS) is visible within the host's top search rows.
  const bounded: ContractDetails[] = [];
  for (let round = 0; round < perClassLimit && bounded.length < MAX_FUTURES_SEARCH_RESULTS; round += 1) {
    for (const items of grouped) {
      const item = items[round];
      if (!item) continue;
      bounded.push(item);
      if (bounded.length >= MAX_FUTURES_SEARCH_RESULTS) break;
    }
  }
  return bounded;
}

async function fetchCachedFuturesDetails(
  context: IbkrInstrumentLookupContext,
  query: Contract,
  timeoutMs: number,
): Promise<ContractDetails[]> {
  const cache = context.futuresSearchCache;
  const cacheKey = buildFuturesCacheKey(query);
  const now = Date.now();
  const cached = cache?.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.details;
  }

  if (timeoutMs <= 0 || typeof context.api.getContractDetails !== "function") {
    return [];
  }

  try {
    const details = await withTimeout(
      context.api.getContractDetails(normalizeIbkrContract(query)),
      timeoutMs,
      "getFuturesContractDetails",
    );
    const futures = details.filter(isFutureDetail).map(normalizeIbkrContractDetails);
    for (const detail of futures) {
      cacheContractDetails(context.contractDetailsByConId, detail);
    }
    cache?.set(cacheKey, {
      details: futures,
      expiresAt: Date.now() + (futures.length > 0 ? FUTURES_SEARCH_CACHE_TTL_MS : FUTURES_EMPTY_CACHE_TTL_MS),
    });
    return futures;
  } catch {
    return [];
  }
}

interface DirectFuturesResult {
  details: ContractDetails[];
  satisfiedSymbols: Set<string>;
  isTradingClassMatch: boolean;
}

const EMPTY_DIRECT_FUTURES: DirectFuturesResult = {
  details: [],
  satisfiedSymbols: new Set<string>(),
  isTradingClassMatch: false,
};

async function searchDirectFuturesRoot(
  context: IbkrInstrumentLookupContext,
  baseQuery: string,
  futuresRequested: boolean,
  getRemainingBudget: () => number,
): Promise<DirectFuturesResult> {
  const satisfiedSymbols = new Set<string>();
  if (!baseQuery || isFuturesLocalSymbol(baseQuery)) {
    return { details: [], satisfiedSymbols, isTradingClassMatch: false };
  }

  const upper = baseQuery.toUpperCase();
  const alias = FUTURES_TRADING_CLASS_ALIASES[upper];
  if (alias) {
    let details = await fetchCachedFuturesDetails(
      context,
      {
        symbol: alias.symbol,
        secType: SecType.FUT,
        tradingClass: alias.tradingClass,
      },
      getRemainingBudget(),
    );
    if (details.length === 0) {
      details = await fetchCachedFuturesDetails(
        context,
        { tradingClass: upper, secType: SecType.FUT },
        getRemainingBudget(),
      );
    }
    if (details.length === 0) {
      details = await fetchCachedFuturesDetails(
        context,
        { symbol: upper, secType: SecType.FUT },
        getRemainingBudget(),
      );
    }
    if (details.length > 0) {
      satisfiedSymbols.add(alias.symbol.toUpperCase());
      satisfiedSymbols.add(upper);
    }
    return { details, satisfiedSymbols, isTradingClassMatch: true };
  }

  const shouldQueryRoot = futuresRequested
    ? FUTURES_QUALIFIED_ROOT_RE.test(upper)
    : FUTURES_ROOT_TOKEN_RE.test(upper);
  if (!shouldQueryRoot) {
    return { details: [], satisfiedSymbols, isTradingClassMatch: false };
  }

  const details = await fetchCachedFuturesDetails(
    context,
    { symbol: upper, secType: SecType.FUT },
    getRemainingBudget(),
  );
  if (details.length > 0) {
    satisfiedSymbols.add(upper);
  }
  return { details, satisfiedSymbols, isTradingClassMatch: false };
}

function collectFutEligibleUnderlyings(
  descriptions: ContractDescription[],
  satisfiedSymbols: ReadonlySet<string>,
  alreadyTriedUnfilteredSymbol?: string,
): Array<{ symbol: string; currency?: string }> {
  const seen = new Set<string>();
  const targets: Array<{ symbol: string; currency?: string }> = [];

  for (const description of descriptions) {
    const hasFutDerivative = description.derivativeSecTypes?.some(
      (secType) => normalizeIbkrSecType(secType) === SecType.FUT,
    );
    const symbol = description.contract?.symbol?.trim().toUpperCase();
    if (!hasFutDerivative || !symbol) continue;
    if (satisfiedSymbols.has(symbol) || seen.has(symbol)) continue;

    const currency = description.contract?.currency?.trim().toUpperCase() || undefined;
    if (alreadyTriedUnfilteredSymbol && symbol === alreadyTriedUnfilteredSymbol && !currency) {
      continue;
    }

    seen.add(symbol);
    targets.push({
      symbol,
      currency: alreadyTriedUnfilteredSymbol === symbol ? currency : undefined,
    });
    if (targets.length >= MAX_DERIVATIVE_EXPANSIONS) break;
  }

  return targets;
}

export async function getIbkrContractDetailsByConId(
  context: IbkrInstrumentLookupContext,
  conId: number,
): Promise<ContractDetails> {
  const cache = context.contractDetailsByConId;
  const cached = cache?.get(conId);
  if (cached) return cached;

  const inFlightMap = cache ? getInFlightConIdMap(cache) : undefined;
  const inFlight = inFlightMap?.get(conId);
  if (inFlight) return inFlight;

  const promise = withTimeout(
    context.api.getContractDetails({ conId }),
    IBKR_DATA_TIMEOUT,
    "getContractDetails",
  ).then((details) => {
    if (!details.length) {
      throw new Error(`Unable to resolve contract ${conId}`);
    }
    const detail = normalizeIbkrContractDetails(details[0]!);
    cacheContractDetails(cache, detail);
    if (cache && conId > 0) {
      cache.set(conId, detail);
    }
    return detail;
  }).finally(() => {
    inFlightMap?.delete(conId);
  });

  inFlightMap?.set(conId, promise);
  return promise;
}

export async function searchIbkrInstruments(
  context: IbkrInstrumentLookupContext,
  query: string,
): Promise<InstrumentSearchResult[]> {
  const { baseQuery, futuresRequested } = parseSearchQuery(query);
  if (!baseQuery) return [];

  const startedAt = Date.now();
  const searchBudgetMs = Math.max(1, context.searchTimeoutMs ?? IBKR_SEARCH_TIMEOUT);
  const remainingBudget = () => Math.max(0, searchBudgetMs - (Date.now() - startedAt));
  const upperBase = baseQuery.toUpperCase();

  const matchingPromise = withTimeout(
    context.api.getMatchingSymbols(baseQuery),
    IBKR_DATA_TIMEOUT,
    "getMatchingSymbols",
  ).catch(() => [] as ContractDescription[]);

  const directPromise = withTimeout(
    getIbkrDirectContractMatchEntries(context, baseQuery),
    IBKR_DATA_TIMEOUT,
    "getDirectContractMatches",
  ).catch(() => [] as DirectContractMatchEntry[]);

  const futuresPromise = withTimeout(
    searchDirectFuturesRoot(context, baseQuery, futuresRequested, remainingBudget),
    searchBudgetMs,
    "searchDirectFuturesRoot",
  ).catch(() => EMPTY_DIRECT_FUTURES);

  // Cut pending symbol matching or direct lookup short at the 650ms budget only
  // when other rows are already ready to return; when nothing is ready yet,
  // keep waiting up to IBKR_DATA_TIMEOUT so slow gateways still answer callers
  // such as the trade ticket (for example a 900ms OCC option lookup).
  const [descriptions, directMatchEntries, directFutures] = await new Promise<
    [ContractDescription[], DirectContractMatchEntry[], DirectFuturesResult]
  >((resolve) => {
    let descriptions: ContractDescription[] = [];
    let directEntries: DirectContractMatchEntry[] = [];
    let futures: DirectFuturesResult = EMPTY_DIRECT_FUTURES;
    let matchingDone = false;
    let directDone = false;
    let futuresDone = false;
    let budgetElapsed = false;
    let finished = false;

    const hasReadyRows = () =>
      descriptions.length > 0 || directEntries.length > 0 || futures.details.length > 0;

    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(budgetTimer);
      resolve([descriptions, directEntries, futures]);
    };

    const maybeFinish = () => {
      if (matchingDone && directDone && futuresDone) {
        finish();
        return;
      }
      if (budgetElapsed && hasReadyRows()) {
        finish();
      }
    };

    const budgetTimer = setTimeout(() => {
      budgetElapsed = true;
      maybeFinish();
    }, searchBudgetMs);

    void matchingPromise.then((result) => {
      descriptions = result;
      matchingDone = true;
      maybeFinish();
    });
    void directPromise.then((result) => {
      directEntries = result;
      directDone = true;
      maybeFinish();
    });
    void futuresPromise.then((result) => {
      futures = result;
      futuresDone = true;
      maybeFinish();
    });
  });
  const directMatches = directMatchEntries.map((entry) => entry.result);

  const collectedFutures: ContractDetails[] = [...directFutures.details];
  const alreadyTriedUnfilteredSymbol = !FUTURES_TRADING_CLASS_ALIASES[upperBase]
    && !isFuturesLocalSymbol(baseQuery)
    && (futuresRequested ? FUTURES_QUALIFIED_ROOT_RE.test(upperBase) : FUTURES_ROOT_TOKEN_RE.test(upperBase))
    ? upperBase
    : undefined;

  if (collectedFutures.length === 0) {
    const expansionTargets = collectFutEligibleUnderlyings(
      descriptions,
      directFutures.satisfiedSymbols,
      alreadyTriedUnfilteredSymbol,
    );
    if (expansionTargets.length > 0) {
      const expandedBatches = await Promise.all(
        expansionTargets.map((target) => fetchCachedFuturesDetails(
          context,
          {
            symbol: target.symbol,
            secType: SecType.FUT,
            ...(target.currency ? { currency: target.currency } : {}),
          },
          remainingBudget(),
        )),
      );
      for (const batch of expandedBatches) {
        collectedFutures.push(...batch);
      }
    }
  }

  if (
    collectedFutures.length === 0
    && !FUTURES_TRADING_CLASS_ALIASES[upperBase]
    && !isFuturesLocalSymbol(baseQuery)
    && FUTURES_TRADING_CLASS_FALLBACK_RE.test(upperBase)
    && (futuresRequested || descriptions.length === 0 || /^F[A-Z]{2,5}$/.test(upperBase))
  ) {
    const fallbackClassMatches = await fetchCachedFuturesDetails(
      context,
      { tradingClass: upperBase, secType: SecType.FUT },
      remainingBudget(),
    );
    collectedFutures.push(...fallbackClassMatches);
  }

  const boundedFutures = selectBoundedFuturesDetails(collectedFutures, upperBase);
  const futuresResults = boundedFutures.map((detail) => (
    contractDetailsToSearchResult(detail, baseQuery, context.instanceId)
  ));
  const descriptionResults = descriptions
    .map((description) => contractDescriptionToSearchResult(description, context.instanceId))
    .filter((value): value is InstrumentSearchResult => value != null);

  const merged = new Map<string, InstrumentSearchResult>();
  const addResult = (result: InstrumentSearchResult, preferOverwrite: boolean) => {
    const key = buildInstrumentSearchKey(result);
    if (!merged.has(key) || preferOverwrite) {
      merged.set(key, result);
    }
  };

  if (futuresRequested || directFutures.isTradingClassMatch) {
    for (const result of futuresResults) addResult(result, true);
    for (const result of directMatches) addResult(result, true);
    for (const result of descriptionResults) addResult(result, false);
    return [...merged.values()];
  }

  const exactDirect = directMatches.filter((result) => findExactSymbolMatch([result], baseQuery) != null);
  const exactDescriptions = descriptionResults.filter((result) => findExactSymbolMatch([result], baseQuery) != null);

  for (const result of exactDescriptions) addResult(result, false);
  for (const result of exactDirect) addResult(result, true);
  for (const result of futuresResults) addResult(result, true);
  for (const result of directMatches) addResult(result, true);
  for (const result of descriptionResults) addResult(result, false);

  return [...merged.values()];
}

function normalizeLocalSymbol(value?: string | null): string {
  return (value ?? "").trim().replace(/\s+/g, " ").toUpperCase();
}

function expiryMatches(requested: string, candidate?: string): boolean {
  const req = normalizeIbkrExpiry(requested);
  const cand = normalizeIbkrExpiry(candidate);
  if (!req || !cand) return false;
  if (cand === req) return true;
  return cand.startsWith(req) || req.startsWith(cand);
}

function matchesRequestedBrokerRef(
  requested: BrokerContractRef,
  candidate: BrokerContractRef,
): boolean {
  const requestedSecType = normalizeIbkrSecType(requested.secType);
  const candidateSecType = normalizeIbkrSecType(candidate.secType);
  if (requestedSecType && candidateSecType !== requestedSecType) {
    return false;
  }

  const requestedLocalSymbol = normalizeLocalSymbol(requested.localSymbol);
  if (requestedLocalSymbol) {
    const candidateLocalSymbol = normalizeLocalSymbol(candidate.localSymbol || candidate.symbol);
    if (candidateLocalSymbol !== requestedLocalSymbol) {
      return false;
    }
  }

  const requestedExpiry = requested.lastTradeDateOrContractMonth?.trim();
  if (requestedExpiry && !expiryMatches(requestedExpiry, candidate.lastTradeDateOrContractMonth)) {
    return false;
  }

  const requestedTradingClass = requested.tradingClass?.trim().toUpperCase();
  if (requestedTradingClass) {
    const candidateTradingClass = candidate.tradingClass?.trim().toUpperCase();
    if (candidateTradingClass !== requestedTradingClass) return false;
  }

  const requestedVenue = (nonSmartExchange(requested.exchange) ?? nonSmartExchange(requested.primaryExchange))?.toUpperCase();
  if (requestedVenue) {
    const candidateExchange = nonSmartExchange(candidate.exchange)?.toUpperCase();
    const candidatePrimary = nonSmartExchange(candidate.primaryExchange)?.toUpperCase();
    if (candidateExchange !== requestedVenue && candidatePrimary !== requestedVenue) {
      return false;
    }
  }

  const requestedCurrency = requested.currency?.trim().toUpperCase();
  if (requestedCurrency) {
    const candidateCurrency = candidate.currency?.trim().toUpperCase();
    if (candidateCurrency !== requestedCurrency) return false;
  }

  if (requested.right && candidate.right !== requested.right) {
    return false;
  }

  if (requested.strike != null && Number.isFinite(requested.strike) && requested.strike > 0) {
    if (candidate.strike !== requested.strike) return false;
  }

  return true;
}

async function resolveRoutableBrokerRef(
  context: IbkrInstrumentLookupContext,
  ref: BrokerContractRef,
): Promise<Contract> {
  const contract = brokerRefToContract(ref);
  if (ref.conId) {
    if (contract.exchange) {
      return contract;
    }
    const detail = await getIbkrContractDetailsByConId(context, ref.conId);
    return toRoutableContract(detail.contract, detail.validExchanges);
  }

  try {
    const detail = await getIbkrPrimaryContractDetails(
      context.api,
      contract,
      context.contractDetailsByConId,
    );
    return toRoutableContract(detail.contract, detail.validExchanges);
  } catch (error) {
    const lookupQuery = (ref.localSymbol || ref.symbol || "").trim();
    if (lookupQuery && (usesSmartRouting(ref.secType) || isFuturesLocalSymbol(lookupQuery))) {
      const directEntries = await withTimeout(
        getIbkrDirectContractMatchEntries(context, lookupQuery),
        IBKR_DATA_TIMEOUT,
        "getDirectContractMatches",
      );
      const requestedLocalSymbol = normalizeLocalSymbol(ref.localSymbol);
      const matching = directEntries.filter(({ result }) => {
        if (!result.brokerContract) return false;
        if (!matchesRequestedBrokerRef(ref, result.brokerContract)) return false;
        if (requestedLocalSymbol) return true;
        return findExactSymbolMatch([result], lookupQuery) != null
          || (isFuturesLocalSymbol(lookupQuery) && directEntries.length === 1);
      });
      if (matching.length === 1) {
        const { detail } = matching[0]!;
        return toRoutableContract(detail.contract, detail.validExchanges);
      }
    }
    throw error;
  }
}

export async function resolveIbkrContract(
  context: IbkrInstrumentLookupContext,
  ticker: string,
  exchange: string,
  instrument: BrokerContractRef | null,
): Promise<Contract> {
  if (instrument) {
    return resolveRoutableBrokerRef(context, instrument);
  }

  const directEntries = await withTimeout(
    getIbkrDirectContractMatchEntries(context, ticker),
    IBKR_DATA_TIMEOUT,
    "getDirectContractMatches",
  );
  const directResults = directEntries.map((entry) => entry.result);
  const matchedDirectResult = findExactSymbolMatch(directResults, ticker)
    ?? (isFuturesLocalSymbol(ticker) && directResults.length === 1 ? directResults[0] : undefined);
  const matchedDirectEntry = matchedDirectResult
    ? directEntries.find((entry) => entry.result === matchedDirectResult)
    : undefined;
  if (matchedDirectEntry) {
    return toRoutableContract(
      matchedDirectEntry.detail.contract,
      matchedDirectEntry.detail.validExchanges,
    );
  }

  const symbolResults = (await withTimeout(context.api.getMatchingSymbols(ticker), IBKR_DATA_TIMEOUT, "getMatchingSymbols"))
    .map((description) => contractDescriptionToSearchResult(description, context.instanceId))
    .filter((value): value is InstrumentSearchResult => value != null);
  const matched = findExactSymbolMatch(symbolResults, ticker);
  if (matched?.brokerContract) {
    return resolveRoutableBrokerRef(context, matched.brokerContract);
  }

  const fallbackContract = buildFallbackStockContract(ticker, exchange);
  const details = await getIbkrPrimaryContractDetails(
    context.api,
    fallbackContract,
    context.contractDetailsByConId,
  );
  return toRoutableContract(details.contract, details.validExchanges);
}

export async function getIbkrPrimaryContractDetails(
  api: IBApiNext,
  contract: Contract,
  contractDetailsByConId?: Map<number, ContractDetails>,
): Promise<ContractDetails> {
  const conId = contract.conId;
  const hasConId = typeof conId === "number" && Number.isFinite(conId) && conId > 0;
  if (hasConId && contractDetailsByConId) {
    const cached = contractDetailsByConId.get(conId);
    if (cached) return cached;
    const inFlight = getInFlightConIdMap(contractDetailsByConId).get(conId);
    if (inFlight) return inFlight;
  }

  const normalizedContract = normalizeIbkrContract(contract);
  const inFlightMap = hasConId && contractDetailsByConId ? getInFlightConIdMap(contractDetailsByConId) : undefined;
  const promise = withTimeout(api.getContractDetails(normalizedContract), IBKR_DATA_TIMEOUT, "getContractDetails")
    .then((details) => {
      if (!details.length) {
        throw new Error(`Unable to resolve contract ${normalizedContract.symbol || normalizedContract.localSymbol || normalizedContract.conId}`);
      }
      const detail = normalizeIbkrContractDetails(details[0]!);
      cacheContractDetails(contractDetailsByConId, detail);
      if (hasConId && contractDetailsByConId) {
        contractDetailsByConId.set(conId, detail);
      }
      return detail;
    })
    .finally(() => {
      if (hasConId) inFlightMap?.delete(conId);
    });

  if (hasConId) {
    inFlightMap?.set(conId, promise);
  }
  return promise;
}

async function getIbkrDirectContractMatchEntries(
  context: IbkrInstrumentLookupContext,
  query: string,
): Promise<DirectContractMatchEntry[]> {
  const trimmed = query.trim();
  if (!trimmed || typeof context.api.getContractDetails !== "function") return [];

  const seen = new Set<string>();
  const entries: DirectContractMatchEntry[] = [];

  for (const candidate of buildDirectContractCandidates(trimmed)) {
    try {
      const details = await withTimeout(
        context.api.getContractDetails(normalizeIbkrContract(candidate)),
        IBKR_DATA_TIMEOUT,
        "getDirectContractDetails",
      );
      if (details.length === 0) continue;
      for (const rawDetail of details) {
        const detail = normalizeIbkrContractDetails(rawDetail);
        cacheContractDetails(context.contractDetailsByConId, detail);
        const result = contractDetailsToSearchResult(detail, trimmed, context.instanceId);
        const key = buildInstrumentSearchKey(result);
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push({ result, detail });
      }
      if (entries.length > 0) break;
    } catch {
      // Ignore exact-match lookup failures and try the next candidate.
    }
  }

  return entries;
}
