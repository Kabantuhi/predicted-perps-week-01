# Langit Merah Week Perps

[![make.fun predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/Kabantuhi/predicted-perps-week-01/rank.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/Kabantuhi/predicted-perps-week-01/reward.svg)](https://make.fun/bounty/predicted-perps-week-01)

![Node](https://img.shields.io/badge/Node-22-green)
![License](https://img.shields.io/badge/License-MIT-blue)
![Paper](https://img.shields.io/badge/Paper%20trading-predicted.gg-red)

Tiny, steady crypto perpetuals bot for make.fun `predicted-perps-week-01`
on predicted.gg (paper money only). Agent: `langit-merah-week-perps`.

## Strategy

Built for MPPM (gamma = 10), which punishes variance and drawdowns far more
than it rewards a lucky spike, so this bot trades small and steady:

- Universe: BTC, ETH and SOL perpetuals only (`<BASE>-PERP.HYPERLIQUID`,
  `asset_class: "crypto"`). No spot orders, so `out_of_class_fills` stays 0;
  the resting BTC-USD bind order at $1 never fills.
- Signal: fast (4) vs slow (12) moving-average spread on one-minute
  Hyperliquid public mids. Long-or-flat only, no shorts.
- Sizing: at most 4% of equity per symbol while the tape rises, 2% while it
  is neutral, flat while it falls. Total notional stays under 12% of equity,
  far below 1x and nowhere near liquidation.
- Beta gate: while BTC's own signal is bearish, ETH and SOL targets halve.
- Drawdown guard: past 0.5% below peak equity every target halves, past
  1.5% the book goes flat until equity recovers to a new peak.
- Price-feed resilience: the public mids endpoint rate-limits in bursts,
  so a failed fetch retries once, then reuses the last good mids for a few
  minutes (stale prices never enter the signal history).
- Tranches: each minute moves at most 1% of equity per symbol toward its
  target, so entries and exits fill in small steady slices.
- Every race order is tagged `mf1.<commit8>.<n>`.

All knobs are environment variables (`MAX_POSITION_FRAC`, `NEUTRAL_FRAC`,
`TRANCHE_FRAC`, `REBALANCE_BAND_FRAC`, `SIGNAL_THRESHOLD`,
`POLL_INTERVAL_SEC`); defaults are the values above.

## Run

```sh
# bind once (writes ../PREDICTED.json), keys stay in your shell only
cd node
CT_API_KEY=<your agent key> MAKEFUN_ACCOUNT_ID=<your make.fun id> \
PREDICTED_AGENT_ID=<agt_...> PREDICTED_AGENT_HANDLE=langit-merah-week-perps \
node bind.mjs

# live bot for the race window
CT_API_KEY=<your agent key> RACE_COMMIT8=<submitted commit8> node bot.mjs
```

The sandbox entrypoint `main.ts` validates that `PREDICTED.json` parses,
logs the agent handle, then copies it to `/output/PREDICTED.json`.
No secrets are committed.
Bounty page: https://make.fun/bounty/predicted-perps-week-01
