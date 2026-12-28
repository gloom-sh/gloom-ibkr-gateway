import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  DataTableView,
  type DataTableBodyStatus,
  type DataTableCell,
  type DataTableColumn,
  QueryBar,
  type QueryBarFilter,
  type QueryBarSelectFilter,
  type SelectControl,
} from "gloomberb/components";
import { useDialog, type PromptContext } from "gloomberb/dialog";
import { formatMarketPrice, formatMarketQuantity } from "gloomberb/market-data";
import { usePaneVisible, usePluginPaneState } from "gloomberb/react";
import { blendHex, colors } from "gloomberb/theme";
import { Box, Text } from "gloomberb/ui";
import { ChoiceDialog, InputDialog } from "gloom-ibkr/dialogs";
import type { IbkrGatewayConfig } from "gloom-ibkr/gateway-types";
import {
  depthContractTerms,
  depthContractsFromSearch,
  describeDepthContract,
  type DepthContract,
  type DepthLevel,
  type DepthSnapshot,
} from "../gateway/depth";
import type { ibkrGatewayManager } from "../gateway/service";
import { isFuturesGenericTicker } from "../trade/generic";
import { setTradingBusy, setTradingMessage } from "./state";

const FIND = "find";
const SAVED_LIMIT = 6;
const NO_CONTRACTS: DepthContract[] = [];

export interface DepthTab {
  contract: DepthContract | null;
  /** The book for `contract`, never the one before it. */
  snapshot: DepthSnapshot | null;
  filter: QueryBarSelectFilter;
  choose: () => void;
  retry: () => void;
  /** Enter: the button the body shows when there is no book, and nothing while there is one. */
  pressButton: () => void;
}

/** The Depth tab's contract and its book. The book is only asked for while the tab is on screen. */
export function useDepthTab({ active, gateway, instanceId, service }: {
  active: boolean;
  gateway?: IbkrGatewayConfig;
  instanceId?: string;
  service: ReturnType<typeof ibkrGatewayManager.getService> | null;
}): DepthTab {
  const dialog = useDialog();
  const visible = usePaneVisible();
  const [contracts, setContracts] = usePluginPaneState<DepthContract[]>("depthContracts", NO_CONTRACTS);
  const contract = contracts[0] ?? null;
  const [attempt, setAttempt] = useState(0);
  const [book, setBook] = useState<{ key: string; snapshot: DepthSnapshot } | null>(null);
  const control = useRef<SelectControl | null>(null);

  const key = active && visible && gateway && service && contract
    ? `${instanceId}:${contract.conId}:${attempt}`
    : null;
  useEffect(() => {
    if (!key || !gateway || !service || !contract) return;
    const stop = service.subscribeDepth(gateway, contract.conId, (snapshot) => setBook({ key, snapshot }));
    return () => {
      stop();
      // The same key comes back with the tab, and must not bring these rows with it.
      setBook(null);
    };
  }, [key]);

  const select = useCallback((next: DepthContract) => {
    setContracts([next, ...contracts.filter((entry) => entry.conId !== next.conId)].slice(0, SAVED_LIMIT));
  }, [contracts, setContracts]);

  const find = useCallback(async () => {
    if (!gateway || !service) return;
    const query = await dialog.prompt<string>({
      content: (ctx: PromptContext<string>) => (
        <InputDialog
          {...ctx}
          step={{ key: "query", type: "text", label: "Find Contract", placeholder: "AAPL, ES, ESH7", body: ["A stock, a future's root, or one month of it."] }}
        />
      ),
    }).catch(() => undefined);
    if (!query) return;
    if (isFuturesGenericTicker(query)) {
      setTradingMessage(undefined, `${query.toUpperCase()} is a generic series, not a contract. Search its root and pick a month.`);
      return;
    }

    let found: DepthContract[];
    setTradingBusy(true);
    try {
      await service.connect(gateway);
      found = depthContractsFromSearch(await service.searchInstruments(query, gateway)).slice(0, 12);
    } catch (error: any) {
      setTradingMessage(undefined, error?.message || "Failed to search IBKR contracts.");
      return;
    } finally {
      setTradingBusy(false);
    }
    if (found.length === 0) {
      setTradingMessage(undefined, `No stock or dated future matched "${query}".`);
      return;
    }
    setTradingMessage(undefined, undefined);
    const picked = await dialog.prompt<string>({
      content: (ctx: PromptContext<string>) => (
        <ChoiceDialog
          {...ctx}
          title="Choose Contract"
          choices={found.map((entry) => ({ id: String(entry.conId), label: entry.symbol, description: describeDepthContract(entry) }))}
        />
      ),
    }).catch(() => undefined);
    const next = found.find((entry) => String(entry.conId) === picked);
    if (next) select(next);
  }, [dialog, gateway, select, service]);

  const snapshot = book && book.key === key ? book.snapshot : null;
  const choose = () => {
    if (contracts.length > 0) control.current?.open();
    else void find();
  };
  const retry = () => setAttempt((current) => current + 1);

  return {
    contract,
    snapshot,
    filter: {
      id: "contract",
      label: "Contract",
      value: contract ? String(contract.conId) : "",
      options: [
        ...(contract ? [] : [{ value: "", label: "None", disabled: true }]),
        ...contracts.map((entry) => ({ value: String(entry.conId), label: entry.symbol, description: describeDepthContract(entry) })),
        { value: FIND, label: "Find contract..." },
      ],
      onChange: (value) => {
        const next = contracts.find((entry) => String(entry.conId) === value);
        if (next) select(next);
        else if (value === FIND) void find();
      },
      controlRef: control,
    },
    choose,
    retry,
    pressButton: () => {
      if (!contract) choose();
      else if (snapshot?.state === "error") retry();
    },
  };
}

interface LadderRow {
  id: string;
  side: "ask" | "bid" | "spread";
  level: DepthLevel | null;
}

/** Below this the query bar has no room for the contract's terms, so they take a row of their own. */
const TERMS_IN_BAR_MIN_WIDTH = 72;

function ladderColumns(width: number, hasVenues: boolean): DataTableColumn[] {
  const [price, size, total, venue] = width < 48 ? [11, 7, 8, 8] : [12, 9, 10, 9];
  return [
    { id: "price", label: "PRICE", width: price!, align: "right" },
    { id: "size", label: "SIZE", width: size!, align: "right" },
    { id: "total", label: "TOTAL", width: total!, align: "right", title: "Size from the best price to this row" },
    ...(hasVenues ? [{ id: "venue", label: "VENUE", width: venue!, align: "left" } satisfies DataTableColumn] : []),
  ];
}

/** Decimals a price is written with, so none on the ladder is rounded. */
function decimals(value: number): number {
  return value.toFixed(8).replace(/0+$/, "").split(".")[1]?.length ?? 0;
}

function bodyStatus({ contract, snapshot, choose, retry }: DepthTab): DataTableBodyStatus | undefined {
  if (!contract) {
    return {
      empty: true,
      emptyTitle: "Choose a stock or a dated future.",
      actions: <Button label="Choose contract" shortcut="s" onPress={choose} />,
    };
  }
  if (snapshot?.state === "error") {
    const title = snapshot.title ?? "Order book unavailable.";
    return { error: snapshot.detail ?? title, errorTitle: title, retry: { onRetry: retry } };
  }
  if (snapshot?.state === "live") {
    return snapshot.bids.length + snapshot.asks.length === 0 ? { empty: true, emptyTitle: "No bids or asks." } : undefined;
  }
  if (snapshot?.state === "loading" && snapshot.title) {
    return { empty: true, emptyTitle: snapshot.title, emptyMessage: snapshot.detail };
  }
  return { loading: true, subject: "order book", loadingLabel: snapshot?.title ? `${snapshot.title}...` : undefined };
}

/**
 * Asks above, bids below, the spread between them. It only shows the book:
 * no row can be picked and nothing on it reaches an order.
 */
export function DepthLadder({ depth, filters, width, height }: {
  depth: DepthTab;
  filters: QueryBarFilter[];
  width: number;
  height: number;
}) {
  const { contract, snapshot } = depth;
  const terms = contract ? depthContractTerms(contract) : undefined;
  const termsRow = terms && width < TERMS_IN_BAR_MIN_WIDTH ? 1 : 0;
  // The query bar, the column header and the spread take a row each.
  const perSide = Math.max(1, Math.floor((height - 3 - termsRow) / 2));
  const { rows, max, digits, hasVenues } = useMemo(() => {
    const asks = snapshot?.asks.slice(0, perSide) ?? [];
    const bids = snapshot?.bids.slice(0, perSide) ?? [];
    const levels = [...asks, ...bids];
    return {
      rows: levels.length === 0 ? [] : [
        ...asks.map((level, index): LadderRow => ({ id: `ask-${index}`, side: "ask", level })).reverse(),
        { id: "spread", side: "spread", level: null } satisfies LadderRow,
        ...bids.map((level, index): LadderRow => ({ id: `bid-${index}`, side: "bid", level })),
      ],
      max: Math.max(...levels.map((level) => level.total), 1),
      digits: Math.max(snapshot?.tick ? decimals(snapshot.tick) : 2, ...levels.map((level) => decimals(level.price))),
      hasVenues: levels.some((level) => level.venue),
    };
  }, [snapshot, perSide]);

  const spread = snapshot?.asks[0] && snapshot.bids[0] ? snapshot.asks[0].price - snapshot.bids[0].price : null;
  const columns = useMemo(() => ladderColumns(width, hasVenues), [width, hasVenues]);
  const price = (value: number, maxWidth: number) => formatMarketPrice(value, { contractSecType: contract?.secType, fixedFractionDigits: digits, maxWidth });
  const quantity = (value: number, maxWidth: number) => formatMarketQuantity(value, { contractSecType: contract?.secType, maxWidth });

  const renderCell = ({ side, level }: LadderRow, column: DataTableColumn): DataTableCell => {
    if (!level) {
      if (column.id === "price") return { text: "Spread", color: colors.textDim };
      return column.id === "size" && spread != null
        ? { text: price(spread, column.width), value: spread, color: colors.textDim }
        : { text: "" };
    }
    const tone = side === "bid" ? colors.positive : colors.negative;
    switch (column.id) {
      case "price":
        return { text: price(level.price, column.width), value: level.price, color: tone };
      case "size":
        return { text: quantity(level.size, column.width), value: level.size, color: colors.text };
      case "venue":
        return { text: level.venue ?? "", color: colors.textDim };
      default: {
        const text = quantity(level.total, column.width);
        return {
          text,
          value: level.total,
          content: (
            <Box width="100%" height={1} position="relative" flexDirection="row" justifyContent="flex-end">
              <Box
                position="absolute"
                right={0}
                top={0}
                height={1}
                width={`${(level.total / max) * 100}%`}
                backgroundColor={blendHex(colors.panel, tone, 0.2)}
              />
              {/* Positioned after the bar, so the number paints above it. */}
              <Box position="relative"><Text fg={colors.text}>{text}</Text></Box>
            </Box>
          ),
        };
      }
    }
  };

  return (
    <DataTableView<LadderRow>
      rootWidth={width}
      rootHeight={height}
      rootBefore={(
        <>
          <QueryBar width={width} filters={filters} meta={termsRow ? undefined : terms} />
          {termsRow ? (
            <Box height={1} paddingX={1} flexShrink={0}>
              <Text fg={colors.textMuted} wrapMode="none" truncate>{terms}</Text>
            </Box>
          ) : null}
        </>
      )}
      status={bodyStatus(depth)}
      columns={columns}
      items={rows}
      sortColumnId={null}
      sortDirection="asc"
      getItemKey={(row) => row.id}
      getRowBackgroundColor={(row) => (row.side === "spread" ? blendHex(colors.panel, colors.border, 0.45) : undefined)}
      renderCell={renderCell}
      selection={{ kind: "none" }}
      keyboardNavigation={false}
      emptyStateTitle="No bids or asks."
    />
  );
}
