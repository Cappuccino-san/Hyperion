import type { FlowGammaVwapSnapshot } from "@/lib/flowGammaVwap";
import type { DailyTradeStore } from "@/lib/execution/types";

export const MAX_BTO_ENTRY_LAG_MINS = 15;

/**
 * Causally updates per-ticker timestamps of the latest Flow VWAP polarity cross
 * or local 5m reversal turn on `DailyTradeStore`, enabling zero-lookahead
 * `entryLag <= 15m` enforcement across live ticks and historical replay.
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

  if (prevClose <= prevVwap && latest5mCandle.close > curVwap) {
    bullTs = barTs;
  }
  if (prevClose >= prevVwap && latest5mCandle.close < curVwap) {
    bearTs = barTs;
  }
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
  };
  store.lastFlowTriggerTsByTicker = map;
}
