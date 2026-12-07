import { afterEach, describe, expect, test } from "bun:test";
import type { BrokerInstanceConfig } from "gloomberb/types/config";
import type { TickerRecord } from "gloomberb/types/ticker";
import type { BrokerOrder } from "gloomberb/types/trading";
import { normalizeIbkrConfig } from "gloom-ibkr/config";
import { buildTradeOrderRequest } from "../trade/tab/order-request";
import {
  clearTradingDraft,
  getTradeTicketState,
  loadOrderIntoDraft,
  normalizeContract,
  prefillTradeFromTicker,
  removeBrokerInstanceFromTradingState,
  setTradeTicketInstrument,
} from "./state";

function createTicker(symbol: string, brokerInstanceId?: string): TickerRecord {
  return {
    metadata: {
      ticker: symbol,
      exchange: "NASDAQ",
      currency: "USD",
      name: symbol,
      assetCategory: "STK",
      portfolios: [],
      watchlists: [],
      positions: [],
      broker_contracts: brokerInstanceId ? [{
        brokerId: "ibkr",
        brokerInstanceId,
        symbol,
        localSymbol: symbol,
        secType: "STK",
        exchange: "SMART",
        currency: "USD",
      }] : [],
      custom: {},
      tags: [],
    },
  };
}

afterEach(() => {
  clearTradingDraft();
});

describe("ibkr trading state", () => {
  test("keeps separate ticket drafts per ticker", () => {
    const amd = createTicker("AMD", "ibkr-paper");
    const aapl = createTicker("AAPL", "ibkr-paper");

    prefillTradeFromTicker(amd, "BUY");
    prefillTradeFromTicker(aapl, "SELL");

    expect(getTradeTicketState("AMD", amd).draft.action).toBe("BUY");
    expect(getTradeTicketState("AAPL", aapl).draft.action).toBe("SELL");
    expect(getTradeTicketState("AMD", amd).draft.contract.symbol).toBe("AMD");
    expect(getTradeTicketState("AAPL", aapl).draft.contract.symbol).toBe("AAPL");
  });

  test("loads an order into only the targeted ticker ticket", () => {
    const amd = createTicker("AMD", "ibkr-paper");
    const aapl = createTicker("AAPL", "ibkr-paper");

    prefillTradeFromTicker(amd, "BUY");
    prefillTradeFromTicker(aapl, "BUY");

    const order: BrokerOrder = {
      orderId: 101,
      brokerInstanceId: "ibkr-paper",
      accountId: "DU12345",
      status: "Submitted",
      action: "SELL",
      orderType: "LMT",
      quantity: 4,
      filled: 0,
      remaining: 4,
      limitPrice: 123.45,
      tif: "DAY",
      updatedAt: Date.now(),
      contract: {
        brokerId: "ibkr",
        brokerInstanceId: "ibkr-paper",
        symbol: "AMD",
        localSymbol: "AMD",
        secType: "STK",
        exchange: "SMART",
        currency: "USD",
      },
    };

    loadOrderIntoDraft("AMD", order, amd);

    expect(getTradeTicketState("AMD", amd).editingOrderId).toBe(101);
    expect(getTradeTicketState("AMD", amd).draft.action).toBe("SELL");
    expect(getTradeTicketState("AAPL", aapl).editingOrderId).toBeUndefined();
    expect(getTradeTicketState("AAPL", aapl).draft.action).toBe("BUY");
  });

  test("removes broker-linked ticket metadata only for the removed instance", () => {
    const amd = createTicker("AMD", "ibkr-paper");
    const aapl = createTicker("AAPL", "ibkr-live");

    prefillTradeFromTicker(amd, "BUY");
    prefillTradeFromTicker(aapl, "SELL");

    removeBrokerInstanceFromTradingState("ibkr-paper");

    expect(getTradeTicketState("AMD", amd).brokerInstanceId).toBeUndefined();
    expect(getTradeTicketState("AMD", amd).draft.contract.brokerInstanceId).toBeUndefined();
    expect(getTradeTicketState("AAPL", aapl).brokerInstanceId).toBe("ibkr-live");
    expect(getTradeTicketState("AAPL", aapl).draft.contract.brokerInstanceId).toBe("ibkr-live");
  });

  test("does not default futures contracts to SMART or USD when building a trade ticket", () => {
    const fdxsWithoutRef: TickerRecord = {
      metadata: {
        ticker: "FDXS 20261218 M",
        exchange: "",
        currency: "",
        name: "Micro-DAX Futures",
        assetCategory: "FUT",
        portfolios: [],
        watchlists: [],
        positions: [],
        broker_contracts: [],
        custom: {},
        tags: [],
      },
    };

    expect(normalizeContract(fdxsWithoutRef)).toMatchObject({
      symbol: "FDXS 20261218 M",
      localSymbol: "FDXS 20261218 M",
      secType: "FUT",
      exchange: undefined,
      currency: undefined,
    });

    setTradeTicketInstrument("FDXS 20261218 M", {
      providerId: "ibkr",
      symbol: "FDXS 20261218 M",
      name: "Micro-DAX Futures (Dec 2026)",
      exchange: "EUREX",
      type: "FUT",
      currency: "EUR",
    }, fdxsWithoutRef);

    expect(getTradeTicketState("FDXS 20261218 M", fdxsWithoutRef).draft.contract).toMatchObject({
      symbol: "FDXS 20261218 M",
      secType: "FUT",
      exchange: "EUREX",
      currency: "EUR",
    });
  });

  test("strips time/zone suffixes from stored broker contract expiries when building a trade ticket", () => {
    const fdxsSaved: TickerRecord = {
      metadata: {
        ticker: "FDXS 20261218 M",
        exchange: "EUREX",
        currency: "EUR",
        name: "Micro-DAX Futures (Dec 2026)",
        assetCategory: "FUT",
        portfolios: [],
        watchlists: [],
        positions: [],
        broker_contracts: [{
          brokerId: "ibkr",
          brokerInstanceId: "ibkr-live",
          conId: 867474049,
          symbol: "DAX",
          localSymbol: "FDXS 20261218 M",
          secType: "FUT",
          exchange: "EUREX",
          currency: "EUR",
          lastTradeDateOrContractMonth: "20261218 13:00:00 MET",
          multiplier: "1",
          tradingClass: "FDXS",
        }],
        custom: {},
        tags: [],
      },
    };

    expect(normalizeContract(fdxsSaved).lastTradeDateOrContractMonth).toBe("20261218");
    prefillTradeFromTicker(fdxsSaved, "BUY");
    expect(getTradeTicketState("FDXS 20261218 M", fdxsSaved).draft.contract.lastTradeDateOrContractMonth).toBe("20261218");
  });

  test("preserves explicit invalid expiry in ticket state and rejects it when building an order request", () => {
    const esInvalidExpiry: TickerRecord = {
      metadata: {
        ticker: "ES",
        exchange: "CME",
        currency: "USD",
        name: "E-mini S&P 500",
        assetCategory: "FUT",
        portfolios: [],
        watchlists: [],
        positions: [],
        broker_contracts: [{
          brokerId: "ibkr",
          brokerInstanceId: "ibkr-live",
          symbol: "ES",
          secType: "FUT",
          exchange: "CME",
          currency: "USD",
          lastTradeDateOrContractMonth: "2026121",
        }],
        custom: {},
        tags: [],
      },
    };

    expect(normalizeContract(esInvalidExpiry).lastTradeDateOrContractMonth).toBe("2026121");
    prefillTradeFromTicker(esInvalidExpiry, "BUY");
    const ticketState = getTradeTicketState("ES", esInvalidExpiry);
    expect(ticketState.draft.contract.lastTradeDateOrContractMonth).toBe("2026121");

    const selectedInstance: BrokerInstanceConfig = {
      id: "ibkr-live",
      brokerType: "ibkr",
      label: "Live",
      connectionMode: "gateway",
      config: { connectionMode: "gateway", gateway: { host: "127.0.0.1", port: 4002, clientId: 1 } },
      enabled: true,
    };
    const request = buildTradeOrderRequest({
      currentAccountId: "DU12345",
      gatewayRequiredMessage: "Connect Gateway first.",
      isGatewayMode: true,
      normalizedConfig: normalizeIbkrConfig(selectedInstance.config),
      selectedInstance,
      symbol: "ES",
      ticketState,
      ticker: esInvalidExpiry,
    });

    expect(request).toBeNull();
    expect(getTradeTicketState("ES", esInvalidExpiry).lastError).toMatch(/Invalid IBKR contract expiry "2026121"/);
  });
});
