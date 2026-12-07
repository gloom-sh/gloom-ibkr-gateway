import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  BarSizeSetting,
  ConnectionState,
  EventName,
  IBApiTickType,
  OptionType,
  SecType,
  WhatToShow,
  type Contract,
  type ContractDetails,
} from "@stoqey/ib";
import { Subject, of } from "rxjs";
import {
  setBrokerRemoteClient,
  type BrokerRemoteClient,
} from "gloomberb/broker";
import type { BrokerConnectionStatus } from "gloomberb/types/broker";
import type { BrokerContractRef } from "gloomberb/types/instrument";
import {
  brokerRefToContract,
  buildInstrumentSearchKey,
  contractToBrokerRef,
  normalizeIbkrContractDetails,
  normalizeIbkrExpiry,
  parseIbkrExpiry,
  toRoutableContract,
} from "../contracts";
import { searchIbkrInstruments } from "../instrument-lookup";
import {
  ibkrGatewayManager,
  setNativeIbkrGatewayModuleLoader,
} from "./index";
import {
  applyTickByTickAllLastToQuote,
  applyTickByTickBidAskToQuote,
  diagnoseLocalIbkrPortIssue,
  IbkrGatewayServiceManager,
  IbkrGatewayService,
  parseIbkrHistoricalBarTime,
  resolveGatewayConnection,
  summarizeBrokerAccount,
  type TickByTickAllLast,
} from "./native";

function makeTags(input: Record<string, Record<string, string>>) {
  return new Map(
    Object.entries(input).map(([tag, values]) => [
      tag,
      new Map(Object.entries(values).map(([currency, value]) => [currency, { value }])),
    ]),
  );
}

describe("summarizeBrokerAccount", () => {
  test("maps gateway account summary fields and ledger balances", () => {
    const tags = makeTags({
      NetLiquidation: { USD: "764713.62" },
      GrossPositionValue: { USD: "1815667.34" },
      TotalCashValue: { USD: "-1050953.72" },
      SettledCash: { USD: "-917604.44" },
      AvailableFunds: { USD: "112345.67" },
      BuyingPower: { USD: "224691.34" },
      ExcessLiquidity: { USD: "98321.12" },
      InitMarginReq: { USD: "45678.9" },
      MaintMarginReq: { USD: "34567.8" },
      "$LEDGER:ALL": { USD: "-303029.14", EUR: "-351957.02" },
    });

    expect(summarizeBrokerAccount("DU12345", tags, 1_717_000_000_000)).toEqual({
      accountId: "DU12345",
      name: "DU12345",
      currency: "USD",
      source: "gateway",
      updatedAt: 1_717_000_000_000,
      netLiquidation: 764713.62,
      grossPositionValue: 1815667.34,
      totalCashValue: -1050953.72,
      settledCash: -917604.44,
      availableFunds: 112345.67,
      buyingPower: 224691.34,
      excessLiquidity: 98321.12,
      initMarginReq: 45678.9,
      maintMarginReq: 34567.8,
      dailyPnl: undefined,
      unrealizedPnl: undefined,
      realizedPnl: undefined,
      cashBalances: [
        { currency: "USD", quantity: -303029.14, baseValue: -303029.14, baseCurrency: "USD" },
        { currency: "EUR", quantity: -351957.02, baseValue: undefined, baseCurrency: "USD" },
      ],
    });
  });

  test("falls back to the aggregate cash summary for single-account gateways", () => {
    const accountTags = makeTags({
      NetLiquidation: { USD: "129360.15" },
      GrossPositionValue: { USD: "1066.36" },
      TotalCashValue: { USD: "128293.79" },
      AvailableFunds: { USD: "129031.52" },
      BuyingPower: { USD: "860210.13" },
      ExcessLiquidity: { USD: "129061.51" },
      InitMarginReq: { USD: "328.63" },
      MaintMarginReq: { USD: "298.64" },
    });
    const aggregateTags = makeTags({
      CashBalance: {
        HKD: "1012836.31",
        USD: "-1020.86",
        BASE: "128293.7944",
      },
      ExchangeRate: {
        HKD: "0.1276758",
        USD: "1.00",
        BASE: "1.00",
      },
    });

    expect(summarizeBrokerAccount("DU12345", accountTags, 1_717_000_000_000, aggregateTags, true)).toEqual({
      accountId: "DU12345",
      name: "DU12345",
      currency: "USD",
      source: "gateway",
      updatedAt: 1_717_000_000_000,
      netLiquidation: 129360.15,
      grossPositionValue: 1066.36,
      totalCashValue: 128293.79,
      settledCash: undefined,
      availableFunds: 129031.52,
      buyingPower: 860210.13,
      excessLiquidity: 129061.51,
      initMarginReq: 328.63,
      maintMarginReq: 298.64,
      dailyPnl: undefined,
      unrealizedPnl: undefined,
      realizedPnl: undefined,
      cashBalances: [
        { currency: "HKD", quantity: 1012836.31, baseValue: 129314.68614829802, baseCurrency: "USD" },
        { currency: "USD", quantity: -1020.86, baseValue: -1020.86, baseCurrency: "USD" },
      ],
    });
  });

  test("falls back to aggregate summary metrics when a single-account gateway only returns the All row", () => {
    const aggregateTags = makeTags({
      NetLiquidation: { USD: "129360.15" },
      GrossPositionValue: { USD: "1066.36" },
      TotalCashValue: { USD: "128293.79" },
      AvailableFunds: { USD: "129031.52" },
      BuyingPower: { USD: "860210.13" },
      ExcessLiquidity: { USD: "129061.51" },
      InitMarginReq: { USD: "328.63" },
      MaintMarginReq: { USD: "298.64" },
      CashBalance: {
        HKD: "1012836.31",
        USD: "-1020.86",
        BASE: "128293.7944",
      },
      ExchangeRate: {
        HKD: "0.1276758",
        USD: "1.00",
        BASE: "1.00",
      },
    });

    expect(summarizeBrokerAccount("DU12345", undefined, 1_717_000_000_000, aggregateTags, true)).toEqual({
      accountId: "DU12345",
      name: "DU12345",
      currency: "USD",
      source: "gateway",
      updatedAt: 1_717_000_000_000,
      netLiquidation: 129360.15,
      grossPositionValue: 1066.36,
      totalCashValue: 128293.79,
      settledCash: undefined,
      availableFunds: 129031.52,
      buyingPower: 860210.13,
      excessLiquidity: 129061.51,
      initMarginReq: 328.63,
      maintMarginReq: 298.64,
      dailyPnl: undefined,
      unrealizedPnl: undefined,
      realizedPnl: undefined,
      cashBalances: [
        { currency: "HKD", quantity: 1012836.31, baseValue: 129314.68614829802, baseCurrency: "USD" },
        { currency: "USD", quantity: -1020.86, baseValue: -1020.86, baseCurrency: "USD" },
      ],
    });
  });

  test("maps account-level P&L into gateway account snapshots", () => {
    const tags = makeTags({
      NetLiquidation: { USD: "100000" },
      GrossPositionValue: { USD: "75000" },
    });

    expect(summarizeBrokerAccount("DU12345", tags, 1_717_000_000_000, undefined, false, {
      dailyPnl: 1200.5,
      unrealizedPnl: 5000,
      realizedPnl: -250,
    })).toMatchObject({
      accountId: "DU12345",
      dailyPnl: 1200.5,
      unrealizedPnl: 5000,
      realizedPnl: -250,
    });
  });

  test("returns a minimal account when summary tags are missing", () => {
    expect(summarizeBrokerAccount("DU12345", undefined, 123)).toEqual({
      accountId: "DU12345",
      name: "DU12345",
      currency: undefined,
      source: "gateway",
      updatedAt: 123,
      netLiquidation: undefined,
      grossPositionValue: undefined,
      totalCashValue: undefined,
      settledCash: undefined,
      availableFunds: undefined,
      buyingPower: undefined,
      excessLiquidity: undefined,
      initMarginReq: undefined,
      maintMarginReq: undefined,
      dailyPnl: undefined,
      unrealizedPnl: undefined,
      realizedPnl: undefined,
      cashBalances: undefined,
    });
  });
});

test("remote gateway snapshots are side-effect-free", async () => {
  const instanceId = "ibkr-gateway-snapshot-test";
  const status: BrokerConnectionStatus = {
    state: "connected",
    updatedAt: 123,
  };
  const client: BrokerRemoteClient = {
    invoke: async <T,>() => null as T,
    getStatus: () => status,
    subscribeStatus: () => () => {},
    subscribeQuotes: () => () => {},
    subscribeOrders: () => () => {},
    removeInstance: async () => {},
    destroyAll: async () => {},
  };

  setBrokerRemoteClient(client);
  let unsubscribe: (() => void) | null = null;
  try {
    let notifications = 0;
    unsubscribe = ibkrGatewayManager.subscribe(instanceId, () => {
      notifications += 1;
    });

    const first = ibkrGatewayManager.getSnapshot(instanceId);
    const second = ibkrGatewayManager.getSnapshot(instanceId);

    expect(first).toBe(second);
    expect(first.status).toBe(status);
    expect(notifications).toBe(0);
  } finally {
    unsubscribe?.();
    setBrokerRemoteClient(null);
    setNativeIbkrGatewayModuleLoader(null);
    await ibkrGatewayManager.removeInstance(instanceId);
  }
});

/**
 * The two entries split the plugin between the process that owns the socket
 * and the renderer that draws the panes. Each has one property that, if lost,
 * breaks a whole target: the Bun entry must carry the socket module inside
 * the bundle (a compiled host cannot resolve `./native` at runtime), and the
 * browser entry must never reach it (Bun's browser target rejects `node:net`,
 * so the desktop view would fail to compile the plugin and list it as failed).
 */
const PLUGIN_ROOT = join(import.meta.dir, "..", "..");
const HOST_EXTERNALS = ["react", "react/*", "gloomberb", "gloomberb/*", "gloom-ibkr", "gloom-ibkr/*"];

test("the Bun entry bundles the socket module without a runtime ./native specifier", async () => {
  const outdir = mkdtempSync(join(tmpdir(), "gloom-ibkr-gateway-bun-"));
  try {
    const result = await Bun.build({
      entrypoints: [join(PLUGIN_ROOT, "index.tsx")],
      outdir,
      target: "bun",
      external: HOST_EXTERNALS,
    });

    expect(result.success).toBe(true);
    const entry = readFileSync(join(outdir, "index.js"), "utf8");
    expect(entry).toContain("gateway/service/native.ts");
    expect(entry).not.toContain('"./native"');
    expect(entry).not.toContain("'./native'");
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
});

test("the browser entry compiles for a browser without the socket module", async () => {
  const outdir = mkdtempSync(join(tmpdir(), "gloom-ibkr-gateway-browser-"));
  try {
    const result = await Bun.build({
      entrypoints: [join(PLUGIN_ROOT, "index.browser.tsx")],
      outdir,
      target: "browser",
      external: HOST_EXTERNALS,
    });

    expect(result.logs.map((log) => log.message)).toEqual([]);
    expect(result.success).toBe(true);
    const entry = readFileSync(join(outdir, "index.browser.js"), "utf8");
    expect(entry).not.toContain("gateway/service/native");
    expect(entry).not.toContain("@stoqey/ib");
    expect(entry).toContain("ibkr-trading");
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
});

describe("tick-by-tick quote updates", () => {
  const contract = {
    symbol: "AAPL",
    secType: SecType.STK,
    currency: "USD",
  };
  const details: ContractDetails = {
    contract: contract as any,
    validExchanges: "NASDAQ,SMART",
    longName: "Apple Inc.",
  } as ContractDetails;

  test("applies trade ticks to the latest quote", () => {
    const current = {
      symbol: "AAPL",
      providerId: "ibkr" as const,
      price: 249,
      currency: "USD",
      change: 1,
      changePercent: 0.4,
      previousClose: 248,
      name: "Apple Inc.",
      lastUpdated: 1000,
      dataSource: "live" as const,
    };
    const tick: TickByTickAllLast = {
      time: 1_700_000_000,
      price: 250.5,
      size: 100,
      tickType: 1,
      tickAttribLast: {},
      exchange: "NASDAQ",
      specialConditions: "",
      contract: contract as any,
    };

    const next = applyTickByTickAllLastToQuote(current, contract as any, details, tick, 1, "live");

    expect(next?.price).toBe(250.5);
    expect(next?.change).toBe(2.5);
    expect(next?.changePercent).toBeCloseTo((2.5 / 248) * 100, 10);
    expect(next?.lastUpdated).toBe(1_700_000_000_000);
  });

  test("does not use the previous tick as the daily close when no close is known", () => {
    const current = {
      symbol: "AAPL",
      providerId: "ibkr" as const,
      price: 249,
      currency: "USD",
      change: 0,
      changePercent: 0,
      name: "Apple Inc.",
      lastUpdated: 1000,
      dataSource: "live" as const,
    };
    const tick: TickByTickAllLast = {
      time: 1_700_000_000,
      price: 250.5,
      size: 100,
      tickType: 1,
      tickAttribLast: {},
      exchange: "NASDAQ",
      specialConditions: "",
      contract: contract as any,
    };

    const next = applyTickByTickAllLastToQuote(current, contract as any, details, tick, 1, "live");

    expect(next?.price).toBe(250.5);
    expect(next?.previousClose).toBeUndefined();
    expect(next?.change).toBe(0);
    expect(next?.changePercent).toBe(0);
  });

  test("applies bid/ask ticks without disturbing the current trade price", () => {
    const current = {
      symbol: "AAPL",
      providerId: "ibkr" as const,
      price: 249,
      currency: "USD",
      change: 1,
      changePercent: 0.4,
      previousClose: 248,
      bid: 248.8,
      ask: 249.1,
      bidSize: 10,
      askSize: 12,
      name: "Apple Inc.",
      lastUpdated: 1000,
      dataSource: "live" as const,
    };

    const next = applyTickByTickBidAskToQuote(current, {
      time: 1_700_000_100,
      bidPrice: 248.9,
      askPrice: 249.05,
      bidSize: 14,
      askSize: 18,
    }, 1);

    expect(next?.price).toBe(249);
    expect(next?.bid).toBe(248.9);
    expect(next?.ask).toBe(249.05);
    expect(next?.bidSize).toBe(14);
    expect(next?.askSize).toBe(18);
    expect(next?.lastUpdated).toBe(1_700_000_100_000);
  });
});

describe("parseIbkrHistoricalBarTime", () => {
  test("parses compact day bars without treating them as epoch seconds", () => {
    const date = parseIbkrHistoricalBarTime(20250328);

    expect(Number.isNaN(date.getTime())).toBe(false);
    expect(date.getFullYear()).toBe(2025);
    expect(date.getMonth()).toBe(2);
    expect(date.getDate()).toBe(28);
    expect(date.getHours()).toBe(0);
    expect(date.getMinutes()).toBe(0);
  });

  test("parses compact intraday bar timestamps", () => {
    const date = parseIbkrHistoricalBarTime("20250328 09:30:00");

    expect(Number.isNaN(date.getTime())).toBe(false);
    expect(date.getFullYear()).toBe(2025);
    expect(date.getMonth()).toBe(2);
    expect(date.getDate()).toBe(28);
    expect(date.getHours()).toBe(9);
    expect(date.getMinutes()).toBe(30);
    expect(date.getSeconds()).toBe(0);
  });

  test("preserves epoch-second timestamps for streaming-style bars", () => {
    expect(parseIbkrHistoricalBarTime(1_700_000_000).getTime()).toBe(1_700_000_000_000);
  });
});

describe("diagnoseLocalIbkrPortIssue", () => {
  test("reports a detected local IBKR listener on a different port", async () => {
    const issue = await diagnoseLocalIbkrPortIssue({
      host: "127.0.0.1",
      port: 4002,
      clientId: 1,
    }, {
      candidatePorts: [4001, 4002],
      probePort: async (_host, port) => port === 4001,
    });

    expect(issue).toBe(
      "IBKR is not listening on 127.0.0.1:4002. Detected a local IBKR API listener on 127.0.0.1:4001 instead. Update this profile's port to match Gateway/TWS.",
    );
  });

  test("returns null when the configured local port is reachable", async () => {
    const issue = await diagnoseLocalIbkrPortIssue({
      host: "localhost",
      port: 4001,
      clientId: 1,
    }, {
      candidatePorts: [4001, 4002],
      probePort: async (_host, port) => port === 4001,
    });

    expect(issue).toBeNull();
  });

  test("ignores non-local hosts", async () => {
    const issue = await diagnoseLocalIbkrPortIssue({
      host: "192.168.1.10",
      port: 4001,
      clientId: 1,
    }, {
      probePort: async () => true,
    });

    expect(issue).toBeNull();
  });
});

describe("resolveGatewayConnection", () => {
  test("auto-detects the first reachable local IBKR port", async () => {
    const resolved = await resolveGatewayConnection({
      host: "127.0.0.1",
      marketDataType: "auto",
    }, {
      candidatePorts: [4001, 4002],
      probePort: async (_host, port) => port === 4001,
    });

    expect(resolved).toEqual({
      host: "127.0.0.1",
      port: 4001,
      clientId: 1,
      requestedPort: undefined,
      requestedClientId: 1,
    });
  });

  test("prefers the last successful local port before scanning defaults", async () => {
    const resolved = await resolveGatewayConnection({
      host: "127.0.0.1",
      lastSuccessfulPort: 7497,
      lastSuccessfulClientId: 12,
      marketDataType: "auto",
    }, {
      candidatePorts: [4001, 4002, 7497],
      probePort: async (_host, port) => port === 7497 || port === 4001,
    });

    expect(resolved).toEqual({
      host: "127.0.0.1",
      port: 7497,
      clientId: 12,
      requestedPort: 7497,
      requestedClientId: 12,
    });
  });
});

describe("IbkrGatewayService", () => {
  test("requests fixed-resolution chart history with the mapped IBKR bar size", async () => {
    const service = new IbkrGatewayService("ibkr-test");
    let requestArgs: { duration: string; barSize: BarSizeSetting } | null = null;
    (service as any).connect = async () => {};
    (service as any).resolveContract = async () => ({ symbol: "AAPL", exchange: "SMART", currency: "USD" });
    (service as any).getPrimaryContractDetails = async () => undefined;
    (service as any).withMarketDataFallback = async (task: () => Promise<unknown>) => task();
    (service as any).api = {
      getHistoricalData: async (_contract: unknown, _end: string, duration: string, barSize: BarSizeSetting) => {
        requestArgs = { duration, barSize };
        return [{
          time: "20260330",
          open: 99,
          high: 101,
          low: 98,
          close: 100,
          volume: 10,
        }];
      },
    };

    const history = await service.getPriceHistoryForResolution(
      "AAPL",
      { host: "127.0.0.1", marketDataType: "auto" },
      "NASDAQ",
      "1Y",
      "1wk",
    );

    expect(requestArgs!).toEqual({
      duration: "1 Y",
      barSize: BarSizeSetting.WEEKS_ONE,
    });
    expect(history[0]?.close).toBe(100);
  });

  test("enriches imported positions with portfolio snapshot metrics", async () => {
    const contract = {
      conId: 123456,
      symbol: "SPY",
      localSymbol: "SPY  260619C00500000",
      description: "SPY Jun19'26 500 Call",
      exchange: "SMART",
      primaryExch: "SMART",
      currency: "USD",
      secType: "OPT",
      multiplier: "100",
    };
    const service = new IbkrGatewayService("ibkr-test");
    (service as any).connect = async () => {};
    (service as any).api = {
      getPositions: () => of({
        all: new Map([
          ["DU12345", [{
            contract,
            pos: 2,
            avgCost: 3.5,
          }]],
        ]),
      }),
      getAccountUpdates: (accountId: string) => of({
        all: {
          portfolio: new Map([
            [accountId, [{
              contract,
              avgCost: 3.5,
              marketPrice: 4.25,
              marketValue: 850,
              unrealizedPNL: 150,
            }]],
          ]),
        },
      }),
    };

    const positions = await service.getPositions({
      host: "127.0.0.1",
      port: 4002,
      clientId: 1,
    });

    expect(positions).toHaveLength(1);
    expect(positions[0]).toMatchObject({
      ticker: "SPY  260619C00500000",
      accountId: "DU12345",
      avgCost: 3.5,
      markPrice: 4.25,
      marketValue: 850,
      unrealizedPnl: 150,
      multiplier: "100",
      side: "long",
    });
  });

  test("keeps the broker status connected when post-connect requests fail", () => {
    const connectionState = new Subject<ConnectionState>();
    const error = new Subject<any>();
    const service = new IbkrGatewayService("ibkr-test");
    const fakeApi = {
      connectionState,
      error,
      on() {},
      off() {},
    };

    (service as any).api = fakeApi;
    (service as any).bindConnectionEvents(fakeApi);

    connectionState.next(ConnectionState.Connected);
    error.next({ errorCode: 321, message: "Validation failed" });

    expect(service.getSnapshot().status.state).toBe("connected");
    expect(service.getSnapshot().lastError).toBe("Validation failed");
  });

  test("initial connection refreshes account snapshots without re-entering connect", async () => {
    const connectionState = new Subject<ConnectionState>();
    const error = new Subject<any>();
    const service = new IbkrGatewayService("ibkr-test");
    const fakeApi = {
      isConnected: false,
      connectionState,
      error,
      connect() {
        fakeApi.isConnected = true;
        queueMicrotask(() => connectionState.next(ConnectionState.Connected));
      },
      setMarketDataType() {},
      getManagedAccounts: async () => ["DU12345"],
      getAccountSummary: () => of({
        all: new Map([
          ["DU12345", makeTags({
            NetLiquidation: { USD: "1000" },
          })],
        ]),
      }),
      getAllOpenOrders: async () => [],
      getExecutionDetails: async () => [],
      on() {},
      off() {},
    };

    (service as any).api = fakeApi;
    (service as any).configKey = "test-key";
    (service as any).bindConnectionEvents(fakeApi);

    await Promise.race([
      (service as any).connectInternal({
        host: "127.0.0.1",
        port: 4002,
        clientId: 1,
        marketDataType: "auto",
      }, "test-key"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("connectInternal timed out")), 100)),
    ]);

    expect(service.getSnapshot().status.state).toBe("connected");
    expect(service.getSnapshot().accounts[0]?.netLiquidation).toBe(1000);
    expect(service.getSnapshot().openOrders).toEqual([]);
    expect(service.getSnapshot().executions).toEqual([]);
  });

  test("destroyAll disconnects every cached gateway service", async () => {
    const manager = new IbkrGatewayServiceManager();
    let disconnectCount = 0;

    (manager as any).services.set("one", {
      disconnect: async () => {
        disconnectCount += 1;
      },
    });
    (manager as any).services.set("two", {
      disconnect: async () => {
        disconnectCount += 1;
      },
    });

    await manager.destroyAll();

    expect(disconnectCount).toBe(2);
    expect((manager as any).services.size).toBe(0);
  });
});

function makeFutureDetails({
  conId,
  symbol,
  localSymbol,
  tradingClass,
  exchange,
  currency,
  expiry,
  multiplier,
  longName,
  validExchanges = exchange,
}: {
  conId: number;
  symbol: string;
  localSymbol: string;
  tradingClass: string;
  exchange: string;
  currency: string;
  expiry: string;
  multiplier: number;
  longName: string;
  validExchanges?: string;
}): ContractDetails {
  return {
    contract: {
      conId,
      symbol,
      localSymbol,
      secType: SecType.FUT,
      exchange,
      currency,
      lastTradeDateOrContractMonth: expiry,
      multiplier,
      tradingClass,
    },
    longName,
    marketName: tradingClass,
    validExchanges,
  } as ContractDetails;
}

function createFakeRawApi() {
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  const placedOrders: Array<{ orderId: number; contract: Contract; order: any }> = [];
  const tickByTickRequests: Array<{ reqId: number; contract: Contract; tickType: string }> = [];

  return {
    placedOrders,
    tickByTickRequests,
    on(event: string, listener: (...args: any[]) => void) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    off(event: string, listener: (...args: any[]) => void) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string, ...args: any[]) {
      for (const listener of listeners.get(event) ?? []) {
        listener(...args);
      }
    },
    placeOrder(orderId: number, contract: Contract, order: any) {
      placedOrders.push({ orderId, contract, order });
      if (contract.secType === SecType.FUT && (!contract.exchange || contract.exchange === "SMART")) {
        queueMicrotask(() => {
          this.emit(EventName.error, new Error("No security definition has been found for the request"), 200, orderId);
        });
        return;
      }
      queueMicrotask(() => {
        if (order.whatIf) {
          this.emit(EventName.openOrder, orderId, contract, order, {
            initMarginBefore: "10000",
            initMarginAfter: "12500",
            maintMarginBefore: "8000",
            maintMarginAfter: "10000",
            equityWithLoanBefore: "50000",
            equityWithLoanAfter: "50000",
            commission: 1.25,
            commissionCurrency: contract.currency || "EUR",
          });
        } else {
          this.emit(EventName.orderStatus, orderId, "Submitted");
        }
      });
    },
    reqTickByTickData(reqId: number, contract: Contract, tickType: string) {
      tickByTickRequests.push({ reqId, contract, tickType });
    },
    cancelTickByTickData() {},
  };
}

describe("IBKR futures routing, lookup, and search", () => {
  const gatewayConfig = { host: "127.0.0.1", port: 4001, clientId: 1, marketDataType: "auto" as const };
  const fdxsDec2026 = makeFutureDetails({
    conId: 794181939,
    symbol: "DAX",
    localSymbol: "FDXS 20261218 M",
    tradingClass: "FDXS",
    exchange: "EUREX",
    currency: "EUR",
    expiry: "20261218",
    multiplier: 1,
    longName: "Micro-DAX Futures",
  });
  const esDec2026 = makeFutureDetails({
    conId: 495512572,
    symbol: "ES",
    localSymbol: "ESZ6",
    tradingClass: "ES",
    exchange: "CME",
    currency: "USD",
    expiry: "20261218",
    multiplier: 50,
    longName: "E-mini S&P 500",
    validExchanges: "CME,QBALGO",
  });

  test("brokerRefToContract routes only FUT/FOP/CONTFUT/IND/CASH/CRYPTO natively and keeps SMART for stocks, ETFs, CFDs, and options", () => {
    expect(brokerRefToContract({
      brokerId: "ibkr",
      conId: 265598,
      symbol: "AAPL",
      secType: "STK",
      exchange: "NASDAQ",
      primaryExchange: "NASDAQ",
      currency: "USD",
    })).toMatchObject({
      conId: 265598,
      secType: SecType.STK,
      exchange: "SMART",
      primaryExch: "NASDAQ",
      currency: "USD",
    });

    expect(brokerRefToContract({
      brokerId: "ibkr",
      symbol: "VOO",
      secType: "ETF",
      exchange: "ARCA",
      currency: "USD",
    })).toMatchObject({
      secType: SecType.STK,
      exchange: "SMART",
      primaryExch: "ARCA",
      currency: "USD",
    });

    expect(brokerRefToContract({
      brokerId: "ibkr",
      symbol: "SPY",
      secType: "OPT",
      currency: "USD",
    })).toMatchObject({
      secType: SecType.OPT,
      exchange: "SMART",
      currency: "USD",
    });

    // Non-USD options and CFDs (plus bonds, warrants, funds, commodities) keep SMART routing.
    expect(brokerRefToContract({
      brokerId: "ibkr",
      symbol: "DAX",
      secType: "OPT",
      exchange: "EUREX",
      currency: "EUR",
    })).toMatchObject({
      secType: SecType.OPT,
      exchange: "SMART",
      primaryExch: "EUREX",
      currency: "EUR",
    });

    expect(brokerRefToContract({
      brokerId: "ibkr",
      conId: 111767879,
      symbol: "SAP",
      secType: "CFD",
      exchange: "SMART",
      primaryExchange: "IBIS",
      currency: "EUR",
    })).toMatchObject({
      conId: 111767879,
      secType: SecType.CFD,
      exchange: "SMART",
      primaryExch: "IBIS",
      currency: "EUR",
    });

    for (const secType of ["BOND", "WAR", "FUND", "CMDTY"] as const) {
      expect(brokerRefToContract({
        brokerId: "ibkr",
        symbol: "TEST",
        secType,
        exchange: "SMART",
        currency: "USD",
      })).toMatchObject({
        secType,
        exchange: "SMART",
        currency: "USD",
      });
    }

    for (const [secType, exchange, currency] of [
      ["FUT", "EUREX", "EUR"],
      ["FOP", "CME", "USD"],
      ["CONTFUT", "CME", "USD"],
      ["IND", "EUREX", "EUR"],
      ["CASH", "IDEALPRO", "USD"],
      ["CRYPTO", "PAXOS", "USD"],
    ] as const) {
      expect(brokerRefToContract({
        brokerId: "ibkr",
        symbol: "TEST",
        secType,
        exchange,
        currency,
      })).toMatchObject({
        secType,
        exchange,
        primaryExch: undefined,
        currency,
      });
    }

    // Stale SMART or empty exchange on a FUT ref is cleared so conId resolution fills in the native exchange.
    expect(brokerRefToContract({
      brokerId: "ibkr",
      conId: 794181939,
      symbol: "DAX",
      localSymbol: "FDXS 20261218 M",
      secType: "FUT",
      exchange: "SMART",
      currency: "EUR",
    })).toMatchObject({
      conId: 794181939,
      secType: SecType.FUT,
      exchange: undefined,
      primaryExch: undefined,
      currency: "EUR",
    });
  });

  test("resolves an FDXS position contract with empty exchange to EUREX across quote, history, stream, financials, and orders with per-conId caching", async () => {
    const service = new IbkrGatewayService("ibkr-fut");
    const rawApi = createFakeRawApi();
    const calls = {
      contractDetails: [] as Contract[],
      marketDataSnapshot: [] as Contract[],
      marketDataStream: [] as Contract[],
      tickByTickLast: [] as Contract[],
      historicalData: [] as Array<{ contract: Contract; whatToShow: WhatToShow }>,
      fundamentalData: [] as Contract[],
    };
    let nextOrderId = 41;

    (service as any).connect = async () => {};
    (service as any).api = {
      isConnected: true,
      api: rawApi,
      nextReqId: 9001,
      setMarketDataType() {},
      getContractDetails: async (contract: Contract) => {
        calls.contractDetails.push(contract);
        if (contract.conId === fdxsDec2026.contract.conId) {
          return [fdxsDec2026];
        }
        return [];
      },
      getMarketDataSnapshot: async (contract: Contract) => {
        calls.marketDataSnapshot.push(contract);
        if (contract.exchange !== "EUREX") {
          throw new Error("No security definition has been found for the request");
        }
        return new Map([
          [IBApiTickType.LAST, { value: -1, ingressTm: 1_700_000_000_000 }],
          [IBApiTickType.DELAYED_LAST, { value: 23510.5, ingressTm: 1_700_000_000_000 }],
          [IBApiTickType.DELAYED_CLOSE, { value: 23400, ingressTm: 1_700_000_000_000 }],
          [IBApiTickType.DELAYED_BID, { value: 23510, ingressTm: 1_700_000_000_000 }],
          [IBApiTickType.DELAYED_ASK, { value: 23511, ingressTm: 1_700_000_000_000 }],
        ]);
      },
      getMarketData: (contract: Contract) => {
        calls.marketDataStream.push(contract);
        return of({
          all: new Map([
            [IBApiTickType.DELAYED_LAST, { value: 23515, ingressTm: 1_700_000_005_000 }],
            [IBApiTickType.DELAYED_CLOSE, { value: 23400, ingressTm: 1_700_000_005_000 }],
          ]),
        });
      },
      getTickByTickAllLastDataUpdates: (contract: Contract) => {
        calls.tickByTickLast.push(contract);
        return new Subject();
      },
      getHistoricalData: async (
        contract: Contract,
        _end: string,
        _duration: string,
        _barSize: BarSizeSetting,
        whatToShow: WhatToShow,
      ) => {
        calls.historicalData.push({ contract, whatToShow });
        if (contract.exchange !== "EUREX") {
          throw new Error("No security definition has been found for the request");
        }
        return [
          { time: "20261201", open: 23300, high: 23450, low: 23250, close: 23400, volume: 850 },
          { time: "20261202", open: 23400, high: 23540, low: 23380, close: 23510.5, volume: 910 },
        ];
      },
      getFundamentalData: async (contract: Contract) => {
        calls.fundamentalData.push(contract);
        throw new Error("Fundamentals not available");
      },
      getNextValidOrderId: async () => nextOrderId++,
      getAllOpenOrders: async () => [],
    };

    const fdxsPositionRef: BrokerContractRef = {
      brokerId: "ibkr",
      brokerInstanceId: "ibkr-fut",
      conId: 794181939,
      symbol: "DAX",
      localSymbol: "FDXS 20261218 M",
      secType: "FUT",
      exchange: "",
      currency: "EUR",
      lastTradeDateOrContractMonth: "20261218",
      multiplier: "1",
      tradingClass: "FDXS",
    };

    const quote = await service.getQuote("FDXS 20261218 M", gatewayConfig, "", fdxsPositionRef);
    const history = await service.getPriceHistory("FDXS 20261218 M", gatewayConfig, "", "1Y", fdxsPositionRef);
    const financials = await service.getTickerFinancials("FDXS 20261218 M", gatewayConfig, "", fdxsPositionRef);

    const streamedQuotes: any[] = [];
    const unsubscribe = service.subscribeQuotes(
      gatewayConfig,
      [{ symbol: "FDXS 20261218 M", exchange: "", context: { instrument: fdxsPositionRef } }],
      (_target, streamed) => streamedQuotes.push(streamed),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    unsubscribe();

    const preview = await service.previewOrder(gatewayConfig, {
      accountId: "DU12345",
      action: "BUY",
      orderType: "LMT",
      quantity: 1,
      limitPrice: 23500,
      tif: "DAY",
      contract: fdxsPositionRef,
    });
    const order = await service.placeOrder(gatewayConfig, {
      accountId: "DU12345",
      action: "BUY",
      orderType: "LMT",
      quantity: 1,
      limitPrice: 23500,
      tif: "DAY",
      contract: fdxsPositionRef,
    });

    expect(calls.contractDetails).toEqual([{ conId: 794181939 }]);
    expect(calls.fundamentalData).toHaveLength(0);
    expect(calls.marketDataSnapshot.every((c) => c.exchange === "EUREX")).toBe(true);
    expect(calls.marketDataStream.every((c) => c.exchange === "EUREX")).toBe(true);
    expect(calls.tickByTickLast.every((c) => c.exchange === "EUREX")).toBe(true);
    expect(rawApi.tickByTickRequests.every((r) => r.contract.exchange === "EUREX")).toBe(true);
    expect(calls.historicalData.every((r) => r.contract.exchange === "EUREX" && r.whatToShow === WhatToShow.TRADES)).toBe(true);
    expect(rawApi.placedOrders).toHaveLength(2);
    expect(rawApi.placedOrders.every((r) => r.contract.exchange === "EUREX")).toBe(true);

    expect(quote).toMatchObject({
      symbol: "FDXS 20261218 M",
      price: 23510.5,
      currency: "EUR",
      instrumentType: "FUTURE",
      exchangeName: "EUREX",
      listingExchangeName: "EUREX",
      routingExchangeName: "EUREX",
      name: "Micro-DAX Futures (Dec 2026)",
      dataSource: "delayed",
    });
    expect(history).toHaveLength(2);
    expect(financials.quote?.price).toBe(23510.5);
    expect(financials.priceHistory).toHaveLength(2);
    expect(streamedQuotes.length).toBeGreaterThan(0);
    expect(streamedQuotes[streamedQuotes.length - 1]?.price).toBe(23515);
    expect(preview.commission).toBe(1.25);
    expect(order.orderId).toBe(42);
  });

  test("enriches reqPositions futures with empty exchange from reqContractDetails by conId", async () => {
    const service = new IbkrGatewayService("ibkr-pos");
    let detailLookups = 0;
    (service as any).connect = async () => {};
    (service as any).api = {
      getPositions: () => of({
        all: new Map([
          ["DU12345", [{
            contract: {
              conId: 794181939,
              symbol: "DAX",
              localSymbol: "FDXS 20261218 M",
              secType: SecType.FUT,
              exchange: "",
              primaryExch: "",
              currency: "EUR",
              lastTradeDateOrContractMonth: "20261218",
              multiplier: 1,
              tradingClass: "FDXS",
            },
            pos: 2,
            avgCost: 23420,
          }]],
        ]),
      }),
      getAccountUpdates: () => of({ all: { portfolio: new Map() } }),
      getContractDetails: async (contract: Contract) => {
        detailLookups += 1;
        return contract.conId === 794181939 ? [fdxsDec2026] : [];
      },
    };

    const positions = await service.getPositions(gatewayConfig);

    expect(detailLookups).toBe(1);
    expect(positions).toHaveLength(1);
    expect(positions[0]).toMatchObject({
      ticker: "FDXS 20261218 M",
      exchange: "EUREX",
      currency: "EUR",
      assetCategory: "FUT",
      name: "Micro-DAX Futures (Dec 2026)",
      brokerContract: {
        conId: 794181939,
        symbol: "DAX",
        localSymbol: "FDXS 20261218 M",
        secType: "FUT",
        exchange: "EUREX",
        currency: "EUR",
        tradingClass: "FDXS",
      },
    });
  });

  test("routes stocks via SMART with primaryExch and FX history via MIDPOINT on IDEALPRO", async () => {
    const service = new IbkrGatewayService("ibkr-stk");
    const stockSnapshotContracts: Contract[] = [];
    const historyCalls: Array<{ contract: Contract; whatToShow: WhatToShow }> = [];
    const fundamentalContracts: Contract[] = [];

    const aaplDetails = {
      contract: {
        conId: 265598,
        symbol: "AAPL",
        localSymbol: "AAPL",
        secType: SecType.STK,
        exchange: "SMART",
        primaryExch: "NASDAQ",
        currency: "USD",
      },
      longName: "Apple Inc.",
      validExchanges: "SMART,NASDAQ,NYSE",
    } as ContractDetails;
    const eurUsdDetails = {
      contract: {
        conId: 12087792,
        symbol: "EUR",
        localSymbol: "EUR.USD",
        secType: SecType.CASH,
        exchange: "IDEALPRO",
        currency: "USD",
      },
      longName: "Euro / US Dollar",
      validExchanges: "IDEALPRO",
    } as ContractDetails;

    (service as any).connect = async () => {};
    (service as any).api = {
      isConnected: true,
      setMarketDataType() {},
      getContractDetails: async (contract: Contract) => {
        if (contract.conId === 265598) return [aaplDetails];
        if (contract.conId === 12087792) return [eurUsdDetails];
        return [];
      },
      getMarketDataSnapshot: async (contract: Contract) => {
        stockSnapshotContracts.push(contract);
        return new Map([
          [IBApiTickType.LAST, { value: 250, ingressTm: 1_700_000_000_000 }],
          [IBApiTickType.CLOSE, { value: 248, ingressTm: 1_700_000_000_000 }],
        ]);
      },
      getHistoricalData: async (
        contract: Contract,
        _end: string,
        _duration: string,
        _barSize: BarSizeSetting,
        whatToShow: WhatToShow,
      ) => {
        historyCalls.push({ contract, whatToShow });
        return [{ time: "20261202", open: 1, high: 2, low: 1, close: 1.08, volume: 0 }];
      },
      getFundamentalData: async (contract: Contract) => {
        fundamentalContracts.push(contract);
        return null;
      },
    };

    const stockRef: BrokerContractRef = {
      brokerId: "ibkr",
      conId: 265598,
      symbol: "AAPL",
      secType: "STK",
      exchange: "NASDAQ",
      primaryExchange: "NASDAQ",
      currency: "USD",
    };
    const fxRef: BrokerContractRef = {
      brokerId: "ibkr",
      conId: 12087792,
      symbol: "EUR",
      localSymbol: "EUR.USD",
      secType: "CASH",
      exchange: "IDEALPRO",
      currency: "USD",
    };

    const financials = await service.getTickerFinancials("AAPL", gatewayConfig, "NASDAQ", stockRef);
    await service.getPriceHistory("EUR.USD", gatewayConfig, "IDEALPRO", "1M", fxRef);

    expect(stockSnapshotContracts[0]).toMatchObject({
      conId: 265598,
      secType: SecType.STK,
      exchange: "SMART",
      primaryExch: "NASDAQ",
    });
    expect(fundamentalContracts).toHaveLength(2);
    expect(financials.quote).toMatchObject({
      exchangeName: "NASDAQ",
      routingExchangeName: "SMART",
      instrumentType: "EQUITY",
    });
    expect(historyCalls).toEqual([
      expect.objectContaining({
        contract: expect.objectContaining({ symbol: "AAPL", exchange: "SMART", primaryExch: "NASDAQ" }),
        whatToShow: WhatToShow.TRADES,
      }),
      expect.objectContaining({
        contract: expect.objectContaining({ symbol: "EUR", exchange: "IDEALPRO", secType: SecType.CASH }),
        whatToShow: WhatToShow.MIDPOINT,
      }),
    ]);
  });

  test("searches DAX, DAX futures, FDXS, ES, MES, and description-expanded futures with bounded readable rows and caching", async () => {
    const expiries = ["20260619", "20260918", "20261218", "20270319", "20270618"];
    const daxFutures: ContractDetails[] = [
      ...expiries.map((expiry, index) => makeFutureDetails({
        conId: 794100 + index,
        symbol: "DAX",
        localSymbol: `FDAX ${expiry} M`,
        tradingClass: "FDAX",
        exchange: "EUREX",
        currency: "EUR",
        expiry,
        multiplier: 25,
        longName: "DAX Futures",
      })),
      ...expiries.map((expiry, index) => makeFutureDetails({
        conId: 794200 + index,
        symbol: "DAX",
        localSymbol: `FDXM ${expiry} M`,
        tradingClass: "FDXM",
        exchange: "EUREX",
        currency: "EUR",
        expiry,
        multiplier: 5,
        longName: "Mini-DAX Futures",
      })),
      ...expiries.map((expiry, index) => makeFutureDetails({
        conId: 794300 + index,
        symbol: "DAX",
        localSymbol: `FDXS ${expiry} M`,
        tradingClass: "FDXS",
        exchange: "EUREX",
        currency: "EUR",
        expiry,
        multiplier: 1,
        longName: "Micro-DAX Futures",
      })),
    ];
    const esFutures = [
      ["ESM6", "20260619"],
      ["ESU6", "20260918"],
      ["ESZ6", "20261218"],
      ["ESH7", "20270319"],
      ["ESM7", "20270618"],
    ].map(([localSymbol, expiry], index) => makeFutureDetails({
      conId: 495500 + index,
      symbol: "ES",
      localSymbol: localSymbol!,
      tradingClass: "ES",
      exchange: "CME",
      currency: "USD",
      expiry: expiry!,
      multiplier: 50,
      longName: "E-mini S&P 500",
      validExchanges: "CME,QBALGO",
    }));
    const mesFutures = [
      ["MESM6", "20260619"],
      ["MESU6", "20260918"],
      ["MESZ6", "20261218"],
    ].map(([localSymbol, expiry], index) => makeFutureDetails({
      conId: 496500 + index,
      symbol: "MES",
      localSymbol: localSymbol!,
      tradingClass: "MES",
      exchange: "CME",
      currency: "USD",
      expiry: expiry!,
      multiplier: 5,
      longName: "Micro E-mini S&P 500",
    }));
    const estxFutures = [
      makeFutureDetails({
        conId: 610001,
        symbol: "ESTX50",
        localSymbol: "FESX 20260619 M",
        tradingClass: "FESX",
        exchange: "EUREX",
        currency: "EUR",
        expiry: "20260619",
        multiplier: 10,
        longName: "EURO STOXX 50 Futures",
      }),
    ];

    const detailCalls: Contract[] = [];
    const service = new IbkrGatewayService("ibkr-search");
    (service as any).connect = async () => {};
    (service as any).api = {
      isConnected: true,
      getMatchingSymbols: async (pattern: string) => {
        const upper = pattern.trim().toUpperCase();
        if (upper === "DAX") {
          return [
            {
              contract: { conId: 1001, symbol: "DAX", secType: SecType.IND, primaryExch: "EUREX", currency: "EUR" },
              derivativeSecTypes: [SecType.FUT, SecType.OPT],
            },
            {
              contract: { conId: 1002, symbol: "DAX", secType: SecType.STK, primaryExch: "NASDAQ", currency: "USD", description: "Global X DAX Germany ETF" },
              derivativeSecTypes: [SecType.OPT],
            },
          ];
        }
        if (upper === "ES") {
          return [
            {
              contract: { conId: 2001, symbol: "ES", secType: SecType.STK, primaryExch: "NYSE", currency: "USD", description: "Eversource Energy" },
              derivativeSecTypes: [SecType.OPT],
            },
            ...Array.from({ length: 12 }, (_, idx) => ({
              contract: { conId: 2100 + idx, symbol: `ES${idx}X`, secType: SecType.STK, primaryExch: "NYSE", currency: "USD" },
              derivativeSecTypes: [],
            })),
          ];
        }
        if (upper === "EURO STOXX") {
          return [
            {
              contract: { conId: 3001, symbol: "ESTX50", secType: SecType.IND, primaryExch: "EUREX", currency: "EUR" },
              derivativeSecTypes: [SecType.FUT, SecType.OPT],
            },
          ];
        }
        return [];
      },
      getContractDetails: async (contract: Contract) => {
        detailCalls.push(contract);
        if (contract.secType === SecType.FUT && contract.symbol === "DAX") {
          return contract.tradingClass
            ? daxFutures.filter((detail) => detail.contract.tradingClass === contract.tradingClass)
            : daxFutures;
        }
        if (contract.secType === SecType.FUT && contract.symbol === "ES") return esFutures;
        if (contract.secType === SecType.FUT && contract.symbol === "MES") return mesFutures;
        if (contract.secType === SecType.FUT && contract.symbol === "ESTX50") return estxFutures;
        return [];
      },
    };

    const daxResults = await service.searchInstruments("DAX", gatewayConfig);
    const daxFutRows = daxResults.filter((row) => row.type === "FUT");
    expect(daxFutRows).toHaveLength(9);
    // Front months across FDAX, FDXM, and FDXS are interleaved first.
    expect(daxFutRows.slice(0, 3).map((row) => row.symbol)).toEqual([
      "FDAX 20260619 M",
      "FDXM 20260619 M",
      "FDXS 20260619 M",
    ]);
    expect(daxFutRows[2]).toMatchObject({
      symbol: "FDXS 20260619 M",
      name: "Micro-DAX Futures (Jun 2026)",
      exchange: "EUREX",
      type: "FUT",
      currency: "EUR",
      searchAliases: ["DAX", "FDXS"],
      brokerContract: {
        brokerId: "ibkr",
        conId: 794300,
        symbol: "DAX",
        localSymbol: "FDXS 20260619 M",
        secType: "FUT",
        exchange: "EUREX",
        tradingClass: "FDXS",
      },
    });

    // Cached repeat search for "DAX futures" puts futures rows first without re-querying IBKR for DAX FUT.
    const daxCallsBefore = detailCalls.filter((c) => c.symbol === "DAX" && c.secType === SecType.FUT).length;
    const daxFuturesQueryResults = await service.searchInstruments("DAX futures", gatewayConfig);
    const daxCallsAfter = detailCalls.filter((c) => c.symbol === "DAX" && c.secType === SecType.FUT).length;
    expect(daxFuturesQueryResults[0]?.type).toBe("FUT");
    expect(daxCallsAfter).toBe(daxCallsBefore);

    const fdxsResults = await service.searchInstruments("FDXS", gatewayConfig);
    expect(fdxsResults).toHaveLength(4);
    expect(fdxsResults.map((row) => row.symbol)).toEqual([
      "FDXS 20260619 M",
      "FDXS 20260918 M",
      "FDXS 20261218 M",
      "FDXS 20270319 M",
    ]);
    expect(fdxsResults[2]?.name).toBe("Micro-DAX Futures (Dec 2026)");
    expect(fdxsResults.every((row) => row.brokerContract?.exchange === "EUREX")).toBe(true);

    const esResults = await service.searchInstruments("ES", gatewayConfig);
    // ES futures appear right after the exact ES stock, before the 12 unrelated ES* stocks.
    const esFutIndices = esResults
      .map((row, idx) => (row.type === "FUT" ? idx : -1))
      .filter((idx) => idx >= 0);
    expect(esFutIndices).toEqual([1, 2, 3, 4]);
    expect(esResults[1]).toMatchObject({
      symbol: "ESM6",
      name: "E-mini S&P 500 (Jun 2026)",
      exchange: "CME",
      type: "FUT",
      searchAliases: ["ES"],
      brokerContract: { exchange: "CME", secType: "FUT", symbol: "ES", localSymbol: "ESM6" },
    });

    const mesResults = await service.searchInstruments("MES", gatewayConfig);
    expect(mesResults.map((row) => row.symbol)).toEqual(["MESM6", "MESU6", "MESZ6"]);
    expect(mesResults.every((row) => row.exchange === "CME" && row.type === "FUT")).toBe(true);

    const euroStoxxResults = await service.searchInstruments("Euro Stoxx", gatewayConfig);
    expect(euroStoxxResults.some((row) => row.symbol === "FESX 20260619 M" && row.type === "FUT")).toBe(true);

    // Slow futures expansion respects the interactive timeout budget instead of stalling search.
    const slowResults = await searchIbkrInstruments({
      api: {
        getMatchingSymbols: async () => [{
          contract: { conId: 999, symbol: "SLOW", secType: SecType.IND, primaryExch: "EUREX", currency: "EUR" },
          derivativeSecTypes: [SecType.FUT],
        }],
        getContractDetails: async () => new Promise<ContractDetails[]>((resolve) => setTimeout(() => resolve([]), 300)),
      } as any,
      searchTimeoutMs: 25,
    }, "Slow Index");
    expect(slowResults.map((row) => row.symbol)).toEqual(["SLOW"]);
  });

  test("returns ready futures rows within search budget when getMatchingSymbols or direct lookup stalls", async () => {
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const releases: Array<() => void> = [];
    const startedAt = Date.now();
    try {
      const results = await searchIbkrInstruments({
        api: {
          getMatchingSymbols: () => new Promise((resolve) => {
            releases.push(() => resolve([]));
            timers.push(setTimeout(() => resolve([]), 5_000));
          }),
          getContractDetails: async (contract: Contract) => {
            if (contract.secType === SecType.FUT && contract.symbol === "DAX") {
              return [fdxsDec2026];
            }
            // Direct SMART lookup stalls while futures are already ready.
            return new Promise((resolve) => {
              releases.push(() => resolve([]));
              timers.push(setTimeout(() => resolve([]), 5_000));
            });
          },
        } as any,
        searchTimeoutMs: 40,
      }, "DAX");

      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(400);
      expect(results.map((row) => row.symbol)).toEqual(["FDXS 20261218 M"]);
      expect(results[0]?.brokerContract).toMatchObject({
        conId: 794181939,
        secType: "FUT",
        exchange: "EUREX",
      });
    } finally {
      for (const timer of timers) clearTimeout(timer);
      for (const release of releases) release();
    }
  });

  test("keeps waiting for a 900ms direct OCC option lookup when nothing else is ready", async () => {
    const occOptionDetails: ContractDetails = {
      contract: {
        conId: 777001,
        symbol: "SPY",
        localSymbol: "SPY 260619C00500000",
        secType: SecType.OPT,
        exchange: "SMART",
        currency: "USD",
        lastTradeDateOrContractMonth: "20260619",
        right: OptionType.Call,
        strike: 500,
        multiplier: 100,
      },
      longName: "SPY Jun19'26 500 Call",
      validExchanges: "SMART,CBOE",
    } as ContractDetails;
    const service = new IbkrGatewayService("ibkr-slow-occ");
    (service as any).connect = async () => {};
    (service as any).api = {
      isConnected: true,
      getMatchingSymbols: async () => [],
      getContractDetails: (contract: Contract) => new Promise<ContractDetails[]>((resolve) => {
        if (contract.secType === SecType.OPT && contract.localSymbol === "SPY 260619C00500000") {
          setTimeout(() => resolve([occOptionDetails]), 900);
          return;
        }
        resolve([]);
      }),
    };

    const results = await service.searchInstruments("SPY 260619C00500000", gatewayConfig);
    expect(results.map((row) => row.symbol)).toEqual(["SPY 260619C00500000"]);
    expect(results[0]?.brokerContract).toMatchObject({
      conId: 777001,
      symbol: "SPY",
      localSymbol: "SPY 260619C00500000",
      secType: "OPT",
      exchange: "SMART",
      right: "C",
      strike: 500,
    });
  });

  test("keeps waiting for a 1s getMatchingSymbols response when no futures or direct matches are ready", async () => {
    const service = new IbkrGatewayService("ibkr-slow-matching");
    (service as any).connect = async () => {};
    (service as any).api = {
      isConnected: true,
      getMatchingSymbols: () => new Promise((resolve) => {
        setTimeout(() => resolve([{
          contract: {
            conId: 265598,
            symbol: "AAPL",
            localSymbol: "AAPL",
            secType: SecType.STK,
            primaryExch: "NASDAQ",
            currency: "USD",
            description: "Apple Inc.",
          },
          derivativeSecTypes: [SecType.OPT],
        }]), 1_000);
      }),
      getContractDetails: async () => [],
    };

    const results = await service.searchInstruments("AAPL", gatewayConfig);
    expect(results.map((row) => row.symbol)).toEqual(["AAPL"]);
    expect(results[0]?.brokerContract).toMatchObject({
      conId: 265598,
      secType: "STK",
      exchange: "SMART",
      primaryExchange: "NASDAQ",
    });
  });

  test("fails closed on a failed typed futures lookup instead of placing an order for a same-symbol ETF", async () => {
    const service = new IbkrGatewayService("ibkr-fail-closed");
    const rawApi = createFakeRawApi();
    const daxEtfDetail = {
      contract: {
        conId: 1002,
        symbol: "DAX",
        localSymbol: "DAX",
        secType: SecType.STK,
        exchange: "SMART",
        primaryExch: "NASDAQ",
        currency: "USD",
      },
      longName: "Global X DAX Germany ETF",
      validExchanges: "SMART,NASDAQ",
    } as ContractDetails;

    (service as any).connect = async () => {};
    (service as any).api = {
      isConnected: true,
      api: rawApi,
      setMarketDataType() {},
      getMatchingSymbols: async () => [],
      getContractDetails: async (contract: Contract) => {
        // Generic SMART lookup returns the NASDAQ DAX ETF.
        if (contract.localSymbol === "DAX" && contract.exchange === "SMART") {
          return [daxEtfDetail];
        }
        // Only the exact Dec 2026 FDXS contract resolves by local symbol or by class+date fallback.
        if (contract.secType === SecType.FUT && contract.localSymbol === "FDXS 20261218 M" && !contract.symbol) {
          return [fdxsDec2026];
        }
        if (
          contract.secType === SecType.FUT
          && contract.symbol === "DAX"
          && contract.tradingClass === "FDXS"
          && contract.lastTradeDateOrContractMonth === "20261218"
          && !contract.localSymbol
          && !contract.exchange
        ) {
          return [fdxsDec2026];
        }
        return [];
      },
      getNextValidOrderId: async () => 501,
      getAllOpenOrders: async () => [],
    };

    // 1. Failed DAX FUT ref (no conId) must reject, never fall back to the NASDAQ DAX ETF.
    await expect(service.placeOrder(gatewayConfig, {
      accountId: "DU12345",
      action: "BUY",
      orderType: "MKT",
      quantity: 1,
      tif: "DAY",
      contract: {
        brokerId: "ibkr",
        symbol: "DAX",
        secType: "FUT",
        exchange: "EUREX",
        currency: "EUR",
        lastTradeDateOrContractMonth: "20261218",
        tradingClass: "FDXS",
      },
    })).rejects.toThrow();
    expect(rawApi.placedOrders).toHaveLength(0);

    // 2. Mismatched expiry/venue on a no-conId local-symbol FUT ref must also fail closed.
    await expect(service.placeOrder(gatewayConfig, {
      accountId: "DU12345",
      action: "BUY",
      orderType: "MKT",
      quantity: 1,
      tif: "DAY",
      contract: {
        brokerId: "ibkr",
        symbol: "FDXS 20261218 M",
        localSymbol: "FDXS 20261218 M",
        secType: "FUT",
        exchange: "EUREX",
        currency: "EUR",
        lastTradeDateOrContractMonth: "20260918",
      },
    })).rejects.toThrow();
    expect(rawApi.placedOrders).toHaveLength(0);

    // 3. Mismatched localSymbol suffix must fail closed even when the class/date probe returns a singleton match.
    await expect(service.placeOrder(gatewayConfig, {
      accountId: "DU12345",
      action: "BUY",
      orderType: "MKT",
      quantity: 1,
      tif: "DAY",
      contract: {
        brokerId: "ibkr",
        symbol: "DAX",
        localSymbol: "FDXS 20261218 X",
        secType: "FUT",
        exchange: "EUREX",
        currency: "EUR",
        lastTradeDateOrContractMonth: "20261218",
        tradingClass: "FDXS",
      },
    })).rejects.toThrow();
    expect(rawApi.placedOrders).toHaveLength(0);

    // 4. Matching no-conId FDXS local-symbol FUT ref still resolves and submits on EUREX.
    const submitted = await service.placeOrder(gatewayConfig, {
      accountId: "DU12345",
      action: "BUY",
      orderType: "MKT",
      quantity: 1,
      tif: "DAY",
      contract: {
        brokerId: "ibkr",
        symbol: "FDXS 20261218 M",
        localSymbol: "FDXS 20261218 M",
        secType: "FUT",
        exchange: "EUREX",
        currency: "EUR",
        lastTradeDateOrContractMonth: "20261218",
        tradingClass: "FDXS",
      },
    });
    expect(submitted.orderId).toBe(501);
    expect(rawApi.placedOrders).toHaveLength(1);
    expect(rawApi.placedOrders[0]?.contract).toMatchObject({
      conId: 794181939,
      symbol: "DAX",
      secType: SecType.FUT,
      exchange: "EUREX",
    });
  });

  test("preserves direct-venue contracts IBKR resolves when validExchanges excludes SMART", async () => {
    const directOnlyStock: ContractDetails = {
      contract: {
        conId: 888001,
        symbol: "DIRECT",
        localSymbol: "DIRECT",
        secType: SecType.STK,
        exchange: "IBIS",
        primaryExch: "IBIS",
        currency: "EUR",
      },
      longName: "Direct Venue AG",
      validExchanges: "IBIS,GETTEX",
    } as ContractDetails;
    const directOnlyOpt: ContractDetails = {
      contract: {
        conId: 888002,
        symbol: "DAX",
        localSymbol: "ODAX DEC 26 24000 C",
        secType: SecType.OPT,
        exchange: "EUREX",
        primaryExch: "EUREX",
        currency: "EUR",
      },
      longName: "DAX Index Option",
      validExchanges: "EUREX",
    } as ContractDetails;

    expect(toRoutableContract(directOnlyStock.contract, directOnlyStock.validExchanges)).toMatchObject({
      secType: SecType.STK,
      exchange: "IBIS",
      primaryExch: "IBIS",
    });
    expect(toRoutableContract(directOnlyOpt.contract, directOnlyOpt.validExchanges)).toMatchObject({
      secType: SecType.OPT,
      exchange: "EUREX",
      primaryExch: "EUREX",
    });

    const service = new IbkrGatewayService("ibkr-direct-only");
    const snapshotContracts: Contract[] = [];
    (service as any).connect = async () => {};
    (service as any).api = {
      isConnected: true,
      setMarketDataType() {},
      getContractDetails: async (contract: Contract) => {
        if (contract.symbol === "DIRECT") return [directOnlyStock];
        return [];
      },
      getMarketDataSnapshot: async (contract: Contract) => {
        snapshotContracts.push(contract);
        if (contract.exchange === "SMART") {
          throw new Error("No security definition has been found for the request");
        }
        return new Map([
          [IBApiTickType.LAST, { value: 42.5, ingressTm: 1_700_000_000_000 }],
          [IBApiTickType.CLOSE, { value: 41.0, ingressTm: 1_700_000_000_000 }],
        ]);
      },
    };

    const quote = await service.getQuote("DIRECT", gatewayConfig, "IBIS", {
      brokerId: "ibkr",
      symbol: "DIRECT",
      secType: "STK",
      exchange: "IBIS",
      currency: "EUR",
    });

    expect(snapshotContracts).toHaveLength(1);
    expect(snapshotContracts[0]).toMatchObject({
      conId: 888001,
      symbol: "DIRECT",
      secType: SecType.STK,
      exchange: "IBIS",
    });
    expect(quote).toMatchObject({
      symbol: "DIRECT",
      price: 42.5,
      exchangeName: "IBIS",
      routingExchangeName: "IBIS",
    });
  });

  test("resolves futures local symbols with no broker ref without sending SMART", async () => {
    const service = new IbkrGatewayService("ibkr-noref");
    const detailCalls: Contract[] = [];
    const snapshotCalls: Contract[] = [];

    (service as any).connect = async () => {};
    (service as any).api = {
      isConnected: true,
      setMarketDataType() {},
      getMatchingSymbols: async () => [],
      getContractDetails: async (contract: Contract) => {
        detailCalls.push(contract);
        if (contract.exchange === "SMART") {
          throw new Error("No security definition has been found for the request");
        }
        if (contract.secType === SecType.FUT && contract.localSymbol === "FDXS 20261218 M") {
          return [fdxsDec2026];
        }
        if (contract.secType === SecType.FUT && contract.localSymbol === "ESZ6") {
          return [esDec2026];
        }
        return [];
      },
      getMarketDataSnapshot: async (contract: Contract) => {
        snapshotCalls.push(contract);
        if (contract.exchange === "SMART" || !contract.exchange) {
          throw new Error("No security definition has been found for the request");
        }
        return new Map([
          [IBApiTickType.LAST, { value: contract.symbol === "DAX" ? 23510 : 6120, ingressTm: 1_700_000_000_000 }],
          [IBApiTickType.CLOSE, { value: contract.symbol === "DAX" ? 23400 : 6100, ingressTm: 1_700_000_000_000 }],
        ]);
      },
    };

    const fdxsQuote = await service.getQuote("FDXS 20261218 M", gatewayConfig, "", null);
    const esQuote = await service.getQuote("ESZ6", gatewayConfig, "", null);

    expect(detailCalls.some((c) => c.exchange === "SMART")).toBe(false);
    expect(snapshotCalls).toEqual([
      expect.objectContaining({ conId: 794181939, symbol: "DAX", localSymbol: "FDXS 20261218 M", secType: SecType.FUT, exchange: "EUREX" }),
      expect.objectContaining({ conId: 495512572, symbol: "ES", localSymbol: "ESZ6", secType: SecType.FUT, exchange: "CME" }),
    ]);
    expect(fdxsQuote).toMatchObject({ symbol: "FDXS 20261218 M", price: 23510, exchangeName: "EUREX", instrumentType: "FUTURE" });
    expect(esQuote).toMatchObject({ symbol: "ESZ6", price: 6120, exchangeName: "CME", instrumentType: "FUTURE" });
  });

  test("normalizes expiry dates and splits time/zone suffixes from contract details, refs, and search keys", () => {
    expect(parseIbkrExpiry("20261218 13:00:00 MET")).toEqual({
      date: "20261218",
      time: "13:00:00",
      timeZone: "MET",
    });
    expect(parseIbkrExpiry("20261218 16:00:00 US/Eastern")).toEqual({
      date: "20261218",
      time: "16:00:00",
      timeZone: "US/Eastern",
    });
    expect(parseIbkrExpiry("20261218-13:00:00")).toEqual({
      date: "20261218",
      time: "13:00:00",
    });
    expect(parseIbkrExpiry("2026-12-18 13:00:00 MET")).toEqual({
      date: "20261218",
      time: "13:00:00",
      timeZone: "MET",
    });
    expect(parseIbkrExpiry("202612 13:00:00 MET")).toEqual({
      date: "202612",
      time: "13:00:00",
      timeZone: "MET",
    });
    expect(normalizeIbkrExpiry("20261218")).toBe("20261218");
    expect(normalizeIbkrExpiry("202612")).toBe("202612");
    expect(normalizeIbkrExpiry("2026-12")).toBe("202612");
    expect(normalizeIbkrExpiry("2026121")).toBeUndefined();
    expect(normalizeIbkrExpiry("202612180")).toBeUndefined();
    expect(normalizeIbkrExpiry("20261318")).toBeUndefined();
    expect(normalizeIbkrExpiry("20260230")).toBeUndefined();
    expect(normalizeIbkrExpiry("not-a-date")).toBeUndefined();
    expect(normalizeIbkrExpiry("   ")).toBeUndefined();

    const rawDetail: ContractDetails = {
      contract: {
        conId: 867474049,
        symbol: "DAX",
        localSymbol: "FDXS 20261218 M",
        secType: SecType.FUT,
        exchange: "EUREX",
        currency: "EUR",
        lastTradeDateOrContractMonth: "20261218 13:00:00 MET",
        multiplier: 1,
        tradingClass: "FDXS",
      },
      longName: "Micro-DAX Futures",
      validExchanges: "EUREX",
    } as ContractDetails;

    const normalizedDetail = normalizeIbkrContractDetails(rawDetail);
    expect(normalizedDetail.contract.lastTradeDateOrContractMonth).toBe("20261218");
    expect(normalizedDetail.lastTradeTime).toBe("13:00:00");
    expect(normalizedDetail.timeZoneId).toBe("MET");

    const ref = contractToBrokerRef(rawDetail.contract, "ibkr-1");
    expect(ref.lastTradeDateOrContractMonth).toBe("20261218");
    expect(toRoutableContract(rawDetail.contract, rawDetail.validExchanges).lastTradeDateOrContractMonth).toBe("20261218");
    expect(brokerRefToContract({
      ...ref,
      lastTradeDateOrContractMonth: "20261218 13:00:00 MET",
    }).lastTradeDateOrContractMonth).toBe("20261218");

    expect(buildInstrumentSearchKey({
      providerId: "ibkr",
      symbol: "FDXS 20261218 M",
      name: "Micro-DAX Futures",
      exchange: "EUREX",
      type: "FUT",
      brokerContract: { brokerId: "ibkr", symbol: "DAX", lastTradeDateOrContractMonth: "20261218 13:00:00 MET" },
    })).toBe(buildInstrumentSearchKey({
      providerId: "ibkr",
      symbol: "FDXS 20261218 M",
      name: "Micro-DAX Futures",
      exchange: "EUREX",
      type: "FUT",
      brokerContract: { brokerId: "ibkr", symbol: "DAX", lastTradeDateOrContractMonth: "20261218" },
    }));
  });

  test("strips time/zone suffixes from FDXS 20261218 M details, positions, and saved refs across history, quotes, streams, lookup, and orders", async () => {
    const assertValidOutgoingExpiry = (contract: Contract) => {
      if (contract.lastTradeDateOrContractMonth == null || contract.lastTradeDateOrContractMonth === "") return;
      if (!/^\d{6}(\d{2})?$/.test(contract.lastTradeDateOrContractMonth)) {
        throw new Error(
          `10372 lastTradeDateOrContractMonth: The date entered is invalid (${contract.lastTradeDateOrContractMonth}). The correct format is yyyyMM for a contract month or yyyyMMdd for a date.`,
        );
      }
    };

    const rawFdxsDetails: ContractDetails = {
      contract: {
        conId: 867474049,
        symbol: "DAX",
        localSymbol: "FDXS 20261218 M",
        secType: SecType.FUT,
        exchange: "EUREX",
        currency: "EUR",
        lastTradeDateOrContractMonth: "20261218 13:00:00 MET",
        multiplier: 1,
        tradingClass: "FDXS",
      },
      longName: "Micro-DAX Futures",
      validExchanges: "EUREX",
    } as ContractDetails;

    const service = new IbkrGatewayService("ibkr-expiry");
    const rawApi = createFakeRawApi();
    const recorded = {
      contractDetails: [] as Contract[],
      historicalData: [] as Array<{ contract: Contract; duration: string; barSize: BarSizeSetting }>,
      marketDataSnapshot: [] as Contract[],
      marketDataStream: [] as Contract[],
      tickByTickLast: [] as Contract[],
    };
    let nextOrderId = 801;

    (service as any).connect = async () => {};
    (service as any).api = {
      isConnected: true,
      api: rawApi,
      nextReqId: 9101,
      setMarketDataType() {},
      getMatchingSymbols: async () => [],
      getContractDetails: async (contract: Contract) => {
        assertValidOutgoingExpiry(contract);
        recorded.contractDetails.push(contract);
        if (
          contract.conId === 867474049
          || (contract.secType === SecType.FUT && contract.localSymbol === "FDXS 20261218 M")
          || (contract.secType === SecType.FUT && contract.symbol === "DAX" && contract.tradingClass === "FDXS")
        ) {
          return [rawFdxsDetails];
        }
        return [];
      },
      getPositions: () => of({
        all: new Map([
          ["DU12345", [{
            account: "DU12345",
            contract: {
              conId: 867474049,
              symbol: "DAX",
              localSymbol: "FDXS 20261218 M",
              secType: SecType.FUT,
              exchange: "",
              currency: "EUR",
              lastTradeDateOrContractMonth: "20261218 13:00:00 MET",
              multiplier: 1,
              tradingClass: "FDXS",
            },
            pos: 1,
            avgCost: 23400,
          }]],
        ]),
      }),
      getAccountUpdates: () => of({ all: { portfolio: new Map() } }),
      getAllOpenOrders: async () => [{
        orderId: 777,
        contract: { ...rawFdxsDetails.contract },
        order: { account: "DU12345", action: "BUY", orderType: "LMT", totalQuantity: 1, lmtPrice: 23400, tif: "DAY" },
        orderState: { status: "Submitted" },
      }],
      getExecutionDetails: async () => [{
        contract: { ...rawFdxsDetails.contract },
        execution: { execId: "exec-1", orderId: 777, acctNumber: "DU12345", side: "BOT", shares: 1, price: 23410, exchange: "EUREX" },
      }],
      getHistoricalData: async (
        contract: Contract,
        _end: string,
        duration: string,
        barSize: BarSizeSetting,
      ) => {
        assertValidOutgoingExpiry(contract);
        recorded.historicalData.push({ contract, duration, barSize });
        return [
          { time: "20261201", open: 23300, high: 23450, low: 23250, close: 23400, volume: 850 },
          { time: "20261202", open: 23400, high: 23540, low: 23380, close: 23510, volume: 910 },
        ];
      },
      getMarketDataSnapshot: async (contract: Contract) => {
        assertValidOutgoingExpiry(contract);
        recorded.marketDataSnapshot.push(contract);
        return new Map([
          [IBApiTickType.DELAYED_LAST, { value: 23510, ingressTm: 1_700_000_000_000 }],
          [IBApiTickType.DELAYED_CLOSE, { value: 23400, ingressTm: 1_700_000_000_000 }],
        ]);
      },
      getMarketData: (contract: Contract) => {
        assertValidOutgoingExpiry(contract);
        recorded.marketDataStream.push(contract);
        return of({
          all: new Map([
            [IBApiTickType.DELAYED_LAST, { value: 23515, ingressTm: 1_700_000_005_000 }],
            [IBApiTickType.DELAYED_CLOSE, { value: 23400, ingressTm: 1_700_000_005_000 }],
          ]),
        });
      },
      getTickByTickAllLastDataUpdates: (contract: Contract) => {
        assertValidOutgoingExpiry(contract);
        recorded.tickByTickLast.push(contract);
        return new Subject();
      },
      getNextValidOrderId: async () => nextOrderId++,
    };

    // 1. Entry paths normalize the raw "20261218 13:00:00 MET" payload.
    const searchRows = await service.searchInstruments("FDXS", gatewayConfig);
    expect(searchRows[0]?.brokerContract?.lastTradeDateOrContractMonth).toBe("20261218");

    const positions = await service.getPositions(gatewayConfig);
    expect(positions[0]?.brokerContract?.lastTradeDateOrContractMonth).toBe("20261218");

    const openOrders = await service.listOpenOrders(gatewayConfig);
    expect(openOrders[0]?.contract.lastTradeDateOrContractMonth).toBe("20261218");

    const executions = await service.listExecutions(gatewayConfig);
    expect(executions[0]?.contract.lastTradeDateOrContractMonth).toBe("20261218");

    // 2. Saved profile ref already carrying the legacy time/zone suffix works on every outgoing call.
    const staleSavedRef: BrokerContractRef = {
      brokerId: "ibkr",
      brokerInstanceId: "ibkr-expiry",
      conId: 867474049,
      symbol: "DAX",
      localSymbol: "FDXS 20261218 M",
      secType: "FUT",
      exchange: "EUREX",
      currency: "EUR",
      lastTradeDateOrContractMonth: "20261218 13:00:00 MET",
      multiplier: "1",
      tradingClass: "FDXS",
    };

    const histRange = await service.getPriceHistory("FDXS 20261218 M", gatewayConfig, "EUREX", "5Y", staleSavedRef);
    const histResolution = await service.getPriceHistoryForResolution("FDXS 20261218 M", gatewayConfig, "EUREX", "ALL", "1wk", staleSavedRef);
    const histMonthly = await service.getPriceHistoryForResolution("FDXS 20261218 M", gatewayConfig, "EUREX", "ALL", "1mo", staleSavedRef);
    const histDetailed = await service.getDetailedPriceHistory(
      "FDXS 20261218 M",
      gatewayConfig,
      "EUREX",
      new Date("2026-11-01T00:00:00Z"),
      new Date("2026-12-02T00:00:00Z"),
      "1d",
      staleSavedRef,
    );
    // Also verify the no-ref direct lookup path (adding series by hand without a stored ref).
    const histNoRef = await service.getPriceHistoryForResolution("FDXS 20261218 M", gatewayConfig, "EUREX", "1M", "1d", null);

    expect(histRange).toHaveLength(2);
    expect(histResolution).toHaveLength(2);
    expect(histMonthly).toHaveLength(2);
    expect(histDetailed).toHaveLength(2);
    expect(histNoRef).toHaveLength(2);

    const quote = await service.getQuote("FDXS 20261218 M", gatewayConfig, "EUREX", staleSavedRef);
    expect(quote.price).toBe(23510);

    const streamed: any[] = [];
    const unsubscribe = service.subscribeQuotes(
      gatewayConfig,
      [{ symbol: "FDXS 20261218 M", exchange: "EUREX", context: { instrument: staleSavedRef } }],
      (_target, q) => streamed.push(q),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    unsubscribe();
    expect(streamed.length).toBeGreaterThan(0);

    await service.previewOrder(gatewayConfig, {
      accountId: "DU12345",
      action: "BUY",
      orderType: "LMT",
      quantity: 1,
      limitPrice: 23500,
      tif: "DAY",
      contract: staleSavedRef,
    });
    await service.placeOrder(gatewayConfig, {
      accountId: "DU12345",
      action: "BUY",
      orderType: "LMT",
      quantity: 1,
      limitPrice: 23500,
      tif: "DAY",
      contract: staleSavedRef,
    });
    await service.modifyOrder(gatewayConfig, 802, {
      accountId: "DU12345",
      action: "BUY",
      orderType: "LMT",
      quantity: 2,
      limitPrice: 23510,
      tif: "DAY",
      contract: staleSavedRef,
    });

    // 3. No-conId saved ref with time/zone suffix matches during fallback lookup, while mismatched expiry still fails closed.
    const { conId: _dropped, ...noConIdStaleRef } = staleSavedRef;
    const noConIdOrder = await service.placeOrder(gatewayConfig, {
      accountId: "DU12345",
      action: "BUY",
      orderType: "MKT",
      quantity: 1,
      tif: "DAY",
      contract: noConIdStaleRef,
    });
    expect(noConIdOrder.orderId).toBe(803);

    expect(recorded.historicalData).toHaveLength(5);
    expect(recorded.historicalData.every((r) => r.contract.lastTradeDateOrContractMonth === "20261218")).toBe(true);
    expect(recorded.marketDataSnapshot.every((c) => c.lastTradeDateOrContractMonth === "20261218")).toBe(true);
    expect(recorded.marketDataStream.every((c) => c.lastTradeDateOrContractMonth === "20261218")).toBe(true);
    expect(recorded.tickByTickLast.every((c) => c.lastTradeDateOrContractMonth === "20261218")).toBe(true);
    expect(rawApi.tickByTickRequests.every((r) => r.contract.lastTradeDateOrContractMonth === "20261218")).toBe(true);
    expect(rawApi.placedOrders).toHaveLength(4);
    expect(rawApi.placedOrders.every((r) => r.contract.lastTradeDateOrContractMonth === "20261218")).toBe(true);
  });

  test("normalizes time/zone expiry suffixes on OPT and FOP contracts across details, history, quotes, and orders", async () => {
    const rawOptDetails: ContractDetails = {
      contract: {
        conId: 991001,
        symbol: "DAX",
        localSymbol: "ODAX DEC 26 24000 C",
        secType: SecType.OPT,
        exchange: "EUREX",
        primaryExch: "EUREX",
        currency: "EUR",
        lastTradeDateOrContractMonth: "20261218 13:00:00 MET",
        right: OptionType.Call,
        strike: 24000,
        multiplier: 5,
        tradingClass: "ODAX",
      },
      longName: "DAX Index Option",
      validExchanges: "EUREX",
    } as ContractDetails;
    const rawFopDetails: ContractDetails = {
      contract: {
        conId: 991002,
        symbol: "ES",
        localSymbol: "ESZ6 C6000",
        secType: SecType.FOP,
        exchange: "CME",
        currency: "USD",
        lastTradeDateOrContractMonth: "20261218 08:30:00 US/Central",
        right: OptionType.Call,
        strike: 6000,
        multiplier: 50,
        tradingClass: "ES",
      },
      longName: "E-Mini S&P 500 Futures Option",
      validExchanges: "CME",
    } as ContractDetails;

    const service = new IbkrGatewayService("ibkr-opt-fop");
    const rawApi = createFakeRawApi();
    const seenContracts: Contract[] = [];
    let nextOrderId = 901;

    (service as any).connect = async () => {};
    (service as any).api = {
      isConnected: true,
      api: rawApi,
      setMarketDataType() {},
      getContractDetails: async (contract: Contract) => {
        seenContracts.push(contract);
        if (contract.conId === 991001 || contract.localSymbol === "ODAX DEC 26 24000 C") return [rawOptDetails];
        if (contract.conId === 991002 || contract.localSymbol === "ESZ6 C6000") return [rawFopDetails];
        return [];
      },
      getHistoricalData: async (contract: Contract) => {
        seenContracts.push(contract);
        return [{ time: "20261202", open: 100, high: 110, low: 95, close: 105, volume: 12 }];
      },
      getMarketDataSnapshot: async (contract: Contract) => {
        seenContracts.push(contract);
        return new Map([
          [IBApiTickType.DELAYED_LAST, { value: 105, ingressTm: 1_700_000_000_000 }],
          [IBApiTickType.DELAYED_CLOSE, { value: 100, ingressTm: 1_700_000_000_000 }],
        ]);
      },
      getNextValidOrderId: async () => nextOrderId++,
      getAllOpenOrders: async () => [],
    };

    const optRef: BrokerContractRef = {
      brokerId: "ibkr",
      conId: 991001,
      symbol: "DAX",
      localSymbol: "ODAX DEC 26 24000 C",
      secType: "OPT",
      exchange: "EUREX",
      currency: "EUR",
      lastTradeDateOrContractMonth: "20261218 13:00:00 MET",
      right: "C",
      strike: 24000,
      multiplier: "5",
      tradingClass: "ODAX",
    };
    const fopRef: BrokerContractRef = {
      brokerId: "ibkr",
      conId: 991002,
      symbol: "ES",
      localSymbol: "ESZ6 C6000",
      secType: "FOP",
      exchange: "",
      currency: "USD",
      lastTradeDateOrContractMonth: "20261218 08:30:00 US/Central",
      right: "C",
      strike: 6000,
      multiplier: "50",
      tradingClass: "ES",
    };

    await service.getQuote("ODAX DEC 26 24000 C", gatewayConfig, "EUREX", optRef);
    await service.getPriceHistory("ODAX DEC 26 24000 C", gatewayConfig, "EUREX", "1M", optRef);
    await service.placeOrder(gatewayConfig, {
      accountId: "DU12345",
      action: "BUY",
      orderType: "LMT",
      quantity: 1,
      limitPrice: 100,
      tif: "DAY",
      contract: optRef,
    });

    await service.getQuote("ESZ6 C6000", gatewayConfig, "", fopRef);
    await service.getPriceHistory("ESZ6 C6000", gatewayConfig, "", "1M", fopRef);
    await service.placeOrder(gatewayConfig, {
      accountId: "DU12345",
      action: "BUY",
      orderType: "LMT",
      quantity: 1,
      limitPrice: 100,
      tif: "DAY",
      contract: fopRef,
    });

    const expiryContracts = [
      ...seenContracts.filter((c) => c.lastTradeDateOrContractMonth !== undefined),
      ...rawApi.placedOrders.map((r) => r.contract),
    ];
    expect(expiryContracts.length).toBeGreaterThanOrEqual(6);
    expect(expiryContracts.every((c) => c.lastTradeDateOrContractMonth === "20261218")).toBe(true);
    expect(rawApi.placedOrders[1]?.contract.exchange).toBe("CME");
  });

  test("encodes a valid yyyyMMdd expiry in the TWS REQ_HISTORICAL_DATA wire frame", async () => {
    const { Encoder } = await import("@stoqey/ib/dist/core/io/encoder");
    const sentFrames: unknown[][] = [];
    const encoder = new Encoder({
      serverVersion: 176,
      sendMsg: (...args: unknown[]) => {
        const flat = args.flat(2);
        sentFrames.push(flat);
      },
      emitError: (message: string) => {
        throw new Error(message);
      },
    } as any);

    const normalized = brokerRefToContract({
      brokerId: "ibkr",
      conId: 867474049,
      symbol: "DAX",
      localSymbol: "FDXS 20261218 M",
      secType: "FUT",
      exchange: "EUREX",
      currency: "EUR",
      lastTradeDateOrContractMonth: "20261218 13:00:00 MET",
      multiplier: "1",
      tradingClass: "FDXS",
    });

    encoder.reqHistoricalData(
      411,
      normalized,
      "",
      "10 Y",
      BarSizeSetting.WEEKS_ONE,
      WhatToShow.TRADES,
      1,
      1,
      false,
    );

    expect(sentFrames).toHaveLength(1);
    const frame = sentFrames[0]!;
    expect(frame[0]).toBe(20);
    expect(frame[1]).toBe(411);
    expect(frame[2]).toBe(867474049);
    expect(frame[3]).toBe("DAX");
    expect(frame[4]).toBe(SecType.FUT);
    expect(frame[5]).toBe("20261218");
    expect(frame[9]).toBe("EUREX");
    expect(frame[12]).toBe("FDXS 20261218 M");
    expect(frame[13]).toBe("FDXS");
  });

  test("rejects an explicit invalid expiry on a no-conId futures ref before chain resolution and never submits another maturity", async () => {
    const esJun2026 = makeFutureDetails({
      conId: 495512570,
      symbol: "ES",
      localSymbol: "ESM6",
      tradingClass: "ES",
      exchange: "CME",
      currency: "USD",
      expiry: "20260619",
      longName: "E-mini S&P 500",
      multiplier: 50,
    });
    const esSep2026 = makeFutureDetails({
      conId: 495512571,
      symbol: "ES",
      localSymbol: "ESU6",
      tradingClass: "ES",
      exchange: "CME",
      currency: "USD",
      expiry: "20260918",
      longName: "E-mini S&P 500",
      multiplier: 50,
    });
    const esDec2026WithSuffix: ContractDetails = {
      ...esDec2026,
      contract: {
        ...esDec2026.contract,
        lastTradeDateOrContractMonth: "20261218 16:00:00 US/Central",
      },
    };

    const invalidRef: BrokerContractRef = {
      brokerId: "ibkr",
      symbol: "ES",
      secType: "FUT",
      exchange: "CME",
      currency: "USD",
      lastTradeDateOrContractMonth: "2026121",
    };
    const validSuffixRef: BrokerContractRef = {
      brokerId: "ibkr",
      symbol: "ES",
      secType: "FUT",
      exchange: "CME",
      currency: "USD",
      lastTradeDateOrContractMonth: "20261218 16:00:00 US/Central",
    };

    // Absent expiry remains undefined; explicit invalid expiry throws.
    expect(brokerRefToContract({
      brokerId: "ibkr",
      symbol: "AAPL",
      secType: "STK",
      exchange: "SMART",
      currency: "USD",
    }).lastTradeDateOrContractMonth).toBeUndefined();
    expect(brokerRefToContract({
      brokerId: "ibkr",
      symbol: "AAPL",
      secType: "STK",
      exchange: "SMART",
      currency: "USD",
      lastTradeDateOrContractMonth: "   ",
    }).lastTradeDateOrContractMonth).toBeUndefined();
    expect(() => brokerRefToContract(invalidRef)).toThrow(/Invalid IBKR contract expiry "2026121"/);
    expect(brokerRefToContract(validSuffixRef).lastTradeDateOrContractMonth).toBe("20261218");

    const service = new IbkrGatewayService("ibkr-invalid-expiry");
    const rawApi = createFakeRawApi();
    const detailCalls: Contract[] = [];
    let nextOrderId = 950;

    (service as any).connect = async () => {};
    (service as any).api = {
      isConnected: true,
      api: rawApi,
      setMarketDataType() {},
      getContractDetails: async (contract: Contract) => {
        detailCalls.push(contract);
        if (contract.secType === SecType.FUT && contract.symbol === "ES") {
          if (!contract.lastTradeDateOrContractMonth) {
            // An expiry-less chain query returns multiple maturities with ESM6 first.
            return [esJun2026, esSep2026, esDec2026WithSuffix];
          }
          if (contract.lastTradeDateOrContractMonth === "20261218") {
            return [esDec2026WithSuffix];
          }
        }
        return [];
      },
      getNextValidOrderId: async () => nextOrderId++,
      getAllOpenOrders: async () => [],
    };

    const invalidOrderRequest = {
      accountId: "DU12345",
      action: "BUY" as const,
      orderType: "LMT" as const,
      quantity: 1,
      limitPrice: 6000,
      tif: "DAY" as const,
      contract: invalidRef,
    };

    await expect(service.previewOrder(gatewayConfig, invalidOrderRequest)).rejects.toThrow(
      /Invalid IBKR contract expiry "2026121"/,
    );
    await expect(service.placeOrder(gatewayConfig, invalidOrderRequest)).rejects.toThrow(
      /Invalid IBKR contract expiry "2026121"/,
    );
    await expect(service.modifyOrder(gatewayConfig, 950, invalidOrderRequest)).rejects.toThrow(
      /Invalid IBKR contract expiry "2026121"/,
    );

    expect(detailCalls).toHaveLength(0);
    expect(rawApi.placedOrders).toHaveLength(0);

    // Valid time/zone suffix on the same no-conId ref still resolves ESZ6 and submits cleanly.
    const validOrderRequest = {
      ...invalidOrderRequest,
      contract: validSuffixRef,
    };
    const preview = await service.previewOrder(gatewayConfig, validOrderRequest);
    const placed = await service.placeOrder(gatewayConfig, validOrderRequest);
    const modified = await service.modifyOrder(gatewayConfig, placed.orderId, {
      ...validOrderRequest,
      quantity: 2,
    });

    expect(preview.commission).toBe(1.25);
    expect(placed.orderId).toBe(951);
    expect(modified.orderId).toBe(951);
    expect(detailCalls.every((c) => c.lastTradeDateOrContractMonth === "20261218")).toBe(true);
    expect(rawApi.placedOrders).toHaveLength(3);
    expect(rawApi.placedOrders.every((r) => (
      r.contract.conId === 495512572
      && r.contract.localSymbol === "ESZ6"
      && r.contract.exchange === "CME"
      && r.contract.lastTradeDateOrContractMonth === "20261218"
    ))).toBe(true);
  });
});
