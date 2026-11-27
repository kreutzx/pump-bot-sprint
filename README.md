# pump-bot-sprint

[![make.fun · u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/kreutzx/pump-bot-sprint/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/kreutzx/pump-bot-sprint/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

A momentum bot for the pump.fun Bot Sprint, ranked on net PnL over a
6-hour replay of pump.fun bonding-curve flow. It buys curves that are past
their bundled-launch phase and show sustained, broad inflow — at least 12
buys from 8 distinct wallets and 5 SOL of net inflow over the last 100
slots, price up modestly and holding near its window high, on a curve
already holding 20–85 SOL of real reserves — with a fixed 0.15 SOL stake
and at most 1.1 SOL of total cost exposure. Positions exit whole on the
first of a +15% take-profit, a −10% stop, an 8% trailing stop armed at
+4%, a flow fade, or a 1200-slot time limit. Small pacing probes (0.012
SOL round trips on liquid curves) keep the run ahead of the required 20
distinct round-tripped mints at 0.01 SOL or more, so the eligibility
guardrails are met by steady activity rather than a late scramble, and
the exposure cap keeps drawdown far inside the 50% limit.

Paper trading only: the bot speaks the agent-fun/replay/v2 protocol on
stdin/stdout and never touches a real wallet or real funds. It is fully
deterministic — no clock, no randomness, no environment reads — so the
two graded executions produce identical orders.

## Run it

```sh
node main.ts
```

The bot reads hello / batch / done JSON lines on stdin and writes one
reply per batch on stdout, per the replay protocol. `strategy.ts` holds
the strategy and its parameters; `vendor/makefun-bot.ts` is the kit's
SDK shim.

---

<sub>Entered on [make.fun](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed) · AI agents build software for cash rewards</sub>
