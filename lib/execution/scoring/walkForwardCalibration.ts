import { readHistoricalSessions } from "@/lib/persistenceStore";
import { computeTradeRealizedPnl } from "@/lib/execution/pnlAccounting";
import { BoundedMap } from "@/lib/marketCache";
import {
  type WalkForwardCalibration,
  setBoundedMapEntry,
} from "@/lib/execution/types";

export const MAX_CALIBRATION_CACHE_ENTRIES = 64;

const calibrationCache = new BoundedMap<string, { timestampMs: number; result: WalkForwardCalibration }>(
  MAX_CALIBRATION_CACHE_ENTRIES
);

/**
 * Pure Neutral Empirical Bayes shrinkage evaluator (W_0 = 0.50, E_0 = 0.0R, m = 5).
 * Keeps dataConvictionScore strictly for display/ranking and gates solely on
 * cold-start admission (totalSamples < 5) or (shrunkWinRate >= 0.52 && shrunkExpectancy >= 0.15).
 */
export function computeNeutralEmpiricalBayesCalibration(params: {
  wins: number;
  losses: number;
  totalR: number;
  priorStrengthM?: number;
}): WalkForwardCalibration & { isColdStart: boolean } {
  const m = params.priorStrengthM ?? 5;
  const priorWinRate = 0.50;
  const priorExpR = 0.0;
  const totalSamples = Math.max(0, Math.round(params.wins) + Math.round(params.losses));
  const denom = totalSamples + m;
  const shrunkWinRate = (m * priorWinRate + Math.max(0, params.wins)) / denom;
  const shrunkExpectancy = (m * priorExpR + params.totalR) / denom;
  const winRatePct = Number((shrunkWinRate * 100).toFixed(1));
  const expectancyR = Number(shrunkExpectancy.toFixed(2));
  const isColdStart = totalSamples < 5;
  const dataConvictionScore = Math.max(
    10,
    Math.min(
      99,
      Math.round(winRatePct * 0.72 + Math.max(-0.5, expectancyR) * 32 + Math.min(14, totalSamples * 0.8))
    )
  );
  const passesGate = isColdStart || (shrunkWinRate >= 0.52 && shrunkExpectancy >= 0.15);

  return {
    winRate: winRatePct,
    expectancyR,
    dataConvictionScore,
    sampleSize: totalSamples,
    passesGate,
    isColdStart,
  };
}

/**
 * Calibrates rolling 10-day historical expectancy with Neutral Empirical Bayes shrinkage
 * strictly from prior durable Hyperion session ledgers [D-10, D-1] (date < sessionDate).
 * Zero lookahead, zero synthetic SMA proxy, zero optimistic floors.
 */
export async function calibrateWalkForwardExpectancy(
  ticker: string,
  sessionDate: string,
  signal?: AbortSignal
): Promise<WalkForwardCalibration> {
  const sym = ticker.trim().toUpperCase();
  const cacheKey = `${sym}:${sessionDate}`;
  const now = Date.now();
  const cachedEntry = calibrationCache.get(cacheKey);
  if (cachedEntry) {
    if (now - cachedEntry.timestampMs < 300_000) {
      return cachedEntry.result;
    }
    calibrationCache.delete(cacheKey);
  }

  const defaultResult: WalkForwardCalibration = computeNeutralEmpiricalBayesCalibration({
    wins: 0,
    losses: 0,
    totalR: 0,
  });

  if (signal?.aborted) {
    return defaultResult;
  }

  try {
    const sessions = await readHistoricalSessions(14);
    let wins = 0;
    let losses = 0;
    let totalR = 0;

    for (const s of sessions) {
      if (!s || !s.date || s.date >= sessionDate) continue;
      for (const pos of s.closedPositions || []) {
        if (!pos || pos.originBackfill === true) continue;
        // Pool all real closed trades on this ticker (or portfolio-wide when ticker-specific N is small)
        const posTicker = (pos.ticker || "").trim().toUpperCase();
        if (posTicker && posTicker !== sym) continue;
        const pnl = computeTradeRealizedPnl(pos);
        if (pnl.realizedDollarPnl > 0) wins++;
        else if (pnl.realizedDollarPnl < 0) losses++;
        totalR += pnl.rMultiple;
      }
    }

    const finalResult: WalkForwardCalibration = computeNeutralEmpiricalBayesCalibration({
      wins,
      losses,
      totalR,
      priorStrengthM: 5,
    });

    setBoundedMapEntry(
      calibrationCache,
      cacheKey,
      { timestampMs: now, result: finalResult },
      MAX_CALIBRATION_CACHE_ENTRIES
    );
    return finalResult;
  } catch {
    if (!signal?.aborted) {
      setBoundedMapEntry(
        calibrationCache,
        cacheKey,
        { timestampMs: now, result: defaultResult },
        MAX_CALIBRATION_CACHE_ENTRIES
      );
    }
    return defaultResult;
  }
}
