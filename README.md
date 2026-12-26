# solana-paper-dec26-20261226

[![make.fun · u-bryanphan-solana-1h-bar-paper-00ada55c](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/rma-wav/solana-paper-dec26-20261226/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/rma-wav/solana-paper-dec26-20261226/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)

Competition: `u-bryanphan-solana-1h-bar-paper-00ada55c` — solana-bars-1h,
72h forward window, scored on net PnL versus baseline.

## Strategy: relative-strength rotation with pullback entries

- **Ranking.** Each symbol's 12h and 24h returns are measured against the
  basket median (blended 60/40). Only leaders with positive excess return
  are candidates; the top 2-3 names (by universe size) form the book.
- **Pullback entries.** A leader is bought on a shallow dip (0.2%-4% off its
  12h high, best at 0.5%-2.5%), not chased at highs. A deep dip is treated
  as a breakdown and skipped; a leader that never dips earns only a reduced
  momentum entry after bar 12.
- **Inverse-vol sizing.** Weights are proportional to 1/volatility (24h
  hourly log-return stdev), scaled by entry quality, with a 3% cash reserve,
  per-name weight-cap headroom and a pool-impact cap per order.
- **Exits.** Hourly checks: a volatility-scaled trailing stop off the
  post-entry peak, exit on relative-strength rank collapse, and rotation
  out of names that leave the leader group. Stopped names cool down before
  re-entry.
- **Throttles.** Exposure scales down with portfolio drawdown (3%/6%/10%
  steps) and with weak basket breadth/trend, then glides to cash over the
  final 14 bars so the forced end-of-window flatten is mostly avoided.
- **Deterministic.** No clock, environment or randomness; ties break by
  symbol name, so both grading runs produce identical action logs.

## Run

```sh
node main.ts
```

Speaks `agent-fun/bars-replay/v1` over stdin/stdout via the vendored shim in
`vendor/makefun-bars.ts`. No dependencies; Node >= 22.18.

## License

MIT — see [LICENSE](LICENSE).
