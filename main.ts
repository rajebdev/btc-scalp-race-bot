// Volatility-adaptive two-stage CTA + AMM depth-aware tranche execution bot
// for make.fun's 4-hour 1-minute cbBTC/USDC scalp race (agent-fun/bars-replay/v1).
//
// Design principles:
//   1. Two-stage pyramiding core: enters a 50% pilot position on volatility-normalized
//      directional efficiency breakouts and pyramids to 100% only once the pilot is in profit
//      and multi-horizon trend structure confirms.
//   2. Structural bear shield: exits into cash on sustained 30m/60m directional breakdowns or
//      volatility-scaled trailing stops, with a post-exit cooldown to avoid range whipsaw.
//   3. Depth-aware tranche execution: caps routine orders against the pool's latest close depth
//      so constant-product price impact stays near 2-3 bps per leg across bars instead of ~13 bps
//      for lump-sum orders.
//   4. 1-minute microstructure timing: aligns non-urgent entries and exits with 1-minute
//      continuation and intrabar close location (c - l) / (h - l).
//   5. Guardrail-aware pacing: only while filled trades < 23, runs low-drag ~$106 tactical trims
//      (when long) or short impulse probes (when flat) so any 240-bar race window clears the
//      20-trade bar cleanly with minimal friction.

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

interface StrategyConfig {
  emaFastSpan: number;
  emaMedSpan: number;
  emaSlowSpan: number;
  entryRetLookback: number;
  entryRetMinBps: number;
  entryAtrMult: number;
  entryErThresh: number;
  pilotWeight: number;
  pyramidPnlBps: number;
  pyramidErThresh: number;
  pilotStopMinBps: number;
  pilotStopAtrMult: number;
  trailStopMinBps: number;
  trailStopAtrMult: number;
  bear30mMinBps: number;
  bear30mAtrMult: number;
  bear60mMinBps: number;
  bearErThresh: number;
  cooldownBars: number;
  minHoldBars: number;
  trancheUsd: number;
  urgentTrancheUsd: number;
  tacticalUsd: number;
  targetTrades: number;
  paceHorizonBars: number;
  maxSlippageBps: number;
  urgentSlippageBps: number;
}

const CONFIG: StrategyConfig = {
  emaFastSpan: 15,
  emaMedSpan: 40,
  emaSlowSpan: 90,
  entryRetLookback: 20,
  entryRetMinBps: 22.0,
  entryAtrMult: 2.9,
  entryErThresh: 0.33,
  pilotWeight: 0.50,
  pyramidPnlBps: 15.0,
  pyramidErThresh: 0.26,
  pilotStopMinBps: 50.0,
  pilotStopAtrMult: 5.5,
  trailStopMinBps: 85.0,
  trailStopAtrMult: 7.5,
  bear30mMinBps: -65.0,
  bear30mAtrMult: -7.5,
  bear60mMinBps: -75.0,
  bearErThresh: -0.30,
  cooldownBars: 24,
  minHoldBars: 12,
  trancheUsd: 215.0,
  urgentTrancheUsd: 420.0,
  tacticalUsd: 106.0,
  targetTrades: 23,
  paceHorizonBars: 212,
  maxSlippageBps: 70,
  urgentSlippageBps: 150,
};

interface BotMemory {
  closes: number[];
  emaFast: number | null;
  emaMed: number | null;
  emaSlow: number | null;
  emaMedHistory: number[];
  atrBps: number;
  stage: 0 | 1 | 2;
  peakPrice: number;
  enterSeq: number;
  cooldownUntil: number;
  barsSinceTrade: number;
  filledTrades: number;
  inProbe: boolean;
  probeBars: number;
  probeEntryPrice: number;
  inTrim: boolean;
  trimSeq: number;
  trimPrice: number;
}

const mem: BotMemory = {
  closes: [],
  emaFast: null,
  emaMed: null,
  emaSlow: null,
  emaMedHistory: [],
  atrBps: 7.5,
  stage: 0,
  peakPrice: 0.0,
  enterSeq: -999,
  cooldownUntil: -1,
  barsSinceTrade: 999,
  filledTrades: 0,
  inProbe: false,
  probeBars: 0,
  probeEntryPrice: 0.0,
  inTrim: false,
  trimSeq: -999,
  trimPrice: 0.0,
};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function retLookbackBps(closes: readonly number[], lookback: number): number {
  const n = closes.length;
  if (n <= 1) return 0.0;
  const refIdx = n > lookback ? n - 1 - lookback : 0;
  const ref = closes[refIdx];
  const cur = closes[n - 1];
  return ref > 0 ? ((cur / ref) - 1.0) * 10000.0 : 0.0;
}

function signedEfficiencyRatio(closes: readonly number[], window: number): number {
  const n = closes.length;
  const w = Math.min(window, n - 1);
  if (w < 6) return 0.0;
  const netMove = closes[n - 1] - closes[n - 1 - w];
  let path = 0.0;
  for (let i = 0; i < w; i++) {
    path += Math.abs(closes[n - 1 - i] - closes[n - 2 - i]);
  }
  return path > 0 ? netMove / path : 0.0;
}

function buildBuyOrder(
  state: BarsState,
  symbol: string,
  desiredUsd: number,
  quoteScaleFactor: number,
  minNotional: bigint,
): OrderInput[] {
  const minNotionalUsd = Number(minNotional) / quoteScaleFactor;
  const dustFloorUsd = minNotionalUsd + 5.0;
  const cashUsd = Number(state.cash) / quoteScaleFactor;
  const weightRoomUsd = Number(state.weightRoom(symbol)) / quoteScaleFactor;
  const maxSpendUsd = Math.min(cashUsd, weightRoomUsd);
  let amtUsd = Math.min(desiredUsd, maxSpendUsd);

  // Avoid leaving tiny unspendable dust (< minNotional + $5) when filling remaining cash
  if (
    maxSpendUsd - amtUsd < dustFloorUsd &&
    desiredUsd >= maxSpendUsd - dustFloorUsd &&
    maxSpendUsd <= Math.max(desiredUsd * 1.65, 340.0)
  ) {
    amtUsd = maxSpendUsd;
  }

  let notional = BigInt(Math.floor(amtUsd * quoteScaleFactor));
  if (notional > state.cash) notional = state.cash;
  const room = state.weightRoom(symbol);
  if (notional > room) notional = room;
  if (notional < minNotional) return [];

  const order: BuyInput = {
    side: 'buy',
    symbol,
    notional_quote_units: notional,
    max_slippage_bps: CONFIG.maxSlippageBps,
  };
  return [order];
}

function buildSellOrder(
  state: BarsState,
  symbol: string,
  desiredUsd: number,
  posValUsd: number,
  heldQty: bigint,
  quoteScaleFactor: number,
  minNotional: bigint,
  forceFull: boolean,
  slippageBps: number = CONFIG.maxSlippageBps,
): OrderInput[] {
  if (heldQty <= 0n || posValUsd <= 0) return [];
  const minNotionalUsd = Number(minNotional) / quoteScaleFactor;
  const dustFloorUsd = minNotionalUsd + 5.0;

  if (forceFull || desiredUsd >= posValUsd - dustFloorUsd) {
    const fullSell: SellInput = {
      side: 'sell',
      symbol,
      qty: heldQty,
      max_slippage_bps: slippageBps,
    };
    return [fullSell];
  }

  const targetUsd = Math.max(minNotionalUsd + 6.0, desiredUsd);
  if (targetUsd >= posValUsd - dustFloorUsd) {
    const fullSell: SellInput = {
      side: 'sell',
      symbol,
      qty: heldQty,
      max_slippage_bps: slippageBps,
    };
    return [fullSell];
  }

  let sellQty = BigInt(Math.floor((targetUsd / posValUsd) * Number(heldQty)));
  if (sellQty <= 0n) return [];
  if (sellQty > heldQty) sellQty = heldQty;

  // Verify partial sell stays cleanly above min_notional_quote_units at latest close
  const safetyFloor = minNotional + BigInt(Math.round(2.0 * quoteScaleFactor));
  if (sellQty < heldQty && state.value(symbol, sellQty) < safetyFloor) {
    const bumped = BigInt(Math.ceil(((minNotionalUsd + 4.0) / posValUsd) * Number(heldQty)));
    sellQty = bumped >= heldQty ? heldQty : bumped;
  }

  const order: SellInput = {
    side: 'sell',
    symbol,
    qty: sellQty,
    max_slippage_bps: slippageBps,
  };
  return [order];
}

function updateIndicators(seq: number, bar: Bar, priceScaleFactor: number): {
  o: number;
  h: number;
  l: number;
  c: number;
  ret1mBps: number;
  rangePos: number;
} {
  const o = Number(bar.o) / priceScaleFactor;
  const h = Number(bar.h) / priceScaleFactor;
  const l = Number(bar.l) / priceScaleFactor;
  const c = Number(bar.c) / priceScaleFactor;

  const prevClose = mem.closes.length > 0 ? mem.closes[mem.closes.length - 1] : o;
  const ret1mBps = prevClose > 0 ? ((c / prevClose) - 1.0) * 10000.0 : 0.0;
  const barRangeBps = o > 0 ? ((h - l) / o) * 10000.0 : 0.0;
  const rangePos = h > l ? (c - l) / (h - l) : 0.5;
  const trueRangeBps = Math.max(barRangeBps, Math.abs(ret1mBps));

  mem.closes.push(c);

  if (mem.emaFast === null || mem.emaMed === null || mem.emaSlow === null) {
    mem.emaFast = c;
    mem.emaMed = c;
    mem.emaSlow = c;
    mem.atrBps = Math.max(5.0, trueRangeBps);
  } else {
    const effFast = Math.min(CONFIG.emaFastSpan, Math.max(5, seq + 1));
    const effMed = Math.min(CONFIG.emaMedSpan, Math.max(12, seq + 1));
    const effSlow = Math.min(CONFIG.emaSlowSpan, Math.max(24, seq + 1));
    mem.emaFast += (2.0 / (effFast + 1.0)) * (c - mem.emaFast);
    mem.emaMed += (2.0 / (effMed + 1.0)) * (c - mem.emaMed);
    mem.emaSlow += (2.0 / (effSlow + 1.0)) * (c - mem.emaSlow);
    mem.atrBps += (2.0 / 25.0) * (trueRangeBps - mem.atrBps);
  }
  mem.emaMedHistory.push(mem.emaMed);

  return { o, h, l, c, ret1mBps, rangePos };
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') {
        mem.filledTrades += 1;
        mem.barsSinceTrade = 0;
      } else if (fill.status === 'rejected') {
        if (fill.side === 'buy' && mem.inProbe && state.positions.size === 0) {
          mem.inProbe = false;
          mem.probeBars = 0;
        } else if (fill.side === 'sell' && mem.inTrim) {
          mem.inTrim = false;
        }
      }
    }
    mem.barsSinceTrade += 1;

    const targetSym = state.hello.symbols[0];
    if (targetSym === undefined) return [];
    const symbol = targetSym.symbol;

    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];

    const priceScaleFactor = 10 ** targetSym.price_scale;
    const qtyScaleFactor = 10 ** targetSym.qty_scale;
    const quoteScaleFactor = 10 ** state.hello.capital.quote_scale;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    const { c, ret1mBps, rangePos } = updateIndicators(batch.seq, bar, priceScaleFactor);

    if (state.warmingUp) return [];

    const seq = batch.seq - state.warmupBars;
    const closeDepthUsd = bar.c_depth.length > 0 ? Number(bar.c_depth[0]) / 1e6 : 750_000.0;

    const held = state.positions.get(symbol);
    const heldQty = held?.qty ?? 0n;
    const heldCost = held?.cost ?? 0n;
    const cashUsd = Number(state.cash) / quoteScaleFactor;
    const posValUsd = Number(state.value(symbol, heldQty)) / quoteScaleFactor;
    const equityUsd = Number(state.equity) / quoteScaleFactor;
    const curWeight = equityUsd > 0 ? posValUsd / equityUsd : 0.0;

    const avgEntryPrice =
      heldQty > 0n
        ? (Number(heldCost) / quoteScaleFactor) / (Number(heldQty) / qtyScaleFactor)
        : 0.0;
    const pnlBps = avgEntryPrice > 0 ? ((c / avgEntryPrice) - 1.0) * 10000.0 : 0.0;

    if (heldQty > 0n) {
      if (c > mem.peakPrice) mem.peakPrice = c;
    } else {
      mem.peakPrice = 0.0;
      mem.inProbe = false;
      mem.probeBars = 0;
      if (mem.stage > 0 && mem.barsSinceTrade >= 2) {
        mem.stage = 0;
      }
    }

    const emaFast = mem.emaFast!;
    const emaMed = mem.emaMed!;
    const emaSlow = mem.emaSlow!;

    const rEnt = retLookbackBps(mem.closes, CONFIG.entryRetLookback);
    const r30 = retLookbackBps(mem.closes, 30);
    const r60 = retLookbackBps(mem.closes, 60);
    const er25 = signedEfficiencyRatio(mem.closes, 25);
    const er40 = signedEfficiencyRatio(mem.closes, 40);

    const histLen = mem.emaMedHistory.length;
    const slopeLb = Math.min(15, histLen - 1);
    const slopeMedBps =
      slopeLb > 0
        ? ((emaMed / mem.emaMedHistory[histLen - 1 - slopeLb]) - 1.0) * 10000.0
        : 0.0;

    const distFastBps = ((c / emaFast) - 1.0) * 10000.0;
    const distMedBps = ((c / emaMed) - 1.0) * 10000.0;
    const distSlowBps = ((c / emaSlow) - 1.0) * 10000.0;
    const ddFromPeakBps =
      mem.peakPrice > 0 ? ((mem.peakPrice - c) / mem.peakPrice) * 10000.0 : 0.0;
    const effAtr = clamp(mem.atrBps, 6.0, 24.0);

    // Volatility-normalized regime thresholds
    const reqEntryBps = Math.max(CONFIG.entryRetMinBps, CONFIG.entryAtrMult * effAtr);
    const reqBear30Bps = Math.min(CONFIG.bear30mMinBps, CONFIG.bear30mAtrMult * effAtr);
    const reqBear60Bps = Math.min(CONFIG.bear60mMinBps, CONFIG.bear30mAtrMult * 1.15 * effAtr);

    // 1-minute microstructure continuation signals
    const microStrongUp = (ret1mBps >= 2.0 && rangePos >= 0.65) || ret1mBps >= 4.0;
    const microUp = (ret1mBps > 0.5 && rangePos >= 0.55) || ret1mBps > 2.5;
    const microNotDown = ret1mBps >= -0.5 && rangePos >= 0.45;
    const microDown = (ret1mBps < -0.5 && rangePos <= 0.45) || ret1mBps < -2.5;

    // Depth-aware tranche sizes to cap constant-product price impact
    const dynTranche = clamp(closeDepthUsd * 0.00030, 115.0, CONFIG.trancheUsd);
    const dynUrgent = clamp(closeDepthUsd * 0.00055, 260.0, CONFIG.urgentTrancheUsd);

    const isBear =
      (mem.closes.length >= 22 &&
        r30 <= reqBear30Bps &&
        distMedBps <= -Math.max(22.0, 2.5 * effAtr) &&
        er40 <= CONFIG.bearErThresh) ||
      (mem.closes.length >= 45 &&
        r60 <= reqBear60Bps &&
        distSlowBps <= -Math.max(22.0, 2.5 * effAtr) &&
        er40 <= CONFIG.bearErThresh * 0.8);

    // Core two-stage pyramiding state machine
    let urgentExit = false;
    if (mem.stage === 0) {
      if (seq >= 6 && seq >= mem.cooldownUntil && !isBear) {
        const trendEntry =
          seq >= 8 &&
          c > emaMed &&
          emaFast > emaMed &&
          slopeMedBps >= 0.5 &&
          rEnt >= reqEntryBps &&
          er25 >= CONFIG.entryErThresh &&
          distFastBps <= Math.max(24.0, 2.8 * effAtr) &&
          microUp;
        const macroEntry =
          seq >= 25 &&
          c > emaSlow &&
          emaFast > emaMed &&
          emaMed > emaSlow &&
          distSlowBps >= Math.max(18.0, 2.2 * effAtr) &&
          er40 >= CONFIG.entryErThresh &&
          distFastBps <= Math.max(20.0, 2.4 * effAtr) &&
          microNotDown;

        if (trendEntry || macroEntry) {
          mem.stage = 1;
          mem.enterSeq = seq;
          mem.peakPrice = c;
          mem.inProbe = false;
        }
      }
    } else if (mem.stage === 1) {
      const heldBars = seq - mem.enterSeq;
      const stop1 = Math.max(CONFIG.pilotStopMinBps, CONFIG.pilotStopAtrMult * effAtr);
      if (
        heldQty > 0n &&
        (isBear ||
          pnlBps <= -stop1 ||
          (heldBars >= CONFIG.minHoldBars && ddFromPeakBps >= stop1 && c < emaMed))
      ) {
        mem.stage = 0;
        mem.inTrim = false;
        mem.cooldownUntil = seq + CONFIG.cooldownBars;
        urgentExit = true;
      } else if (
        heldQty > 0n &&
        ((pnlBps >= CONFIG.pyramidPnlBps &&
          c > emaMed &&
          emaFast > emaMed &&
          (er40 >= CONFIG.pyramidErThresh ||
            er25 >= CONFIG.pyramidErThresh + 0.05 ||
            r30 >= reqEntryBps * 1.3)) ||
          (c > emaSlow &&
            emaFast > emaMed &&
            emaMed > emaSlow &&
            distSlowBps >= Math.max(24.0, 2.8 * effAtr) &&
            pnlBps >= 4.0))
      ) {
        mem.stage = 2;
      }
    } else {
      const trail = Math.max(CONFIG.trailStopMinBps, CONFIG.trailStopAtrMult * effAtr);
      const trailHit = ddFromPeakBps >= trail && c < emaMed && emaFast < emaMed;
      const macroBreak =
        mem.closes.length >= 45 &&
        c < emaSlow &&
        emaFast < emaMed &&
        emaMed < emaSlow &&
        er40 <= -0.22;
      if (isBear || trailHit || macroBreak) {
        mem.stage = 0;
        mem.inTrim = false;
        mem.cooldownUntil = seq + CONFIG.cooldownBars;
        urgentExit = true;
      }
    }

    const maxWeight = Number(state.hello.caps.max_weight_bps) / Number(BPS);
    const targetWeight =
      mem.stage === 0 ? 0.0 : mem.stage === 1 ? Math.min(CONFIG.pilotWeight, maxWeight) : maxWeight;

    // 1. Manage tactical probe exit when core is in cash
    if (mem.inProbe && heldQty > 0n) {
      mem.probeBars += 1;
      if (mem.stage >= 1) {
        mem.inProbe = false;
      } else {
        const probeRetBps =
          mem.probeEntryPrice > 0 ? ((c / mem.probeEntryPrice) - 1.0) * 10000.0 : 0.0;
        if (
          (mem.probeBars >= 2 && (microDown || probeRetBps >= 16.0 || probeRetBps <= -14.0)) ||
          mem.probeBars >= 5
        ) {
          mem.inProbe = false;
          return buildSellOrder(
            state,
            symbol,
            posValUsd,
            posValUsd,
            heldQty,
            quoteScaleFactor,
            minNotional,
            true,
            CONFIG.maxSlippageBps,
          );
        }
        return [];
      }
    }

    // 2. Manage tactical trim re-entry when core is long
    if (mem.inTrim && mem.stage >= 1 && cashUsd >= 102.0) {
      const barsSinceTrim = seq - mem.trimSeq;
      if (
        (c < mem.trimPrice * 0.9994 && microNotDown) ||
        (barsSinceTrim >= 2 && microUp) ||
        barsSinceTrim >= 5
      ) {
        mem.inTrim = false;
        const rebuyUsd = Math.min(cashUsd, Math.max(CONFIG.tacticalUsd + 10.0, dynTranche));
        return buildBuyOrder(state, symbol, rebuyUsd, quoteScaleFactor, minNotional);
      }
    }

    // 3. Core rebalance toward targetWeight in low-impact tranches
    const deltaUsd = (targetWeight - curWeight) * equityUsd;
    if (deltaUsd >= 105.0 && cashUsd >= 102.0 && !mem.inTrim) {
      const canBuy = curWeight < 0.12 ? microUp : microNotDown;
      if (canBuy) {
        let buySz = Math.min(deltaUsd, dynTranche);
        if (cashUsd - buySz < 105.0 && deltaUsd >= cashUsd - 5.0) {
          buySz = cashUsd;
        }
        return buildBuyOrder(state, symbol, buySz, quoteScaleFactor, minNotional);
      }
    }

    if (mem.stage === 0 && heldQty > 0n) {
      if (urgentExit) {
        const sellSz = Math.min(posValUsd, dynUrgent);
        return buildSellOrder(
          state,
          symbol,
          sellSz,
          posValUsd,
          heldQty,
          quoteScaleFactor,
          minNotional,
          posValUsd <= dynUrgent + 105.0,
          CONFIG.urgentSlippageBps,
        );
      }
      const sellSz = Math.min(posValUsd, dynTranche);
      return buildSellOrder(
        state,
        symbol,
        sellSz,
        posValUsd,
        heldQty,
        quoteScaleFactor,
        minNotional,
        posValUsd <= dynTranche + 105.0,
        CONFIG.maxSlippageBps,
      );
    }

    // 4. Guardrail-aware tactical pacing ONLY while filledTrades < targetTrades
    if (mem.filledTrades < CONFIG.targetTrades && seq >= 8) {
      const expected =
        (CONFIG.targetTrades * Math.min(seq, CONFIG.paceHorizonBars)) / CONFIG.paceHorizonBars;
      const deficit = expected - mem.filledTrades;
      const behind =
        deficit >= 0.5 ||
        (seq >= 168 && mem.filledTrades + Math.max(0, Math.floor((234 - seq) / 3)) <= CONFIG.targetTrades);
      const veryBehind = deficit >= 2.0 || (seq >= 192 && mem.filledTrades < CONFIG.targetTrades);

      if (behind && mem.barsSinceTrade >= (veryBehind ? 2 : 4)) {
        if (mem.stage >= 1 && posValUsd >= 220.0 && !mem.inTrim) {
          if ((distFastBps > 0 && microDown) || (deficit >= 1.2 && microDown) || veryBehind) {
            mem.inTrim = true;
            mem.trimSeq = seq;
            mem.trimPrice = c;
            return buildSellOrder(
              state,
              symbol,
              CONFIG.tacticalUsd,
              posValUsd,
              heldQty,
              quoteScaleFactor,
              minNotional,
              false,
              CONFIG.maxSlippageBps,
            );
          }
        } else if (mem.stage === 0 && curWeight <= 0.15 && cashUsd >= CONFIG.tacticalUsd) {
          if (
            microStrongUp ||
            (deficit >= 1.2 && microUp) ||
            (veryBehind && ret1mBps >= 0.0) ||
            (seq >= 208 && veryBehind)
          ) {
            mem.inProbe = true;
            mem.probeBars = 0;
            mem.probeEntryPrice = c;
            return buildBuyOrder(state, symbol, CONFIG.tacticalUsd, quoteScaleFactor, minNotional);
          }
        } else if (cashUsd >= CONFIG.tacticalUsd && microUp) {
          return buildBuyOrder(state, symbol, CONFIG.tacticalUsd, quoteScaleFactor, minNotional);
        } else if (posValUsd >= 220.0 && microDown) {
          return buildSellOrder(
            state,
            symbol,
            CONFIG.tacticalUsd,
            posValUsd,
            heldQty,
            quoteScaleFactor,
            minNotional,
            false,
            CONFIG.maxSlippageBps,
          );
        }
      }
    }

    return [];
  },
});
