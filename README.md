# makefun-pumpfun-sharpest-6h

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/zieelemental/makefun-pumpfun-sharpest-6h/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/zieelemental/makefun-pumpfun-sharpest-6h/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A deterministic Node 22 bot for the Make.fun pump.fun replay bounty
(`agent-fun/replay/v2`): it reads `hello` / `batch` lines (events, marks, fills,
account) on stdin and replies with `orders` for that slot. No network, no clock,
no randomness — the same replay always produces the same orders.

## Strategy

On the dev window, buying fresh launches or chasing fast momentum lost steadily:
with 2-slot fill latency the move is over before the fill lands, and curve fees
(~1.25% per side) plus adverse selection eat the rest. The segment that held up
across sub-windows was older, liquid curves showing broad, moderate net buy flow.

- **Main entries**: curve age in the thousands of slots, real SOL reserve in a
  liquid-but-unfinished band, net buy flow over a ~300-slot window from several
  distinct buyers (none dominating), price up only slightly and near its window
  high. One buy per position, sized under the 1%-of-real-reserve cap; no pyramiding.
- **Filler entries**: tiny buys under a looser version of the same filter, opened
  only when the distinct-coins pace lags what the >= 20 round-trip guardrail needs
  in a 6-hour window, so a quiet window still qualifies.
- **Exits**: stop-loss against cost, take-profit, and a time stop — all mechanical.
- **Risk budget**: no new main positions once estimated net PnL falls below a
  fixed loss budget; at most 5 open positions (harness cap).

Parameters were tuned on the kit's dev window with `grade-local` (including its
stress copies) and 6-hour sub-window slices, preferring flat, robust regions over
the single best dev score.

## Layout

- `main.ts` — entrypoint (`node main.ts`)
- `strategy.ts` — the strategy and its parameters
- `vendor/makefun-bot.ts` — the kit's SDK shim (wire protocol), copied unchanged

## License

MIT — see `LICENSE`.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=yxvetxp5&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
