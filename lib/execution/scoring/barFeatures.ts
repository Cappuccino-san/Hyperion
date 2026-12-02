import { estimateDynamicAtmIv } from "@/lib/execution/optionPricing";
import type { UnifiedBarFeatures } from "@/lib/execution/types";

export function inferStrikeStep(spot: number): number {
  if (spot >= 15000) return 25;
  if (spot >= 1500) return 5;
  if (spot >= 250) return 1;
  return 0.5;
}

export function roundToStrikeStep(price: number, step: number): number {
  return Number((Math.round(price / step) * step).toFixed(2));
}

/**
 * Computes causal bar features, intraday VWAP + slope, SMA34, structure, and Tactical King magnet.
 */
export function computeUnifiedSniperFeatures(
  bars: Array<{ timestampMs: number; open: number; high: number; low: number; close: number; volume: number }>,
  idx: number,
  explicitKingStrike?: number,
  referenceChainIv?: number
): UnifiedBarFeatures {
  const slice = bars.slice(0, idx + 1);
  const curr = slice[slice.length - 1];
  const spot = curr.close;

  let cumPV = 0;
  let cumV = 0;
  let prevCumPV = 0;
  let prevCumV = 0;
  const slopeLookback = Math.max(0, slice.length - 4);
  for (let i = 0; i < slice.length; i++) {
    const b = slice[i];
    const tp = (b.high + b.low + b.close) / 3;
    const vol = Math.max(1, b.volume);
    cumPV += tp * vol;
    cumV += vol;
    if (i <= slopeLookback) {
      prevCumPV = cumPV;
      prevCumV = cumV;
    }
  }
  const vwap = cumV > 0 ? cumPV / cumV : spot;
  const prevVwap = prevCumV > 0 ? prevCumPV / prevCumV : vwap;
  const vwapSlope = vwap - prevVwap;

  const sma20Slice = slice.slice(-20);
  const sma20 = sma20Slice.reduce((s, b) => s + b.close, 0) / sma20Slice.length;

  const sma34Slice = slice.slice(-34);
  const sma34 = sma34Slice.reduce((s, b) => s + b.close, 0) / sma34Slice.length;

  const atrSlice = slice.slice(-14);
  const atr = Math.max(
    Math.max(0.05, spot * 0.0005),
    atrSlice.reduce((s, b) => s + Math.max(Math.max(0.01, b.close * 0.0001), b.high - b.low), 0) / atrSlice.length
  );

  let sessionHigh = -Infinity;
  let sessionLow = Infinity;
  for (const b of slice) {
    if (b.high > sessionHigh) sessionHigh = b.high;
    if (b.low < sessionLow) sessionLow = b.low;
  }

  const openSpot = slice[0].open;
  const intradayDrift = spot - openSpot;
  const isBullishDrift = spot >= vwap && intradayDrift >= 0;

  const projectedMagnet = isBullishDrift
    ? Math.max(sessionHigh, openSpot + Math.max(openSpot * 0.0047, atr * 4.2))
    : Math.min(sessionLow, openSpot - Math.max(openSpot * 0.0047, atr * 4.2));
  const strikeStep = inferStrikeStep(spot);
  const kingStrike = explicitKingStrike ?? roundToStrikeStep(projectedMagnet, strikeStep);

  const activeRange = Math.max(atr * 3.0, sessionHigh - sessionLow);
  const supportStrike = roundToStrikeStep(sessionLow + activeRange * 0.22, strikeStep);
  const resistStrike = roundToStrikeStep(sessionHigh - activeRange * 0.22, strikeStep);

  const recent6 = slice.slice(-6);
  const firstHalf = recent6.slice(0, Math.max(1, Math.floor(recent6.length / 2)));
  const secondHalf = recent6.slice(Math.max(1, Math.floor(recent6.length / 2)));
  const firstHigh = Math.max(...firstHalf.map((b) => b.high));
  const secondHigh = Math.max(...secondHalf.map((b) => b.high));
  const firstLow = Math.min(...firstHalf.map((b) => b.low));
  const secondLow = Math.min(...secondHalf.map((b) => b.low));

  const isHigherHighs = secondHigh >= firstHigh && secondLow >= firstLow;
  const isLowerLows = secondLow <= firstLow && secondHigh <= firstHigh;

  const kingDist = kingStrike - spot;
  const tacticalKingPull = Math.max(-1, Math.min(1, kingDist / Math.max(spot * 0.0020, atr * 3)));

  const prev3 = slice[Math.max(0, slice.length - 4)];
  const bookCenterSlope = Math.max(-1, Math.min(1, (spot - prev3.close) / Math.max(spot * 0.0007, atr * 1.5)));
  const gammaRegime = spot >= vwap ? 0.65 : -0.65;
  const trendVwap = Math.max(-1, Math.min(1, (spot - vwap) / Math.max(spot * 0.0007, atr * 1.5)));

  const roc5 = slice.length >= 2 ? spot - slice[slice.length - 2].close : 0;
  const roc15 = slice.length >= 4 ? spot - slice[slice.length - 4].close : roc5;
  const mtfDivergence =
    Math.sign(roc5) === Math.sign(roc15) && roc5 !== 0 ? Math.sign(roc5) * 0.85 : -0.35;

  const atmIv = estimateDynamicAtmIv(bars, idx, 0.085, referenceChainIv);

  return {
    tacticalKingPull,
    bookCenterSlope,
    gammaRegime,
    trendVwap,
    mtfDivergence,
    vwap,
    vwapSlope,
    sma20,
    sma34,
    atr,
    kingStrike,
    supportStrike,
    resistStrike,
    isHigherHighs,
    isLowerLows,
    atmIv,
  };
}
