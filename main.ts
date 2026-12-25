// Second Tide — entrypoint for the make.fun Pump.fun 6H Paper Sprint (Dec 24 Alpha).
// The grader runs `node main.ts`; on the hello handshake the vendored SDK shim in
// vendor/ starts feeding replay batches to the strategy, which answers with orders.
// Paper money only: no wallet, no network, no clock, no randomness.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
