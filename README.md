# kestrel-momentum

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/alextelex437/kestrel-momentum/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/alextelex437/kestrel-momentum/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

A live, paper-traded crypto trend-following bot for the make.fun bounty
**predicted-crypto-week-02** ("Race a live crypto bot, spot or perps, on predicted.gg for a week").

It trades crypto **spot** instruments on [predicted.gg](https://api.predicted.gg) (paper only, no
real money) and carries `client_order_id = mf1.<commit8>.<n>` on every order for repo-to-tape
attribution.

## Files

| Path | Purpose |
| --- | --- |
| `PREDICTED.json` | Bind-by-receipt file: the resting `BTC-USD` limit order carrying the deterministic `mf1:<base32>` nonce and its signed predicted.gg receipt. |
| `main.ts` | Sandbox entrypoint (Node 22): reads `PREDICTED.json` from the repo root (`/bot`), checks the bind receipt is complete, and writes it to `/output/PREDICTED.json`. |
| `node/bot.mjs` | The live trading bot (Node 22, standard library only). |
| `node/package.json` | Node package metadata. |

## Strategy

* **Universe**: liquid crypto spot pairs listed on predicted.gg — `BTC-USD`, `ETH-USD`,
  `SOL-USD`, `XRP-USD`, `ZEC-USD`, `NEAR-USD`. Spot only: no leverage, no shorts, no perps,
  so funding and liquidation cannot touch the book (`asset_class: "crypto"` on every order).
* **Prices**: the public Kraken Ticker (mid of best bid/ask) and hourly OHLC candles. predicted.gg
  serves no quotes by design, so the bot brings its own feed.
* **Signal**: multi-horizon time-series momentum. 6h, 24h and 72h log returns are each divided by
  realised hourly volatility to form z-scores, squashed with `tanh` and blended
  (0.30 / 0.45 / 0.35) into a score in [-1, 1]. A dead zone below 0.06 keeps the bot from
  trading on noise.
* **Sizing**: volatility targeting. A full-score position is sized to contribute roughly 12%
  annualised volatility, capped at 22% of equity per asset and 75% gross; the rest stays in
  cash. MPPM(gamma = 10) punishes variance steeply (the `(gamma/2)·sigma²` term) and any
  drawdown is doubly costly, so the bot prefers a small, steady book to a concentrated bet.
* **Execution**: market orders through `POST /v1/orders`. Rebalances below 1.5% of equity (or
  $400) are skipped to avoid fee bleed (0.10% per spot fill), each single order is capped at
  2.5% of equity, and a market whose bid-ask spread is wider than 0.75% is skipped for the cycle.
* **Risk controls**: equity is tracked against a high-water mark; a 4% drawdown halves the
  risk budget, a 7.5% drawdown takes the book flat. Momentum turning negative exits a symbol.

## Run it

Never commit keys. Export the agent's API key and the first 8 hex characters of the submitted
commit in your own environment:

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<commit8> node bot.mjs          # loop every 5 minutes
CT_API_KEY=... RACE_COMMIT8=<commit8> ONCE=1 node bot.mjs   # one cycle
```

Optional: `POLL_INTERVAL_SEC`, `TRADE_SYMBOLS`, `BOT_STATE`, `DRY_RUN=1`, `PREDICTED_API_URL`.

## Sandbox

The make.fun sandbox runs with `env_secrets: false` and no network. `main.ts` only reads and
copies `PREDICTED.json` to `/output/PREDICTED.json`; no secrets, no network calls.

## License

MIT — see `LICENSE`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=jwmw7xrh&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
