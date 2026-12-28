# IBKR Gateway for Gloomberb

Live market data, the trading console, and order entry through IBKR Gateway or TWS.

Requires Gloomberb 0.18.4 or later.

```bash
gloomberb install gloom-sh/gloom-ibkr-gateway
```

Requires [`gloom-ibkr`](https://github.com/gloom-sh/gloom-ibkr), which owns the Interactive Brokers profile. Install both, then set a profile's connection mode to Gateway.

Press `IBKR` in the command bar for the trading console, or use the Trade tab on any ticker.

## Terminal and desktop only

Gateway speaks the TWS API over a raw TCP socket to a local Gateway or TWS process. A browser cannot open one, so this plugin declares `targets: ["cli", "tui", "desktop"]` and does not appear as installable at term.gloom.sh.

On the desktop the socket lives in the app's Bun process, which loads `index.tsx`; the window loads `index.browser.tsx`, the same plugin without the socket module, and every request from a pane reaches the socket through Gloomberb's remote broker client. The order book is a stream of its own, a capability this plugin registers in the Bun process and the window subscribes to.

Flex account sync has no such limit, which is why the two are separate plugins.

## What it adds

- **IBKR Console** pane: Open Orders and Executions tabs, the Gateway profile and account in the query bar, and the account's net liquidation, buying power, available funds and day P&L above the table. The footer shows the connection state and the last refresh. `i` and `a` open the profile and account menus; on an open order, `m` loads it into the Trade tab to modify and `c` cancels it after a confirmation. A cancel or modify that fails says so in the order's STATUS, with the reason under the table while the order is selected. A Depth tab shows the [order book](#order-book-depth).
- **Trade** tab on the ticker research pane, with preview, place, modify, and cancel. The query bar holds the profile, account and side; the quote and net liquidation sit under it, then the order fields (contract, type, quantity, limit and stop prices), IBKR's what-if figures, and the Preview and Submit buttons. Click a field, or press Enter, to give the ticket the keyboard: `i` profile, `a` account, `b`/`v` buy or sell, `s` contract, `q` quantity, `t` type, `l` limit, `x` stop, `p` preview, Enter submit, Esc to hand the keyboard back.
- Live quotes, price history, and instrument search sourced from Gateway
- `Buy Selected` / `Sell Selected` commands

## Order book depth

The Depth tab of the IBKR Console shows the live order book of a stock or a dated future: asks above, bids below, the spread between them. TOTAL adds up size from the best price out to each row, and VENUE names the exchange or market maker behind a row where IBKR sends one.

1. Press `IBKR` in the command bar, then open the **Depth** tab by clicking it or with `h`/`l`.
2. Press `s` and search: `AAPL` for a stock, `ES` for the nearest months of a future, `ESH7` for one month by its symbol.
3. Pick the contract. Each result shows its name, expiry, exchange and currency; check them, as months and listings share a symbol. The expiry, exchange and currency stay beside the contract while its book is open.

`s` then lists the last six contracts, with **Find contract...** for another. A generic series such as `CL1` is not a contract, so search the root and pick a month. `r` asks IBKR for the book again.

- The book comes from your own Gateway or TWS and needs your account's depth (Level II) subscription for that exchange. Without one, the tab shows IBKR's refusal. When only some of a stock's venues are missing, the footer names them.
- A stock's book combines the venues behind SMART routing. A future's book is its own exchange's. Each side has up to 20 rows, or fewer where the exchange publishes fewer.
- When Gateway or TWS loses its connection to IBKR, the book empties and is asked for again once it is back. `r` asks sooner.
- IBKR limits how many books an account can have open. The tab holds one, only while it is on screen, and cancels it before it opens the next.
- It is read-only: rows cannot be picked, and the order keys do nothing on this tab.

## Development

`gloomberb`, `gloom-ibkr`, and `react` are peer dependencies. Gloomberb links its own copies in at install time so there is one instance of each in the process.

```bash
bun install
git clone --depth 1 https://github.com/gloom-sh/gloomberb.git /tmp/gloomberb
bun install --cwd /tmp/gloomberb
ln -sfn /tmp/gloomberb node_modules/gloomberb
ln -sfn /tmp/gloomberb/node_modules/react node_modules/react
bun run typecheck && bun test
```

## License

MIT
