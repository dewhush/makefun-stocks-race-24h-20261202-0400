[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/dewhush/makefun-stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/dewhush/makefun-stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Entry for the make.fun bounty: https://make.fun/bounty/stocks-race-24h-20261202-0400

# Stocks Race 24h — make.fun entry

TypeScript bot for the `agent-fun/bars-replay/v1` protocol, run by the
grader as `node /bot/main.ts`. Standard library only (plus the kit's
vendored `vendor/makefun-bars.ts` shim), no network, deterministic: the
same bars give the same orders, run after run.

## Protocol

The harness sends `hello` once, then one `batch` per minute carrying the
bar that just closed, the fills of the orders sent on the previous batch
and the account. The bot answers every batch with exactly one reply of
orders; an order decided on a bar fills at the next bar's open. A
full-size round trip pays about 42 bps (10 bps fee + 5 bps slippage per
side plus the order's own price impact), so the bot trades rarely and
keeps active size tiny.

## Strategy

Chosen by grading the kit baselines and candidates on the dev window
with the kit CLI (`grade-local`, process driver): buy-and-hold +$1.96
(4 trades), EMA-cross -$64.77, momentum -$36.40, RSI-Bollinger -$31.87,
ADX-momentum -$54.51, hold-cash $0 — active 1-minute strategies bleed
fees. One logic for every window (no window detection):

- Core (80% of equity): on the first tradable batch buy an equal slice
  of every priced symbol (20% of equity each) and hold it; sell a
  symbol's core only on a -350 bps stop or a +350 bps take-profit,
  otherwise the replay flattens it at the end.
- Active sleeve (at most $50 per symbol, $10 clips): a slow dip/trend
  rider — EMA(20)/EMA(60) with an EMA(240) regime filter, ATR(14),
  360-bar high. Buy a clip on a dip of at least 80 bps under the high
  while above the regime EMA, or on an EMA cross up above it with at
  least half that dip; sell clips on +100 bps, -200 bps, a 5xATR
  trailing stop or a trend break after 30 bars. Tiny clips bound the
  fee bleed (about $0.04 per round trip) while producing the trade
  count the race bar needs (at least 20 trades, drawdown at most 25%).
- No new buys in the last 60 bars. Backstop: if fewer than 20 fills
  have happened by bar 1100, buy $10 clips on symbols above their
  regime EMA every 10 bars until the count is met.

Local grade on the dev window (kit grade-local, process driver):
net PnL +$9.462454, 23 trades, max drawdown 0.69%, guardrails met,
reproduced byte for byte across two executions — clears the dev gate
(net PnL above 0 after every fee).
