import type { FlowGammaVwapSnapshot } from "@/lib/flowGammaVwap";
import type { ContractType, DailyTradeStore } from "@/lib/execution/types";

export const MAX_BTO_ENTRY_LAG_MINS = 15;

/**
 * Causally updates per-ticker timestamps of the latest strict Flow VWAP polarity cross
 * (`vwapCrossBullTs` / `vwapCrossBearTs`) separately from noisy green/red 5m bar turns
 * (`bullTs` / `bearTs`) on `DailyTradeStore`, enabling zero-lookahead `entryLag <= 15m`
 * enforcement across live ticks and historical replay.
 *
 * Initializes `vwapCrossBullTs` / `vwapCrossBearTs` on the opening bar (`09:30/09:35`)
 * or after any session/data gap > 15m so opening-drive breakouts (`09:35-09:45 ET`)
 * have `lag <= 15m` and are NOT blocked.
 */
export function updateFlowTriggerTracker(
  store: DailyTradeStore,
  normalizedTicker: string,
  latest5mCandle: {
    open: number;
    high: number;
    low: number;
    close: number;
    sma34: number;
    timestamp?: number;
    flowSnapshot?: FlowGammaVwapSnapshot | null;
  } | null | undefined,
  fallbackNowTs?: number
): void {
  if (!latest5mCandle) return;
  const barTs =
    typeof latest5mCandle.timestamp === "number" && latest5mCandle.timestamp > 0
      ? latest5mCandle.timestamp
      : typeof fallbackNowTs === "number" && fallbackNowTs > 0
        ? fallbackNowTs
        : 0;
  if (!(barTs > 0)) return;

  const map = { ...(store.lastFlowTriggerTsByTicker || {}) };
  const prev = map[normalizedTicker];
  const curVwap =
    latest5mCandle.flowSnapshot?.flowVwap && latest5mCandle.flowSnapshot.flowVwap > 0
      ? latest5mCandle.flowSnapshot.flowVwap
      : latest5mCandle.sma34;

  if (!prev || typeof prev.lastBarTs !== "number" || barTs - prev.lastBarTs > 900) {
    map[normalizedTicker] = {
      lastBarTs: barTs,
      prevClose: latest5mCandle.close,
      prevOpen: latest5mCandle.open,
      prevLow: latest5mCandle.low,
      prevHigh: latest5mCandle.high,
      prevFlowVwap: curVwap,
      prev2Low: latest5mCandle.low,
      prev2High: latest5mCandle.high,
      prev2Open: latest5mCandle.open,
      prev2Close: latest5mCandle.close,
      bullTs: barTs,
      bearTs: barTs,
      vwapCrossBullTs: barTs,
      vwapCrossBearTs: barTs,
    };
    store.lastFlowTriggerTsByTicker = map;
    return;
  }

  if (barTs <= prev.lastBarTs) {
    return;
  }

  const prevClose = prev.prevClose ?? latest5mCandle.open;
  const prevOpen = prev.prevOpen ?? latest5mCandle.open;
  const prevLow = prev.prevLow ?? latest5mCandle.low;
  const prevHigh = prev.prevHigh ?? latest5mCandle.high;
  const prevVwap = prev.prevFlowVwap ?? curVwap;
  const prev2Low = prev.prev2Low ?? prevLow;
  const prev2High = prev.prev2High ?? prevHigh;

  let bullTs = prev.bullTs ?? barTs;
  let bearTs = prev.bearTs ?? barTs;
  let vwapCrossBullTs = prev.vwapCrossBullTs ?? prev.bullTs ?? barTs;
  let vwapCrossBearTs = prev.vwapCrossBearTs ?? prev.bearTs ?? barTs;

  // Strict Flow VWAP polarity cross (3A): ONLY updated on actual close-across-VWAP flip
  if (prevClose <= prevVwap && latest5mCandle.close > curVwap) {
    bullTs = barTs;
    vwapCrossBullTs = barTs;
  }
  if (prevClose >= prevVwap && latest5mCandle.close < curVwap) {
    bearTs = barTs;
    vwapCrossBearTs = barTs;
  }

  // Legacy noisy 5m bar turns tracked separately on bullTs/bearTs (never reset vwapCross*Ts)
  if (
    latest5mCandle.close > latest5mCandle.open &&
    (latest5mCandle.low <= prevLow || prevClose < prevOpen) &&
    latest5mCandle.close > prevOpen &&
    (prevLow <= prev2Low || prevClose <= prevOpen)
  ) {
    bullTs = barTs;
  }
  if (
    latest5mCandle.close < latest5mCandle.open &&
    (latest5mCandle.high >= prevHigh || prevClose > prevOpen) &&
    latest5mCandle.close < prevOpen &&
    (prevHigh >= prev2High || prevClose >= prevOpen)
  ) {
    bearTs = barTs;
  }

  map[normalizedTicker] = {
    lastBarTs: barTs,
    prevClose: latest5mCandle.close,
    prevOpen: latest5mCandle.open,
    prevLow: latest5mCandle.low,
    prevHigh: latest5mCandle.high,
    prevFlowVwap: curVwap,
    prev2Low: prevLow,
    prev2High: prevHigh,
    prev2Open: prevOpen,
    prev2Close: prevClose,
    bullTs,
    bearTs,
    vwapCrossBullTs,
    vwapCrossBearTs,
  };
  store.lastFlowTriggerTsByTicker = map;
}

/**
 * Returns elapsed minutes since the most recent strict Flow VWAP polarity cross
 * for the requested direction (falls back to legacy bullTs/bearTs only if vwapCross*Ts absent).
 */
export function getFlowVwapCrossLagMins(
  store: DailyTradeStore,
  normalizedTicker: string,
  direction: ContractType,
  nowTs: number
): number {
  const tracker = store.lastFlowTriggerTsByTicker?.[normalizedTicker];
  if (!tracker) return 0;
  const crossTs =
    direction === "CALL"
      ? tracker.vwapCrossBullTs ?? tracker.bullTs
      : tracker.vwapCrossBearTs ?? tracker.bearTs;
  if (typeof crossTs !== "number" || crossTs <= 0) return 0;
  return Math.max(0, Math.round((nowTs - crossTs) / 60));
}
