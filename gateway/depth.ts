/**
 * Order book depth, without `@stoqey/ib`: the desktop view and the Bun process
 * share these types, and only the Bun process keeps a book.
 */
import type { InstrumentSearchResult } from "gloomberb/types/instrument";
import { normalizeIbkrExpiry, normalizeIbkrSecType } from "./routing";

export const DEPTH_CAPABILITY = "ibkr-gateway.depth";
export const DEPTH_OPERATION = "book";
/** Rows asked for on each side. IBKR sends fewer where the venue publishes fewer. */
export const DEPTH_ROWS = 20;

export interface DepthLevel {
  price: number;
  size: number;
  /** Size from the best price out to this row. */
  total: number;
  /** The venue or market maker behind the row; IBKR leaves it out of a single-venue book. */
  venue?: string;
}

export interface DepthSnapshot {
  /** `connecting` has no Gateway connection, `loading` has asked and has no rows, `error` waits for a retry. */
  state: "connecting" | "loading" | "live" | "error";
  bids: DepthLevel[];
  asks: DepthLevel[];
  /** A future's price step, so its prices line up. */
  tick?: number;
  /** What failed, or why there are no rows yet. */
  title?: string;
  /** IBKR's own words behind `title`. */
  detail?: string;
  /** Venues missing from the book because the account has no depth permission for them. */
  missingVenues?: string;
}

export function emptyDepth(state: DepthSnapshot["state"], extra: Partial<DepthSnapshot> = {}): DepthSnapshot {
  return { state, bids: [], asks: [], ...extra };
}

interface DepthRow {
  price: number;
  size: number;
  venue?: string;
}

export interface DepthDelta {
  /** 0 is the best price. */
  position: number;
  /** 0 insert, 1 update, 2 delete. */
  operation: number;
  /** 0 ask, 1 bid. */
  side: number;
  price: number;
  size: number;
  venue?: string;
}

/**
 * The two sides of one book, kept by position as TWS sends it: an insert pushes the
 * rows below it down and a delete pulls them up. A row pushed past the
 * requested depth is dropped, since TWS stops updating it.
 */
export class DepthBook {
  private asks: DepthRow[] = [];
  private bids: DepthRow[] = [];

  constructor(private readonly depth = DEPTH_ROWS) {}

  clear(): void {
    this.asks = [];
    this.bids = [];
  }

  /** False when the delta has no place in the book, which then stays as it was. */
  apply({ position, operation, side, price, size, venue }: DepthDelta): boolean {
    const rows = side === 0 ? this.asks : side === 1 ? this.bids : null;
    if (!rows || !Number.isInteger(position) || position < 0 || position >= this.depth) return false;
    if (operation === 2) {
      if (position >= rows.length) return false;
      rows.splice(position, 1);
      return true;
    }
    if ((operation !== 0 && operation !== 1) || position > rows.length || !Number.isFinite(price)) return false;
    const row = { price, size: Number.isFinite(size) ? size : 0, venue: venue?.trim() || undefined };
    rows.splice(position, operation === 0 ? 0 : 1, row);
    if (rows.length > this.depth) rows.length = this.depth;
    return true;
  }

  levels(priceDivisor = 1): Pick<DepthSnapshot, "bids" | "asks"> {
    return { bids: toLevels(this.bids, priceDivisor), asks: toLevels(this.asks, priceDivisor) };
  }
}

function toLevels(rows: readonly DepthRow[], priceDivisor: number): DepthLevel[] {
  const levels: DepthLevel[] = [];
  let total = 0;
  for (const { price, size, venue } of rows) {
    // TWS keeps a place for a row it has emptied.
    if (size <= 0) continue;
    total += size;
    levels.push({ price: price / priceDivisor, size, total, ...(venue ? { venue } : {}) });
  }
  return levels;
}

/** A contract picked for the Depth tab. IBKR's id says which one; the rest tells a reader. */
export interface DepthContract {
  conId: number;
  symbol: string;
  secType: "STK" | "FUT";
  name: string;
  exchange: string;
  currency?: string;
  /** `yyyyMMdd` or `yyyyMM`, on a future. */
  expiry?: string;
}

/** The searched instruments that have a book to show: stocks and dated futures, in the order IBKR ranked them. */
export function depthContractsFromSearch(results: readonly InstrumentSearchResult[]): DepthContract[] {
  return results.flatMap(({ brokerContract: ref, name, symbol, exchange }) => {
    const secType = normalizeIbkrSecType(ref?.secType);
    const expiry = normalizeIbkrExpiry(ref?.lastTradeDateOrContractMonth);
    if (!ref?.conId || (secType !== "STK" && secType !== "FUT") || (secType === "FUT" && !expiry)) return [];
    return [{
      conId: ref.conId,
      symbol: ref.localSymbol || symbol,
      secType,
      // The search adds the month to a future's name; the tab shows the expiry itself.
      name: secType === "FUT" ? name.replace(/ \([A-Z][a-z]{2} \d{4}\)$/, "") : name,
      exchange,
      currency: ref.currency,
      ...(secType === "FUT" ? { expiry } : {}),
    }];
  });
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** What tells one contract from the next under the same symbol: its expiry, exchange and currency. */
export function depthContractTerms({ expiry, exchange, currency }: DepthContract): string {
  const month = expiry ? MONTHS[Number(expiry.slice(4, 6)) - 1] : undefined;
  const day = expiry?.slice(6);
  const expires = month && (day ? `${Number(day)} ${month} ${expiry!.slice(0, 4)}` : `${month} '${expiry!.slice(2, 4)}`);
  return [expires && `exp ${expires}`, exchange, currency].filter(Boolean).join(" · ");
}

/** `E-mini S&P 500 · exp 19 Mar 2027 · CME · USD` */
export function describeDepthContract(contract: DepthContract): string {
  return [contract.name, depthContractTerms(contract)].filter(Boolean).join(" · ");
}

export interface DepthRequest {
  instanceId: string;
  conId: number;
}

/** Reads a request the desktop view sent to the Bun process. */
export function parseDepthRequest(input: unknown): DepthRequest {
  const { instanceId, conId } = (input ?? {}) as Record<string, unknown>;
  if (typeof instanceId !== "string" || !instanceId) throw new Error("Choose a Gateway / TWS IBKR profile first.");
  if (typeof conId !== "number" || !Number.isSafeInteger(conId) || conId <= 0) throw new Error("Choose a stock or a dated future.");
  return { instanceId, conId };
}
