import { afterEach, beforeEach, expect, test } from "bun:test";
import { CapabilityRegistry, setCapabilityStreamClient, type CapabilityStreamSubscription } from "gloomberb/capabilities";
import { createDefaultConfig } from "gloomberb/types/config";
import type { InstrumentSearchResult } from "gloomberb/types/instrument";
import type { BrokerOrderRequest } from "gloomberb/types/trading";
import { DEPTH_CAPABILITY, DEPTH_OPERATION, depthContractsFromSearch, describeDepthContract, type DepthSnapshot } from "./depth";
import { createDepthCapability } from "./depth-capability";
import { ibkrGatewayManager, setNativeIbkrGatewayModuleLoader } from "./service";
import {
  AAPL, ASK, BID, DELETE, ES_JUN, ES_MAR, FakeTws, INSERT, REQUEST, UPDATE, type FakeDepthRequest,
} from "./test-support/fake-tws";

/**
 * The desktop's Bun half, from the capability the view calls down to the TWS
 * socket: only TWS itself is made up.
 */
const INSTANCE_ID = "ibkr-depth-test";
const GATEWAY = { host: "127.0.0.1", port: 0, clientId: 71, marketDataType: "auto" as const };

let tws: FakeTws;
let registry: CapabilityRegistry;

async function until<T>(read: () => T | null | undefined | false, what: string, timeoutMs = 4_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

async function watch(conId: number) {
  const seen: DepthSnapshot[] = [];
  const id = await registry.subscribe<DepthSnapshot>(
    DEPTH_CAPABILITY, DEPTH_OPERATION, { instanceId: INSTANCE_ID, conId }, (snapshot) => seen.push(snapshot), { renderer: true },
  );
  return {
    seen,
    last: () => seen.at(-1),
    stop: () => registry.unsubscribe(id),
    reaches: (check: (snapshot: DepthSnapshot) => boolean, what: string, timeoutMs?: number) => (
      until(() => { const last = seen.at(-1); return last && check(last) ? last : null; }, what, timeoutMs)
    ),
  };
}

const nextRequest = (count: number, timeoutMs?: number): Promise<FakeDepthRequest> => (
  until(() => tws.depthRequests()[count - 1], `depth request ${count}`, timeoutMs)
);
const rows = (levels: DepthSnapshot["bids"]) => levels.map(({ price, size, total }) => [price, size, total]);

beforeEach(async () => {
  tws = await FakeTws.start([AAPL, ES_MAR, ES_JUN]);
  setNativeIbkrGatewayModuleLoader(() => import("./service/native"));
  registry = new CapabilityRegistry();
  registry.register("ibkr-gateway", createDepthCapability(() => ({
    ...createDefaultConfig("/tmp/gloom-ibkr-gateway-depth"),
    brokerInstances: [{
      id: INSTANCE_ID,
      brokerType: "ibkr",
      label: "Simulated",
      connectionMode: "gateway",
      config: { connectionMode: "gateway", gateway: { ...GATEWAY, port: tws.port } },
      enabled: true,
    }],
  })));
});

afterEach(async () => {
  setCapabilityStreamClient(null);
  registry.destroy();
  await ibkrGatewayManager.removeInstance(INSTANCE_ID);
  await tws.close();
});

test("keeps a stock's SMART book through venue deltas and a reset, and drops it when the contract changes", async () => {
  const stock = await watch(AAPL.conId);
  const first = await nextRequest(1);
  expect(first).toMatchObject({ conId: AAPL.conId, secType: "STK", exchange: "SMART", smart: true, rows: 20 });

  tws.venueDepth(first.id, 0, "ARCA", INSERT, BID, 229.9, 100);
  tws.venueDepth(first.id, 1, "BATS", INSERT, BID, 229.88, 300);
  tws.venueDepth(first.id, 0, "ISLAND", INSERT, BID, 229.91, 50);
  tws.venueDepth(first.id, 0, "IEX", INSERT, ASK, 229.93, 200);
  tws.venueDepth(first.id, 1, "ARCA", INSERT, ASK, 229.94, 400);
  tws.venueDepth(first.id, 2, "NYSE", INSERT, ASK, 229.96, 500);
  // The delete pulls NYSE up to the second row, which the update then reaches.
  tws.venueDepth(first.id, 1, "", DELETE, ASK);
  tws.venueDepth(first.id, 1, "NYSE", UPDATE, ASK, 229.96, 700);
  tws.error(first.id, 2152, "Exchanges - Depth: IEX; Top: BYX; Need additional market data permissions - Depth: BATS; ARCA; Top: EDGEA; ");
  const book = await stock.reaches((snapshot) => snapshot.missingVenues != null && snapshot.asks.length === 2, "the first book");
  expect(rows(book.bids)).toEqual([[229.91, 50, 50], [229.9, 100, 150], [229.88, 300, 450]]);
  expect(rows(book.asks)).toEqual([[229.93, 200, 200], [229.96, 700, 900]]);
  expect(book.bids.map((level) => level.venue)).toEqual(["ISLAND", "ARCA", "BATS"]);
  expect(book.missingVenues).toBe("BATS, ARCA");

  tws.error(first.id, 317, "Market depth data has been RESET. Please empty deep book contents before applying any new entries.");
  await stock.reaches((snapshot) => snapshot.state === "loading" && snapshot.bids.length === 0, "the emptied book");
  tws.venueDepth(first.id, 0, "IEX", INSERT, BID, 228, 10);
  const rebuilt = await stock.reaches((snapshot) => snapshot.state === "live", "the rebuilt book");
  expect(rows(rebuilt.bids)).toEqual([[228, 10, 10]]);
  expect(rebuilt.asks).toEqual([]);

  // Rows of the old book are on their way when the tab moves to a future.
  stock.stop();
  const settled = stock.seen.length;
  const future = await watch(ES_MAR.conId);
  const second = await nextRequest(2);
  expect(tws.cancelledDepth()).toEqual([first.id]);
  expect(second).toMatchObject({ conId: ES_MAR.conId, secType: "FUT", expiry: "20270319", exchange: "CME", smart: false });
  tws.venueDepth(first.id, 0, "IEX", INSERT, BID, 1, 1);
  tws.depth(second.id, 0, INSERT, BID, 6012.25, 41);
  tws.depth(second.id, 0, INSERT, ASK, 6012.5, 38);
  const futures = await future.reaches((snapshot) => snapshot.asks.length === 1 && snapshot.bids.length === 1, "the future's book");
  expect(futures).toMatchObject({ state: "live", tick: 0.25, bids: [{ price: 6012.25, size: 41, total: 41 }] });
  expect(futures.bids[0]).not.toHaveProperty("venue");
  expect(stock.seen).toHaveLength(settled);

  // Reading a book trades nothing and leaves quotes on the profile's own market data type.
  expect(tws.sent(REQUEST.placeOrder)).toEqual([]);
  expect(tws.sent(REQUEST.cancelOrder)).toEqual([]);
  expect(tws.sent(REQUEST.marketDataType).map((message) => message[2])).toEqual(["1"]);
});

test("a missing depth permission stays on the book, and asking again can succeed", async () => {
  const refused = await watch(ES_MAR.conId);
  const first = await nextRequest(1);
  await until(() => ibkrGatewayManager.getSnapshot(INSTANCE_ID).accounts.length > 0, "the connected profile");
  const status = ibkrGatewayManager.getSnapshot(INSTANCE_ID);
  tws.error(first.id, 354, "Requested market data is not subscribed.");
  const failed = await refused.reaches((snapshot) => snapshot.state === "error", "the refusal");
  expect(failed).toMatchObject({ title: "This account has no depth permission here.", detail: "Requested market data is not subscribed.", bids: [], asks: [] });
  // TWS may still answer the dead request; the quote status must not hear of either.
  tws.error(first.id, 310, "Can't find the subscribed market depth with tickerId");
  tws.depth(first.id, 0, INSERT, BID, 6000, 1);
  await Bun.sleep(150);
  expect(refused.last()).toEqual(failed);
  expect(ibkrGatewayManager.getSnapshot(INSTANCE_ID).lastError).toBe(status.lastError);
  expect(ibkrGatewayManager.getSnapshot(INSTANCE_ID).status.message).toBe(status.status.message);

  const retried = await watch(ES_MAR.conId);
  const second = await nextRequest(2);
  tws.depth(second.id, 0, INSERT, BID, 6012.25, 41);
  await retried.reaches((snapshot) => snapshot.state === "live", "the retried book");
});

/**
 * TWS puts an order's id where a request's id goes in an error. A new account's
 * order ids start at 1, as `IBApiNext`'s request ids do, so the first twenty
 * cover any id a book would take from either.
 */
const LOW_ORDER_IDS = Array.from({ length: 20 }, (_, index) => index + 1);

test("an order error reaches the profile's status and leaves the book alone, while it is open and after", async () => {
  const book = await watch(AAPL.conId);
  const request = await nextRequest(1);
  await until(() => ibkrGatewayManager.getSnapshot(INSTANCE_ID).accounts.length > 0, "the connected profile");
  const heard = new Set<string | undefined>();
  const unsubscribe = ibkrGatewayManager.subscribe(INSTANCE_ID, () => {
    const { lastError, status } = ibkrGatewayManager.getSnapshot(INSTANCE_ID);
    if (status.message === lastError) heard.add(lastError);
  });
  const unheard = (text: (id: number) => string) => LOW_ORDER_IDS.filter((id) => !heard.has(text(id)));
  tws.venueDepth(request.id, 0, "ARCA", INSERT, BID, 229.9, 100);
  await book.reaches((snapshot) => snapshot.state === "live", "the book");

  const rejected = (id: number) => `Order ${id} rejected - reason: insufficient funds`;
  for (const id of LOW_ORDER_IDS) tws.error(id, 201, rejected(id));
  tws.venueDepth(request.id, 0, "ARCA", UPDATE, BID, 229.9, 700);
  await Bun.sleep(300);
  expect(unheard(rejected)).toEqual([]);
  expect(book.last()).toMatchObject({ state: "live", bids: [{ price: 229.9, size: 700 }] });

  book.stop();
  await until(() => tws.cancelledDepth().includes(request.id), "the cancelled book");
  const cancelled = (id: number) => `Order ${id} canceled - reason:`;
  for (const id of LOW_ORDER_IDS) tws.error(id, 202, cancelled(id));
  await Bun.sleep(300);
  expect(unheard(cancelled)).toEqual([]);

  // The cancelled book's own late error is still not the profile's.
  tws.error(request.id, 310, "Can't find the subscribed market depth with tickerId");
  await Bun.sleep(100);
  expect(ibkrGatewayManager.getSnapshot(INSTANCE_ID).lastError).toBe(cancelled(LOW_ORDER_IDS.at(-1)!));
  unsubscribe();
});

test("a refused book does not fail an order that is waiting for TWS", async () => {
  const book = await watch(AAPL.conId);
  const request = await nextRequest(1);
  await until(() => ibkrGatewayManager.getSnapshot(INSTANCE_ID).accounts.length > 0, "the connected profile");

  const service = ibkrGatewayManager.getService(INSTANCE_ID);
  const outcomes = new Map<number, string>();
  for (const id of LOW_ORDER_IDS) {
    void service.placeOrder({ ...GATEWAY, port: tws.port }, {
      accountId: "DU000000", action: "BUY", orderType: "LMT", quantity: 1, limitPrice: 1, tif: "DAY",
      contract: { brokerId: "ibkr", conId: AAPL.conId, symbol: "AAPL", secType: "STK", exchange: "SMART", currency: "USD" },
    } as BrokerOrderRequest).then((order) => outcomes.set(id, `placed ${order.orderId}`), (error) => outcomes.set(id, error.message));
    await until(() => tws.sent(REQUEST.placeOrder).length === id, `order ${id}`);
  }
  expect(tws.sent(REQUEST.placeOrder).map((message) => Number(message[1]))).toEqual(LOW_ORDER_IDS);

  tws.error(request.id, 354, "Requested market data is not subscribed.");
  await book.reaches((snapshot) => snapshot.state === "error", "the refusal");
  expect([...outcomes]).toEqual([]);

  // Each order still hears its own answer.
  tws.error(1, 201, "Order rejected - reason: insufficient funds");
  await until(() => outcomes.size === 1, "the rejected order");
  for (const id of LOW_ORDER_IDS.slice(1)) tws.acknowledge(id);
  await until(() => outcomes.size === LOW_ORDER_IDS.length, "the placed orders");
  expect(outcomes.get(1)).toBe("Order rejected - reason: insufficient funds");
  expect(LOW_ORDER_IDS.slice(1).filter((id) => outcomes.get(id) !== `placed ${id}`)).toEqual([]);
}, 15_000);

test("empties the book when the connection drops and asks again when it returns", async () => {
  const book = await watch(ES_JUN.conId);
  const first = await nextRequest(1);
  tws.depth(first.id, 0, INSERT, BID, 6070, 5);
  await book.reaches((snapshot) => snapshot.state === "live", "the book");

  tws.dropConnections();
  const dropped = await book.reaches((snapshot) => snapshot.state === "connecting", "the drop");
  expect(dropped).toMatchObject({ bids: [], asks: [] });
  const second = await nextRequest(2, 8_000);
  expect(second.id).not.toBe(first.id);
  tws.depth(first.id, 0, INSERT, BID, 1, 1);
  tws.depth(second.id, 0, INSERT, BID, 6071, 6);
  const back = await book.reaches((snapshot) => snapshot.state === "live", "the book after the drop");
  expect(rows(back.bids)).toEqual([[6071, 6, 6]]);

  // TWS kept its socket but lost its own session, and the subscriptions with it.
  tws.error(-1, 1101, "Connectivity between IBKR and Trader Workstation has been restored - data lost.");
  const third = await nextRequest(3);
  tws.depth(third.id, 0, INSERT, BID, 6072, 7);
  await book.reaches((snapshot) => snapshot.bids[0]?.price === 6072, "the book after the lost session");
}, 15_000);

const RECONNECTING: DepthSnapshot = { state: "connecting", title: "Reconnecting to IBKR", bids: [], asks: [] };

test.each([1100, 2110])("TWS losing IBKR (%i) ends the book until TWS has it back", async (code) => {
  const book = await watch(AAPL.conId);
  const first = await nextRequest(1);
  tws.venueDepth(first.id, 0, "ARCA", INSERT, BID, 229.9, 100);
  await book.reaches((snapshot) => snapshot.state === "live", "the book");

  tws.error(-1, code, "Connectivity between IBKR and Trader Workstation has been lost.");
  expect(await book.reaches((snapshot) => snapshot.state !== "live", "the lost session")).toEqual(RECONNECTING);
  await until(() => tws.openDepth.size === 0, "the end of the request");

  // `IBApiNext` drops its socket as well and is back in two seconds, with TWS still cut off.
  const second = await nextRequest(2, 8_000);
  const opened = await watch(ES_MAR.conId);
  await nextRequest(3);
  tws.venueDepth(first.id, 0, "ARCA", INSERT, BID, 1, 1);
  await Bun.sleep(150);
  expect(book.last()).toEqual(RECONNECTING);
  expect(opened.last()).toMatchObject(RECONNECTING);

  tws.error(-1, 1102, "Connectivity between IBKR and Trader Workstation has been restored - data maintained.");
  await nextRequest(5);
  const again = tws.depthRequests().slice(3);
  expect(again.map((request) => request.conId).sort()).toEqual([AAPL.conId, ES_MAR.conId]);
  expect([...tws.openDepth.keys()].sort()).toEqual(again.map((request) => request.id).sort());
  tws.venueDepth(second.id, 0, "ARCA", INSERT, BID, 1, 1);
  tws.venueDepth(again.find((request) => request.conId === AAPL.conId)!.id, 0, "ARCA", INSERT, BID, 228, 10);
  tws.depth(again.find((request) => request.conId === ES_MAR.conId)!.id, 0, INSERT, BID, 6012.25, 41);
  expect(rows((await book.reaches((snapshot) => snapshot.state === "live", "the book after the outage")).bids)).toEqual([[228, 10, 10]]);
  await opened.reaches((snapshot) => snapshot.state === "live", "the book opened in the outage");
}, 15_000);

test("a book comes back without a restore notice when it is asked for again, or gets rows", async () => {
  const book = await watch(AAPL.conId);
  const beside = await watch(AAPL.conId);
  await nextRequest(1);
  tws.error(-1, 2110, "Connectivity between Trader Workstation and server is broken. It will be restored automatically.");
  const silent = await nextRequest(2, 8_000);

  // What `r` does in one of two consoles on this contract.
  book.stop();
  const retried = await watch(AAPL.conId);
  const third = await nextRequest(3);
  expect(tws.cancelledDepth()).toEqual([silent.id]);
  await Bun.sleep(150);
  expect(retried.last()).toEqual(RECONNECTING);

  tws.venueDepth(third.id, 0, "ARCA", INSERT, BID, 229.9, 100);
  await retried.reaches((snapshot) => snapshot.state === "live", "the retried book");
  await beside.reaches((snapshot) => snapshot.state === "live", "the book beside it");
  // Rows say IBKR is back, so the next book is an ordinary one.
  const next = await watch(ES_MAR.conId);
  await nextRequest(4);
  expect(next.last()).toMatchObject({ state: "loading" });
  expect(next.last()).not.toHaveProperty("title");
}, 15_000);

test("the desktop view asks the Bun process for the book and shows its refusal", () => {
  const requests: CapabilityStreamSubscription[] = [];
  let stopped = 0;
  setCapabilityStreamClient({
    invoke: async () => { throw new Error("unused"); },
    subscribe: (request) => { requests.push(request); return () => { stopped += 1; }; },
  });
  const seen: DepthSnapshot[] = [];
  const stop = ibkrGatewayManager.getService(INSTANCE_ID).subscribeDepth(GATEWAY, ES_MAR.conId, (snapshot) => seen.push(snapshot));
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ capabilityId: DEPTH_CAPABILITY, operationId: DEPTH_OPERATION, payload: { instanceId: INSTANCE_ID, conId: ES_MAR.conId } });

  requests[0]!.onError!(new Error("Turn on IBKR Gateway to use IBKR Market Depth."));
  expect(seen).toEqual([{ state: "error", bids: [], asks: [], title: "Order book unavailable.", detail: "Turn on IBKR Gateway to use IBKR Market Depth." }]);
  stop();
  expect(stopped).toBe(1);
  requests[0]!.onEvent({ state: "live", bids: [], asks: [] });
  expect(seen).toHaveLength(1);
});

test("offers stocks and dated futures only", async () => {
  await expect(watch(-1)).rejects.toThrow("Choose a stock or a dated future.");
  const result = (secType: string, brokerContract: object): InstrumentSearchResult => ({
    providerId: "ibkr", symbol: "ES", name: "E-mini S&P 500 (Mar 2027)", exchange: "CME", type: secType, currency: "USD",
    brokerContract: { brokerId: "ibkr", symbol: "ES", secType, currency: "USD", ...brokerContract },
  });
  const offered = depthContractsFromSearch([
    result("STK", { conId: 1 }),
    result("FUT", { conId: 2, localSymbol: "ESH7", lastTradeDateOrContractMonth: "20270319" }),
    result("FUT", { conId: 3 }),
    result("FUT", { lastTradeDateOrContractMonth: "20270319" }),
    result("CONTFUT", { conId: 4, lastTradeDateOrContractMonth: "20270319" }),
    result("OPT", { conId: 5, lastTradeDateOrContractMonth: "20270319" }),
    result("IND", { conId: 6 }),
  ]);
  expect(offered.map((contract) => contract.conId)).toEqual([1, 2]);
  expect(describeDepthContract(offered[1]!)).toBe("E-mini S&P 500 · exp 19 Mar 2027 · CME · USD");
});
