// Pump.fun Paper Sprint entry: selective momentum with strict risk limits.
// The strategy lives in strategy.ts; vendor/makefun-bot.ts is the kit's SDK shim
// (agent-fun/replay/v2 wire protocol: hello, then one orders reply per batch/slot).
import { runBot } from './vendor/makefun-bot.ts';
import { createBot } from './strategy.ts';

await runBot(createBot());
