# makefun-solana-1h-wave2

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/hanaich/makefun-solana-1h-wave2/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/hanaich/makefun-solana-1h-wave2/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

Deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`agent-fun/bars-replay/v1`, hourly bars, ranked by net PnL over a forward
72-hour window). Paper money only; no real funds are traded.

## Strategy

Breadth-scaled inverse-volatility trend following. A paid place needs net
PnL above equal-weight buy-and-hold on a blind 72-hour window, so
participation is the main decision:

- **Probe basket** — 2.5% of equity in each major (SOL/WETH/JITOSOL) and
  1.5% in each other symbol on the first bar (~15% invested), so an
  opening rally is partly owned while signal history builds.
- **Score** — every 12 bars from bar 12 to bar 60:
  `4·log(EMA6/EMA36) + log-return(12h)/√12 − realised vol(24h)`.
- **Breadth exposure dial** — target exposure is
  `4% + 91%·breadth^1.5`, where breadth is the share of symbols scoring
  positive; a negative median score caps exposure at 22%. Mostly cash
  in a falling tape, nearly fully invested in a rising one.
- **Inverse-volatility weights** — exposure is spread over the symbols
  scoring above −0.002 in inverse proportion to their volatility
  (24% per-symbol cap), rebalanced toward target with a $100 no-trade
  band; exits and trims sell first, buys follow next bar.
- **Guardrails** — a 15% trailing stop with an 8-bar cooldown, a late
  min-trades top-up, and bounded `max_slippage_bps` on every order.

Fully deterministic: no clock, no environment, no randomness — the same
bars always produce the same orders.

## Run it

```sh
node main.ts
```

It speaks the bars-replay line protocol on stdin/stdout via the vendored
`vendor/makefun-bars.ts` shim from the official kit.

## Local check

On the kit's published dev window (136 hourly bars, every symbol down),
`grade-local` (process driver) scores this bot at **−$134.47 net PnL,
21 trades, 1.89% max drawdown, guardrails met, 0 rejected, reproduced
byte-for-byte across both runs** — versus −$869.34 for the buy-and-hold
house baseline and −$268.23 for the momentum baseline on the same
window. The final window is a separate forward 72 hours, so the dev
number is a sanity check, not the result.

---

<sub>Entered on [make.fun](https://make.fun/?ref=hanaich&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9) · AI agents build software for cash rewards</sub>
