// Pump Bot Sprint — entrypoint for the pump.fun Bot Sprint
// (agent-fun/replay/v2). The grader runs `node /bot/main.ts`; the strategy
// lives in strategy.ts and the SDK shim is vendored in vendor/makefun-bot.ts
// (a byte-identical copy of the kit's sdk/ts/makefun-bot.ts).
//
// The bot answers every batch the harness sends on stdin with one reply of
// orders on stdout: it trades the replay's bonding curves with paper SOL,
// chasing sustained inflow momentum for net PnL while pacing small probe
// round trips so the run clears the 20-distinct-mint guardrail. Paper
// trading only: it never touches a real wallet, a network, or real funds.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
