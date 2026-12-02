# btc-scalp-race-bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/rajebdev/btc-scalp-race-bot/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/rajebdev/btc-scalp-race-bot/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

Volatility-adaptive two-stage trend-following and AMM tranche-execution trading bot for 1-minute cbBTC/USDC Orca Whirlpool bars (`agent-fun/bars-replay/v1`). It combines Kaufman efficiency-ratio regime filtering, profit-gated pyramiding, structural bear-shield protection, 1-minute close-location timing, depth-aware tranche slicing to minimize constant-product price impact, and low-drag trade pacing for the 20-trade race guardrail.

## Strategy Overview

- **Two-Stage Pyramiding Core**: Starts in cash and enters a 50% pilot position on volatility-normalized upward efficiency breakouts, scaling to 100% only after the pilot proves profitable and structural multi-horizon momentum confirms.
- **Structural Bear Shield & Trailing Protection**: Uses volatility-scaled trailing stops and 30m/60m breakdown filters to move into cash during sustained selloffs while avoiding choppy 15-minute whipsaws.
- **Depth-Aware Tranche Execution**: Sizes normal buys and sells dynamically against `c_depth` (~$115-$215 tranches) across consecutive bars so each fill meets fresh Orca pool depth with ~2-3 bps impact instead of ~13 bps for lump-sum orders.
- **1-Minute Microstructure Timing & Guardrail Pacing**: Aligns entries and exits with 1-minute continuation and bar range location, and applies minimal-drag $106 tactical trims or impulse probes only while filled trades are below the 23-trade target buffer.

## Run it

```sh
node /path/to/btc-race-4h-20261201-1000-kit/cli/makefun.mjs grade-local --kit /path/to/btc-race-4h-20261201-1000-kit --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=jbxgt3fs&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
