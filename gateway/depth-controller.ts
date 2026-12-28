import {
  ConnectionState,
  EventName,
  type Contract,
  type ContractDetails,
  type IBApiNext,
} from "@stoqey/ib";
import { debugLog } from "gloomberb/utils";
import type { IbkrGatewayConfig } from "gloom-ibkr/gateway-types";
import { normalizeIbkrContract, normalizeIbkrSecType, toRoutableContract } from "./contracts";
import {
  DEPTH_ROWS,
  DepthBook,
  emptyDepth,
  type DepthDelta,
  type DepthSnapshot,
} from "./depth";
import { isMarketDataPermissionError } from "./market-data";
import { getIbkrPriceDivisor } from "./price-normalization";

export type DepthListener = (snapshot: DepthSnapshot) => void;

interface DepthRuntime {
  connect(config: IbkrGatewayConfig): Promise<void>;
  getContractDetails(conId: number): Promise<ContractDetails>;
}

interface DepthStream {
  conId: number;
  listeners: Set<DepthListener>;
  book: DepthBook;
  snapshot: DepthSnapshot;
  priceDivisor: number;
  /** The live TWS request, or null while there is none. */
  request: { id: number; smart: boolean } | null;
  /** Grows with every start and stop, so an answer to an earlier one is dropped. */
  generation: number;
  frame?: ReturnType<typeof setTimeout>;
  quiet?: ReturnType<typeof setTimeout>;
}

interface AttachedApi {
  api: IBApiNext;
  raw: any;
  connected: boolean;
  detach: () => void;
}

/** A busy book sends hundreds of deltas a second; listeners get the book at most this often. */
const FRAME_MS = 100;
const QUIET_MS = 8_000;
const RECONNECTING = { title: "Reconnecting to IBKR" };

/**
 * Books number their requests from here up. TWS reports an order's error with
 * the order id where a request's id goes, and order ids count up from 1 on a
 * new account, as `IBApiNext`'s own request ids do. An id from either range
 * could name an order too. These sit at the top of TWS's 32-bit ids, above
 * order ids made from a clock in seconds, with 47 million to go.
 */
const FIRST_REQUEST_ID = 2_100_000_000;

const DEPTH_HALTED = 316;
const DEPTH_RESET = 317;
const DEPTH_LIMIT = 309;
const DEPTH_UNSUPPORTED = 10092;
const DEPTH_VENUES = 2152;
const PERMISSION_CODES = new Set([10089, 10090, 10186]);
/** TWS lost its connection to IBKR. Its socket to this process may still be up. */
const SESSION_LOST_CODES = new Set([1100, 2110]);
/** TWS has it back; 1101 says subscriptions are gone, 1102 that they survived. */
const SESSION_RESTORED_CODES = new Set([1101, 1102]);

const depthLog = debugLog.createLogger("ibkr-gateway");

/**
 * Read-only market depth over `reqMktDepth`.
 *
 * It keeps its own books because `IBApiNext.getMarketDepth` leaves a gap where
 * TWS deletes a row and ends the stream on a routine reset.
 * It never changes the market data type, so standard quotes are untouched:
 * IBKR has no delayed depth to fall back to.
 */
export class IbkrDepthController {
  private readonly streams = new Map<number, DepthStream>();
  private readonly byRequest = new Map<number, DepthStream>();
  /** Never goes back, so no id is used twice, on one connection or the next. */
  private nextRequestId = FIRST_REQUEST_ID;
  private attached: AttachedApi | null = null;
  /**
   * TWS said it lost IBKR, and neither a notice nor a row has shown it is back.
   * It outlives the socket: `IBApiNext` drops that on the same notice and opens
   * another two seconds later, which can miss the notice that ends the outage.
   */
  private sessionLost = false;

  constructor(private readonly runtime: DepthRuntime, private readonly instanceId?: string) {}

  subscribe(config: IbkrGatewayConfig, conId: number, listener: DepthListener): () => void {
    let stream = this.streams.get(conId);
    const isNew = !stream;
    if (!stream) {
      stream = {
        conId,
        listeners: new Set(),
        book: new DepthBook(),
        snapshot: this.withoutRows("connecting"),
        priceDivisor: 1,
        request: null,
        generation: 0,
      };
      this.streams.set(conId, stream);
    }
    const target = stream;
    // Wrapped, so one listener asking twice holds two places.
    const receive: DepthListener = (snapshot) => listener(snapshot);
    target.listeners.add(receive);
    // In an outage the request TWS has may be dead, so a retry asks anew even beside another listener.
    if (isNew || target.snapshot.state === "error" || this.sessionLost) {
      target.snapshot = this.withoutRows("connecting");
      void this.open(target, config);
    }
    receive(target.snapshot);

    return () => {
      if (!target.listeners.delete(receive) || target.listeners.size > 0) return;
      this.stop(target);
      if (this.streams.get(conId) === target) this.streams.delete(conId);
    };
  }

  /**
   * Whether a TWS message belongs to a book, and so not to the console's own
   * status. A cancelled book's id still does: TWS can answer it late.
   */
  ownsRequest(requestId: number | undefined): boolean {
    return requestId != null && requestId >= FIRST_REQUEST_ID && requestId < this.nextRequestId;
  }

  /** Follows a new Gateway connection, and asks for every open book again each time it comes up. */
  attach(api: IBApiNext, raw: any): void {
    this.detach();
    const attached: AttachedApi = { api, raw, connected: false, detach: () => {} };
    this.attached = attached;

    const onDepth = (id: number, position: number, operation: number, side: number, price: number, size: number) => (
      this.apply(id, { position, operation, side, price, size })
    );
    const onVenueDepth = (
      id: number, position: number, venue: string, operation: number, side: number, price: number, size: number,
    ) => this.apply(id, { position, operation, side, price, size, venue });
    const onError = (error: Error, code: number, id: number) => this.handleError(id, code, error?.message ?? "");
    const onInfo = (_message: string, code: number) => {
      if (SESSION_LOST_CODES.has(code)) {
        this.sessionLost = true;
        this.suspendAll();
      } else if (SESSION_RESTORED_CODES.has(code)) {
        this.sessionLost = false;
        if (attached.connected) this.startAll();
      }
    };
    raw.on(EventName.updateMktDepth, onDepth);
    raw.on(EventName.updateMktDepthL2, onVenueDepth);
    raw.on(EventName.error, onError);
    raw.on(EventName.info, onInfo);

    const connection = api.connectionState.subscribe((state) => {
      const connected = state === ConnectionState.Connected;
      if (connected === attached.connected) return;
      attached.connected = connected;
      if (connected) this.startAll();
      else this.suspendAll();
    });

    attached.detach = () => {
      connection.unsubscribe();
      raw.off(EventName.updateMktDepth, onDepth);
      raw.off(EventName.updateMktDepthL2, onVenueDepth);
      raw.off(EventName.error, onError);
      raw.off(EventName.info, onInfo);
    };
  }

  /** The profile was disconnected. Open books say so, and come back with the next connection. */
  teardown(): void {
    for (const stream of this.streams.values()) {
      this.stop(stream);
      this.publish(stream, emptyDepth("error", { title: "Disconnected from IBKR." }));
    }
    this.sessionLost = false;
    this.detach();
  }

  private detach(): void {
    this.attached?.detach();
    this.attached = null;
    this.byRequest.clear();
  }

  private async open(stream: DepthStream, config: IbkrGatewayConfig): Promise<void> {
    const generation = stream.generation;
    try {
      await this.runtime.connect(config);
    } catch (error) {
      if (this.isOpen(stream)) this.fail(stream, "Order book unavailable.", messageOf(error));
      return;
    }
    // A connection that came up on the way has started it already.
    if (this.isOpen(stream) && stream.generation === generation) await this.start(stream);
  }

  private isOpen(stream: DepthStream): boolean {
    return stream.listeners.size > 0;
  }

  private startAll(): void {
    for (const stream of this.streams.values()) void this.start(stream);
  }

  /** The way to IBKR broke. Deltas are lost from here on, and a book with a gap in it is wrong. */
  private suspendAll(): void {
    for (const stream of this.streams.values()) {
      this.stop(stream);
      this.publish(stream, emptyDepth("connecting", RECONNECTING));
    }
  }

  /** What a book shows until its first row. In an outage that is the outage, whatever was asked for. */
  private withoutRows(state: "connecting" | "loading"): DepthSnapshot {
    return this.sessionLost ? emptyDepth("connecting", RECONNECTING) : emptyDepth(state);
  }

  private async start(stream: DepthStream): Promise<void> {
    this.stop(stream);
    const { attached } = this;
    if (!attached?.connected) return;
    const generation = stream.generation;
    this.publish(stream, this.withoutRows("loading"));
    try {
      const details = await this.runtime.getContractDetails(stream.conId);
      if (stream.generation !== generation || this.attached !== attached) return;
      const contract = depthRoute(details);
      if (!contract) {
        this.fail(stream, "Depth covers stocks and dated futures.");
        return;
      }
      stream.priceDivisor = getIbkrPriceDivisor(contract, details);
      if (contract.secType === "FUT") stream.snapshot = { ...stream.snapshot, tick: details.minTick };
      const request = { id: this.nextRequestId++, smart: contract.exchange === "SMART" };
      stream.request = request;
      this.byRequest.set(request.id, stream);
      this.awaitRows(stream);
      attached.raw.reqMktDepth(request.id, contract, DEPTH_ROWS, request.smart);
    } catch (error) {
      if (stream.generation !== generation) return;
      this.fail(stream, this.sessionLost ? "Order book unavailable." : "IBKR did not find this contract.", messageOf(error));
    }
  }

  /** Ends the TWS request, if there is one, and drops the rows and anything still on its way. */
  private stop(stream: DepthStream): void {
    stream.generation += 1;
    clearTimeout(stream.frame);
    clearTimeout(stream.quiet);
    stream.frame = undefined;
    stream.quiet = undefined;
    stream.book.clear();
    const { request } = stream;
    stream.request = null;
    if (!request) return;
    this.byRequest.delete(request.id);
    if (!this.attached?.connected) return;
    try {
      this.attached.raw.cancelMktDepth(request.id, request.smart);
    } catch {
      // The socket closed first, which ends the request too.
    }
  }

  private apply(requestId: number, delta: DepthDelta): void {
    const stream = this.byRequest.get(requestId);
    if (!stream?.book.apply(delta)) return;
    this.sessionLost = false;
    clearTimeout(stream.quiet);
    stream.frame ??= setTimeout(() => {
      const { title: _waiting, detail: _reason, ...snapshot } = stream.snapshot;
      this.publish(stream, { ...snapshot, state: "live", ...stream.book.levels(stream.priceDivisor) });
    }, FRAME_MS);
  }

  private awaitRows(stream: DepthStream): void {
    clearTimeout(stream.quiet);
    stream.quiet = setTimeout(() => this.publish(stream, {
      ...stream.snapshot,
      state: "loading",
      title: "No depth from IBKR yet.",
      detail: this.sessionLost ? "TWS may still be offline, or the market closed. Press r to ask again." : "The market may be closed.",
    }), QUIET_MS);
  }

  private publish(stream: DepthStream, snapshot: DepthSnapshot): void {
    clearTimeout(stream.frame);
    stream.frame = undefined;
    stream.snapshot = snapshot;
    for (const listener of [...stream.listeners]) listener(snapshot);
  }

  private fail(stream: DepthStream, title: string, detail?: string): void {
    this.stop(stream);
    this.publish(stream, emptyDepth("error", { title, detail: detail === title ? undefined : detail }));
  }

  private handleError(requestId: number, code: number, message: string): void {
    const stream = this.byRequest.get(requestId);
    if (!stream) return;
    if (code === DEPTH_RESET) {
      stream.book.clear();
      this.publish(stream, { ...emptyDepth("loading"), tick: stream.snapshot.tick, missingVenues: stream.snapshot.missingVenues });
      this.awaitRows(stream);
      return;
    }
    if (code === DEPTH_VENUES) {
      stream.snapshot = { ...stream.snapshot, missingVenues: parseMissingVenues(message) };
      // Rows on their way out carry it with them.
      if (!stream.frame) this.publish(stream, stream.snapshot);
      return;
    }
    // The rest of the 2100s are notices about data farms.
    if (code >= 2100 && code < 3000) return;

    depthLog.warn("Market depth request ended", { instanceId: this.instanceId, code, message });
    if (code === DEPTH_HALTED) this.fail(stream, "IBKR halted this book.", message);
    else if (code === DEPTH_LIMIT) this.fail(stream, "Too many order books open at once.", message);
    else if (code === DEPTH_UNSUPPORTED) this.fail(stream, "IBKR has no depth for this contract.", message);
    else if (PERMISSION_CODES.has(code) || isMarketDataPermissionError(code, message)) {
      this.fail(stream, "This account has no depth permission here.", message);
    } else this.fail(stream, "Order book unavailable.", message);
  }
}

/** An algo destination IBKR lists beside a future's exchange. It has no book of its own. */
const ALGO_DESTINATION = "QBALGO";

/** Where IBKR keeps the contract's book: SMART gathers a stock's venues, a future has its own exchange. */
function depthRoute({ contract, validExchanges }: ContractDetails): Contract | null {
  const secType = normalizeIbkrSecType(contract.secType);
  const venues = validExchanges?.split(",").map((venue) => venue.trim()).filter(Boolean) ?? [];
  if (secType === "STK") {
    const exchange = venues.includes("SMART") ? "SMART" : contract.exchange;
    return normalizeIbkrContract(toRoutableContract({ ...contract, exchange }, validExchanges));
  }
  if (secType !== "FUT" || !contract.lastTradeDateOrContractMonth) return null;
  const exchange = contract.exchange === ALGO_DESTINATION
    ? venues.find((venue) => venue !== ALGO_DESTINATION && venue !== "SMART")
    : contract.exchange;
  return normalizeIbkrContract(toRoutableContract({ ...contract, exchange }, validExchanges));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}

/** `Exchanges - Depth: IEX; Top: BYX; Need additional market data permissions - Depth: BATS; ARCA; Top: …` */
function parseMissingVenues(message: string): string | undefined {
  const missing = /need additional market data permissions\s*-\s*depth:\s*(.*?)(?:top:|$)/is.exec(message)?.[1];
  return missing?.split(/[;,]/).map((venue) => venue.trim()).filter(Boolean).join(", ") || undefined;
}
