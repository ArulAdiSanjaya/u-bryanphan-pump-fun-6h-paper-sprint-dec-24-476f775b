[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/ArulAdiSanjaya/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/ArulAdiSanjaya/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

# Second Tide — a selective pump.fun paper-trading bot

Entry for the [make.fun Pump.fun 6H Paper Sprint (Dec 24 Alpha) bounty](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
(free entry, top 10 qualifying entries beating the house baseline share $2).
Deterministic paper trading only: no real funds, no wallet, no network, no clock,
no randomness — the same replay always produces the same orders.

Pump.fun curves mostly bleed once the ~1.25%-a-side curve fees and fixed transaction
fees are counted, so this bot trades rarely and small:

- **Entry** — only mature, still-small curves (past the bundled-launch dump zone) whose
  tape over a long window shows broad demand: many distinct buyers, net inflow, price
  rising near its window high, and sells a small minority of flow. Each entry is a
  small fixed stake, never above the harness 1%-of-real-reserve order cap.
- **Exit** — stop loss, trailing stop after a gain arms it, take profit, a flow-fade
  exit when net flow turns hard negative, or a time limit, whichever comes first.
- **Guardrails** — tiny probe round trips on liquid curves keep the run above the
  qualifying bar (a ≥ 0.01 SOL round trip on at least 20 coins) at roughly fee cost,
  and an equity floor stops new main entries after a deep drawdown so one bad window
  cannot ruin the 10 SOL paper bankroll.

## Layout

- `main.ts` — entrypoint the grader runs (`node main.ts`, Node 22+)
- `strategy.ts` — the strategy and its parameters
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored byte for byte
