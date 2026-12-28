import { createServer, type Server, type Socket } from "net";

/** The API version it speaks; later ones add fields to the messages below. */
const SERVER_VERSION = 176;

/** TWS message numbers, as the API's own tables name them. */
export const REQUEST = {
  placeOrder: "3",
  cancelOrder: "4",
  openOrders: "5",
  executions: "7",
  orderIds: "8",
  contractData: "9",
  depth: "10",
  cancelDepth: "11",
  allOpenOrders: "16",
  managedAccounts: "17",
  marketDataType: "59",
  accountSummary: "62",
  startApi: "71",
  matchingSymbols: "81",
} as const;

export interface FakeContract {
  conId: number;
  symbol: string;
  localSymbol: string;
  secType: "STK" | "FUT";
  exchange: string;
  primaryExchange?: string;
  validExchanges: string;
  currency: string;
  expiry?: string;
  multiplier?: number;
  tradingClass: string;
  minTick: number;
  longName: string;
}

export interface FakeDepthRequest {
  id: number;
  conId: number;
  secType: string;
  expiry: string;
  exchange: string;
  rows: number;
  smart: boolean;
}

export const INSERT = 0;
export const UPDATE = 1;
export const DELETE = 2;
export const ASK = 0;
export const BID = 1;

/**
 * A TWS on a loopback socket that answers the connection handshake, contract
 * searches and account reads, and leaves every depth message to the caller.
 * Prices in it are made up. It never reaches IBKR.
 */
export class FakeTws {
  /** Every message the client sent, as its fields. */
  readonly messages: string[][] = [];
  /** What TWS offers for the next order. It counts up from 1 on a new account. */
  nextOrderId = 1;
  /** The books TWS is sending, by request id: until a cancel, or the end of the connection that asked. */
  readonly openDepth = new Map<number, Socket>();
  private readonly sockets = new Set<Socket>();

  private constructor(private readonly server: Server, private readonly contracts: readonly FakeContract[]) {}

  static async start(contracts: readonly FakeContract[], port = 0): Promise<FakeTws> {
    const server = createServer();
    const tws = new FakeTws(server, contracts);
    server.on("connection", (socket) => tws.accept(socket));
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    return tws;
  }

  get port(): number {
    return (this.server.address() as { port: number }).port;
  }

  sent(type: string): string[][] {
    return this.messages.filter((message) => message[0] === type);
  }

  depthRequests(): FakeDepthRequest[] {
    return this.sent(REQUEST.depth).map((message) => ({
      id: Number(message[2]),
      conId: Number(message[3]),
      secType: message[5]!,
      expiry: message[6]!,
      exchange: message[10]!,
      rows: Number(message[15]),
      smart: message[16] === "1",
    }));
  }

  cancelledDepth(): number[] {
    return this.sent(REQUEST.cancelDepth).map((message) => Number(message[2]));
  }

  /** `updateMktDepth`: one venue's book, without its name. */
  depth(id: number, position: number, operation: number, side: number, price = 0, size = 0): void {
    this.send(12, 1, id, position, operation, side, price, size);
  }

  /** `updateMktDepthL2`: a row with the venue or market maker behind it. */
  venueDepth(id: number, position: number, venue: string, operation: number, side: number, price = 0, size = 0): void {
    this.send(13, 1, id, position, venue, operation, side, price, size, 1);
  }

  /** `orderStatus`: TWS has the order. */
  acknowledge(orderId: number): void {
    this.send(3, orderId, "Submitted", 0, 1, 0, 0, 0, 0, 0, "", 0);
  }

  /** An error for one request or one order, which share this field, or a notice about the session with id -1. */
  error(id: number, code: number, message: string): void {
    this.send(4, 2, id, code, message, "");
  }

  dropConnections(): void {
    for (const socket of this.sockets) socket.destroy();
  }

  async close(): Promise<void> {
    this.dropConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private send(...fields: unknown[]): void {
    for (const socket of this.sockets) write(socket, fields);
  }

  private accept(socket: Socket): void {
    let buffer: Buffer = Buffer.alloc(0);
    let greeted = false;
    socket.on("error", () => {});
    socket.on("close", () => {
      this.sockets.delete(socket);
      for (const [id, asker] of this.openDepth) if (asker === socket) this.openDepth.delete(id);
    });
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!greeted) {
        if (buffer.length < 8) return;
        const size = 8 + buffer.readInt32BE(4);
        if (buffer.length < size) return;
        buffer = buffer.subarray(size);
        greeted = true;
        this.sockets.add(socket);
        write(socket, [SERVER_VERSION, "20270104 09:30:00 EST"]);
      }
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readInt32BE(0)) {
        const end = 4 + buffer.readInt32BE(0);
        const fields = buffer.subarray(4, end).toString("utf8").split("\0").slice(0, -1);
        buffer = buffer.subarray(end);
        this.messages.push(fields);
        this.answer(socket, fields);
      }
    });
  }

  private answer(socket: Socket, fields: string[]): void {
    const reply = (...message: unknown[]) => write(socket, message);
    switch (fields[0]) {
      case REQUEST.startApi:
        reply(9, 1, this.nextOrderId);
        reply(15, 1, "DU000000");
        break;
      case REQUEST.orderIds:
        reply(9, 1, this.nextOrderId);
        break;
      case REQUEST.placeOrder:
        this.nextOrderId = Math.max(this.nextOrderId, Number(fields[1]) + 1);
        break;
      case REQUEST.depth:
        this.openDepth.set(Number(fields[2]), socket);
        break;
      case REQUEST.cancelDepth:
        this.openDepth.delete(Number(fields[2]));
        break;
      case REQUEST.managedAccounts:
        reply(15, 1, "DU000000");
        break;
      case REQUEST.openOrders:
      case REQUEST.allOpenOrders:
        reply(53, 1);
        break;
      case REQUEST.executions:
        reply(55, 1, fields[2]);
        break;
      case REQUEST.accountSummary:
        reply(63, 1, fields[2], "DU000000", "NetLiquidation", "100000", "USD");
        reply(64, 1, fields[2]);
        break;
      case REQUEST.contractData: {
        const [, , id, conId, symbol, secType, , , , , , , currency, localSymbol, tradingClass] = fields;
        for (const contract of this.contracts) {
          const matches = [
            [conId === "0" ? "" : conId, String(contract.conId)],
            [symbol, contract.symbol],
            [secType, contract.secType],
            [currency, contract.currency],
            [localSymbol, contract.localSymbol],
            [tradingClass, contract.tradingClass],
          ].every(([wanted, actual]) => !wanted || wanted.toUpperCase() === actual);
          if (matches) reply(...contractData(id!, contract));
        }
        reply(52, 1, id);
        break;
      }
      case REQUEST.matchingSymbols: {
        const pattern = fields[2]!.toUpperCase();
        const stocks = this.contracts.filter((contract) => contract.secType === "STK" && contract.symbol.startsWith(pattern));
        reply(79, fields[1], stocks.length, ...stocks.flatMap((contract) => [
          contract.conId, contract.symbol, "STK", contract.primaryExchange, contract.currency, 0, contract.longName, "",
        ]));
        break;
      }
    }
  }
}

function contractData(id: string, contract: FakeContract): unknown[] {
  return [
    10, id, contract.symbol, contract.secType, contract.expiry ?? "", 0, "", contract.exchange, contract.currency,
    contract.localSymbol, contract.tradingClass, contract.tradingClass, contract.conId, contract.minTick,
    contract.multiplier ?? "", "LMT,MKT", contract.validExchanges, 1, 0, contract.longName, contract.primaryExchange ?? "",
    contract.expiry?.slice(0, 6) ?? "", "", "", "", "US/Eastern", "", "", "", 0, 0, 1, "", "", "", contract.expiry ?? "",
    contract.secType === "STK" ? "COMMON" : "", 1, 1, 1,
  ];
}

function write(socket: Socket, fields: unknown[]): void {
  const body = Buffer.from(`${fields.join("\0")}\0`, "utf8");
  const size = Buffer.alloc(4);
  size.writeInt32BE(body.length);
  socket.write(Buffer.concat([size, body]));
}

export const AAPL: FakeContract = {
  conId: 265598,
  symbol: "AAPL",
  localSymbol: "AAPL",
  secType: "STK",
  exchange: "SMART",
  primaryExchange: "NASDAQ",
  validExchanges: "SMART,AMEX,NYSE,ARCA,BATS,ISLAND,IEX",
  currency: "USD",
  tradingClass: "NMS",
  minTick: 0.01,
  longName: "APPLE INC",
};

function esFuture(conId: number, localSymbol: string, expiry: string): FakeContract {
  return {
    conId,
    symbol: "ES",
    localSymbol,
    secType: "FUT",
    exchange: "CME",
    validExchanges: "CME,QBALGO",
    currency: "USD",
    expiry,
    multiplier: 50,
    tradingClass: "ES",
    minTick: 0.25,
    longName: "E-mini S&P 500",
  };
}

export const ES_MAR = esFuture(700000301, "ESH7", "20270319");
export const ES_JUN = esFuture(700000302, "ESM7", "20270618");
