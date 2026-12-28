import { afterEach, expect, test } from "bun:test";
import { act, useReducer } from "react";
import { Box } from "gloomberb/ui";
import {
  PaneFooterBar,
  PaneFooterProvider,
  TestDialogProvider,
  TestPaneProvider,
  appReducer,
  createInitialState,
  createTestPaneConfig,
  createTestPluginRuntime,
  emitKeypress,
  settleFrame,
  testRender,
} from "gloomberb/test-support";
import type { BrokerInstanceConfig } from "gloomberb/types/config";
import type { IbkrSnapshot } from "gloom-ibkr/gateway-types";
import { ibkrGatewayManager } from "../gateway/service";
import type { DepthContract, DepthSnapshot } from "../gateway/depth";
import { clearTradingDraft } from "./state";
import { TradingPane } from "./pane";

const PANE_ID = "ibkr-trading:test";
const INSTANCE_ID = "ibkr-paper";

let setup: Awaited<ReturnType<typeof testRender>> | undefined;

function createGatewayInstance(): BrokerInstanceConfig {
  return {
    id: INSTANCE_ID,
    brokerType: "ibkr",
    label: "Paper",
    connectionMode: "gateway",
    config: { connectionMode: "gateway", gateway: { host: "127.0.0.1", port: 4002, clientId: 1 } },
    enabled: true,
  };
}

const SNAPSHOT: IbkrSnapshot = {
  status: { state: "connected", updatedAt: Date.now() },
  accounts: [{ accountId: "DU123456", name: "DU123456", currency: "USD", netLiquidation: 125000, buyingPower: 500000 }],
  openOrders: [{
    orderId: 42,
    brokerInstanceId: INSTANCE_ID,
    accountId: "DU123456",
    status: "Submitted",
    action: "BUY",
    orderType: "LMT",
    quantity: 10,
    filled: 0,
    remaining: 10,
    limitPrice: 190.5,
    updatedAt: Date.now(),
    contract: { brokerId: "ibkr", brokerInstanceId: INSTANCE_ID, symbol: "AAPL", localSymbol: "AAPL", secType: "STK", exchange: "SMART", currency: "USD" },
  }],
  executions: [],
};

/** A connected service that answers from SNAPSHOT and records cancels instead of sending them; `refuse` makes IBKR refuse them. */
function stubGateway(cancelled: number[], refuse?: string): void {
  const service = ibkrGatewayManager.getService(INSTANCE_ID) as any;
  service.getSnapshot = () => SNAPSHOT;
  service.subscribe = () => () => {};
  service.connect = async () => {};
  service.getAccounts = async () => SNAPSHOT.accounts;
  service.listOpenOrders = async () => SNAPSHOT.openOrders;
  service.listExecutions = async () => [];
  service.subscribeDepth = (_config: unknown, _conId: number, onDepth: (depth: DepthSnapshot) => void) => {
    onDepth({ state: "live", bids: [{ price: 190.4, size: 300, total: 300 }], asks: [{ price: 190.6, size: 200, total: 200 }] });
    return () => {};
  };
  service.cancelOrder = async (_config: unknown, orderId: number) => {
    cancelled.push(orderId);
    if (refuse) throw new Error(refuse);
  };
}

const toasts: string[] = [];

function createHarnessState(paneState: Record<string, unknown>) {
  const config = {
    ...createTestPaneConfig("/tmp/gloom-ibkr-gateway-console", { instanceId: PANE_ID, paneId: "ibkr-trading", binding: { kind: "none" } }),
    brokerInstances: [createGatewayInstance()],
  };
  const state = Object.entries(paneState).reduce(
    (current, [key, value]) => appReducer(current, { type: "UPDATE_PLUGIN_PANE_STATE", paneId: PANE_ID, pluginId: "ibkr-gateway", key, value }),
    createInitialState(config),
  );
  state.focusedPaneId = PANE_ID;
  return state;
}

function Harness({ paneState = {} }: { paneState?: Record<string, unknown> }) {
  const [state, dispatch] = useReducer(appReducer, paneState, createHarnessState);
  return (
    <TestDialogProvider>
      <TestPaneProvider
        state={state}
        dispatch={dispatch}
        paneId={PANE_ID}
        pluginId="ibkr-gateway"
        runtime={createTestPluginRuntime({ notify: (notification) => { toasts.push(notification.body ?? ""); } })}
      >
        <PaneFooterProvider>
          {(footer) => (
            <Box width={84} height={20} flexDirection="column">
              <Box height={19}><TradingPane paneId={PANE_ID} paneType="ibkr-trading" focused width={84} height={19} /></Box>
              <PaneFooterBar footer={footer} width={84} focused />
            </Box>
          )}
        </PaneFooterProvider>
      </TestPaneProvider>
    </TestDialogProvider>
  );
}

afterEach(async () => {
  if (setup) {
    await act(async () => { setup!.renderer.destroy(); });
    setup = undefined;
  }
  clearTradingDraft();
  toasts.length = 0;
  await ibkrGatewayManager.removeInstance(INSTANCE_ID);
});

test("asks before cancelling an open order and cancels only once confirmed", async () => {
  const cancelled: number[] = [];
  stubGateway(cancelled);

  await act(async () => { setup = await testRender(<Harness />, { width: 84, height: 20 }); });
  await settleFrame(setup!);
  expect(setup!.captureCharFrame()).toContain("[c]ancel");

  await emitKeypress(setup!, { name: "c", sequence: "c" });
  await settleFrame(setup!);
  expect(setup!.captureCharFrame()).toContain("Cancel order 42?");

  await emitKeypress(setup!, { name: "escape", sequence: "\u001b" });
  await settleFrame(setup!);
  expect(setup!.captureCharFrame()).not.toContain("Cancel order 42?");
  expect(cancelled).toEqual([]);

  await emitKeypress(setup!, { name: "c", sequence: "c" });
  await settleFrame(setup!);
  await emitKeypress(setup!, { name: "return", sequence: "\r" });
  await settleFrame(setup!);
  expect(cancelled).toEqual([42]);
});

test("a cancel IBKR refuses is said on the order's row and under the table, not in the footer or a toast", async () => {
  const cancelled: number[] = [];
  stubGateway(cancelled, "Order 42 cannot be cancelled: already filled.");

  await act(async () => { setup = await testRender(<Harness />, { width: 84, height: 20 }); });
  await settleFrame(setup!);
  await emitKeypress(setup!, { name: "c", sequence: "c" });
  await settleFrame(setup!);
  await emitKeypress(setup!, { name: "return", sequence: "\r" });
  await settleFrame(setup!);
  await settleFrame(setup!);

  const lines = setup!.captureCharFrame().split("\n");
  expect(cancelled).toEqual([42]);
  expect(lines.find((line) => line.includes("AAPL"))).toContain("Cancel failed");
  // The full reason under the table, once; the footer (the last line) keeps the profile's state.
  expect(lines.filter((line) => line.includes("already filled")).length).toBe(1);
  expect(lines.at(-1)).not.toContain("already filled");
  expect(toasts).toEqual([]);
});

test("the order keys do nothing while the Depth tab is up, with a working order behind it", async () => {
  const cancelled: number[] = [];
  stubGateway(cancelled);
  const contract: DepthContract = { conId: 265598, symbol: "AAPL", secType: "STK", name: "APPLE INC", exchange: "NASDAQ", currency: "USD" };

  await act(async () => {
    setup = await testRender(<Harness paneState={{ tab: "depth", depthContracts: [contract] }} />, { width: 84, height: 20 });
  });
  await settleFrame(setup!);
  const book = setup!.captureCharFrame();
  expect(book).toContain("190.40");
  expect(book).not.toContain("[c]ancel");
  expect(book).not.toContain("[m]odify");

  // Enter twice: a confirm that opened on `c` would take the second one.
  for (const [name, sequence] of [["m", "m"], ["c", "c"], ["return", "\r"], ["return", "\r"]] as const) {
    await emitKeypress(setup!, { name, sequence });
    await settleFrame(setup!);
  }
  expect(setup!.captureCharFrame()).toBe(book);
  expect(cancelled).toEqual([]);
  expect(toasts).toEqual([]);
});

test("coming back to the Depth tab starts from an empty book, not the last one", async () => {
  stubGateway([]);
  const service = ibkrGatewayManager.getService(INSTANCE_ID);
  const live = service.subscribeDepth;
  const contract: DepthContract = { conId: 265598, symbol: "AAPL", secType: "STK", name: "APPLE INC", exchange: "NASDAQ", currency: "USD" };
  await act(async () => {
    setup = await testRender(<Harness paneState={{ tab: "depth", depthContracts: [contract] }} />, { width: 84, height: 20 });
  });
  await settleFrame(setup!);
  expect(setup!.captureCharFrame()).toContain("190.40");

  let asked = 0;
  service.subscribeDepth = () => { asked += 1; return () => {}; };
  for (const key of ["h", "l"]) {
    await emitKeypress(setup!, { name: key, sequence: key });
    await settleFrame(setup!);
  }
  service.subscribeDepth = live;
  expect(asked).toBe(1);
  expect(setup!.captureCharFrame()).not.toContain("190.40");
  expect(setup!.captureCharFrame()).toContain("Loading order book");
});
