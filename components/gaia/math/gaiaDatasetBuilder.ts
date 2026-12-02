import { computeIntradayExpiryYears, normPDF } from "@/lib/optionsExposure";
import { getSessionBoundsEt } from "@/lib/gaiaSessionGuards";
import type {
  GaiaExpirationInfo,
  GaiaIntradayCandle,
  GaiaLivePayload,
  GaiaMtfRow,
  GaiaPivotSignal,
  GaiaStrikeExpBucket,
} from "@/app/api/gaia/route";

export type ExposureMode = "GEX" | "VEX" | "Combined";
export type ExpFilterMode = "ALL" | "NEXT" | "WEEK" | string; // string for specific MM-DD date

export interface StrikeExposureColumn {
  netGexB: number; // in Billions ($B)
  kingStrike: number;
  kingConcPct: number;
  allExpKingStrike: number;
  allExpKingConcPct: number;
  filteredKingStrike: number;
  filteredKingConcPct: number;
  bookCenter: number;
  strikeValues: Record<number, number>; // value in Millions ($M)
  strikeGexValues?: Record<number, number>;
  strikeVexValues?: Record<number, number>;
  topLevels: { strike: number; valueM: number }[];
}

export interface ComputedGaiaViewData {
  ticker: string;
  sessionDate: string;
  bookLabel: string;
  priorClose: number;
  sigma1Move: number;
  sigma2Move: number;
  yMin: number;
  yMax: number;
  yAxisTicks: number[];
  visibleStrikes: number[];
  candles: GaiaIntradayCandle[];
  columnsByBar: StrikeExposureColumn[];
  pivotSignals5m: GaiaPivotSignal[];
  mtfByBar: GaiaMtfRow[];
}

export function formatBookLevelValue(valueM: number): string {
  const absM = Math.abs(valueM);
  const sign = valueM < 0 ? "-" : "+";
  if (absM >= 1000) {
    return `${sign}${(absM / 1000).toFixed(2)}B`;
  }
  return `${sign}${absM.toFixed(2)}M`;
}

export function formatPct(pct: number): string {
  return `${Number(pct.toFixed(1))}`;
}


interface PreparedGaiaBucket {
  strike: number;
  logStrike: number;
  inActive: boolean;
  inNextExp: boolean;
  hasCall: boolean;
  hasPut: boolean;
  callOiScale: number;
  putOiScale: number;
  callInvIvSqrtT: number;
  callDriftT: number;
  callInvIvSqrtTVex: number;
  callIvSqrtTVex: number;
  callVexDriftT: number;
  callInvIv: number;
  callDiscountQ: number;
  putInvIvSqrtT: number;
  putDriftT: number;
  putInvIvSqrtTVex: number;
  putIvSqrtTVex: number;
  putVexDriftT: number;
  putInvIv: number;
  putDiscountQ: number;
}

function prepareGaiaBucket(
  bucket: GaiaStrikeExpBucket,
  inActive: boolean,
  inNextExp: boolean
): PreparedGaiaBucket | null {
  if (bucket.callOI <= 0 && bucket.putOI <= 0) return null;
  const days = bucket.dteDays;
  const T = computeIntradayExpiryYears(days);
  const sqrtT = Math.sqrt(T);
  const T_vex = Math.max(1 / 365, (days + 0.5) / 365);
  const sqrtT_vex = Math.sqrt(T_vex);
  const discountQ_vex = Math.exp(-0.012 * T_vex);

  const hasCall = bucket.callOI > 0;
  const callIv = hasCall ? Math.max(0.02, Math.min(3.5, bucket.callIv)) : 0.2;
  const hasPut = bucket.putOI > 0;
  const putIv = hasPut ? Math.max(0.02, Math.min(3.5, bucket.putIv)) : 0.2;

  return {
    strike: bucket.strike,
    logStrike: Math.log(Math.max(1e-4, bucket.strike)),
    inActive,
    inNextExp,
    hasCall,
    hasPut,
    callOiScale: (bucket.callOI * 100 * 0.01) / 1e6,
    putOiScale: (bucket.putOI * 100 * 0.01) / 1e6,
    callInvIvSqrtT: 1 / (callIv * sqrtT),
    callDriftT: (0.046 + 0.5 * callIv * callIv) * T,
    callInvIvSqrtTVex: 1 / (callIv * sqrtT_vex),
    callIvSqrtTVex: callIv * sqrtT_vex,
    callVexDriftT: (0.045 - 0.012 + 0.5 * callIv * callIv) * T_vex,
    callInvIv: 1 / callIv,
    callDiscountQ: discountQ_vex,
    putInvIvSqrtT: 1 / (putIv * sqrtT),
    putDriftT: (0.046 + 0.5 * putIv * putIv) * T,
    putInvIvSqrtTVex: 1 / (putIv * sqrtT_vex),
    putIvSqrtTVex: putIv * sqrtT_vex,
    putVexDriftT: (0.045 - 0.012 + 0.5 * putIv * putIv) * T_vex,
    putInvIv: 1 / putIv,
    putDiscountQ: discountQ_vex,
  };
}

function evaluatePreparedBucketDual(
  spot: number,
  logSpot: number,
  p: PreparedGaiaBucket
): { netGexM: number; netVexM: number } {
  const rawLogMoneyness = logSpot - p.logStrike;
  const logMoneyness = rawLogMoneyness > -9.210340371976182 ? rawLogMoneyness : -9.210340371976182;

  let callGexM = 0;
  let callVexM = 0;
  if (p.hasCall) {
    const d1 = (logMoneyness + p.callDriftT) * p.callInvIvSqrtT;
    const pdf = normPDF(d1);
    const gammaSpot = pdf * p.callInvIvSqrtT; // gamma * spot
    const d1v = (logMoneyness + p.callVexDriftT) * p.callInvIvSqrtTVex;
    const d2v = d1v - p.callIvSqrtTVex;
    const vanna = -p.callDiscountQ * normPDF(d1v) * (d2v * p.callInvIv);
    callGexM = p.callOiScale * gammaSpot * spot;
    callVexM = p.callOiScale * vanna * spot;
  }

  let putGexM = 0;
  let putVexM = 0;
  if (p.hasPut) {
    const d1 = (logMoneyness + p.putDriftT) * p.putInvIvSqrtT;
    const pdf = normPDF(d1);
    const gammaSpot = pdf * p.putInvIvSqrtT;
    const d1v = (logMoneyness + p.putVexDriftT) * p.putInvIvSqrtTVex;
    const d2v = d1v - p.putIvSqrtTVex;
    const vanna = -p.putDiscountQ * normPDF(d1v) * (d2v * p.putInvIv);
    putGexM = p.putOiScale * gammaSpot * spot;
    putVexM = p.putOiScale * vanna * spot;
  }

  return {
    netGexM: callGexM - putGexM,
    netVexM: callVexM - putVexM,
  };
}

function evaluateBucketExposureM(
  spot: number,
  bucket: GaiaStrikeExpBucket,
  mode: ExposureMode
): number {
  const prep = prepareGaiaBucket(bucket, true, false);
  if (!prep) return 0;
  const { netGexM, netVexM } = evaluatePreparedBucketDual(
    spot,
    Math.log(Math.max(1e-4, spot)),
    prep
  );
  if (mode === "GEX") return netGexM;
  if (mode === "VEX") return netVexM;
  return netGexM + netVexM;
}

const GAIA_CLIENT_HM_24_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const GAIA_CLIENT_TIME_12_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

export function formatClientEtTimeLabel(tsSec: number): string {
  return GAIA_CLIENT_TIME_12_FMT.format(new Date(tsSec * 1000));
}

export function getCandleEtMinutes(c: { timestamp?: number; timeLabel?: string }): number | null {
  if (typeof c.timestamp === "number" && c.timestamp > 0) {
    const epochMs = c.timestamp > 1e11 ? c.timestamp : c.timestamp * 1000;
    try {
      const parts = GAIA_CLIENT_HM_24_FMT.formatToParts(new Date(epochMs));
      const h = Number(parts.find((p) => p.type === "hour")?.value ?? NaN);
      const m = Number(parts.find((p) => p.type === "minute")?.value ?? NaN);
      if (Number.isFinite(h) && Number.isFinite(m)) return (h % 24) * 60 + m;
    } catch {}
  }
  if (c.timeLabel) {
    const match = c.timeLabel.match(/(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?/i);
    if (match) {
      let h = parseInt(match[1], 10);
      const m = match[2] ? parseInt(match[2], 10) : 0;
      const ampm = (match[3] || "").toUpperCase();
      if (ampm === "PM" && h < 12) h += 12;
      if (ampm === "AM" && h === 12) h = 0;
      return h * 60 + m;
    }
  }
  return null;
}

/**
 * Closed-bar Black-Scholes column cache: prevents 800ms live ticks on the active candle
 * from re-evaluating ~150 closed historical bars x 5,700+ buckets on every tick (~99% CPU reduction).
 */
let closedBarColumnsCache: {
  key: string;
  columns: StrikeExposureColumn[];
  extraStrikes: number[];
} | null = null;

/**
 * Computes the complete Gaia chart view dataset strictly from the live API payload.
 */
export function buildLiveGaiaDataset(
  payload: GaiaLivePayload,
  exposureMode: ExposureMode,
  expFilter: ExpFilterMode
): ComputedGaiaViewData {
  const {
    ticker,
    sessionDate,
    bookLabel,
    priorClose,
    sigma1Move,
    sigma2Move,
    candles,
    pivotSignals5m,
    mtfByBar,
    expirations,
    optionBuckets,
  } = payload;

  // Filter live option buckets by the selected expiration filter
  const nextExpIso = expirations[0]?.isoDate ?? "";
  const weekIsoSet = new Set(
    expirations.filter((e) => e.isThisWeek).map((e) => e.isoDate)
  );

  const filteredBuckets = optionBuckets.filter((b) => {
    if (expFilter === "ALL") return true;
    if (expFilter === "NEXT") return b.expiration === nextExpIso;
    if (expFilter === "WEEK") {
      return weekIsoSet.size > 0
        ? weekIsoSet.has(b.expiration)
        : b.expiration === nextExpIso;
    }
    return b.dateLabel === expFilter || b.expiration === expFilter;
  });

  const activeBuckets =
    filteredBuckets.length > 0 ? filteredBuckets : optionBuckets;
  const nextExpBuckets =
    nextExpIso.length > 0
      ? optionBuckets.filter((b) => b.expiration === nextExpIso)
      : activeBuckets;

  // Compute y-domain bounds from live session candles and ±2σ Expected-Move Cone
  const candleHighs = candles.map((c) => c.high);
  const candleLows = candles.map((c) => c.low);
  const maValues = candles.map((c) => c.sma5d);

  const minChartRef = Math.min(
    ...candleLows,
    priorClose - sigma2Move
  );
  const maxChartRef = Math.max(
    ...candleHighs,
    ...maValues,
    priorClose + sigma2Move
  );

  // Pre-calculate All-Exp King and Filtered King at spot to guarantee both are encompassed in the vertical price window
  const preScanSpot = payload.spotPrice || priorClose;
  const preScanAllTotals = new Map<number, number>();
  for (const b of optionBuckets) {
    const v = evaluateBucketExposureM(preScanSpot, b, exposureMode);
    preScanAllTotals.set(b.strike, (preScanAllTotals.get(b.strike) ?? 0) + v);
  }
  let preScanAllKing = preScanSpot;
  let maxAllAbs = -1;
  for (const [s, v] of Array.from(preScanAllTotals.entries())) {
    if (Math.abs(v) > maxAllAbs) {
      maxAllAbs = Math.abs(v);
      preScanAllKing = s;
    }
  }

  const preScanFilteredTotals = new Map<number, number>();
  const bucketsForPreScan = expFilter === "ALL" && nextExpBuckets.length > 0 ? nextExpBuckets : activeBuckets;
  for (const b of bucketsForPreScan) {
    const v = evaluateBucketExposureM(preScanSpot, b, exposureMode);
    preScanFilteredTotals.set(b.strike, (preScanFilteredTotals.get(b.strike) ?? 0) + v);
  }
  let preScanFilteredKing = preScanAllKing;
  let maxFilteredAbs = -1;
  for (const [s, v] of Array.from(preScanFilteredTotals.entries())) {
    if (Math.abs(v) > maxFilteredAbs) {
      maxFilteredAbs = Math.abs(v);
      preScanFilteredKing = s;
    }
  }

  const chartBoundMin = Math.min(minChartRef, preScanAllKing, preScanFilteredKing);
  const chartBoundMax = Math.max(maxChartRef, preScanAllKing, preScanFilteredKing);

  // Extract all live option strikes within the visible vertical price window
  const allUniqueStrikesDesc = Array.from(
    new Set(optionBuckets.map((b) => b.strike))
  ).sort((a, b) => b - a);

  const mustIncludeStrikes = new Set<number>(
    [preScanAllKing, preScanFilteredKing].filter((s) => s > 0)
  );
  const inWindowStrikes = allUniqueStrikesDesc.filter(
    (s) =>
      (s >= chartBoundMin - sigma1Move * 0.35 &&
        s <= chartBoundMax + sigma1Move * 0.35) ||
      mustIncludeStrikes.has(s)
  );

  const baseVisibleStrikes =
    inWindowStrikes.length >= 5
      ? inWindowStrikes
      : allUniqueStrikesDesc.slice(0, 25);

  const visibleStrikeSet = new Set(baseVisibleStrikes);

  const isLatestSession =
    payload.sessions.length === 0 ||
    sessionDate === payload.sessions[0].isoDate;

  const activeBucketSet = new Set(activeBuckets);
  const nextExpBucketSet = new Set(nextExpBuckets);
  const preparedAll: PreparedGaiaBucket[] = [];
  for (const b of optionBuckets) {
    const p = prepareGaiaBucket(b, activeBucketSet.has(b), nextExpBucketSet.has(b));
    if (p) preparedAll.push(p);
  }

  const closedCacheKey =
    candles.length >= 2
      ? `${ticker}|${sessionDate}|${exposureMode}|${expFilter}|${optionBuckets.length}|${candles.length}|${candles[0]?.timestamp ?? 0}|${candles[candles.length - 2]?.timestamp ?? 0}|${candles[candles.length - 2]?.close ?? 0}|${baseVisibleStrikes.length}|${baseVisibleStrikes[0] ?? 0}`
      : "";
  const canReuseClosedBars =
    closedCacheKey.length > 0 &&
    closedBarColumnsCache !== null &&
    closedBarColumnsCache.key === closedCacheKey &&
    closedBarColumnsCache.columns.length === candles.length - 1;
  if (canReuseClosedBars && closedBarColumnsCache) {
    for (const s of closedBarColumnsCache.extraStrikes) {
      visibleStrikeSet.add(s);
    }
  }

  // Evaluate Black-Scholes exposure in a single pass across prepared buckets per bar
  const columnsByBar: StrikeExposureColumn[] = candles.map((candle, idx) => {
    if (canReuseClosedBars && idx < candles.length - 1 && closedBarColumnsCache) {
      return closedBarColumnsCache.columns[idx];
    }
    const spot =
      isLatestSession && idx === candles.length - 1
        ? (candle.close > 0 ? candle.close : payload.spotPrice)
        : candle.close;
    const logSpot = Math.log(Math.max(1e-4, spot));

    const allExpStrikeTotals = new Map<number, number>();
    const strikeTotals = expFilter === "ALL" ? allExpStrikeTotals : new Map<number, number>();
    const strikeGexTotals = new Map<number, number>();
    const strikeVexTotals = new Map<number, number>();
    const nextExpTotals = expFilter === "ALL" && nextExpBuckets.length > 0 ? new Map<number, number>() : null;

    for (let i = 0; i < preparedAll.length; i++) {
      const prep = preparedAll[i];
      const { netGexM, netVexM } = evaluatePreparedBucketDual(spot, logSpot, prep);
      const valM =
        exposureMode === "GEX"
          ? netGexM
          : exposureMode === "VEX"
          ? netVexM
          : netGexM + netVexM;

      allExpStrikeTotals.set(
        prep.strike,
        (allExpStrikeTotals.get(prep.strike) ?? 0) + valM
      );

      if (expFilter === "ALL" || prep.inActive) {
        strikeGexTotals.set(
          prep.strike,
          (strikeGexTotals.get(prep.strike) ?? 0) + netGexM
        );
        strikeVexTotals.set(
          prep.strike,
          (strikeVexTotals.get(prep.strike) ?? 0) + netVexM
        );
      }

      if (expFilter !== "ALL" && prep.inActive) {
        strikeTotals.set(
          prep.strike,
          (strikeTotals.get(prep.strike) ?? 0) + valM
        );
      }

      if (nextExpTotals && prep.inNextExp) {
        nextExpTotals.set(
          prep.strike,
          (nextExpTotals.get(prep.strike) ?? 0) + valM
        );
      }
    }

    let totalAllExpAbsBoardM = 0;
    const rankedAllExp: { strike: number; valueM: number }[] = [];
    for (const [strike, valM] of Array.from(allExpStrikeTotals.entries())) {
      const rounded = Number(valM.toFixed(2));
      totalAllExpAbsBoardM += Math.abs(valM);
      rankedAllExp.push({ strike, valueM: rounded });
    }
    rankedAllExp.sort((a, b) => Math.abs(b.valueM) - Math.abs(a.valueM));
    const allExpKingStrike =
      rankedAllExp[0]?.strike ??
      baseVisibleStrikes[baseVisibleStrikes.length - 1] ??
      Math.round(spot);
    const allExpKingAbsM = Math.abs(rankedAllExp[0]?.valueM ?? 0);
    const allExpKingConcPct =
      totalAllExpAbsBoardM > 0
        ? Number(((allExpKingAbsM / totalAllExpAbsBoardM) * 100).toFixed(1))
        : 0;

    let totalNetM = 0;
    let totalAbsBoardM = 0;
    const rankedFiltered: { strike: number; valueM: number }[] = [];
    const strikeValues: Record<number, number> = {};
    const strikeGexValues: Record<number, number> = {};
    const strikeVexValues: Record<number, number> = {};

    for (const [strike, valM] of Array.from(strikeTotals.entries())) {
      const rounded = Number(valM.toFixed(2));
      totalNetM += valM;
      totalAbsBoardM += Math.abs(valM);
      rankedFiltered.push({ strike, valueM: rounded });
      if (visibleStrikeSet.has(strike)) {
        strikeValues[strike] = rounded;
      }
    }

    for (const [strike, valM] of Array.from(strikeGexTotals.entries())) {
      if (visibleStrikeSet.has(strike)) {
        strikeGexValues[strike] = Number(valM.toFixed(2));
      }
    }
    for (const [strike, valM] of Array.from(strikeVexTotals.entries())) {
      if (visibleStrikeSet.has(strike)) {
        strikeVexValues[strike] = Number(valM.toFixed(2));
      }
    }

    rankedFiltered.sort((a, b) => Math.abs(b.valueM) - Math.abs(a.valueM));
    const topLevels = rankedFiltered.slice(0, 3);
    let filteredKingStrike =
      topLevels[0]?.strike ??
      baseVisibleStrikes[baseVisibleStrikes.length - 1] ??
      Math.round(spot);
    let filteredKingAbsM = Math.abs(topLevels[0]?.valueM ?? 0);
    let filteredKingConcPct =
      totalAbsBoardM > 0
        ? Number(((filteredKingAbsM / totalAbsBoardM) * 100).toFixed(1))
        : 0;

    // When viewing All-Exp, also compute the Tactical 0DTE/Next-Exp King so the chart always shows the nearest expiration magnet alongside All-Exp King
    if (nextExpTotals) {
      let nextExpAbsBoardM = 0;
      let bestNextStrike = allExpKingStrike;
      let bestNextAbsM = -1;
      for (const [strike, valM] of Array.from(nextExpTotals.entries())) {
        const absM = Math.abs(valM);
        nextExpAbsBoardM += absM;
        if (absM > bestNextAbsM) {
          bestNextAbsM = absM;
          bestNextStrike = strike;
        }
      }
      if (bestNextAbsM > 0) {
        filteredKingStrike = bestNextStrike;
        filteredKingAbsM = bestNextAbsM;
        filteredKingConcPct =
          nextExpAbsBoardM > 0
            ? Number(((bestNextAbsM / nextExpAbsBoardM) * 100).toFixed(1))
            : 0;
      }
    }

    const kingStrike =
      expFilter === "ALL" ? allExpKingStrike : filteredKingStrike;
    const kingConcPct =
      expFilter === "ALL" ? allExpKingConcPct : filteredKingConcPct;

    // Ensure both King strikes are included in strikeValues & visibleStrikeSet
    if (strikeValues[filteredKingStrike] === undefined) {
      const filtVal = strikeTotals.get(filteredKingStrike) ?? 0;
      strikeValues[filteredKingStrike] = Number(filtVal.toFixed(2));
      visibleStrikeSet.add(filteredKingStrike);
    }
    if (rankedAllExp[0] && strikeValues[allExpKingStrike] === undefined) {
      const allKingInFiltered = strikeTotals.get(allExpKingStrike) ?? 0;
      strikeValues[allExpKingStrike] = Number(allKingInFiltered.toFixed(2));
      visibleStrikeSet.add(allExpKingStrike);
    }

    // Exposure-weighted Book Center across visible strikes
    let weightedStrikeSum = 0;
    let absWeightTotal = 0;
    for (const s of Array.from(visibleStrikeSet)) {
      const absExp = Math.abs(strikeValues[s] ?? 0);
      weightedStrikeSum += s * absExp;
      absWeightTotal += absExp;
    }
    const bookCenter =
      absWeightTotal > 0
        ? Number((weightedStrikeSum / absWeightTotal).toFixed(2))
        : Number(spot.toFixed(2));

    return {
      netGexB: Number((totalNetM / 1000).toFixed(2)),
      kingStrike,
      kingConcPct,
      allExpKingStrike,
      allExpKingConcPct,
      filteredKingStrike,
      filteredKingConcPct,
      bookCenter,
      strikeValues,
      strikeGexValues,
      strikeVexValues,
      topLevels,
    };
  });

  if (closedCacheKey.length > 0 && columnsByBar.length >= 2) {
    const baseSet = new Set(baseVisibleStrikes);
    const extraStrikes = Array.from(visibleStrikeSet).filter((s) => !baseSet.has(s));
    closedBarColumnsCache = {
      key: closedCacheKey,
      columns: columnsByBar.slice(0, columnsByBar.length - 1),
      extraStrikes,
    };
  }

  const visibleStrikes = Array.from(visibleStrikeSet).sort((a, b) => b - a);

  // Include visible strikes, candles, both King strikes, and full ±2σ Expected-Move Cone bounds + padding
  const lastCol = columnsByBar[columnsByBar.length - 1];
  const allExpKingFinal = lastCol?.allExpKingStrike ?? priorClose;
  const filteredKingFinal = lastCol?.filteredKingStrike ?? priorClose;
  const allDomainPrices = [
    ...visibleStrikes,
    ...candleHighs,
    ...candleLows,
    ...maValues,
    priorClose - sigma2Move,
    priorClose + sigma2Move,
    allExpKingFinal,
    filteredKingFinal,
  ];
  const minPrice = Math.min(...allDomainPrices);
  const maxPrice = Math.max(...allDomainPrices);
  const padPts = Math.max(Math.max(0.05, priorClose * 0.002), (maxPrice - minPrice) * 0.06);
  const yMin = Number((minPrice - padPts).toFixed(2));
  const yMax = Number((maxPrice + padPts).toFixed(2));

  // 5 evenly spaced right-axis price ticks across the visible domain
  const tickTop = maxPrice - padPts * 0.55;
  const tickBot = minPrice + padPts * 0.95;
  const tickStep = (tickTop - tickBot) / 4;
  const yAxisTicks = [0, 1, 2, 3, 4].map((idx) =>
    Number((tickTop - idx * tickStep).toFixed(2))
  );

  return {
    ticker,
    sessionDate,
    bookLabel,
    priorClose,
    sigma1Move,
    sigma2Move,
    yMin,
    yMax,
    yAxisTicks,
    visibleStrikes,
    candles,
    columnsByBar,
    pivotSignals5m,
    mtfByBar,
  };
}
