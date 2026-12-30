import { isMarketOpen } from "@/lib/marketDataService";
import { getTickerPreset } from "@/lib/tickerPresets";
import {
  evaluateTradeSignals,
  evaluateAllActivePositions,
  evaluateBtoCandidatePreview,
  fetchLiveCboeOptions,
  fetchLive5mCandleAndDivergence,
  flushPendingDiscordAlerts,
  getCachedSpotPrice,
  loadTradeStore,
  rankCrossTickerCandidatesByNetEv,
  recordIdleFlowTelemetry,
  type BtoCandidatePreviewResult,
  type CrossTickerNetEvCandidate,
  type TradeEvaluationParams,
} from "@/lib/tradeSignalEngine";
import { resolveExecutionMode } from "@/lib/brokerExecution";
import {
  computeOptionsAnalytics,
  deriveTacticalStructuralLevels,
  type NormalizedOptionContract,
} from "@/lib/optionsExposure";
import {
  evaluateAndPersistSessionPlaybook,
  evaluateDealerFlowTapeGraduation,
  evaluateLiveCircuitBreaker,
  evaluatePromotionReadiness,
  runPostMarketAttribution,
  shouldRefreshSupervisorCheckpoint,
  type DealerFlowTapeGraduationReport,
  type LiveCircuitBreakerDecision,
  type PromotionReadinessReport,
} from "@/lib/agenticSupervisor";
import {
  flushPersistenceWrites,
  readAlphaPriorsSync,
  readHistoricalSessions,
  readSupervisorPolicySync,
} from "@/lib/persistenceStore";
import {
  MORNING_ENTRY_CUTOFF_EXCLUSIVE_MINS,
  evaluatePortfolioGovernor,
} from "@/lib/execution/portfolioGovernor";
import type { DailyTradeStore, ExecutionMode } from "@/lib/execution/types";
import { getMergedIntradayHistory } from "@/lib/intradayHistory";
import { computeCanonicalPdeSeries } from "@/lib/flowGammaVwap";
import { getEtClockParts, getSessionBoundsEt, type SessionBoundsEt } from "@/lib/gaiaSessionGuards";

export {
  evaluateBtoCandidatePreview,
  rankCrossTickerCandidatesByNetEv,
  type BtoCandidatePreviewResult,
  type CrossTickerNetEvCandidate,
};
import { evaluateZeroFlowFilter } from "@/lib/zeroFlowFilter";
import { evaluateZeroShadowTick } from "@/lib/zeroShadowLedger";
import {
  recordDealerFlowTapeSnapshot,
  triggerDealerFlowTapeSweep,
} from "@/lib/dealerFlowRecorder";
import {
  acquireCrossProcessExecutionLease,
  getExecutionRole,
  isNonLeaderRole,
  releaseCrossProcessExecutionLease,
  type ExecutionRole,
} from "@/lib/executionLease";

function resolveDaemonExecutionRole(): ExecutionRole {
  const role = getExecutionRole();
  if (role === "auto" && process.env.NODE_ENV === "development") {
    return "follower";
  }
  return role;
}

export function getRuntimeExecutionMode(
  env: Record<string, string | undefined> = process.env
): ExecutionMode {
  const botState = getBotState();
  if (botState.runtimeExecutionModeOverride === "PAPER_SHADOW") {
    return "PAPER_SHADOW";
  }
  return resolveExecutionMode(env);
}

export function resetRuntimeExecutionModeOverride(): void {
  const botState = getBotState();
  botState.runtimeExecutionModeOverride = null;
  botState.circuitBreakerDemotedAtMs = undefined;
  botState.circuitBreakerDemotionReason = null;
  botState.lastCircuitBreaker = null;
  botState.lastPromotionReadiness = null;
  botState.lastDealerFlowTapeGraduation = null;
  botState.lastGovernanceEvalDateEt = null;
  botState.lastGovernanceEvalAtMs = 0;
}

function resolveLiveExecutionMode(): ExecutionMode {
  return getRuntimeExecutionMode();
}

function isPastEntryCutoff(etMins: number, bounds: SessionBoundsEt): boolean {
  return etMins >= Math.min(MORNING_ENTRY_CUTOFF_EXCLUSIVE_MINS, bounds.entryCutoffMins);
}

const POLL_INTERVAL_MS = 20_000; // 20 seconds during RTH
export const DEFAULT_WATCH_TICKERS = ["SPY", "QQQ", "IWM"] as const;

export function isAllowedAutonomousTicker(rawTicker?: string): boolean {
  const cleaned = (rawTicker || "").trim().toUpperCase().replace(/^\$/, "");
  return cleaned === "SPY" || cleaned === "QQQ" || cleaned === "IWM";
}
const MAX_TRACKED_TICKERS = 8;
const TRACKED_TICKER_TTL_MS = 4 * 60 * 60_000;
void MAX_TRACKED_TICKERS;
void TRACKED_TICKER_TTL_MS;

interface LiveBotGlobalState {
  intervalId: ReturnType<typeof setInterval> | null;
  mocTimerId: ReturnType<typeof setTimeout> | null;
  isPolling: boolean;
  inFlightTickPromise: Promise<void> | null;
  activeController: AbortController | null;
  isStopped: boolean;
  isExecutionHalted?: boolean;
  isEvaluatingLiveBar: boolean;
  lockAcquiredAtMs: number;
  lastLockRefreshAtMs?: number;
  lockToken: number;
  lockWaiters?: Set<() => void>;
  startedAtMs: number;
  lastPollAtMs: number;
  lastStatus: string;
  pollCount: number;
  sessionDateEt: string;
  dispatchedCount: number;
  activeTrackedTickers: Map<string, number>;
  lastVetoLogBucketByTicker?: Record<string, string>;
  runtimeExecutionModeOverride?: ExecutionMode | null;
  circuitBreakerDemotedAtMs?: number;
  circuitBreakerDemotionReason?: string | null;
  lastCircuitBreaker?: LiveCircuitBreakerDecision | null;
  lastPromotionReadiness?: PromotionReadinessReport | null;
  lastDealerFlowTapeGraduation?: DealerFlowTapeGraduationReport | null;
  lastGovernanceEvalDateEt?: string | null;
  lastGovernanceEvalAtMs?: number;
}

function logThrottledVeto(
  botState: LiveBotGlobalState,
  ticker: string,
  barBucketKey: string,
  detail: string
): void {
  const map = (botState.lastVetoLogBucketByTicker ??= {});
  const dedupKey = `${barBucketKey}:${detail}`;
  if (map[ticker] === dedupKey) return;
  map[ticker] = dedupKey;
  console.log(`[LiveBotDaemon] VETO ${ticker} (${barBucketKey}): ${detail}`);
}

declare global {
  var __hyperionLiveBotState: LiveBotGlobalState | undefined;
}

export function getEtClockNow(nowMs: number = Date.now()): {
  etDate: string;
  etMins: number;
  isWeekday: boolean;
} {
  const { etDate, etMins, isWeekday } = getEtClockParts(nowMs);
  return { etDate, etMins, isWeekday };
}

function getEtDateString(nowMs: number = Date.now()): string {
  return getEtClockNow(nowMs).etDate;
}

function isWithinRthWindow(nowMs: number = Date.now()): boolean {
  const dt = new Date(nowMs);
  const { isWeekday, etMins, etDate } = getEtClockNow(nowMs);
  if (!isWeekday) return false;

  const mkt = isMarketOpen(dt);
  if (!mkt.open) return false;

  const bounds = getSessionBoundsEt(etDate);
  return etMins >= bounds.rthOpenMins && etMins < bounds.rthCloseMins;
}

function getBotState(): LiveBotGlobalState {
  const now = Date.now();
  if (!globalThis.__hyperionLiveBotState) {
    globalThis.__hyperionLiveBotState = {
      intervalId: null,
      mocTimerId: null,
      isPolling: false,
      inFlightTickPromise: null,
      activeController: null,
      isStopped: false,
      isEvaluatingLiveBar: false,
      lockAcquiredAtMs: 0,
      lockToken: 0,
      startedAtMs: now,
      lastPollAtMs: 0,
      lastStatus: "IDLE",
      pollCount: 0,
      sessionDateEt: getEtDateString(),
      dispatchedCount: 0,
      activeTrackedTickers: new Map<string, number>(DEFAULT_WATCH_TICKERS.map((t) => [t, now])),
    };
  } else if (!globalThis.__hyperionLiveBotState.activeTrackedTickers) {
    globalThis.__hyperionLiveBotState.activeTrackedTickers = new Map<string, number>(DEFAULT_WATCH_TICKERS.map((t) => [t, now]));
  } else {
    for (const pinned of DEFAULT_WATCH_TICKERS) {
      if (!globalThis.__hyperionLiveBotState.activeTrackedTickers.has(pinned)) {
        globalThis.__hyperionLiveBotState.activeTrackedTickers.set(pinned, now);
      }
    }
  }
  return globalThis.__hyperionLiveBotState;
}

function scheduleAlignedMocTick(): void {
  const botState = getBotState();
  if (botState.isStopped || isNonLeaderRole(resolveDaemonExecutionRole())) return;

  if (botState.mocTimerId) {
    clearTimeout(botState.mocTimerId);
    botState.mocTimerId = null;
  }

  const nowMs = Date.now();
  const clock = getEtClockNow(nowMs);
  if (!clock.isWeekday) return;

  const bounds = getSessionBoundsEt(clock.etDate);
  if (clock.etMins >= bounds.eodFlatMins) return;

  // Align precisely to the start of eodFlatMins (15:55:00 ET or 12:55:00 ET on early close)
  const minsUntilMoc = bounds.eodFlatMins - clock.etMins;
  const dtNow = new Date(nowMs);
  const secRemainderMs = (60 - dtNow.getSeconds()) * 1000 - dtNow.getMilliseconds();
  const delayMs = Math.max(250, (minsUntilMoc - 1) * 60_000 + secRemainderMs + 150);

  if (delayMs > 8 * 60 * 60_000) return;

  botState.mocTimerId = setTimeout(() => {
    botState.mocTimerId = null;
    if (!botState.isStopped) {
      void runLiveBotTick();
    }
  }, delayMs);

  if (typeof botState.mocTimerId === "object" && "unref" in botState.mocTimerId) {
    botState.mocTimerId.unref();
  }
}

export function normalizeTrackedTicker(raw?: string): string {
  const cleaned = (raw || "").trim().toUpperCase().replace(/^\$/, "");
  if (!cleaned || !/^[A-Z0-9._-]{1,10}$/.test(cleaned)) return "";
  return cleaned === "SPX" ? "SPXW" : cleaned;
}

export function registerActiveTrackedTicker(rawTicker?: string): string[] {
  const sym = normalizeTrackedTicker(rawTicker);
  const botState = getBotState();
  const now = Date.now();
  if (!botState.activeTrackedTickers) {
    botState.activeTrackedTickers = new Map(DEFAULT_WATCH_TICKERS.map((t) => [t, now]));
  }
  // Strictly lock autonomous enrollment to DEFAULT_WATCH_TICKERS (SPY, QQQ, and IWM only)
  if (sym && isAllowedAutonomousTicker(sym)) {
    botState.activeTrackedTickers.set(sym, now);
  }
  for (const k of Array.from(botState.activeTrackedTickers.keys())) {
    if (!isAllowedAutonomousTicker(k)) {
      botState.activeTrackedTickers.delete(k);
    }
  }
  return getActiveTrackedTickers();
}

export function getActiveTrackedTickers(): string[] {
  const botState = getBotState();
  const now = Date.now();
  const store = loadTradeStore();
  if (!botState.activeTrackedTickers) {
    botState.activeTrackedTickers = new Map(DEFAULT_WATCH_TICKERS.map((t) => [t, now]));
  }
  const ordered = new Set<string>(DEFAULT_WATCH_TICKERS);
  // Include any already-open position solely so STC / MOC liquidation can close it cleanly
  for (const [k, pos] of Object.entries(store.activePositions || {})) {
    if (!pos || pos.status === "CLOSED") continue;
    const norm = normalizeTrackedTicker(k);
    if (norm) ordered.add(norm);
  }
  return Array.from(ordered);
}

function computeLiveLevelsForTicker(
  ticker: string,
  resolvedSpot: number,
  contracts: NormalizedOptionContract[],
  previousClose: number
) {
  const refSpot = ticker === "SPXW" || ticker === "SPX" ? resolvedSpot / 10 : resolvedSpot;
  const atmContracts = contracts.filter(
    (c) => c.iv > 0.01 && c.iv < 3 && Math.abs(c.strike - refSpot) <= refSpot * 0.03
  );
  const atmIv =
    atmContracts.length > 0
      ? atmContracts.reduce((s, c) => s + c.iv, 0) / atmContracts.length
      : getTickerPreset(ticker, resolvedSpot).impliedVolatility;
  const analytics = computeOptionsAnalytics({
    ticker,
    dataSource: "CBOE_MARKET_DATA",
    spotPrice: resolvedSpot,
    previousClose: previousClose > 0 ? previousClose : resolvedSpot,
    impliedVolatility: atmIv,
    contracts,
  });
  const levels = deriveTacticalStructuralLevels(analytics);
  const rawZeroDte = analytics.gammaLevelsByFilter?.["0DTE"];
  return {
    ...levels,
    zeroDteCallWall:
      rawZeroDte?.callWall && rawZeroDte.callWall > 0 ? rawZeroDte.callWall : levels.callWall,
    zeroDtePutWall:
      rawZeroDte?.putWall && rawZeroDte.putWall > 0 ? rawZeroDte.putWall : levels.putWall,
    zeroDteZeroGamma:
      rawZeroDte?.zeroGamma && rawZeroDte.zeroGamma > 0 ? rawZeroDte.zeroGamma : levels.zeroGamma,
    kingNode: analytics.kingNode,
  };
}

export function isEvaluatingLiveBar(): boolean {
  return Boolean(globalThis.__hyperionLiveBotState?.isEvaluatingLiveBar);
}

export function acquireBarEvaluationLock(): number {
  const state = getBotState();
  const effectiveRole = resolveDaemonExecutionRole();
  if (isNonLeaderRole(effectiveRole)) {
    state.lastStatus = effectiveRole === "follower" ? "FOLLOWER_MODE" : "OBSERVER_MODE";
    return 0;
  }

  const nowMs = Date.now();
  const lastLockActivityMs = Math.max(state.lockAcquiredAtMs || 0, state.lastLockRefreshAtMs || 0);
  if (state.isEvaluatingLiveBar && nowMs - lastLockActivityMs < 30_000) {
    return 0;
  }
  if (state.inFlightTickPromise) {
    if (nowMs - lastLockActivityMs < 30_000) {
      return 0;
    }
    try {
      state.activeController?.abort();
    } catch {}
    state.inFlightTickPromise = null;
    state.isPolling = false;
  }

  const lease = acquireCrossProcessExecutionLease({ nowMs, forceRole: effectiveRole });
  if (!lease.acquired) {
    state.lastStatus = isNonLeaderRole(lease.role)
      ? lease.role === "follower"
        ? "FOLLOWER_MODE"
        : "OBSERVER_MODE"
      : "LEASE_HELD_BY_PEER";
    return 0;
  }

  state.isEvaluatingLiveBar = true;
  state.lockAcquiredAtMs = nowMs;
  state.lastLockRefreshAtMs = nowMs;
  state.lockToken = (state.lockToken || 0) + 1;
  return state.lockToken;
}

export async function acquireBarEvaluationLockWithWait(
  timeoutMs: number = 2500,
  signal?: AbortSignal
): Promise<number> {
  if (isNonLeaderRole(resolveDaemonExecutionRole())) {
    return 0;
  }
  const immediate = acquireBarEvaluationLock();
  if (immediate) return immediate;

  const state = getBotState();
  if (!state.lockWaiters) {
    state.lockWaiters = new Set<() => void>();
  }

  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (signal?.aborted) return 0;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        state.lockWaiters?.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(50, remaining));
      state.lockWaiters?.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });

    if (signal?.aborted) return 0;
    const tok = acquireBarEvaluationLock();
    if (tok) return tok;
  }
  return 0;
}

export function refreshBarEvaluationLock(token?: number): void {
  const state = getBotState();
  if (typeof token === "number" && token > 0 && state.lockToken === token && state.isEvaluatingLiveBar) {
    const nowMs = Date.now();
    state.lockAcquiredAtMs = nowMs;
    state.lastLockRefreshAtMs = nowMs;
    acquireCrossProcessExecutionLease({ nowMs, forceRole: resolveDaemonExecutionRole() });
  }
}

export function releaseBarEvaluationLock(token?: number): void {
  const state = getBotState();
  if (
    typeof token !== "number" ||
    !Number.isFinite(token) ||
    token <= 0 ||
    state.lockToken !== token
  ) {
    return;
  }
  state.isEvaluatingLiveBar = false;
  state.lockAcquiredAtMs = 0;
  state.lastLockRefreshAtMs = 0;
  if (state.lockWaiters && state.lockWaiters.size > 0) {
    for (const wake of Array.from(state.lockWaiters)) {
      wake();
    }
  }
}

/**
 * Fail-Closed Hard MOC Force-Liquidation Fallback (15:55:00 ET / 12:55:00 ET early close):
 * Closes still-open positions using cached spot + synthetic contract when upstream feeds stall/abort.
 * Caller must hold acquireBarEvaluationLock().
 */
export async function ensureMocCutoffForRemainingPositions(
  webhookUrl?: string,
  clock: { etDate: string; etMins: number } = getEtClockNow()
): Promise<number> {
  const bounds = getSessionBoundsEt(clock.etDate);
  if (clock.etMins < bounds.eodFlatMins) return 0;
  const store = loadTradeStore();
  const openEntries = Object.entries(store.activePositions || {}).filter(
    ([, pos]) => Boolean(pos && (pos.status === "OPEN" || pos.status === "PARTIAL_TP1"))
  );
  if (openEntries.length === 0) return 0;

  const mocController = new AbortController();
  const mocTimeout = setTimeout(() => mocController.abort(), 6_000);
  let dispatched = 0;
  try {
    for (const [ticker, pos] of openEntries) {
      if (mocController.signal.aborted) break;
      if (!pos) continue;
      const cachedSpot = Number(
        getCachedSpotPrice(ticker) ||
          store.prevSpotPrices?.[ticker] ||
          store.prevSpotPrices?.[pos.ticker] ||
          pos.btoSpotPrice ||
          0
      );
      if (cachedSpot <= 0) continue;
      const syntheticContract: NormalizedOptionContract = {
        symbol: pos.contractLabel || ticker,
        strike: pos.strike,
        expiration: pos.expiration,
        optionType: pos.contractType === "CALL" ? "C" : "P",
        bid: pos.optionBid ?? pos.btoOptionMid,
        ask: pos.optionAsk ?? pos.btoOptionMid,
        last: pos.btoOptionMid,
        volume: 1,
        openInterest: 1,
        delta: pos.contractType === "CALL" ? 0.5 : -0.5,
        gamma: 0,
        vega: 0,
        iv: pos.entryIv ?? 0.25,
        percentChange: 0,
      };
      const res = await evaluateTradeSignals({
        ticker,
        spotPrice: cachedSpot,
        callWall: 0,
        putWall: 0,
        zeroGamma: 0,
        contracts: [syntheticContract],
        latest5mCandle: {
          open: cachedSpot,
          high: cachedSpot,
          low: cachedSpot,
          close: cachedSpot,
          sma34: cachedSpot,
        },
        divergence5m: "NO",
        divergence30m: "NO",
        webhookUrl,
        isHistoricalBackfill: false,
        signal: mocController.signal,
      });
      dispatched += res.emittedAlerts.filter(
        (a) => !a.isHistoricalBackfill && Boolean(webhookUrl?.trim())
      ).length;
    }
  } finally {
    clearTimeout(mocTimeout);
  }
  return dispatched;
}

export async function runLiveBotTick(): Promise<void> {
  const botState = getBotState();
  const effectiveRole = resolveDaemonExecutionRole();
  if (isNonLeaderRole(effectiveRole)) {
    botState.lastStatus = effectiveRole === "follower" ? "FOLLOWER_MODE" : "OBSERVER_MODE";
    return;
  }
  if (botState.isExecutionHalted) {
    botState.lastStatus = "LOCKED_BY_PILOT";
    return;
  }
  if (botState.isStopped || botState.isPolling || botState.inFlightTickPromise) return;

  const lockToken = acquireBarEvaluationLock();
  if (!lockToken) return;

  const rthOpen = isWithinRthWindow();
  const startClock = getEtClockNow();
  const startBounds = getSessionBoundsEt(startClock.etDate);
  const initialStore = loadTradeStore();
  const hasStrandedOpen = Object.keys(initialStore.activePositions || {}).length > 0;
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
  const hasWebhook = Boolean(webhookUrl?.trim());

  if (!rthOpen && !hasStrandedOpen) {
    if (
      startClock.isWeekday &&
      startClock.etMins >= startBounds.rthCloseMins &&
      startClock.etMins <= startBounds.rthCloseMins + 20 &&
      hasWebhook
    ) {
      await flushPendingDiscordAlerts({ webhookUrl }).catch(() => 0);
    }

    const currentPriors = readAlphaPriorsSync();
    const pendingAttributionTickers = DEFAULT_WATCH_TICKERS.filter(
      (sym) => currentPriors.lastAttributionDateByTicker?.[sym] !== startClock.etDate
    );
    const shouldRunPostMarket =
      startClock.isWeekday && startClock.etMins >= startBounds.rthCloseMins + 5;
    if (shouldRunPostMarket && pendingAttributionTickers.length > 0) {
      try {
        let attributedAny = false;
        for (const sym of pendingAttributionTickers) {
          const allTicks = getMergedIntradayHistory(sym, startClock.etDate);
          const rthTicks = allTicks.filter((tick) => {
            if (!tick || !Number.isFinite(tick.ts) || !Number.isFinite(tick.spot) || tick.spot <= 0) {
              return false;
            }
            const tickClock = getEtClockNow(tick.ts * 1000);
            return (
              tickClock.etDate === startClock.etDate &&
              tickClock.etMins >= startBounds.rthOpenMins &&
              tickClock.etMins < startBounds.rthCloseMins
            );
          });
          if (rthTicks.length < 6) continue;
          const bucketMap = new Map<number, typeof rthTicks>();
          for (const tick of rthTicks) {
            const bucket = Math.floor(tick.ts / 300) * 300;
            if (!bucketMap.has(bucket)) bucketMap.set(bucket, []);
            bucketMap.get(bucket)!.push(tick);
          }
          const bars = Array.from(bucketMap.entries())
            .sort((a, b) => a[0] - b[0])
            .map(([bucketTs, group]) => ({
              ts: bucketTs,
              open: group[0].spot,
              high: Math.max(...group.map((g) => g.spot)),
              low: Math.min(...group.map((g) => g.spot)),
              close: group[group.length - 1].spot,
            }));
          if (bars.length < 6) continue;
          const lastTick = rthTicks[rthTicks.length - 1];
          const attrCw = lastTick?.callWall || lastTick?.cw || 0;
          const attrPw = lastTick?.putWall || lastTick?.pw || 0;
          const attrZg = lastTick?.zeroGamma || lastTick?.zg || 0;
          const flowSeries = computeCanonicalPdeSeries({
            candles: bars.map((b) => ({
              timestamp: b.ts,
              open: b.open,
              high: b.high,
              low: b.low,
              close: b.close,
            })),
            structuralNodes:
              attrCw > 0 && attrPw > 0
                ? { ceilingNode: attrCw, floorNode: attrPw, zeroGamma: attrZg > 0 ? attrZg : undefined }
                : undefined,
          });
          const tickerClosed = (initialStore.closedPositions || []).filter(
            (p) =>
              p &&
              p.originBackfill !== true &&
              (p.ticker === sym || (sym === "SPY" && p.ticker === "SPXW"))
          );
          await runPostMarketAttribution({
            sessionDate: startClock.etDate,
            ticker: sym,
            bars,
            flowSeries,
            callWall: attrCw || undefined,
            putWall: attrPw || undefined,
            zeroGamma: attrZg || undefined,
            zeroDteKing: lastTick?.king,
            executedTrades: tickerClosed,
          });
          attributedAny = true;
        }
        if (attributedAny && !botState.isStopped) {
          botState.lastStatus = "POST_MARKET_ATTRIBUTED";
        }
      } catch (attrErr) {
        console.warn("[LiveBotDaemon] Post-market attribution failed:", attrErr);
      }
    }
    if (shouldRunPostMarket && botState.lastGovernanceEvalDateEt !== startClock.etDate) {
      try {
        await runPostMarketGovernanceChecks({ sessionDate: startClock.etDate });
      } catch (govErr) {
        console.warn("[LiveBotDaemon] Post-market governance check failed:", govErr);
      }
    }
    releaseBarEvaluationLock(lockToken);
    if (!botState.isStopped && botState.lastStatus !== "POST_MARKET_ATTRIBUTED") {
      botState.lastStatus = "OUTSIDE_RTH";
    }
    return;
  }

  if (rthOpen && !hasStrandedOpen && isPastEntryCutoff(startClock.etMins, startBounds)) {
    // Keep 1-minute Dealer-Flow Tape recording active across post-cutoff RTH even while flat
    void triggerDealerFlowTapeSweep().catch(() => {});
    if (hasWebhook) {
      await flushPendingDiscordAlerts({ webhookUrl }).catch(() => 0);
    }
    releaseBarEvaluationLock(lockToken);
    if (!botState.isStopped) botState.lastStatus = "OUTSIDE_ENTRY_WINDOW";
    return;
  }

  scheduleAlignedMocTick();
  botState.isPolling = true;
  botState.lastPollAtMs = Date.now();
  botState.pollCount += 1;
  if (!botState.isStopped) {
    botState.lastStatus = rthOpen ? "POLLING_RTH" : "EOD_STRANDED_CLEANUP";
  }

  const controller = new AbortController();
  botState.activeController = controller;
  const timeoutId = setTimeout(() => controller.abort(), 12_000);

  let tickWork: Promise<void> | null = null;
  tickWork = (async () => {
    // Yield microtask so `botState.inFlightTickPromise = tickWork` is assigned before cleanup
    await Promise.resolve();
    try {
      const todayStr = getEtDateString();
      const todayBounds = getSessionBoundsEt(todayStr);
      if (botState.sessionDateEt !== todayStr) {
        botState.sessionDateEt = todayStr;
        botState.dispatchedCount = 0;
        botState.lastVetoLogBucketByTicker = {};
      }

      const store = loadTradeStore();
      const activeKeys = Object.keys(store.activePositions || {});

      if (activeKeys.length > 0) {
        if (!botState.isStopped) botState.lastStatus = "ACTIVE_EVAL_STC";
        try {
          const activeAlerts = await evaluateAllActivePositions({
            webhookUrl,
            signal: controller.signal,
          });
          if (activeAlerts && activeAlerts.length > 0) {
            botState.dispatchedCount += activeAlerts.filter(
              (a) => !a.isHistoricalBackfill && hasWebhook
            ).length;
          }
        } finally {
          refreshBarEvaluationLock(lockToken);
          const mocClock = getEtClockNow();
          const mocBounds = getSessionBoundsEt(mocClock.etDate);
          if (mocClock.etMins >= mocBounds.eodFlatMins) {
            botState.dispatchedCount += await ensureMocCutoffForRemainingPositions(
              webhookUrl,
              mocClock
            );
          }
          if (hasWebhook) {
            await flushPendingDiscordAlerts({ webhookUrl, signal: controller.signal }).catch(() => 0);
          }
          // Isolated Zero Shadow pass continues grading SPY/QQQ/IWM even while single-slot live position is open
          if (isWithinRthWindow()) {
            for (const shSym of DEFAULT_WATCH_TICKERS) {
              if (controller.signal.aborted || botState.isStopped) break;
              try {
                const shContracts = await fetchLiveCboeOptions(shSym, controller.signal);
                const shSpot = getCachedSpotPrice(shSym) ?? 0;
                const shCandleRes = await fetchLive5mCandleAndDivergence(shSym, controller.signal, {
                  contracts: shContracts,
                });
                const shCandle = shCandleRes.candle;
                if (shSpot > 0 && shContracts.length > 0 && shCandle) {
                  const snap = shCandle.flowSnapshot;
                  const zEval = evaluateZeroFlowFilter({
                    ticker: shSym,
                    candles: [
                      {
                        timestamp: shCandle.timestamp ?? Math.floor(Date.now() / 1000),
                        open: shCandle.open,
                        high: shCandle.high,
                        low: shCandle.low,
                        close: shSpot,
                        flowVwap: snap?.flowVwap ?? shSpot,
                        sigma: snap?.sigma,
                        chi: snap?.ceilingShareChi,
                        impulseChi: snap?.impulseChi,
                        pe: snap?.pecletNumber,
                        impulsePe: snap?.impulsePeclet,
                        netFluxJ: snap?.netFluxJ,
                        deltaNetFlux6Bar: snap?.deltaNetFlux6Bar,
                      },
                    ],
                    liveSpot: shSpot,
                  });
                  evaluateZeroShadowTick({
                    ticker: shSym,
                    sessionDate: todayStr,
                    nowTsSec: Math.floor(Date.now() / 1000),
                    spotPrice: shSpot,
                    openPrice: shCandle.open,
                    flowVwap: snap?.flowVwap ?? shSpot,
                    sigma: snap?.sigma,
                    compositeScore: zEval.compositeScore,
                    entryLagMins: zEval.turnLagMins,
                    contracts: shContracts,
                  });
                  try {
                    recordDealerFlowTapeSnapshot({
                      ticker: shSym,
                      spotPrice: shSpot,
                      contracts: shContracts,
                    });
                  } catch {
                    // Strictly non-fatal tape capture
                  }
                }
              } catch {
                // Non-fatal shadow sweep
              }
            }
            void triggerDealerFlowTapeSweep().catch(() => {});
          }
        }
        return;
      }

      if (controller.signal.aborted || botState.isStopped) return;
      if (!isWithinRthWindow()) {
        if (!botState.isStopped) botState.lastStatus = "OUTSIDE_RTH";
        return;
      }

      const nowClock = getEtClockNow();
      if (isPastEntryCutoff(nowClock.etMins, todayBounds)) {
        void triggerDealerFlowTapeSweep().catch(() => {});
        if (hasWebhook) {
          await flushPendingDiscordAlerts({ webhookUrl, signal: controller.signal }).catch(() => 0);
        }
        if (!botState.isStopped) botState.lastStatus = "OUTSIDE_ENTRY_WINDOW";
        return;
      }
      if (!botState.isStopped) botState.lastStatus = "FLAT_EVAL_BTO";
      const nowTs = Math.floor(Date.now() / 1000);
      const barBucketKey = `${todayStr}:${Math.floor(nowClock.etMins / 5) * 5}`;
      const trackedTickers = getActiveTrackedTickers();
      let evaluatedAny = false;
      interface StagedCrossTickerCandidate extends BtoCandidatePreviewResult {
        evalParams: TradeEvaluationParams;
      }
      const stagedCandidates: StagedCrossTickerCandidate[] = [];
      const evaluatedIdleSnapshots: Array<{
        ticker: string;
        spotPrice: number;
        latest5mCandle: TradeEvaluationParams["latest5mCandle"];
      }> = [];
      let blockedReasonStatus: string | null = null;

      // 4B Phase 1: Evaluate all allowed tickers (SPY, QQQ, IWM) in non-mutating preview mode
      for (const ticker of trackedTickers) {
        if (controller.signal.aborted || botState.isStopped) break;
        if (!isAllowedAutonomousTicker(ticker)) continue;
        refreshBarEvaluationLock(lockToken);
        const currentStore = loadTradeStore();
        const posKey = ticker === "SPXW" || ticker === "SPX" ? "SPY" : ticker;
        const govDecision = evaluatePortfolioGovernor({
          store: currentStore,
          nowTs,
          etTotalMinutes: nowClock.etMins,
          sessionDate: todayStr,
        });
        if (!govDecision.canOpenNewPosition) {
          logThrottledVeto(
            botState,
            ticker,
            barBucketKey,
            `GOVERNOR_${govDecision.blockReason ?? "BLOCKED"}`
          );
          if (govDecision.hasActiveSlot || govDecision.isKillSwitchHit) {
            break;
          }
          continue;
        }
        evaluatedAny = true;

        const contracts = await fetchLiveCboeOptions(ticker, controller.signal);
        if (controller.signal.aborted || botState.isStopped) break;

        const cachedLiveSpot =
          getCachedSpotPrice(ticker) ??
          currentStore.prevSpotPrices?.[ticker] ??
          currentStore.prevSpotPrices?.[posKey] ??
          0;
        const initialLevels =
          cachedLiveSpot > 0 && contracts.length > 0
            ? computeLiveLevelsForTicker(
                ticker,
                cachedLiveSpot,
                contracts,
                currentStore.prevSpotPrices?.[ticker] || cachedLiveSpot
              )
            : null;

        const candleResult = await fetchLive5mCandleAndDivergence(
          ticker,
          controller.signal,
          contracts.length > 0 || initialLevels
            ? {
                contracts,
                structuralNodes: initialLevels
                  ? {
                      floorNode: initialLevels.putWall,
                      ceilingNode: initialLevels.callWall,
                      zeroGamma: initialLevels.zeroGamma,
                      netGex: initialLevels.netGexMillions,
                    }
                  : undefined,
              }
            : undefined
        );
        let enrichedCandle = candleResult.candle;
        const divergence5m = candleResult.divergence5m;
        const divergence30m = candleResult.divergence30m;
        const resolvedSpot = cachedLiveSpot > 0 ? cachedLiveSpot : enrichedCandle?.close ?? 0;

        let resolvedLevels = initialLevels;
        if (!resolvedLevels && resolvedSpot > 0 && contracts.length > 0) {
          resolvedLevels = computeLiveLevelsForTicker(
            ticker,
            resolvedSpot,
            contracts,
            currentStore.prevSpotPrices?.[ticker] || resolvedSpot
          );
          const reanchored = await fetchLive5mCandleAndDivergence(ticker, controller.signal, {
            contracts,
            structuralNodes: {
              floorNode: resolvedLevels.putWall,
              ceilingNode: resolvedLevels.callWall,
              zeroGamma: resolvedLevels.zeroGamma,
              netGex: resolvedLevels.netGexMillions,
            },
          });
          if (reanchored.candle) enrichedCandle = reanchored.candle;
        }

        if (resolvedSpot > 0 && contracts.length > 0) {
          try {
            recordDealerFlowTapeSnapshot({
              ticker,
              spotPrice: resolvedSpot,
              contracts,
              previousClose: currentStore.prevSpotPrices?.[ticker] || resolvedSpot,
            });
          } catch {
            // Strictly non-fatal tape capture
          }
        }

        const existingPolicy = readSupervisorPolicySync(todayStr, ticker);
        const prevSpotForZg = currentStore.prevSpotPrices?.[ticker] ?? 0;
        const zgLevel = resolvedLevels?.zeroGamma ?? 0;
        const zeroGammaFlipped = Boolean(
          zgLevel > 0 &&
            prevSpotForZg > 0 &&
            resolvedSpot > 0 &&
            ((prevSpotForZg <= zgLevel && resolvedSpot > zgLevel) ||
              (prevSpotForZg >= zgLevel && resolvedSpot < zgLevel))
        );
        const curAbsPe = Math.abs(
          enrichedCandle?.flowSnapshot?.impulsePeclet ??
            enrichedCandle?.flowSnapshot?.pecletNumber ??
            0
        );

        let effectivePolicy = existingPolicy;
        if (
          resolvedSpot > 0 &&
          shouldRefreshSupervisorCheckpoint(existingPolicy, nowClock.etMins, zeroGammaFlipped, curAbsPe)
        ) {
          const historicalSessions = await readHistoricalSessions(10);
          effectivePolicy = await evaluateAndPersistSessionPlaybook({
            sessionDate: todayStr,
            ticker,
            nowMs: Date.now(),
            spotPrice: resolvedSpot,
            prevSpotPrice: prevSpotForZg || resolvedSpot,
            callWall: resolvedLevels?.callWall ?? 0,
            putWall: resolvedLevels?.putWall ?? 0,
            zeroGamma: zgLevel,
            zeroDteKing: resolvedLevels?.kingNode?.zeroDteKing,
            allExpKing: resolvedLevels?.kingNode?.allExpKing ?? resolvedLevels?.tacticalKing,
            bookCenter: resolvedLevels?.bookCenter ?? zgLevel,
            netGex: resolvedLevels?.netGexMillions,
            flowSnapshot: enrichedCandle?.flowSnapshot ?? null,
            historicalSessions,
            candleHigh: enrichedCandle?.high,
            candleLow: enrichedCandle?.low,
          });
        }

        // Isolated real-quote Zero Shadow Ledger self-grading pass (Ask-in / Bid-out, 0 touch to live single-slot lock or Discord)
        if (resolvedSpot > 0 && contracts.length > 0 && enrichedCandle) {
          try {
            const snap = enrichedCandle.flowSnapshot;
            const zeroEval = evaluateZeroFlowFilter({
              ticker,
              candles: [
                {
                  timestamp: enrichedCandle.timestamp ?? Math.floor(Date.now() / 1000),
                  open: enrichedCandle.open,
                  high: enrichedCandle.high,
                  low: enrichedCandle.low,
                  close: resolvedSpot,
                  flowVwap: snap?.flowVwap ?? resolvedSpot,
                  sigma: snap?.sigma,
                  chi: snap?.ceilingShareChi,
                  impulseChi: snap?.impulseChi,
                  pe: snap?.pecletNumber,
                  impulsePe: snap?.impulsePeclet,
                  netFluxJ: snap?.netFluxJ,
                  deltaNetFlux6Bar: snap?.deltaNetFlux6Bar,
                },
              ],
              liveSpot: resolvedSpot,
              zeroGamma0Dte: resolvedLevels?.zeroDteZeroGamma ?? zgLevel,
              callWall0Dte: resolvedLevels?.zeroDteCallWall ?? resolvedLevels?.callWall,
              putWall0Dte: resolvedLevels?.zeroDtePutWall ?? resolvedLevels?.putWall,
              netGex: resolvedLevels?.netGexMillions,
              regimeMode: effectivePolicy?.zeroMode,
              standAsideVetoReason: effectivePolicy?.standAsideVetoReason,
            });
            evaluateZeroShadowTick({
              ticker,
              sessionDate: todayStr,
              nowTsSec: Math.floor(Date.now() / 1000),
              spotPrice: resolvedSpot,
              openPrice: enrichedCandle.open,
              flowVwap: snap?.flowVwap ?? resolvedSpot,
              sigma: snap?.sigma,
              compositeScore: zeroEval.compositeScore,
              entryLagMins: zeroEval.turnLagMins,
              contracts,
            });
          } catch {
            // Non-fatal: shadow telemetry never blocks live evaluation
          }
        }

        evaluatedIdleSnapshots.push({
          ticker,
          spotPrice: resolvedSpot,
          latest5mCandle: enrichedCandle,
        });

        if (effectivePolicy?.standAsideVetoReason) {
          blockedReasonStatus = "SUPERVISOR_STAND_ASIDE";
          logThrottledVeto(
            botState,
            ticker,
            barBucketKey,
            `SUPERVISOR_STAND_ASIDE (${effectivePolicy.standAsideVetoReason})`
          );
          continue;
        }

        const cboeCachedSpot = getCachedSpotPrice(ticker) ?? 0;
        const spotLagPct =
          resolvedSpot > 0 && cboeCachedSpot > 0
            ? Math.abs(resolvedSpot - cboeCachedSpot) / resolvedSpot
            : 0;
        if (contracts.length === 0 || resolvedSpot <= 0 || spotLagPct > 0.0035) {
          blockedReasonStatus = "STALE_QUOTE_BTO_BLOCKED";
          logThrottledVeto(
            botState,
            ticker,
            barBucketKey,
            `STALE_QUOTE_BTO_BLOCKED (contracts=${contracts.length}, spot=${resolvedSpot.toFixed(2)}, spotLagPct=${(spotLagPct * 100).toFixed(2)}%)`
          );
          continue;
        }

        const hasLiveStructuralWalls = Boolean(resolvedLevels?.hasLiveStructuralWalls);
        const evalParams: TradeEvaluationParams = {
          ticker,
          spotPrice: resolvedSpot,
          callWall: resolvedLevels?.callWall ?? 0,
          putWall: resolvedLevels?.putWall ?? 0,
          zeroGamma: resolvedLevels?.zeroGamma ?? 0,
          zeroDteCallWall: resolvedLevels?.zeroDteCallWall ?? resolvedLevels?.callWall ?? 0,
          zeroDtePutWall: resolvedLevels?.zeroDtePutWall ?? resolvedLevels?.putWall ?? 0,
          zeroDteZeroGamma: resolvedLevels?.zeroDteZeroGamma ?? resolvedLevels?.zeroGamma ?? 0,
          dailyExpectedMove: resolvedLevels?.dailyExpectedMove ?? null,
          kingNode: resolvedLevels?.kingNode,
          filteredKing: resolvedLevels?.tacticalKing,
          allExpKing: resolvedLevels?.kingNode?.allExpKing,
          bookCenter: resolvedLevels?.bookCenter ?? resolvedLevels?.zeroGamma ?? 0,
          netGex: resolvedLevels?.netGexMillions,
          hasLiveStructuralWalls,
          chainMode: hasLiveStructuralWalls ? "LIVE_GEX" : "NO_LIVE_CHAIN",
          executionMode: resolveLiveExecutionMode(),
          contracts,
          contractsAlreadyAnchored: true,
          latest5mCandle: enrichedCandle,
          divergence5m,
          divergence30m,
          webhookUrl,
          signal: controller.signal,
        };

        const preview = await evaluateBtoCandidatePreview(evalParams);
        if (preview.eligible) {
          stagedCandidates.push({
            ...preview,
            evalParams,
          });
        } else {
          logThrottledVeto(
            botState,
            ticker,
            barBucketKey,
            `${preview.rejectionReason ?? "INELIGIBLE"} (spot=$${resolvedSpot.toFixed(2)}, setup=${preview.setupName ?? "none"})`
          );
        }
      }

      // 4B Phase 2: Sort eligible candidates strictly by highest taylorNetEv and commit #1 winner
      const rankedCandidates = rankCrossTickerCandidatesByNetEv(stagedCandidates);
      let committedWinnerTicker: string | null = null;
      if (rankedCandidates.length > 0 && !controller.signal.aborted && !botState.isStopped) {
        const winner = rankedCandidates[0];
        if (rankedCandidates.length > 1) {
          console.log(
            `[LiveBotDaemon] 4B Cross-Ticker NetEV Winner: ${winner.ticker} (NetEV=${winner.netEv.toFixed(
              4
            )}) over ${rankedCandidates
              .slice(1)
              .map((c) => `${c.ticker}:${c.netEv.toFixed(4)}`)
              .join(", ")}`
          );
        }
        refreshBarEvaluationLock(lockToken);
        const res = await evaluateTradeSignals(winner.evalParams);
        committedWinnerTicker = winner.ticker;
        if (res.emittedAlerts && res.emittedAlerts.length > 0) {
          botState.dispatchedCount += res.emittedAlerts.filter(
            (a) => !a.isHistoricalBackfill && hasWebhook
          ).length;
        }
      }

      // Persist causal flow-trigger & spot telemetry for non-winning tickers evaluated on this bar
      for (const snap of evaluatedIdleSnapshots) {
        if (controller.signal.aborted || botState.isStopped) break;
        const normSnapKey = snap.ticker === "SPXW" || snap.ticker === "SPX" ? "SPY" : snap.ticker;
        if (committedWinnerTicker && normSnapKey === committedWinnerTicker) continue;
        recordIdleFlowTelemetry({
          ticker: snap.ticker,
          spotPrice: snap.spotPrice,
          latest5mCandle: snap.latest5mCandle,
        });
      }

      // Non-blocking background dealer-flow tape sweep (SPY, QQQ, IWM; deduped 60s; zero execution latency impact)
      void triggerDealerFlowTapeSweep().catch(() => {});

      if (hasWebhook) {
        await flushPendingDiscordAlerts({ webhookUrl, signal: controller.signal }).catch(() => 0);
      }

      if (!botState.isStopped) {
        botState.lastStatus = controller.signal.aborted
          ? "TIMEOUT_ABORTED"
          : !evaluatedAny
            ? "LOCKED_FOR_DAY"
            : rankedCandidates.length === 0 && blockedReasonStatus
              ? blockedReasonStatus
              : "ACTIVE_OK";
      }
    } catch (err) {
      if (!botState.isStopped) {
        botState.lastStatus = `ERROR: ${err instanceof Error ? err.message : "unknown"}`;
      }
    } finally {
      clearTimeout(timeoutId);
      if (botState.activeController === controller) botState.activeController = null;
      if (botState.inFlightTickPromise === tickWork) botState.inFlightTickPromise = null;
      if (botState.lockToken === lockToken) {
        botState.isPolling = false;
      }
      releaseBarEvaluationLock(lockToken);
    }
  })();

  botState.inFlightTickPromise = tickWork;
  const timeoutPromise = new Promise<void>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(new Error("Live bot tick aborted after 12s timeout")),
      { once: true }
    );
  });

  try {
    await Promise.race([tickWork, timeoutPromise]);
  } catch (err) {
    if (!botState.isStopped) {
      botState.lastStatus = `ERROR: ${err instanceof Error ? err.message : "unknown"}`;
    }
  }
}

export function ensureLiveBotRunning(): { running: boolean; pollCount: number; lastStatus: string } {
  const botState = getBotState();
  const effectiveRole = resolveDaemonExecutionRole();
  if (isNonLeaderRole(effectiveRole)) {
    botState.lastStatus = effectiveRole === "follower" ? "FOLLOWER_MODE" : "OBSERVER_MODE";
    return {
      running: false,
      pollCount: botState.pollCount,
      lastStatus: botState.lastStatus,
    };
  }
  botState.isStopped = false;
  if (!botState.intervalId) {
    botState.intervalId = setInterval(() => {
      void runLiveBotTick();
    }, POLL_INTERVAL_MS);

    if (typeof botState.intervalId === "object" && "unref" in botState.intervalId) {
      botState.intervalId.unref();
    }
    scheduleAlignedMocTick();
    void runLiveBotTick();
  }
  return {
    running: Boolean(botState.intervalId),
    pollCount: botState.pollCount,
    lastStatus: botState.lastStatus,
  };
}

export function stopLiveBot(): void {
  const botState = getBotState();
  botState.isStopped = true;
  if (botState.intervalId) {
    clearInterval(botState.intervalId);
    botState.intervalId = null;
  }
  if (botState.mocTimerId) {
    clearTimeout(botState.mocTimerId);
    botState.mocTimerId = null;
  }
  botState.activeController?.abort();
  releaseCrossProcessExecutionLease();
  if (!botState.inFlightTickPromise) {
    botState.isPolling = false;
    botState.isEvaluatingLiveBar = false;
    botState.lockAcquiredAtMs = 0;
    botState.lockToken = (botState.lockToken || 0) + 1;
    if (botState.lockWaiters && botState.lockWaiters.size > 0) {
      for (const wake of Array.from(botState.lockWaiters)) {
        wake();
      }
    }
  }
  botState.lastStatus = "STOPPED";
}

const globalForShutdownHooks = globalThis as unknown as {
  __hyperionShutdownHooksRegistered?: boolean;
};
const isTestOrCliRun =
  typeof process !== "undefined" &&
  (process.env.NODE_ENV === "test" ||
    (Array.isArray(process.argv) &&
      process.argv.some((arg) =>
        /\.(test|spec)\.|verifyExecutionInvariants|audit10DayBacktest|verifyLiveRoutes/.test(arg)
      )));

if (
  typeof process !== "undefined" &&
  typeof window === "undefined" &&
  !isTestOrCliRun &&
  !globalForShutdownHooks.__hyperionShutdownHooksRegistered
) {
  globalForShutdownHooks.__hyperionShutdownHooksRegistered = true;
  const handleSignal = async (signal: string) => {
    stopLiveBot();
    try {
      await flushPersistenceWrites(3_000);
    } catch {
      // Non-fatal during shutdown
    }
    console.log(`[LIVE-BOT-DAEMON] Cleanly halted background poller & flushed persistence on ${signal}.`);
  };

  process.once("SIGTERM", () => {
    void handleSignal("SIGTERM");
  });
  process.once("SIGINT", () => {
    void handleSignal("SIGINT");
  });
}

export function isExecutionHalted(): boolean {
  return Boolean(getBotState().isExecutionHalted);
}

export function setExecutionHalted(halted: boolean): boolean {
  const botState = getBotState();
  botState.isExecutionHalted = halted;
  if (halted && !botState.isStopped) {
    botState.lastStatus = "LOCKED_BY_PILOT";
  } else if (!halted && botState.lastStatus === "LOCKED_BY_PILOT") {
    botState.lastStatus = "IDLE";
  }
  return Boolean(botState.isExecutionHalted);
}

export interface PostMarketGovernanceSnapshot {
  evaluatedAt: string;
  sessionDate: string;
  executionMode: ExecutionMode;
  demotedToPaperShadow: boolean;
  demotionReason: string | null;
  dealerFlowTapeGraduation: DealerFlowTapeGraduationReport;
  circuitBreaker: LiveCircuitBreakerDecision & {
    demotedToPaperShadow: boolean;
    demotedAtMs?: number;
  };
  promotionReadiness: PromotionReadinessReport & {
    sessions: number;
    targetSessions: number;
    trades: number;
    targetTrades: number;
    realizedE_R: number;
    realizedWrPct: number;
  };
}

function buildGovernanceSnapshotPayload(params: {
  sessionDate: string;
  executionMode: ExecutionMode;
  demotedToPaperShadow: boolean;
  demotedAtMs?: number;
  demotionReason: string | null;
  dealerFlowTapeGraduation: DealerFlowTapeGraduationReport;
  circuitBreaker: LiveCircuitBreakerDecision;
  promotionReadiness: PromotionReadinessReport;
}): PostMarketGovernanceSnapshot {
  const {
    sessionDate,
    executionMode,
    demotedToPaperShadow,
    demotedAtMs,
    demotionReason,
    dealerFlowTapeGraduation,
    circuitBreaker,
    promotionReadiness,
  } = params;
  const effectiveTripped = Boolean(circuitBreaker.tripped || demotedToPaperShadow);
  const effectiveReason = demotionReason ?? circuitBreaker.reason ?? null;

  return {
    evaluatedAt: new Date().toISOString(),
    sessionDate,
    executionMode,
    demotedToPaperShadow,
    demotionReason: effectiveReason,
    dealerFlowTapeGraduation,
    circuitBreaker: {
      ...circuitBreaker,
      tripped: effectiveTripped,
      reason: effectiveReason,
      nextExecutionMode: effectiveTripped ? "PAPER_SHADOW" : circuitBreaker.nextExecutionMode,
      demotedToPaperShadow,
      demotedAtMs,
    },
    promotionReadiness: {
      ...promotionReadiness,
      sessions: promotionReadiness.consecutiveRthSessions,
      targetSessions: promotionReadiness.targetConsecutiveSessions,
      trades: promotionReadiness.realShadowTrades,
      targetTrades: promotionReadiness.targetRealTrades,
      realizedE_R: promotionReadiness.realizedExpectancyR,
      realizedWrPct: promotionReadiness.realizedWinRatePct,
    },
  };
}

/**
 * Runs 5A & 6A post-market governance hooks:
 * - Dealer-Flow Tape Graduation (`evaluateDealerFlowTapeGraduation`, 40-session gate, REGIME-ONLY)
 * - Live Auto-Demote Circuit Breaker (`evaluateLiveCircuitBreaker`, demotes LIVE -> PAPER_SHADOW on breach)
 * - Shadow Promotion Readiness (`evaluatePromotionReadiness`, 10 RTH sessions or >= 15 real trades)
 */
export async function runPostMarketGovernanceChecks(options?: {
  sessionDate?: string;
  sessions?: DailyTradeStore[];
  executionMode?: ExecutionMode;
  tapeDir?: string;
}): Promise<PostMarketGovernanceSnapshot> {
  const botState = getBotState();
  const sessionDate = options?.sessionDate ?? getEtDateString();
  let mergedSessions: DailyTradeStore[];
  if (options?.sessions) {
    mergedSessions = options.sessions;
  } else {
    const historical = await readHistoricalSessions(25).catch(() => [] as DailyTradeStore[]);
    const todayStore = loadTradeStore(sessionDate);
    mergedSessions = [
      ...historical.filter((s) => s && s.date !== todayStore.date),
      ...(todayStore ? [todayStore] : []),
    ];
  }

  const currentMode = options?.executionMode ?? getRuntimeExecutionMode();
  const dealerFlowTapeGraduation = evaluateDealerFlowTapeGraduation({
    tapeDir: options?.tapeDir,
    tickers: [...DEFAULT_WATCH_TICKERS],
    asOfSessionDate: sessionDate,
  });
  const circuitBreaker = evaluateLiveCircuitBreaker({
    executionMode: currentMode,
    sessions: mergedSessions,
    asOfSessionDate: sessionDate,
  });
  const promotionReadiness = evaluatePromotionReadiness({
    sessions: mergedSessions,
    allowedTickers: [...DEFAULT_WATCH_TICKERS],
    asOfSessionDate: sessionDate,
  });

  if (circuitBreaker.tripped && (currentMode === "LIVE" || circuitBreaker.shouldDemoteToPaperShadow)) {
    botState.runtimeExecutionModeOverride = "PAPER_SHADOW";
    botState.circuitBreakerDemotedAtMs = Date.now();
    botState.circuitBreakerDemotionReason =
      circuitBreaker.reason || "LIVE_CIRCUIT_BREAKER_TRIPPED";
    console.warn(
      `[LiveBotDaemon] AUTO-DEMOTE LIVE -> PAPER_SHADOW: ${botState.circuitBreakerDemotionReason}`
    );
  } else if (circuitBreaker.tripped) {
    botState.circuitBreakerDemotionReason =
      circuitBreaker.reason || botState.circuitBreakerDemotionReason || "CIRCUIT_BREAKER_TRIPPED";
  }

  botState.lastDealerFlowTapeGraduation = dealerFlowTapeGraduation;
  botState.lastCircuitBreaker = circuitBreaker;
  botState.lastPromotionReadiness = promotionReadiness;
  botState.lastGovernanceEvalDateEt = sessionDate;
  botState.lastGovernanceEvalAtMs = Date.now();

  const demotedToPaperShadow = botState.runtimeExecutionModeOverride === "PAPER_SHADOW";
  const effectiveMode: ExecutionMode = demotedToPaperShadow
    ? "PAPER_SHADOW"
    : circuitBreaker.tripped && currentMode === "LIVE"
      ? "PAPER_SHADOW"
      : currentMode;

  return buildGovernanceSnapshotPayload({
    sessionDate,
    executionMode: effectiveMode,
    demotedToPaperShadow,
    demotedAtMs: botState.circuitBreakerDemotedAtMs,
    demotionReason: botState.circuitBreakerDemotionReason ?? circuitBreaker.reason ?? null,
    dealerFlowTapeGraduation,
    circuitBreaker,
    promotionReadiness,
  });
}

const GOVERNANCE_HEALTH_CACHE_TTL_MS = 30_000;

/**
 * Returns fresh 5A/6A governance telemetry for `/api/health` without blocking on post-market close.
 */
export async function getGovernanceHealthSnapshot(options?: {
  forceRefresh?: boolean;
  sessionDate?: string;
}): Promise<PostMarketGovernanceSnapshot> {
  const botState = getBotState();
  const sessionDate = options?.sessionDate ?? getEtDateString();
  const nowMs = Date.now();
  const cacheFresh =
    !options?.forceRefresh &&
    botState.lastGovernanceEvalDateEt === sessionDate &&
    typeof botState.lastGovernanceEvalAtMs === "number" &&
    nowMs - botState.lastGovernanceEvalAtMs < GOVERNANCE_HEALTH_CACHE_TTL_MS &&
    botState.lastDealerFlowTapeGraduation &&
    botState.lastCircuitBreaker &&
    botState.lastPromotionReadiness;

  if (cacheFresh) {
    const demotedToPaperShadow = botState.runtimeExecutionModeOverride === "PAPER_SHADOW";
    return buildGovernanceSnapshotPayload({
      sessionDate,
      executionMode: getRuntimeExecutionMode(),
      demotedToPaperShadow,
      demotedAtMs: botState.circuitBreakerDemotedAtMs,
      demotionReason:
        botState.circuitBreakerDemotionReason ?? botState.lastCircuitBreaker!.reason ?? null,
      dealerFlowTapeGraduation: botState.lastDealerFlowTapeGraduation!,
      circuitBreaker: botState.lastCircuitBreaker!,
      promotionReadiness: botState.lastPromotionReadiness!,
    });
  }

  return runPostMarketGovernanceChecks({ sessionDate });
}

export function getLiveBotStatus() {
  const botState = getBotState();
  return {
    running: Boolean(botState.intervalId),
    role: resolveDaemonExecutionRole(),
    executionMode: resolveLiveExecutionMode(),
    demotedToPaperShadow: botState.runtimeExecutionModeOverride === "PAPER_SHADOW",
    circuitBreakerDemotionReason: botState.circuitBreakerDemotionReason ?? null,
    isPolling: botState.isPolling,
    isEvaluatingLiveBar: botState.isEvaluatingLiveBar,
    executionHalted: Boolean(botState.isExecutionHalted),
    startedAtMs: botState.startedAtMs,
    lastPollAtMs: botState.lastPollAtMs,
    lastStatus: botState.lastStatus,
    pollCount: botState.pollCount,
    sessionDateEt: botState.sessionDateEt,
    dispatchedCount: botState.dispatchedCount,
    trackedTickers: getActiveTrackedTickers(),
  };
}
