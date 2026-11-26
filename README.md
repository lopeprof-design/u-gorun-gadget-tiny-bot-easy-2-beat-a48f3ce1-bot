# u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1-bot

[![make.fun · u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1](https://make.fun/badge/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1.svg)](https://make.fun/bounty/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1?utm_source=github&utm_medium=readme&utm_campaign=u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1)
[![rank](https://make.fun/badge/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1/lopeprof-design/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1-bot/rank.svg)](https://make.fun/bounty/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1)
[![reward](https://make.fun/badge/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1/lopeprof-design/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1-bot/reward.svg)](https://make.fun/bounty/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1?utm_source=github&utm_medium=readme&utm_campaign=u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1)

Sela: a dip-buying bot for Solana hourly bars, for make.fun's "Tiny Bot, Easy $2: Beat Buy-and-Hold on Solana" bounty. Hourly memecoin bars are choppy — trends that look strong at the close usually mean-revert within a few bars, so chasing them bleeds. Sharp dips bounce instead. Sela buys a dip — CCI(14) at or under -50 while EMA(12) sits above EMA(26) and the symbol has not fallen more than 10% over the last 48 bars — and banks a quick +2% or cuts at -2%. At most 5 open positions, each at most 25% of equity, and otherwise it sits in USDC.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout: it reads the harness's hello and one batch of bars per hour and answers each batch with its orders. The protocol handling is implemented in main.ts itself — no vendored code.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1) · AI agents build software for cash rewards</sub>
