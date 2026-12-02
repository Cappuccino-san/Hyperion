"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useDashboardStore } from "@/store/useDashboardStore";
import {
  computeCanonicalPdeSeries,
  FlowGammaVwapSnapshot,
} from "@/lib/flowGammaVwap";
import {
  drawFlowGammaVwapOverlay,
} from "@/components/chart/FlowGammaVwapOverlay";
import {
  GaiaCallPutBiasHud,
} from "@/components/gaia/GaiaCallPutBiasHud";
import { GAIA_CHART_RIGHT_AXIS_WIDTH } from "@/components/gaia/constants";
import { computeNicePriceTicks } from "@/components/gaia/math/labelCollision";
import {
  buildLiveGaiaDataset,
  getCandleEtMinutes,
  type ExpFilterMode,
  type ExposureMode,
} from "@/components/gaia/math/gaiaDatasetBuilder";
import { GaiaControlHeader } from "@/components/gaia/GaiaControlHeader";
import { GaiaPreChartTelemetryStrip } from "@/components/gaia/GaiaPreChartTelemetryStrip";
import { GaiaMtfDivergenceStrip } from "@/components/gaia/GaiaMtfDivergenceStrip";
import { useGaiaLivePolling } from "@/components/gaia/useGaiaLivePolling";
import {
  getTodayEt,
  toEpochSec,
} from "@/lib/gaiaSessionGuards";
import { isMarketOpen } from "@/lib/marketDataService";
import type { SessionPlaybookPolicy } from "@/lib/persistenceStore";
import type {
  GaiaExpirationInfo,
  GaiaIntradayCandle,
  GaiaLivePayload,
  GaiaSessionOption,
} from "@/app/api/gaia/route";
import { cn } from "@/lib/utils";
import {
  drawTradeExecutionMarkers,
  extractNormalizedTradesForTicker,
  type NormalizedChartTrade,
  type ServerTradesState,
} from "@/components/chart/TradeExecutionMarkersOverlay";

const CHART_RIGHT_AXIS_WIDTH = GAIA_CHART_RIGHT_AXIS_WIDTH;

export function GaiaView() {
  const storeTicker = useDashboardStore((state) => state.activeTicker);
  const gammaLevels = useDashboardStore((state) => state.gammaLevels);
  const setStoreTicker = useDashboardStore((state) => state.setTicker);
  const liveTickPrice = useDashboardStore((state) => state.liveTickPrice);
  const liveTickCount = useDashboardStore((state) => state.liveTickCount);
  const liveTickMarketOpen = useDashboardStore((state) => state.liveTickMarketOpen);
  const storeActivePositions = useDashboardStore(
    (state) => state.serverActivePositions
  );
  const storeClosedTrades = useDashboardStore(
    (state) => state.serverClosedTrades
  );
  const storeTradeAlerts = useDashboardStore(
    (state) => state.serverTradeAlerts
  );
  const storeServerTradesLoaded = useDashboardStore(
    (state) => state.serverTradesLoaded
  );
  const storeSupervisorPolicy = useDashboardStore(
    (state) => state.supervisorPolicy
  );

  const [serverTrades, setServerTrades] = useState<ServerTradesState>({
    activePositions: storeActivePositions,
    closedPositions: storeClosedTrades,
    alerts: storeTradeAlerts,
    loaded: storeServerTradesLoaded,
  });
  const [historicalSupervisorPolicy, setHistoricalSupervisorPolicy] =
    useState<SessionPlaybookPolicy | null>(null);

  const [atlasPalette, setAtlasPalette] = useState<"ice" | "polarity">("polarity");

  const DIVSYM = useMemo(() => new Set(["SPY", "QQQ", "SPXW", "IWM"]), []);

  const [tickerInput, setTickerInput] = useState<string>(storeTicker || "SPY");
  const [loadedTicker, setLoadedTicker] = useState<string>(storeTicker || "SPY");
  const [guideExpanded, setGuideExpanded] = useState<boolean>(false);
  const [selectedSessionIso, setSelectedSessionIso] = useState<string>("");
  const [przmHudSignals, setPrzmHudSignals] = useState<any[]>([]);

  useEffect(() => {
    setPrzmHudSignals([]);
    setServerTrades({ activePositions: {}, closedPositions: [], alerts: [], loaded: false });
    setHistoricalSupervisorPolicy(null);
    isReplayingRef.current = false;
    setIsReplaying(false);
    isReplayFrozenRef.current = false;
    setIsReplayFrozen(false);
  }, [loadedTicker]);

  const [livePayload, setLivePayload] = useState<GaiaLivePayload | null>(
    null
  );
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [exposureMode, setExposureMode] = useState<ExposureMode>("GEX");
  const [expFilter, setExpFilter] = useState<ExpFilterMode>("ALL");
  const [selectedDateExp, setSelectedDateExp] = useState<string>("");

  // Chart Layout Metrics (Unified constants across canvas draw & pointer projection)
  const CHART_PAD_LEFT = 24;
  const CHART_PAD_TOP = 18;
  const CHART_PAD_BOTTOM = 32;

  const [activeBarIndex, setActiveBarIndex] = useState<number>(0);
  const [hoverBarIndex, setHoverBarIndex] = useState<number | null>(null);
  const [isReplaying, setIsReplaying] = useState<boolean>(false);
  const [isReplayFrozen, setIsReplayFrozen] = useState<boolean>(false);
  const [replaySpeed, setReplaySpeed] = useState<1 | 2 | 4>(1);
  const [barClockTick, setBarClockTick] = useState<number>(0);

  const todayEtIso = getTodayEt();
  const isHistoricalSession =
    Boolean(selectedSessionIso) &&
    selectedSessionIso !== todayEtIso &&
    selectedSessionIso !== livePayload?.sessions?.[0]?.isoDate;
  const effectiveRthOpen =
    typeof liveTickMarketOpen === "boolean"
      ? liveTickMarketOpen
      : (livePayload?.marketOpen ?? isMarketOpen().open);
  const isHistoricalOrReplay = isReplaying || isReplayFrozen || isHistoricalSession;
  const replayFrozenTradesRef = useRef<ServerTradesState | null>(null);
  const effectiveServerTrades: ServerTradesState = useMemo(() => {
    if (isHistoricalSession) {
      return {
        activePositions: serverTrades.activePositions || {},
        closedPositions: serverTrades.closedPositions || [],
        alerts: serverTrades.alerts || [],
        loaded: Boolean(serverTrades.loaded),
      };
    }
    const liveSnapshot: ServerTradesState = {
      activePositions: storeActivePositions,
      closedPositions: storeClosedTrades,
      alerts: storeTradeAlerts,
      loaded: storeServerTradesLoaded,
    };
    if (isReplaying || isReplayFrozen) {
      if (!replayFrozenTradesRef.current) {
        replayFrozenTradesRef.current = liveSnapshot;
      }
      return replayFrozenTradesRef.current;
    }
    replayFrozenTradesRef.current = null;
    return liveSnapshot;
  }, [isHistoricalSession, isReplaying, isReplayFrozen, serverTrades, storeActivePositions, storeClosedTrades, storeTradeAlerts, storeServerTradesLoaded]);
  const storeHeatmapKingNode = useDashboardStore((s) => s.kingNode);
  const storeHeatmapTicker = useDashboardStore((s) => s.activeTicker);
  const isReplayingRef = useRef<boolean>(false);
  const isReplayFrozenRef = useRef<boolean>(false);
  const prevStoreTickerRef = useRef<string>(storeTicker);
  useEffect(() => { isReplayingRef.current = isReplaying; }, [isReplaying]);
  useEffect(() => { isReplayFrozenRef.current = isReplayFrozen; }, [isReplayFrozen]);
  const syncTickerUrlParam = useCallback((sym: string) => {
    if (typeof window === "undefined") return;
    const upper = sym.trim().toUpperCase();
    if (!upper) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get("ticker")?.toUpperCase() === upper) return;
    url.searchParams.set("ticker", upper);
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }, []);

  // Adjustable Chart Window States (Horizontal & Vertical)
  const [chartHeight, setChartHeight] = useState<number>(540); // 380 .. 950 px
  const [chartWidth, setChartWidth] = useState<number | null>(null); // null = 100% full width, or number in px (640 .. 2400)
  const [fluxFocusMode, setFluxFocusMode] = useState<boolean>(true);
  const [dividerRatio, setDividerRatio] = useState<number>(0.88); // 0.88 in Flux Focus (88% Candlesticks) .. 0.65 in Expanded Outlook
  const [xScale, setXScale] = useState<number>(1.0); // 0.5 .. 4.0 horizontal candle zoom
  const [xPanOffset, setXPanOffset] = useState<number>(0); // horizontal pan px
  const [startHour, setStartHour] = useState<number>(9); // 9 = 9:30 AM - 5:00 PM ET (default), 8 = 8:00 AM, 7 = 7:00 AM, 0 = 24H
  const [yScale, setYScale] = useState<number>(1.0); // 0.2 .. 10.0
  const [yPanOffset, setYPanOffset] = useState<number>(0); // price points
  const [scopePreset, setScopePreset] = useState<"focus" | "tactical" | "cone">("cone");
  const resetViewportTo24H = useCallback(() => {
    setStartHour(9);
    setXScale(1.0);
    setXPanOffset(0);
    setYScale(1.0);
    setYPanOffset(0);
    setScopePreset("cone");
  }, []);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [dragMode, setDragMode] = useState<"pan" | "scaleY" | "scaleX" | "divider" | null>(null);
  const [dragStart, setDragStart] = useState<{
    x: number;
    y: number;
    yPan: number;
    yScale: number;
    xPan: number;
    xScale: number;
    dividerRatio: number;
  }>({
    x: 0,
    y: 0,
    yPan: 0,
    yScale: 1.0,
    xPan: 0,
    xScale: 1.0,
    dividerRatio: 0.88,
  });
  const [hoverCursor, setHoverCursor] = useState<{ x: number; y: number } | null>(null);

  // Global mouseup listener to release any active drag
  useEffect(() => {
    const onWindowMouseUp = () => {
      setIsDragging(false);
      setDragMode(null);
    };
    window.addEventListener("mouseup", onWindowMouseUp);
    return () => window.removeEventListener("mouseup", onWindowMouseUp);
  }, []);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [canvasWidth, setCanvasWidth] = useState<number>(1016);
  const hoverRafRef = useRef<number | null>(null);
  const pendingHoverRef = useRef<{
    cursor: { x: number; y: number } | null;
    barIdx: number | null;
  } | null>(null);

  useEffect(() => {
    return () => {
      if (hoverRafRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(hoverRafRef.current);
      }
    };
  }, []);

  // Observe chart container width for responsive high-DPI canvas rendering
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateWidth = () => {
      const parentEl = canvasRef.current?.parentElement;
      const innerW = parentEl ? parentEl.clientWidth : (el.clientWidth - 32);
      if (innerW > 200) {
        setCanvasWidth(Math.floor(innerW));
      }
    };
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const { minBarIdx, maxBarIdx } = useMemo(() => {
    const candles = livePayload?.candles ?? [];
    if (candles.length === 0) return { minBarIdx: 0, maxBarIdx: 0 };
    const winStartMins = startHour === 0 ? 0 : startHour === 7 ? 420 : startHour === 8 ? 480 : 570;
    const winEndMins = startHour === 0 ? 1440 : 1020; // 5:00 PM ET (17:00)
    let first = -1;
    let last = -1;
    for (let i = 0; i < candles.length; i++) {
      const m = getCandleEtMinutes(candles[i]);
      if (m !== null && m >= winStartMins && m <= winEndMins) {
        if (first === -1) first = i;
        last = i;
      }
    }
    if (first === -1) return { minBarIdx: 0, maxBarIdx: candles.length - 1 };
    return { minBarIdx: first, maxBarIdx: last };
  }, [livePayload, startHour]);

  // Automatic bar-by-bar replay timer scaled by replaySpeed (1x / 2x / 4x)
  useEffect(() => {
    if (!isReplaying) return;
    const intervalMs = Math.max(60, Math.round(320 / replaySpeed));
    const timer = setInterval(() => {
      setActiveBarIndex((prev) => {
        if (prev >= maxBarIdx) {
          isReplayingRef.current = false;
          setIsReplaying(false);
          isReplayFrozenRef.current = false;
          setIsReplayFrozen(false);
          return maxBarIdx;
        }
        return prev + 1;
      });
    }, intervalMs);
    return () => clearInterval(timer);
  }, [isReplaying, replaySpeed, maxBarIdx]);

  const dataset = useMemo(() => {
    if (!livePayload) return null;
    return buildLiveGaiaDataset(livePayload, exposureMode, expFilter);
  }, [livePayload, exposureMode, expFilter]);

  const chartSessionDate = useMemo<string | undefined>(() => {
    const candles = dataset?.candles;
    if (candles && candles.length > 0) {
      const lastTs = candles[candles.length - 1]?.timestamp;
      if (typeof lastTs === "number" && Number.isFinite(lastTs) && lastTs > 0) {
        const tsMs = toEpochSec(lastTs) * 1000;
        return new Intl.DateTimeFormat("en-CA", {
          timeZone: "America/New_York",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date(tsMs));
      }
    }
    const fallback = selectedSessionIso || livePayload?.sessionDate || dataset?.sessionDate;
    return fallback && /^\d{4}-\d{2}-\d{2}$/.test(fallback) ? fallback : undefined;
  }, [dataset?.candles, dataset?.sessionDate, selectedSessionIso, livePayload?.sessionDate]);

  const { fetchLiveGaia } = useGaiaLivePolling({
    storeTicker,
    setStoreTicker,
    loadedTicker,
    setLoadedTicker,
    setTickerInput,
    selectedSessionIso,
    setSelectedSessionIso,
    livePayload,
    setLivePayload,
    setIsLoading,
    setErrorMsg,
    setActiveBarIndex,
    setHoverBarIndex,
    startHour,
    isReplaying,
    setIsReplaying,
    isReplayFrozen,
    setIsReplayFrozen,
    isReplayingRef,
    isReplayFrozenRef,
    prevStoreTickerRef,
    isHistoricalSession,
    isHistoricalOrReplay,
    effectiveRthOpen,
    liveTickPrice,
    liveTickCount,
    chartSessionDate,
    setBarClockTick,
    setServerTrades,
    setHistoricalSupervisorPolicy,
    resetViewportTo24H,
    syncTickerUrlParam,
  });

  const flowVwapPoints = useMemo<FlowGammaVwapSnapshot[]>(() => {
    if (!dataset?.candles || dataset.candles.length === 0) return [];
    const allowLiveWalls =
      !isHistoricalOrReplay &&
      storeHeatmapTicker?.toUpperCase() === loadedTicker?.toUpperCase();
    return computeCanonicalPdeSeries({
      candles: dataset.candles,
      optionBuckets: livePayload?.optionBuckets,
      structuralNodes: allowLiveWalls
        ? {
            callWall: gammaLevels?.callWall,
            putWall: gammaLevels?.putWall,
            zeroGamma: gammaLevels?.zeroGamma,
          }
        : undefined,
    });
  }, [
    dataset?.candles,
    livePayload?.optionBuckets,
    isHistoricalOrReplay,
    storeHeatmapTicker,
    loadedTicker,
    gammaLevels?.callWall,
    gammaLevels?.putWall,
    gammaLevels?.zeroGamma,
  ]);

  const precomputedChartTrades = useMemo<NormalizedChartTrade[]>(
    () =>
      extractNormalizedTradesForTicker(
        dataset?.ticker || loadedTicker,
        effectiveServerTrades,
        przmHudSignals
      ),
    [dataset?.ticker, loadedTicker, effectiveServerTrades, przmHudSignals]
  );

  // Dynamic Price Domain Bounds based on Scope Preset, Zoom (yScale) and Pan (yPanOffset)
  const priceBounds = useMemo(() => {
    if (!dataset) return { yMin: 0, yMax: 100, yAxisTicks: [] };

    let anchorPrices: number[] = [];
    const isReplayActive = isReplaying || isReplayFrozen;
    const maxIdx = isReplayActive ? Math.min(activeBarIndex, dataset.candles.length - 1) : dataset.candles.length - 1;
    const visibleCandles = dataset.candles.slice(0, maxIdx + 1);
    const candleHighs = visibleCandles.map((c) => c.high);
    const candleLows = visibleCandles.map((c) => c.low);
    const spot = visibleCandles[visibleCandles.length - 1]?.close ?? dataset.priorClose;

    const lastCol = dataset.columnsByBar[Math.max(0, maxIdx)];
    const allowLiveStoreOverlay = !isReplayActive && !isHistoricalSession;
    const isLiveSynced = allowLiveStoreOverlay && storeHeatmapTicker === loadedTicker && Boolean(storeHeatmapKingNode);
    const allExpKingStrike =
      isLiveSynced && storeHeatmapKingNode?.allExpKing
        ? storeHeatmapKingNode.allExpKing
        : (lastCol?.allExpKingStrike ?? 0);
    const filteredKingStrike =
      isLiveSynced && storeHeatmapKingNode
        ? (expFilter === "0DTE" || expFilter === "NEXT") && storeHeatmapKingNode.zeroDteKing
          ? storeHeatmapKingNode.zeroDteKing
          : expFilter === "WEEK" && storeHeatmapKingNode.weeklyKing
            ? storeHeatmapKingNode.weeklyKing
            : expFilter === "ALL"
              ? storeHeatmapKingNode.allExpKing || lastCol?.filteredKingStrike || 0
              : lastCol?.filteredKingStrike ?? 0
        : (lastCol?.filteredKingStrike ?? 0);
    const activeKing = expFilter === "ALL" ? allExpKingStrike : (filteredKingStrike || allExpKingStrike);
    const apiCallWall = allowLiveStoreOverlay ? (gammaLevels?.callWall ?? 0) : 0;
    const apiPutWall = allowLiveStoreOverlay ? (gammaLevels?.putWall ?? 0) : 0;
    const apiZeroGamma = allowLiveStoreOverlay ? (gammaLevels?.zeroGamma ?? 0) : 0;

    // Include structural gamma walls/kings within ±1.75σ so key pins are never culled
    const maxStructuralReach = Math.max(Math.max(0.05, spot * 0.005), dataset.sigma1Move * 1.75);
    const nearStructuralNodes = [
      allExpKingStrike,
      activeKing,
      apiCallWall,
      apiPutWall,
      apiZeroGamma,
    ].filter((p) => p > 0 && Math.abs(p - spot) <= maxStructuralReach);

    if (scopePreset === "focus") {
      // Focus: tightly around candle action and spot (Image 2)
      anchorPrices = [
        ...(activeKing > 0 && Math.abs(activeKing - spot) <= dataset.sigma1Move * 1.15 ? [activeKing] : []),
        ...(apiCallWall > 0 && Math.abs(apiCallWall - spot) <= dataset.sigma1Move * 1.15 ? [apiCallWall] : []),
        ...(apiPutWall > 0 && Math.abs(apiPutWall - spot) <= dataset.sigma1Move * 1.15 ? [apiPutWall] : []),
        ...candleHighs,
        ...candleLows,
        spot,
        dataset.priorClose,
        dataset.priorClose + dataset.sigma1Move * 0.45,
        dataset.priorClose - dataset.sigma1Move * 0.45,
      ];
    } else if (scopePreset === "tactical") {
      // Tactical: candles + 1σ expected move + near-field structural walls/king
      anchorPrices = [
        ...nearStructuralNodes,
        ...candleHighs,
        ...candleLows,
        spot,
        dataset.priorClose - dataset.sigma1Move,
        dataset.priorClose + dataset.sigma1Move,
      ];
    } else {
      // Cone: full ±2σ cone bounds + Kings + live structural walls (Image 1)
      anchorPrices = [
        ...(allExpKingStrike > 0 ? [allExpKingStrike] : []),
        ...(filteredKingStrike > 0 ? [filteredKingStrike] : []),
        ...(apiCallWall > 0 ? [apiCallWall] : []),
        ...(apiPutWall > 0 ? [apiPutWall] : []),
        ...(apiZeroGamma > 0 ? [apiZeroGamma] : []),
        ...dataset.visibleStrikes,
        ...candleHighs,
        ...candleLows,
        dataset.priorClose - dataset.sigma2Move,
        dataset.priorClose + dataset.sigma2Move,
      ];
    }

    const minP = Math.min(...anchorPrices);
    const maxP = Math.max(...anchorPrices);
    const rawSpan = Math.max(Math.max(0.05, spot * 0.0025), maxP - minP);
    const pad = Math.max(
      Math.max(0.05, spot * 0.003),
      rawSpan * (scopePreset === "focus" ? 0.14 : 0.12)
    );

    const baseCenter = (minP + maxP) / 2;
    const baseSpan = rawSpan + pad * 2;

    const effectiveSpan = baseSpan / Math.max(0.1, yScale);
    const effectiveCenter = baseCenter + yPanOffset;

    const yMin = Number((effectiveCenter - effectiveSpan / 2).toFixed(2));
    const yMax = Number((effectiveCenter + effectiveSpan / 2).toFixed(2));
    const yAxisTicks = computeNicePriceTicks(yMin, yMax, 6);

    return { yMin, yMax, yAxisTicks };
  }, [dataset, scopePreset, expFilter, gammaLevels, yScale, yPanOffset, isReplaying, isReplayFrozen, activeBarIndex, isHistoricalSession, storeHeatmapTicker, loadedTicker, storeHeatmapKingNode]);

  const handleLoadTicker = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const cleaned = tickerInput.trim().toUpperCase() || "SPY";
    prevStoreTickerRef.current = cleaned;
    setTickerInput(cleaned);
    setStoreTicker(cleaned);
    isReplayingRef.current = false;
    setIsReplaying(false);
    isReplayFrozenRef.current = false;
    setIsReplayFrozen(false);
    setHoverBarIndex(null);
    setSelectedSessionIso("");
    resetViewportTo24H();
    syncTickerUrlParam(cleaned);
    if (cleaned !== loadedTicker) {
      setLivePayload(null);
      setLoadedTicker(cleaned);
    } else {
      fetchLiveGaia(cleaned, "", startHour, false);
    }
  };

  const handleSessionChange = (newSessionIso: string) => {
    const latestSessionIso = sessionOptions[0]?.isoDate;
    const normalizedIso =
      !newSessionIso ||
      newSessionIso === getTodayEt() ||
      (latestSessionIso && newSessionIso === latestSessionIso)
        ? ""
        : newSessionIso;
    isReplayingRef.current = false;
    setIsReplaying(false);
    isReplayFrozenRef.current = false;
    setIsReplayFrozen(false);
    setHoverBarIndex(null);
    resetViewportTo24H();
    if (normalizedIso === selectedSessionIso) {
      fetchLiveGaia(loadedTicker, normalizedIso);
    } else {
      setSelectedSessionIso(normalizedIso);
    }
  };

  const handleResetView = () => {
    setExposureMode("GEX");
    setExpFilter("ALL");
    setSelectedDateExp("");
    setStartHour(9);
    isReplayingRef.current = false;
    setIsReplaying(false);
    isReplayFrozenRef.current = false;
    setIsReplayFrozen(false);
    setActiveBarIndex(maxBarIdx);
    setHoverBarIndex(null);
    setXScale(1.0);
    setXPanOffset(0);
    setYScale(1.0);
    setYPanOffset(0);
    setDividerRatio(fluxFocusMode ? 0.88 : 0.76);
    setScopePreset("cone");
  };

  const handleResetZoom = () => {
    setStartHour(9);
    setXScale(1.0);
    setXPanOffset(0);
    setYScale(1.0);
    setYPanOffset(0);
    setScopePreset("cone");
  };

  const handleToggleReplay = () => {
    if (isReplaying) {
      isReplayingRef.current = false;
      setIsReplaying(false);
      isReplayFrozenRef.current = true;
      setIsReplayFrozen(true);
    } else {
      isReplayFrozenRef.current = false;
      setIsReplayFrozen(false);
      isReplayingRef.current = true;
      if (activeBarIndex >= maxBarIdx - 1 || activeBarIndex < minBarIdx) {
        setActiveBarIndex(minBarIdx);
      }
      setIsReplaying(true);
    }
  };

  const handleStepBar = (delta: number) => {
    isReplayingRef.current = false;
    setIsReplaying(false);
    isReplayFrozenRef.current = true;
    setIsReplayFrozen(true);
    setActiveBarIndex((prev) => Math.max(minBarIdx, Math.min(maxBarIdx, prev + delta)));
  };

  const handleSnapToLive = () => {
    isReplayingRef.current = false;
    setIsReplaying(false);
    isReplayFrozenRef.current = false;
    setIsReplayFrozen(false);
    setSelectedSessionIso("");
    setActiveBarIndex(maxBarIdx);
    setHoverBarIndex(null);
  };

  // Canvas Mouse & Interaction Handlers for Zooming, Resizing and Panning
  const handleCanvasMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || !dataset) return;
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? canvasWidth / rect.width : 1;
    const scaleY = rect.height > 0 ? chartHeight / rect.height : 1;
    const x = (e.clientX - rect.left) * scaleX;
    const y = (e.clientY - rect.top) * scaleY;

    const padLeft = CHART_PAD_LEFT;
    const rightAxisWidth = CHART_RIGHT_AXIS_WIDTH;
    const padTop = CHART_PAD_TOP;
    const padBottom = CHART_PAD_BOTTOM;
    const outlookRightX = canvasWidth - rightAxisWidth;
    const totalPlotWidth = outlookRightX - padLeft;
    const dividerX = Math.round(padLeft + totalPlotWidth * dividerRatio);

    // Check if user clicked on the Outlook Divider (horizontal divider resizing)
    if (Math.abs(x - dividerX) <= 8 && y >= padTop && y <= chartHeight - padBottom) {
      setIsDragging(true);
      setDragMode("divider");
      setDragStart({
        x,
        y,
        yPan: yPanOffset,
        yScale,
        xPan: xPanOffset,
        xScale,
        dividerRatio,
      });
      return;
    }

    // Check if user clicked on the Right Price Axis (vertical Y-axis scaling)
    if (x >= outlookRightX) {
      setIsDragging(true);
      setDragMode("scaleY");
      setDragStart({
        x,
        y,
        yPan: yPanOffset,
        yScale,
        xPan: xPanOffset,
        xScale,
        dividerRatio,
      });
      return;
    }

    // Check if user clicked on the Bottom Time Axis (horizontal time-axis scaling)
    if (y >= chartHeight - padBottom && x >= padLeft && x <= dividerX) {
      setIsDragging(true);
      setDragMode("scaleX");
      setDragStart({
        x,
        y,
        yPan: yPanOffset,
        yScale,
        xPan: xPanOffset,
        xScale,
        dividerRatio,
      });
      return;
    }

    // Default: Clicked inside chart plot area -> Pan view
    if (x >= padLeft && x <= dividerX && y >= padTop && y <= chartHeight - padBottom) {
      setIsDragging(true);
      setDragMode("pan");
      setDragStart({
        x,
        y,
        yPan: yPanOffset,
        yScale,
        xPan: xPanOffset,
        xScale,
        dividerRatio,
      });
    }
  };

  const handleCanvasMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!dataset) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? canvasWidth / rect.width : 1;
    const scaleY = rect.height > 0 ? chartHeight / rect.height : 1;
    const mouseX = (e.clientX - rect.left) * scaleX;
    const mouseY = (e.clientY - rect.top) * scaleY;

    const padLeft = CHART_PAD_LEFT;
    const rightAxisWidth = CHART_RIGHT_AXIS_WIDTH;
    const padTop = CHART_PAD_TOP;
    const padBottom = CHART_PAD_BOTTOM;
    const plotHeight = chartHeight - padTop - padBottom;
    const outlookRightX = canvasWidth - rightAxisWidth;
    const totalPlotWidth = outlookRightX - padLeft;
    const dividerX = Math.round(padLeft + totalPlotWidth * dividerRatio);
    const sessionWidth = dividerX - padLeft;

    if (isDragging && dragMode) {
      if (dragMode === "divider") {
        // Dragging divider moves boundary between candlesticks and outlook cone
        const newRatio = (mouseX - padLeft) / Math.max(1, totalPlotWidth);
        setDividerRatio(Math.max(0.35, Math.min(0.90, newRatio)));
      } else if (dragMode === "scaleX") {
        // Dragging horizontally on time axis stretches / compresses candle spacing
        const dx = mouseX - dragStart.x;
        const multiplier = Math.exp(dx * 0.005);
        setXScale(Math.min(4.0, Math.max(0.5, dragStart.xScale * multiplier)));
      } else if (dragMode === "scaleY") {
        // Dragging up zooms in, dragging down zooms out
        const dy = dragStart.y - mouseY;
        const multiplier = Math.exp(dy * 0.008);
        setYScale(Math.min(10.0, Math.max(0.2, dragStart.yScale * multiplier)));
      } else if (dragMode === "pan") {
        // Dragging up/down pans vertically
        const dy = mouseY - dragStart.y;
        const { yMin, yMax } = priceBounds;
        const pricePerPx = (yMax - yMin) / Math.max(1, plotHeight);
        setYPanOffset(dragStart.yPan + dy * pricePerPx);

        if (xScale > 1.0 || dragStart.xPan !== 0) {
          const dx = mouseX - dragStart.x;
          setXPanOffset(dragStart.xPan + dx);
        }
      }
      return;
    }

    let nextBarIdx: number | null = null;
    if (mouseX >= padLeft && mouseX <= dividerX) {
      const axisStartMins = startHour === 0 ? 0 : startHour === 7 ? 420 : startHour === 8 ? 480 : 570;
      const axisEndMins = startHour === 0 ? 1440 : 1020;
      const totalSessionSlots = Math.round((axisEndMins - axisStartMins) / 5);
      const stepX = (sessionWidth / totalSessionSlots) * xScale;
      let bestBarIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i <= safeActiveIdx; i++) {
        const c = dataset.candles[i];
        const etMins = c ? getCandleEtMinutes(c) : null;
        const slotIdx = etMins !== null ? (etMins - axisStartMins) / 5 : i;
        const cx = padLeft + xPanOffset + (slotIdx + 0.5) * stepX;
        const d = Math.abs(cx - mouseX);
        if (d < bestDist) {
          bestDist = d;
          bestBarIdx = i;
        }
      }
      nextBarIdx = Math.max(0, Math.min(safeActiveIdx, bestBarIdx));
    }

    pendingHoverRef.current = {
      cursor: { x: mouseX, y: mouseY },
      barIdx: nextBarIdx,
    };
    if (hoverRafRef.current === null && typeof window !== "undefined") {
      hoverRafRef.current = window.requestAnimationFrame(() => {
        hoverRafRef.current = null;
        const pending = pendingHoverRef.current;
        if (!pending) return;
        setHoverCursor(pending.cursor);
        setHoverBarIndex((prev) => (prev === pending.barIdx ? prev : pending.barIdx));
      });
    }
  };

  const handleCanvasMouseUp = () => {
    setIsDragging(false);
    setDragMode(null);
  };

  const handleCanvasMouseLeave = () => {
    pendingHoverRef.current = null;
    if (hoverRafRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(hoverRafRef.current);
      hoverRafRef.current = null;
    }
    setHoverBarIndex(null);
    setHoverCursor(null);
  };

  const handleCanvasWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (!e.ctrlKey && !e.metaKey && !e.altKey) return;
    e.preventDefault();
    if (e.shiftKey) {
      // Shift + Wheel zooms horizontally
      const zoomFactor = e.deltaY < 0 ? 1.12 : 0.89;
      setXScale((prev) => Math.min(4.0, Math.max(0.5, prev * zoomFactor)));
    } else {
      // Normal Wheel zooms price vertically
      const zoomFactor = e.deltaY < 0 ? 1.12 : 0.89;
      setYScale((prev) => Math.min(10.0, Math.max(0.2, prev * zoomFactor)));
    }
  };

  const handleCanvasDoubleClick = () => {
    setStartHour(9);
    setYScale(1.0);
    setYPanOffset(0);
    setXScale(1.0);
    setXPanOffset(0);
    setDividerRatio(fluxFocusMode ? 0.88 : 0.76);
    setScopePreset("cone");
  };

  const handleCanvasKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (!dataset || dataset.candles.length === 0) return;

    if (e.key === "ArrowLeft") {
      e.preventDefault();
      handleStepBar(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      handleStepBar(1);
    } else if (e.key === "Home") {
      e.preventDefault();
      isReplayingRef.current = false;
      setIsReplaying(false);
      isReplayFrozenRef.current = true;
      setIsReplayFrozen(true);
      setActiveBarIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      handleSnapToLive();
    } else if (e.key === " " || e.key === "Spacebar") {
      e.preventDefault();
      handleToggleReplay();
    } else if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      setYScale((s) => Math.min(10.0, s * 1.22));
    } else if (e.key === "-" || e.key === "_") {
      e.preventDefault();
      setYScale((s) => Math.max(0.2, s * 0.82));
    } else if (e.key === "0") {
      e.preventDefault();
      setStartHour(9);
      setYScale(1.0);
      setYPanOffset(0);
      setXScale(1.0);
      setXPanOffset(0);
      setDividerRatio(fluxFocusMode ? 0.88 : 0.76);
      setScopePreset("cone");
    }
  };

  const currentTotalPlotWidth = canvasWidth - CHART_PAD_LEFT - CHART_RIGHT_AXIS_WIDTH;
  const currentDividerX = Math.round(CHART_PAD_LEFT + currentTotalPlotWidth * dividerRatio);
  const isNearDivider =
    hoverCursor &&
    Math.abs(hoverCursor.x - currentDividerX) <= 8 &&
    hoverCursor.y >= CHART_PAD_TOP &&
    hoverCursor.y <= chartHeight - CHART_PAD_BOTTOM;

  const isBottomTimeAxis =
    hoverCursor &&
    hoverCursor.y >= chartHeight - CHART_PAD_BOTTOM &&
    hoverCursor.x >= CHART_PAD_LEFT &&
    hoverCursor.x < currentDividerX;

  const cursorStyle = isDragging
    ? dragMode === "divider"
      ? "col-resize"
      : dragMode === "scaleX"
        ? "ew-resize"
        : dragMode === "scaleY"
          ? "ns-resize"
          : "grabbing"
    : isNearDivider
      ? "col-resize"
      : hoverCursor && hoverCursor.x >= canvasWidth - CHART_RIGHT_AXIS_WIDTH
        ? "ns-resize"
        : isBottomTimeAxis
          ? "ew-resize"
          : "crosshair";

  const safeActiveIdx = dataset ? Math.max(minBarIdx, Math.min(activeBarIndex, maxBarIdx, dataset.candles.length - 1)) : 0;
  const getCurrentBarCountdownStr = useCallback((): string => {
    if (isHistoricalOrReplay) {
      const barLabel = dataset?.candles[safeActiveIdx]?.timeLabel;
      return barLabel ? barLabel.replace(/\s*ET$/i, "") : "REPLAY";
    }
    if (effectiveRthOpen === false) {
      return "RTH CLOSED";
    }
    const now = new Date();
    const rem = 300 - ((now.getUTCMinutes() % 5) * 60 + now.getUTCSeconds());
    const m = Math.floor(rem / 60);
    const s = rem % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }, [isHistoricalOrReplay, dataset, safeActiveIdx, effectiveRthOpen]);
  const displayBarIdx =
    hoverBarIndex !== null
      ? Math.min(safeActiveIdx, hoverBarIndex)
      : safeActiveIdx;

  const activeCandle = dataset?.candles[displayBarIdx];
  const activeBookCol = dataset?.columnsByBar[displayBarIdx];
  const liveBarIdx = dataset && dataset.candles.length > 0 ? dataset.candles.length - 1 : 0;
  const structuralBarIdx = (isReplaying || isReplayFrozen) ? Math.min(safeActiveIdx, liveBarIdx) : liveBarIdx;
  const structuralBookCol = dataset?.columnsByBar[structuralBarIdx] ?? activeBookCol;
  const isLiveHeatmapSynced = !(isReplaying || isReplayFrozen || isHistoricalSession) && storeHeatmapTicker === loadedTicker && Boolean(storeHeatmapKingNode);
  const liveAllExpKingStrike =
    isLiveHeatmapSynced && storeHeatmapKingNode && storeHeatmapKingNode.allExpKing > 0
      ? storeHeatmapKingNode.allExpKing
      : structuralBookCol?.allExpKingStrike ?? 0;
  const liveFilteredKingStrike =
    isLiveHeatmapSynced && storeHeatmapKingNode
      ? (expFilter === "0DTE" || expFilter === "NEXT") && storeHeatmapKingNode.zeroDteKing
        ? storeHeatmapKingNode.zeroDteKing
        : expFilter === "WEEK" && storeHeatmapKingNode.weeklyKing
          ? storeHeatmapKingNode.weeklyKing
          : expFilter === "ALL"
            ? storeHeatmapKingNode.allExpKing || structuralBookCol?.filteredKingStrike || 0
            : structuralBookCol?.filteredKingStrike ?? 0
      : structuralBookCol?.filteredKingStrike ?? 0;

  const sessionOptions: GaiaSessionOption[] = livePayload?.sessions ?? [];
  const expirationOptions: GaiaExpirationInfo[] =
    livePayload?.expirations ?? [];
  const has0DteActive = Boolean(livePayload?.has0DteActive);
  const nextExpPillLabel = has0DteActive ? "0DTE" : "Next exp";
  const nextExpShortDate = expirationOptions[0]?.dateLabel ?? "";

  const canvasFilterBadgePrefix =
    expFilter === "ALL" || expFilter === "NEXT"
      ? has0DteActive
        ? "0DTE"
        : "Next exp"
      : expFilter === "WEEK"
        ? "Week"
        : `${expFilter}`;

  // High-DPI 5-Layer Canvas Rendering Engine
  useEffect(() => {
    if (!dataset || !activeBookCol) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const width = canvasWidth;
    const height = chartHeight;

    const targetW = Math.floor(width * dpr);
    const targetH = Math.floor(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    } else {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
    }

    ctx.save();
    ctx.scale(dpr, dpr);

    // Clear canvas background (Pitch black for high-contrast Atlas luminous beads)
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, width, height);

    // 1. Reserve 84px right-hand axis gutter for {Strike} — {Concentration %} & countdown badge
    const padLeft = CHART_PAD_LEFT;
    const rightAxisWidth = CHART_RIGHT_AXIS_WIDTH;
    const outlookRightX = width - rightAxisWidth;
    const padTop = 18;
    const padBottom = 32;
    const plotHeight = height - padTop - padBottom;
    const totalPlotWidth = outlookRightX - padLeft;

    // Left Zone (custom width via dividerRatio) & Right Zone (outlook Zone)
    const dividerX = Math.round(padLeft + totalPlotWidth * dividerRatio);
    const sessionWidth = dividerX - padLeft;
    const axisStartMins = startHour === 0 ? 0 : startHour === 7 ? 420 : startHour === 8 ? 480 : 570;
    const axisEndMins = startHour === 0 ? 1440 : 1020;
    const totalSessionSlots = Math.round((axisEndMins - axisStartMins) / 5);

    const { yMin, yMax, yAxisTicks } = priceBounds;
    const priceToY = (price: number): number => {
      const ratio = (price - yMin) / Math.max(0.0001, yMax - yMin);
      return padTop + (1 - ratio) * plotHeight;
    };

    const candleSlotIndices = dataset.candles.map((c, idx) => {
      const etMins = getCandleEtMinutes(c);
      if (etMins !== null) {
        return (etMins - axisStartMins) / 5;
      }
      return idx;
    });

    const barToX = (barIdx: number): number => {
      const stepX = (sessionWidth / totalSessionSlots) * xScale;
      const slotIdx = candleSlotIndices[barIdx] ?? barIdx;
      return padLeft + xPanOffset + (slotIdx + 0.5) * stepX;
    };

    const minsToX = (etMins: number): number => {
      const rawRatio = (etMins - axisStartMins) / Math.max(5, axisEndMins - axisStartMins);
      return padLeft + xPanOffset + rawRatio * sessionWidth * xScale;
    };

    // Subtle horizontal grid lines at the price axis ticks
    ctx.strokeStyle = "rgba(30, 38, 56, 0.55)";
    ctx.lineWidth = 1;
    yAxisTicks.forEach((tickPrice) => {
      const y = Math.round(priceToY(tickPrice)) + 0.5;
      if (y >= padTop && y <= height - padBottom) {
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(outlookRightX, y);
        ctx.stroke();
      }
    });

    // Vertical outlook divider line and right boundary border at outlookRightX
    const isDividerActive = isDragging && dragMode === "divider";
    ctx.strokeStyle = isDividerActive || isNearDivider ? "#38bdf8" : "#1e2638";
    ctx.lineWidth = isDividerActive || isNearDivider ? 1.75 : 1;
    ctx.beginPath();
    ctx.moveTo(dividerX + 0.5, padTop);
    ctx.lineTo(dividerX + 0.5, height - padBottom);
    ctx.stroke();

    // 3 subtle vertical grip dots at the center of the divider for clear drag affordance
    ctx.save();
    ctx.fillStyle = isDividerActive || isNearDivider ? "#38bdf8" : "rgba(148, 163, 184, 0.4)";
    const midY = (padTop + height - padBottom) / 2;
    for (let dot = -1; dot <= 1; dot++) {
      ctx.beginPath();
      ctx.arc(dividerX + 0.5, midY + dot * 7, 1.75, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    ctx.strokeStyle = "#1e2638";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(outlookRightX + 0.5, padTop);
    ctx.lineTo(outlookRightX + 0.5, height - padBottom);
    ctx.stroke();

    // Clip plot layers to avoid overflowing top padding or bottom time axis
    ctx.save();
    ctx.beginPath();
    ctx.rect(padLeft, padTop, totalPlotWidth, plotHeight);
    ctx.clip();

    // =========================================================================
    // LAYER 1: Intraday Strike Position & Exposure Growth Over Time (Atlas Scheme)
    // =========================================================================
    let maxSessionExposure = 1;
    for (let t = 0; t <= safeActiveIdx; t++) {
      const col = dataset.columnsByBar[t];
      if (!col) continue;
      for (const s of dataset.visibleStrikes) {
        const absVal = Math.abs(col.strikeValues[s] ?? 0);
        if (absVal > maxSessionExposure) maxSessionExposure = absVal;
      }
    }

    const colStepX = sessionWidth / totalSessionSlots;
    const allExpKingStrike = liveAllExpKingStrike || structuralBookCol?.allExpKingStrike || 0;
    const filteredKingStrike = liveFilteredKingStrike || structuralBookCol?.filteredKingStrike || 0;

    // Determine Call Wall (largest positive exposure) and Put Wall (largest negative exposure)
    // Prefer authoritative signed GEX walls from /api/options (gammaLevels), falling back to signed strike scan
    let signedCallStrike = 0;
    let signedPutStrike = 0;
    let maxCallVal = 0;
    let maxPutVal = 0;
    for (const s of dataset.visibleStrikes) {
      const val = (structuralBookCol ?? activeBookCol)!.strikeValues[s] ?? 0;
      if (val > maxCallVal) {
        maxCallVal = val;
        signedCallStrike = s;
      }
      if (val < maxPutVal) {
        maxPutVal = val;
        signedPutStrike = s;
      }
    }
    const hasSignedPutBook = maxPutVal < 0;
    const allowLiveGammaOverlay = !isHistoricalOrReplay;
    const callWallStrike =
      allowLiveGammaOverlay && gammaLevels?.callWall && gammaLevels.callWall > 0
        ? gammaLevels.callWall
        : hasSignedPutBook && signedCallStrike > 0
          ? signedCallStrike
          : 0;
    const putWallStrike =
      allowLiveGammaOverlay && gammaLevels?.putWall && gammaLevels.putWall > 0
        ? gammaLevels.putWall
        : hasSignedPutBook && signedPutStrike > 0
          ? signedPutStrike
          : 0;

    // Determine Zero Gamma level (store gammaLevels or exact exposure sign-crossing interpolation)
    let zeroGammaLevel =
      allowLiveGammaOverlay && gammaLevels?.zeroGamma && gammaLevels.zeroGamma > 0 ? gammaLevels.zeroGamma : 0;
    if (zeroGammaLevel <= 0 && dataset.visibleStrikes.length > 1) {
      const ascStrikes = [...dataset.visibleStrikes].sort((a, b) => a - b);
      const refSpot = dataset.candles[safeActiveIdx]?.close ?? dataset.priorClose;
      let bestDist = Infinity;
      for (let i = 0; i < ascStrikes.length - 1; i++) {
        const s1 = ascStrikes[i];
        const s2 = ascStrikes[i + 1];
        const v1 = (structuralBookCol ?? activeBookCol)!.strikeValues[s1] ?? 0;
        const v2 = (structuralBookCol ?? activeBookCol)!.strikeValues[s2] ?? 0;
        if ((v1 <= 0 && v2 >= 0) || (v1 >= 0 && v2 <= 0)) {
          const denom = Math.abs(v1) + Math.abs(v2);
          const cross = denom > 0 ? s1 + (Math.abs(v1) / denom) * (s2 - s1) : (s1 + s2) / 2;
          const d = Math.abs(cross - refSpot);
          if (d < bestDist) {
            bestDist = d;
            zeroGammaLevel = cross;
          }
        }
      }
    }

    // =========================================================================
    // LAYER 1A: Crisp Dotted Institutional Structural Levels (`padLeft` -> `dividerX`)
    // =========================================================================
    interface StructuralLineSpec {
      price: number;
      stroke: string;
      dash: number[];
      lineWidth: number;
      label: string;
      textColor: string;
      priority: number;
      isSigma?: boolean;
    }

    const dayPlus1 = dataset.priorClose + dataset.sigma1Move;
    const dayMinus1 = dataset.priorClose - dataset.sigma1Move;
    const dayPlus2 = dataset.priorClose + dataset.sigma2Move;
    const dayMinus2 = dataset.priorClose - dataset.sigma2Move;
    const pdhPrice =
      (livePayload as (GaiaLivePayload & { pdh?: number }) | null)?.pdh ?? 0;
    const pdlPrice =
      (livePayload as (GaiaLivePayload & { pdl?: number }) | null)?.pdl ?? 0;

    const structuralSpecs: StructuralLineSpec[] = [];

    // 1. All-Exp King & Active Filtered King Node
    if (allExpKingStrike > 0) {
      structuralSpecs.push({
        price: allExpKingStrike,
        stroke: "rgba(250, 204, 21, 0.75)",
        dash: [4, 4],
        lineWidth: 1.25,
        label: `ALL-EXP KING ${allExpKingStrike}`,
        textColor: "#facc15",
        priority: 100,
      });
    }
    if (filteredKingStrike > 0 && filteredKingStrike !== allExpKingStrike) {
      structuralSpecs.push({
        price: filteredKingStrike,
        stroke: "rgba(250, 204, 21, 0.75)",
        dash: [4, 4],
        lineWidth: 1.25,
        label: `${canvasFilterBadgePrefix.toUpperCase()} KING ${filteredKingStrike}`,
        textColor: "#facc15",
        priority: 95,
      });
    }

    // 2. Call Wall
    if (callWallStrike > 0) {
      structuralSpecs.push({
        price: callWallStrike,
        stroke: "rgba(34, 211, 238, 0.65)",
        dash: [3, 3],
        lineWidth: 1.0,
        label: `CALL WALL ${callWallStrike}`,
        textColor: "#22d3ee",
        priority: 85,
      });
    }

    // 3. Put Wall
    if (putWallStrike > 0) {
      structuralSpecs.push({
        price: putWallStrike,
        stroke: "rgba(192, 132, 252, 0.65)",
        dash: [3, 3],
        lineWidth: 1.0,
        label: `PUT WALL ${putWallStrike}`,
        textColor: "#c084fc",
        priority: 85,
      });
    }

    // 4. Zero Gamma (Standardized Amber semantic polarity)
    if (zeroGammaLevel > 0) {
      structuralSpecs.push({
        price: zeroGammaLevel,
        stroke: "rgba(245, 158, 11, 0.78)",
        dash: [5, 4],
        lineWidth: 1.15,
        label: `ZERO Γ ${zeroGammaLevel.toFixed(1)}`,
        textColor: "#fbbf24",
        priority: 90,
      });
    }

    // 5. Expected Move Bounds (+1σ / -1σ / +2σ / -2σ / PDH / PDL)
    const mutedRefLevels: Array<{ price: number; tag: string; isSigma?: boolean }> = [
      { price: dayPlus1, tag: `+1σ ${dayPlus1.toFixed(1)}`, isSigma: true },
      { price: dayMinus1, tag: `-1σ ${dayMinus1.toFixed(1)}`, isSigma: true },
      { price: dayPlus2, tag: `+2σ ${dayPlus2.toFixed(1)}`, isSigma: true },
      { price: dayMinus2, tag: `-2σ ${dayMinus2.toFixed(1)}`, isSigma: true },
      { price: pdhPrice, tag: `PDH ${pdhPrice.toFixed(1)}` },
      { price: pdlPrice, tag: `PDL ${pdlPrice.toFixed(1)}` },
    ];
    for (const ref of mutedRefLevels) {
      if (ref.price > 0) {
        structuralSpecs.push({
          price: ref.price,
          stroke: "rgba(148, 163, 184, 0.35)",
          dash: [2, 4],
          lineWidth: 1.0,
          label: ref.tag,
          textColor: "rgba(148, 163, 184, 0.78)",
          priority: 40,
          isSigma: ref.isSigma,
        });
      }
    }

    const MIN_LABEL_SEP_PX = 15;
    const naturalLabelCenterY = (lineY: number) =>
      lineY - 7 < padTop + 8 ? lineY + 7 : lineY - 7;

    // Group co-located strikes (e.g., KING == CALL WALL) and merge colliding ±1σ/±2σ tags onto higher-priority lines
    structuralSpecs.sort((a, b) => b.priority - a.priority);
    type MergedStructuralLine = StructuralLineSpec & {
      y: number;
      suppressLabel?: boolean;
    };
    const mergedLines: MergedStructuralLine[] = [];
    for (const spec of structuralSpecs) {
      const y = Math.round(priceToY(spec.price)) + 0.5;
      if (y < padTop + 2 || y > height - padBottom - 2) continue;
      const samePrice = mergedLines.find(
        (m) => !m.suppressLabel && Math.abs(m.price - spec.price) < 0.05
      );
      if (samePrice) {
        if (
          spec.priority >= 80 &&
          !samePrice.label.includes(spec.label.split(" ")[0])
        ) {
          samePrice.label = `${samePrice.label} · ${spec.label.replace(/\s+\d+(\.\d+)?$/, "")}`;
        } else if (spec.isSigma && !samePrice.label.includes(spec.label)) {
          samePrice.label = `${samePrice.label} · ${spec.label}`;
        }
        continue;
      }

      if (spec.isSigma) {
        const specCenterY = naturalLabelCenterY(y);
        let bestWinner: MergedStructuralLine | null = null;
        let bestDist = Infinity;
        for (const m of mergedLines) {
          if (m.suppressLabel || m.priority <= spec.priority) continue;
          const minDist = Math.min(
            Math.abs(m.y - y),
            Math.abs(naturalLabelCenterY(m.y) - specCenterY)
          );
          if (
            minDist < MIN_LABEL_SEP_PX &&
            (minDist < bestDist ||
              (minDist === bestDist &&
                bestWinner !== null &&
                m.priority > bestWinner.priority))
          ) {
            bestDist = minDist;
            bestWinner = m;
          }
        }
        if (bestWinner) {
          if (!bestWinner.label.includes(spec.label)) {
            bestWinner.label = `${bestWinner.label} · ${spec.label}`;
          }
          // Keep the underlying sigma line visible when on a distinct pixel row
          if (bestWinner.y !== y) {
            mergedLines.push({ ...spec, y, suppressLabel: true });
          }
          continue;
        }
      }
      mergedLines.push({ ...spec, y });
    }

    // Unified Y-Axis Collision Resolver (>= 15px vertical separation covering Live Spot Pill, Horizontal Levels, and Right Gutter)
    const curSpot = dataset.candles[safeActiveIdx]?.close ?? dataset.priorClose;
    const spotX = barToX(safeActiveIdx);
    const ySpot = priceToY(curSpot);
    const badgeW = 76;
    const badgeH = 24;
    const spotBadgeBy = Math.max(padTop + 1, Math.min(height - padBottom - badgeH - 1, ySpot - badgeH / 2));
    const spotCenterY = spotBadgeBy + badgeH / 2;
    const spotHalfH = badgeH / 2;

    const hasYCollision = (
      occupied: Array<{ centerY: number; halfH: number }>,
      candCenterY: number,
      candHalfH: number = 5
    ) =>
      occupied.some((o) => {
        const minReq =
          o.halfH > candHalfH
            ? o.halfH + MIN_LABEL_SEP_PX
            : Math.max(MIN_LABEL_SEP_PX, o.halfH + candHalfH + 5);
        return Math.abs(o.centerY - candCenterY) < minReq;
      });

    ctx.save();
    ctx.font = "bold 9px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textAlign = "right";
    ctx.textBaseline = "bottom";
    const occupiedLevelBoxes: Array<{ centerY: number; halfH: number }> =
      ySpot >= padTop && ySpot <= height - padBottom
        ? [{ centerY: spotCenterY, halfH: spotHalfH }]
        : [];
    // Draw all horizontal lines first (lowest priority first so higher-priority levels stay crisp on top)
    for (let i = mergedLines.length - 1; i >= 0; i--) {
      const ln = mergedLines[i];
      ctx.strokeStyle = ln.stroke;
      ctx.lineWidth = ln.lineWidth;
      ctx.setLineDash(ln.dash);
      ctx.beginPath();
      ctx.moveTo(padLeft, ln.y);
      ctx.lineTo(dividerX, ln.y);
      ctx.stroke();
    }

    const sortedByPriceDesc = mergedLines
      .filter((ln) => !ln.suppressLabel)
      .sort((a, b) => b.price - a.price);
    const placedLabels: Array<{ ln: MergedStructuralLine; centerY: number }> = [];
    let prevLabelCenterY = -Infinity;
    for (const ln of sortedByPriceDesc) {
      // Natural placement: 7px above the line, flipping 7px below only if too close to top edge
      let targetCenterY = naturalLabelCenterY(ln.y);
      // Avoid Live Spot Pill box while keeping monotonic top-to-bottom order
      if (
        ySpot >= padTop &&
        ySpot <= height - padBottom &&
        Math.abs(targetCenterY - spotCenterY) < spotHalfH + 7
      ) {
        targetCenterY = ln.y <= spotCenterY ? spotCenterY - spotHalfH - 7 : spotCenterY + spotHalfH + 7;
      }
      // Enforce strict top-to-bottom ordering (>= MIN_LABEL_SEP_PX below previous higher-priced label)
      if (targetCenterY < prevLabelCenterY + MIN_LABEL_SEP_PX) {
        targetCenterY = prevLabelCenterY + MIN_LABEL_SEP_PX;
      }
      if (hasYCollision(occupiedLevelBoxes, targetCenterY, 5)) {
        const belowSpot = spotCenterY + spotHalfH + MIN_LABEL_SEP_PX;
        if (belowSpot >= prevLabelCenterY + MIN_LABEL_SEP_PX) {
          targetCenterY = belowSpot;
        }
      }
      if (targetCenterY > height - padBottom - 16) {
        if (ln.isSigma) {
          // Fallback: merge onto the nearest lower higher-priority placed label instead of silently dropping
          const fallback = [...placedLabels]
            .reverse()
            .find((p) => p.ln.priority > ln.priority);
          if (fallback && !fallback.ln.label.includes(ln.label)) {
            fallback.ln.label = `${fallback.ln.label} · ${ln.label}`;
          }
        }
        continue;
      }
      occupiedLevelBoxes.push({ centerY: targetCenterY, halfH: 5 });
      placedLabels.push({ ln, centerY: targetCenterY });
      prevLabelCenterY = targetCenterY;
    }

    for (const { ln, centerY: targetCenterY } of placedLabels) {
      const deltaFromLine = targetCenterY - ln.y;
      if (Math.abs(deltaFromLine) > 10) {
        ctx.save();
        ctx.setLineDash([]);
        ctx.strokeStyle = ln.stroke;
        ctx.lineWidth = 0.75;
        ctx.beginPath();
        ctx.moveTo(dividerX - 3, ln.y);
        ctx.lineTo(dividerX - 3, targetCenterY);
        ctx.stroke();
        ctx.restore();
      }
      ctx.textBaseline = "middle";
      ctx.fillStyle = ln.textColor;
      ctx.fillText(ln.label, dividerX - 6, targetCenterY);
    }
    ctx.restore();
    ctx.setLineDash([]);

    // =========================================================================
    // LAYER 1B: Flow Gamma VWAP Flux Field Corridor (Rendered behind candlesticks)
    // =========================================================================
    if (flowVwapPoints.length > 0) {
      drawFlowGammaVwapOverlay({
        ctx,
        points: flowVwapPoints,
        safeActiveIdx,
        barToX,
        priceToY,
        padLeft,
        plotRightX: dividerX,
        padTop,
        padBottom,
        chartHeight: height,
        rightAxisWidth,
        showCenterline: true,
        showBands: true,
        showShading: true,
        showConfluenceMarkers: false,
        showRightAxisBadge: false,
        strikeNodes: [],
        referenceBadges: [],
        candles: dataset.candles,
      });
    }

    // Strike matrix and bead dots completely purged - zero dot clutter

    // =========================================================================
    // LAYER 2: Book Center & Moving Averages
    // =========================================================================
    // 1. Book Center: 1.25px dotted white/silver line (#cbd5e1, lineDash [2, 3])
    if (safeActiveIdx >= 1) {
      ctx.save();
      ctx.strokeStyle = "#cbd5e1";
      ctx.lineWidth = 1.25;
      ctx.setLineDash([2, 3]);
      ctx.lineJoin = "round";
      ctx.beginPath();
      for (let t = 0; t <= safeActiveIdx; t++) {
        const x = barToX(t);
        const y = priceToY(dataset.columnsByBar[t].bookCenter);
        if (t === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    // Stepped daily MAs purged (white stepped line stripped)

    // 3. Dynamic Intraday SMA 34 (5m) (1.75px, #ef4444 when close < sma34, #22c55e when close >= sma34)
    if (safeActiveIdx >= 1) {
      ctx.save();
      ctx.lineWidth = 1.75;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      for (let t = 1; t <= safeActiveIdx; t++) {
        const prevBar = dataset.candles[t - 1];
        const curBar = dataset.candles[t];
        ctx.strokeStyle =
          curBar.close >= curBar.sma34 ? "#22c55e" : "#ef4444";
        ctx.beginPath();
        ctx.moveTo(barToX(t - 1), priceToY(prevBar.sma34));
        ctx.lineTo(barToX(t), priceToY(curBar.sma34));
        ctx.stroke();
      }
      ctx.restore();
    }

    // =========================================================================
    // LAYER 3: 5-Minute Candlesticks & Non-Repainting Pivot Divergence Engine
    // =========================================================================
    const candleBodyWidth = Math.max(3, Math.min(6.5, colStepX * 0.58));

    for (let t = 0; t <= safeActiveIdx; t++) {
      const c = dataset.candles[t];
      const x = barToX(t);
      const yHigh = priceToY(c.high);
      const yLow = priceToY(c.low);
      const yOpen = priceToY(c.open);
      const yClose = priceToY(c.close);
      const isBull = c.close >= c.open;
      const color =
        atlasPalette === "ice"
          ? isBull
            ? "#60a5fa"
            : "#cbd5e1"
          : isBull
            ? "#22c55e"
            : "#ef4444";

      // High-Low Wick
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.15;
      ctx.beginPath();
      ctx.moveTo(x, yHigh);
      ctx.lineTo(x, yLow);
      ctx.stroke();

      // Open-Close Body
      const bodyTop = Math.min(yOpen, yClose);
      const bodyH = Math.max(1.8, Math.abs(yClose - yOpen));
      ctx.fillStyle = color;
      ctx.fillRect(
        x - candleBodyWidth / 2,
        bodyTop,
        candleBodyWidth,
        bodyH
      );
    }



    // Non-Repainting 3-Left / 3-Right Pivot Divergence Lines & Triangles
    const drawTriangle = (tx: number, ty: number, isBull: boolean, isNearLevel: boolean = false) => {
      ctx.fillStyle = isBull ? "#22c55e" : "#ef4444";
      ctx.beginPath();
      if (isBull) {
        ctx.moveTo(tx, ty + 3);
        ctx.lineTo(tx - 3.8, ty + 9.5);
        ctx.lineTo(tx + 3.8, ty + 9.5);
      } else {
        ctx.moveTo(tx, ty - 3);
        ctx.lineTo(tx - 3.8, ty - 9.5);
        ctx.lineTo(tx + 3.8, ty - 9.5);
      }
      ctx.closePath();
      ctx.fill();
      if (isNearLevel) {
        ctx.strokeStyle = "#facc15";
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
    };

    const curKing = liveAllExpKingStrike || (dataset.columnsByBar[safeActiveIdx]?.allExpKingStrike ?? 0);
    for (const sig of dataset.pivotSignals5m) {
      if (safeActiveIdx < sig.confirmedAtIndex) continue;

      const x2 = barToX(sig.p2Index);
      const y2 = priceToY(sig.p2Price);
      const isNear = curKing > 0 && Math.abs(sig.p2Price - curKing) / curKing <= 0.0015;

      ctx.save();
      if (sig.p1Index >= 0) {
        const x1 = barToX(sig.p1Index);
        const y1 = priceToY(sig.p1Price);

        // Solid white line (#ffffff, 2px) connecting pivot wicks P1 to P2
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();

        drawTriangle(x1, y1, sig.type === "BULL", false);
      }

      drawTriangle(x2, y2, sig.type === "BULL", isNear);
      ctx.restore();
    }

    // =========================================================================
    // LAYER 4: Right-Gutter Dealer GEX/VEX Strike Profile Histogram & ±1σ EM Bracket
    // =========================================================================
    const gutterWidth = Math.max(0, outlookRightX - dividerX);
    if (gutterWidth >= 18) {
      const profileCol = structuralBookCol ?? activeBookCol;
      const profileValues = profileCol?.strikeValues ?? {};
      const maxProfileAbs = Math.max(
        1,
        ...dataset.visibleStrikes.map((st) => Math.abs(profileValues[st] ?? 0))
      );
      const maxBarSpan = Math.max(8, gutterWidth - 10);
      const barBaseRightX = outlookRightX - 3;

      // Subtle ±1σ Daily Expected-Move Bracket anchored to Prior Close
      if (dataset.priorClose > 0 && dataset.sigma1Move > 0) {
        const emHighY = priceToY(dataset.priorClose + dataset.sigma1Move);
        const emLowY = priceToY(dataset.priorClose - dataset.sigma1Move);
        const clampedTopY = Math.max(padTop + 2, Math.min(height - padBottom - 2, emHighY));
        const clampedBotY = Math.max(padTop + 2, Math.min(height - padBottom - 2, emLowY));
        ctx.save();
        ctx.fillStyle = "rgba(56, 189, 248, 0.045)";
        ctx.fillRect(
          dividerX + 1,
          clampedTopY,
          gutterWidth - 2,
          Math.max(1, clampedBotY - clampedTopY)
        );
        ctx.strokeStyle = "rgba(56, 189, 248, 0.32)";
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        for (const emY of [emHighY, emLowY]) {
          if (emY >= padTop + 2 && emY <= height - padBottom - 2) {
            ctx.beginPath();
            ctx.moveTo(dividerX + 2, emY);
            ctx.lineTo(outlookRightX - 2, emY);
            ctx.stroke();
          }
        }
        ctx.setLineDash([]);
        ctx.restore();
      }

      // Horizontal strike exposure bars aligned 1:1 with priceToY(strike)
      const stepPx =
        dataset.visibleStrikes.length >= 2
          ? Math.abs(
              priceToY(dataset.visibleStrikes[0]) -
                priceToY(dataset.visibleStrikes[1])
            )
          : 8;
      const barH = Math.max(2, Math.min(7, stepPx * 0.62));
      ctx.save();
      for (const st of dataset.visibleStrikes) {
        const val = profileValues[st] ?? 0;
        if (Math.abs(val) <= 0) continue;
        const y = priceToY(st);
        if (y < padTop + 2 || y > height - padBottom - 2) continue;
        const norm = Math.min(1, Math.abs(val) / maxProfileAbs);
        const w = Math.max(2, norm * maxBarSpan);
        const isKingRow = st === allExpKingStrike || st === filteredKingStrike;
        ctx.fillStyle = isKingRow
          ? "rgba(250, 204, 21, 0.88)"
          : val >= 0
            ? "rgba(34, 211, 238, 0.62)"
            : "rgba(168, 85, 247, 0.62)";
        ctx.fillRect(barBaseRightX - w, y - barH / 2, w, barH);
      }
      ctx.restore();
    }

    // =========================================================================
    // LAYER 5.5: Authoritative Server Trades Execution Overlay (BTO/STC Markers, Trajectory & PnL Badges)
    // =========================================================================
    drawTradeExecutionMarkers({
      ctx,
      ticker: dataset.ticker || loadedTicker,
      candles: dataset.candles,
      safeActiveIdx,
      barToX,
      priceToY,
      serverTrades: effectiveServerTrades,
      fsmSignals: przmHudSignals,
      precomputedTrades: precomputedChartTrades,
      padLeft,
      plotRightX: dividerX,
      padTop,
      plotBottomY: height - padBottom,
    });

    // Restore plot clip before drawing axis labels
    ctx.restore();

    // Right Price Axis: Dedicated Gutter, Clear Price Scale & Strike Badges
    ctx.save();
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";

    // 1. Fill dedicated dark high-contrast right price axis gutter
    ctx.fillStyle = "#080c14";
    ctx.fillRect(outlookRightX, 0, rightAxisWidth, height);

    // 2. Crisp vertical boundary line between chart and price axis
    ctx.strokeStyle = "rgba(148, 163, 184, 0.35)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(outlookRightX + 0.5, padTop);
    ctx.lineTo(outlookRightX + 0.5, height - padBottom);
    ctx.stroke();

    // 3. Render prominent strike labels and track rendered Y positions
    // Reserve Live Spot Pill band FIRST so no strike, pinned King, or price tick overlaps behind it
    const occupiedGutterBoxes: Array<{ centerY: number; halfH: number; strike?: number }> =
      ySpot >= padTop && ySpot <= height - padBottom
        ? [{ centerY: spotCenterY, halfH: spotHalfH }]
        : [];
    const maxActiveExp = Math.max(
      1,
      ...Object.values((structuralBookCol ?? activeBookCol)!.strikeValues).map((v) => Math.abs(v))
    );

    // Prioritize Kings and highest-concentration strikes first when resolving >= 15px gutter slots
    const prioritizedStrikes = [...dataset.visibleStrikes].sort((a, b) => {
      const aKing = a === allExpKingStrike || a === filteredKingStrike ? 1 : 0;
      const bKing = b === allExpKingStrike || b === filteredKingStrike ? 1 : 0;
      if (aKing !== bKing) return bKing - aKing;
      return (
        Math.abs((structuralBookCol ?? activeBookCol)!.strikeValues[b] ?? 0) -
        Math.abs((structuralBookCol ?? activeBookCol)!.strikeValues[a] ?? 0)
      );
    });

    prioritizedStrikes.forEach((strike) => {
      const rawY = priceToY(strike);
      if (rawY < padTop + 2 || rawY > height - padBottom - 2) return;
      const y = Math.max(padTop + 7, Math.min(height - padBottom - 7, rawY));
      if (hasYCollision(occupiedGutterBoxes, y, 5)) return;

      const val = (structuralBookCol ?? activeBookCol)!.strikeValues[strike] ?? 0;
      const absVal = Math.abs(val);
      const concPct = Math.round((absVal / maxActiveExp) * 100);
      const isAllExpKing = strike === allExpKingStrike;
      const isFilteredKing = strike === filteredKingStrike;
      const isKing = isAllExpKing || isFilteredKing;

      // Show if concPct >= 15% or is King
      if (concPct >= 15 || isKing) {
        ctx.font = isKing
          ? "bold 10px ui-monospace, SFMono-Regular, Menlo, monospace"
          : "10px ui-monospace, SFMono-Regular, Menlo, monospace";

        if (isAllExpKing) {
          ctx.fillStyle = atlasPalette === "ice" ? "#ffffff" : "#facc15";
        } else if (isFilteredKing) {
          ctx.fillStyle = "#38bdf8";
        } else if (concPct >= 50) {
          ctx.fillStyle =
            atlasPalette === "ice"
              ? "#f1f5f9"
              : val >= 0
                ? "#38bdf8"
                : "#c084fc";
        } else {
          ctx.fillStyle = "#94a3b8";
        }

        const label =
          isAllExpKing && isFilteredKing
            ? `${strike} · King ${concPct}%`
            : isAllExpKing
              ? `${strike} · King ${concPct}%`
              : isFilteredKing
                ? `${strike} · ${canvasFilterBadgePrefix} ${concPct}%`
                : `${strike} · ${concPct}%`;
        ctx.fillText(label, outlookRightX + 7, y);

        // Tick dash on axis edge
        ctx.strokeStyle = isKing
          ? isAllExpKing
            ? "#facc15"
            : "#38bdf8"
          : "rgba(255, 255, 255, 0.25)";
        ctx.lineWidth = isKing ? 1.5 : 1;
        ctx.beginPath();
        ctx.moveTo(outlookRightX + 1, y);
        ctx.lineTo(outlookRightX + 5, y);
        ctx.stroke();

        occupiedGutterBoxes.push({ centerY: y, halfH: 5, strike });
      }
    });

    // Pinned right-axis horizon indicators if King, Call Wall, Put Wall, or Zero-Γ sit off-axis
    const pinnedKing = expFilter === "ALL" ? allExpKingStrike : (filteredKingStrike || allExpKingStrike);
    const offAxisHorizonNodes: Array<{ price: number; text: string; color: string; bold?: boolean }> = [];
    if (pinnedKing > 0) {
      const pct = expFilter === "ALL"
        ? (structuralBookCol ?? activeBookCol)!.allExpKingConcPct
        : (structuralBookCol ?? activeBookCol)!.filteredKingConcPct;
      offAxisHorizonNodes.push({
        price: pinnedKing,
        text: `${pinnedKing} · ${expFilter === "ALL" ? "King" : canvasFilterBadgePrefix} ${pct}%`,
        color: atlasPalette === "ice" ? "#ffffff" : "#facc15",
        bold: true,
      });
    }
    if (callWallStrike > 0 && callWallStrike !== pinnedKing) {
      offAxisHorizonNodes.push({ price: callWallStrike, text: `CW ${callWallStrike}`, color: "#22d3ee" });
    }
    if (putWallStrike > 0 && putWallStrike !== pinnedKing) {
      offAxisHorizonNodes.push({ price: putWallStrike, text: `PW ${putWallStrike}`, color: "#c084fc" });
    }
    if (zeroGammaLevel > 0) {
      offAxisHorizonNodes.push({ price: zeroGammaLevel, text: `0Γ ${zeroGammaLevel.toFixed(1)}`, color: "#fbbf24" });
    }

    for (const node of offAxisHorizonNodes) {
      const yMacro = priceToY(node.price);
      if (yMacro < padTop + 6 || yMacro > height - padBottom - 6) {
        const isBelow = yMacro > height - padBottom - 6;
        const basePinY = isBelow ? height - padBottom - 10 : padTop + 10;
        const dir = isBelow ? -1 : 1;
        let pinY: number | null = null;
        for (let step = 0; step < 6; step++) {
          const cand = basePinY + dir * step * MIN_LABEL_SEP_PX;
          if (
            cand >= padTop + 7 &&
            cand <= height - padBottom - 7 &&
            !hasYCollision(occupiedGutterBoxes, cand, 5)
          ) {
            pinY = cand;
            break;
          }
        }
        if (pinY !== null) {
          const arrow = isBelow ? "▼ " : "▲ ";
          ctx.font = `${node.bold ? "bold " : ""}10px ui-monospace, SFMono-Regular, Menlo, monospace`;
          ctx.fillStyle = node.color;
          ctx.fillText(`${arrow}${node.text}`, outlookRightX + 7, pinY);
          occupiedGutterBoxes.push({ centerY: pinY, halfH: 5, strike: node.price });
        }
      }
    }

    // 4. Always render standard price scale ticks (every round increment) with high contrast!
    yAxisTicks.forEach((tickPrice) => {
      const y = priceToY(tickPrice);
      if (y >= padTop + 4 && y <= height - padBottom - 4) {
        const hasDrawnNearby = hasYCollision(occupiedGutterBoxes, y, 5);
        if (!hasDrawnNearby) {
          ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
          ctx.fillStyle = "#cbd5e1"; // Bright high-contrast silver
          ctx.fillText(tickPrice.toFixed(2), outlookRightX + 7, y);
          occupiedGutterBoxes.push({ centerY: y, halfH: 5 });

          // Subtle tick notch on axis line
          ctx.strokeStyle = "rgba(148, 163, 184, 0.4)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(outlookRightX + 1, y);
          ctx.lineTo(outlookRightX + 4, y);
          ctx.stroke();
        }
      }
    });

    // Active Spot Badge on Right Axis (with Countdown Clock Timer, e.g. 774.00 02:01)
    if (ySpot >= padTop && ySpot <= height - padBottom) {
      // Dotted guide line across from active candle to spot badge
      ctx.save();
      ctx.strokeStyle = "rgba(255, 255, 255, 0.4)";
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(spotX, ySpot);
      ctx.lineTo(outlookRightX, ySpot);
      ctx.stroke();
      ctx.restore();

      // Spot Pill with Countdown Timer
      const spotLabel = curSpot.toFixed(2);
      const timerStr = getCurrentBarCountdownStr();
      const bx = outlookRightX + 4;
      const by = spotBadgeBy;

      ctx.save();
      ctx.fillStyle = "#0c101c";
      ctx.strokeStyle = "rgba(255, 255, 255, 0.55)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(bx, by, badgeW, badgeH, 4);
      ctx.fill();
      ctx.stroke();

      // Draw Price and Timer
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 10px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.textAlign = "center";
      ctx.fillText(spotLabel, bx + badgeW / 2, by + 9);

      ctx.fillStyle = "#94a3b8";
      ctx.font = "9px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillText(timerStr, bx + badgeW / 2, by + 19);
      ctx.restore();
    }
    ctx.restore();

    // Right axis hover cursor price badge
    if (
      hoverCursor &&
      hoverCursor.x >= padLeft &&
      hoverCursor.x <= outlookRightX &&
      hoverCursor.y >= padTop &&
      hoverCursor.y <= height - padBottom
    ) {
      const cursorRatio = 1 - (hoverCursor.y - padTop) / plotHeight;
      const cursorPrice = yMin + cursorRatio * (yMax - yMin);
      const hy = Math.max(padTop + 9, Math.min(height - padBottom - 9, hoverCursor.y));
      ctx.save();
      ctx.fillStyle = "#1e293b";
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(outlookRightX + 3, hy - 8, rightAxisWidth - 6, 16, 3);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = "#38bdf8";
      ctx.font = "bold 9px ui-monospace, monospace";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(cursorPrice.toFixed(2), outlookRightX + 6, hy);
      ctx.restore();
    }

    // -------------------------------------------------------------------------
    // Bottom X-Axis: Full-Session Timeline (from startHour to 16:00 Close)
    // -------------------------------------------------------------------------
    ctx.save();

    // 1. Fill high-contrast bottom time axis background gutter
    ctx.fillStyle = "#080c14";
    ctx.fillRect(0, height - padBottom, width, padBottom);

    // 2. Bottom Axis Horizontal Divider Line
    ctx.strokeStyle = "rgba(148, 163, 184, 0.35)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padLeft, height - padBottom + 0.5);
    ctx.lineTo(outlookRightX, height - padBottom + 0.5);
    ctx.stroke();

    // 3. Identify Milestone Ticks across Full Session (Past & Future)
    interface TimeAxisTick {
      x: number;
      label: string;
      isHourMark: boolean;
      isMarketOpen: boolean;
      isMarketClose: boolean;
    }

    const axisTicks: TimeAxisTick[] = [];
    const candles = dataset.candles;

    // Map past candles to hour marks if present
    const candleHourIndices = new Map<string, number>();
    if (candles && candles.length > 0) {
      candles.forEach((c, i) => {
        let timeKey = "";
        if (c.timestamp && c.timestamp > 0) {
          try {
            const d = new Date(toEpochSec(c.timestamp) * 1000);
            const et = d.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour12: false });
            const [h, m] = et.split(":");
            if (m === "00" || (h === "09" && m === "30")) {
              timeKey = `${h}:${m}`;
            }
          } catch {}
        }
        if (!timeKey && c.timeLabel) {
          const match = c.timeLabel.match(/(\d+):(\d+)\s*(AM|PM)?/i);
          if (match) {
            let h = parseInt(match[1], 10);
            const m = match[2];
            const ampm = (match[3] || "").toUpperCase();
            if (ampm === "PM" && h < 12) h += 12;
            if (ampm === "AM" && h === 12) h = 0;
            const hh = String(h).padStart(2, "0");
            if (m === "00" || (hh === "09" && m === "30")) {
              timeKey = `${hh}:${m}`;
            }
          }
        }
        if (timeKey && !candleHourIndices.has(timeKey)) {
          candleHourIndices.set(timeKey, i);
        }
      });
    }

    // Generate 24h 3-hour milestone schedule (00:00 to 24:00 ET) in full-day mode, or hourly for filtered sessions
    const milestoneSchedule: { h: number; m: number; label: string; isMarketOpen?: boolean; isMarketClose?: boolean }[] =
      startHour === 0
        ? [
            { h: 0, m: 0, label: "12:00" },
            { h: 3, m: 0, label: "3:00" },
            { h: 6, m: 0, label: "6:00" },
            { h: 9, m: 30, label: "9:30", isMarketOpen: true },
            { h: 12, m: 0, label: "12:00" },
            { h: 16, m: 0, label: "4:00", isMarketClose: true },
            { h: 19, m: 0, label: "7:00" },
            { h: 22, m: 0, label: "10:00" },
          ]
        : (() => {
            const list: { h: number; m: number; label: string; isMarketOpen?: boolean; isMarketClose?: boolean }[] = [];
            for (let h = startHour; h <= 17; h++) {
              if (h === 9) {
                if (startHour < 9) {
                  list.push({ h: 9, m: 0, label: "9:00" });
                }
                list.push({ h: 9, m: 30, label: "9:30", isMarketOpen: true });
                continue;
              }
              if (h === 16) {
                list.push({ h: 16, m: 0, label: "4:00", isMarketClose: true });
                continue;
              }
              const displayH = h > 12 ? h - 12 : h;
              list.push({ h, m: 0, label: `${displayH}:00` });
            }
            return list;
          })();

    milestoneSchedule.forEach((ms) => {
      const timeKey = `${String(ms.h).padStart(2, "0")}:${String(ms.m).padStart(2, "0")}`;
      const etMins = ms.h * 60 + ms.m;
      let x = -1;
      if (etMins >= axisStartMins && etMins <= axisEndMins) {
        x = minsToX(etMins);
      } else if (candleHourIndices.has(timeKey)) {
        x = barToX(candleHourIndices.get(timeKey)!);
      }

      if (x >= padLeft - 4 && x <= dividerX + 4) {
        axisTicks.push({
          x: Math.min(dividerX - 2, x),
          label: ms.label,
          isHourMark: true,
          isMarketOpen: Boolean(ms.isMarketOpen),
          isMarketClose: Boolean(ms.isMarketClose),
        });
      }
    });

    // 4. Two-Pass Render: Reserve 9:30 OPEN / 4:00 CLOSE boundaries first so nearby hour ticks never collide with them
    ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textBaseline = "middle";
    const labelY = height - padBottom / 2 + 1;

    const minSpacing = 32; // minimum pixels between adjacent labels to prevent overlap
    const rthBoundaryXs = axisTicks
      .filter((t) => t.isMarketOpen || t.isMarketClose)
      .map((t) => t.x);
    let lastDrawnX = -999;
    const filteredTicks = axisTicks.filter((tick) => {
      const isRthBoundary = tick.isMarketOpen || tick.isMarketClose;
      if (isRthBoundary) {
        lastDrawnX = tick.x;
        return true;
      }
      if (rthBoundaryXs.some((rx) => Math.abs(tick.x - rx) < minSpacing)) return false;
      if (Math.abs(tick.x - lastDrawnX) < minSpacing) return false;
      lastDrawnX = tick.x;
      return true;
    });
    const drawnRthPillRects: Array<{ x1: number; x2: number }> = [];

    filteredTicks.forEach((tick) => {
      const isRthBoundary = tick.isMarketOpen || tick.isMarketClose;

      // Vertical Grid Line (or crisp #2dd4bf 1.5px RTH Open/Close boundary)
      ctx.save();
      if (isRthBoundary) {
        ctx.strokeStyle = "rgba(45, 212, 191, 0.75)";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([]);
      } else {
        ctx.strokeStyle = "rgba(148, 163, 184, 0.08)";
        ctx.lineWidth = 1;
      }
      ctx.beginPath();
      ctx.moveTo(tick.x, padTop);
      ctx.lineTo(tick.x, height - padBottom);
      ctx.stroke();

      if (isRthBoundary) {
        const tagText = tick.isMarketOpen ? "9:30 OPEN" : "4:00 CLOSE";
        ctx.font = "bold 9px ui-monospace, SFMono-Regular, Menlo, monospace";
        const tagW = ctx.measureText(tagText).width + 10;
        const tagX = Math.max(padLeft + 2, Math.min(dividerX - tagW - 2, tick.x - tagW / 2));
        const hasPillOverlap = drawnRthPillRects.some(
          (r) => !(tagX + tagW + 4 < r.x1 || tagX > r.x2 + 4)
        );
        if (!hasPillOverlap) {
          drawnRthPillRects.push({ x1: tagX, x2: tagX + tagW });

          // Top RTH boundary tag
          ctx.fillStyle = "rgba(8, 12, 20, 0.88)";
          ctx.strokeStyle = "rgba(45, 212, 191, 0.45)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(tagX, padTop + 4, tagW, 15, 4);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = "#2dd4bf";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(tagText, tagX + tagW / 2, padTop + 11.5);

          // Bottom RTH boundary tag just above axis baseline
          const botTagY = height - padBottom - 19;
          ctx.fillStyle = "rgba(8, 12, 20, 0.88)";
          ctx.beginPath();
          ctx.roundRect(tagX, botTagY, tagW, 15, 4);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = "#2dd4bf";
          ctx.fillText(tagText, tagX + tagW / 2, botTagY + 7.5);
        }
      }
      ctx.restore();

      // Tick Dash extending down from axis baseline
      ctx.strokeStyle = isRthBoundary
        ? "#2dd4bf"
        : "rgba(148, 163, 184, 0.5)";
      ctx.lineWidth = isRthBoundary ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(tick.x, height - padBottom);
      ctx.lineTo(tick.x, height - padBottom + (isRthBoundary ? 5 : 4));
      ctx.stroke();

      // Time Text Label (RTH Open/Close in bold #2dd4bf, Hour marks in silver)
      ctx.save();
      ctx.font = isRthBoundary
        ? "bold 10px ui-monospace, SFMono-Regular, Menlo, monospace"
        : "10px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillStyle = isRthBoundary ? "#2dd4bf" : "#e2e8f0";
      ctx.textAlign =
        tick.x < padLeft + 18 ? "left" : tick.x > dividerX - 18 ? "right" : "center";
      ctx.fillText(tick.label, tick.x, labelY);
      ctx.restore();
    });

    // 4. Outlook Column Label
    ctx.textAlign = "center";
    ctx.fillStyle = "#64748b";
    ctx.font = "bold 10px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText(
      "outlook",
      dividerX + (outlookRightX - dividerX) / 2,
      labelY
    );

    // 5. Crosshair and interactive time badge on hover
    if (hoverBarIndex !== null && hoverBarIndex <= safeActiveIdx) {
      const hx = barToX(hoverBarIndex);
      ctx.save();
      ctx.strokeStyle = "rgba(148, 163, 184, 0.4)";
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);

      // Vertical line snapped strictly to candle center
      ctx.beginPath();
      ctx.moveTo(hx, padTop);
      ctx.lineTo(hx, height - padBottom);
      ctx.stroke();

      // Horizontal line across the plot to the price axis
      if (
        hoverCursor &&
        hoverCursor.y >= padTop &&
        hoverCursor.y <= height - padBottom
      ) {
        ctx.beginPath();
        ctx.moveTo(padLeft, hoverCursor.y);
        ctx.lineTo(outlookRightX, hoverCursor.y);
        ctx.stroke();
      }

      // Bottom axis hover time pill badge
      const hoverCandle = dataset.candles[hoverBarIndex];
      if (hoverCandle) {
        const timeText = hoverCandle.timeLabel;
        ctx.font = "bold 9px ui-monospace, SFMono-Regular, Menlo, monospace";
        const textW = ctx.measureText(timeText).width;
        const pillW = textW + 10;
        const pillH = 16;
        const pillX = Math.max(padLeft, Math.min(dividerX - pillW, hx - pillW / 2));
        const pillY = height - padBottom + 2;

        ctx.fillStyle = "#1e293b";
        ctx.strokeStyle = "#38bdf8";
        ctx.lineWidth = 1;
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.roundRect(pillX, pillY, pillW, pillH, 3);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = "#38bdf8";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(timeText, pillX + pillW / 2, pillY + pillH / 2);
      }
      ctx.restore();
    }
    ctx.restore();

    ctx.restore();
  }, [
    dataset,
    safeActiveIdx,
    hoverBarIndex,
    canvasWidth,
    chartWidth,
    dividerRatio,
    xScale,
    xPanOffset,
    startHour,
    activeBookCol,
    structuralBookCol,
    liveAllExpKingStrike,
    liveFilteredKingStrike,
    gammaLevels?.callWall,
    gammaLevels?.putWall,
    exposureMode,
    expFilter,
    canvasFilterBadgePrefix,
    priceBounds,
    chartHeight,
    flowVwapPoints,
    hoverCursor,
    atlasPalette,
    effectiveServerTrades,
    przmHudSignals,
    precomputedChartTrades,
    gammaLevels?.zeroGamma,
    livePayload,
    isHistoricalOrReplay,
    barClockTick,
    effectiveRthOpen,
    dragMode,
    getCurrentBarCountdownStr,
    isDragging,
    isNearDivider,
    loadedTicker,
  ]);

  const isSma34Bullish = activeCandle
    ? activeCandle.close >= activeCandle.sma34
    : true;
  const sliderProgressPct = maxBarIdx > minBarIdx ? ((safeActiveIdx - minBarIdx) / (maxBarIdx - minBarIdx)) * 100 : 100;

  return (
    <div className="space-y-3.5 pb-4">
      <GaiaControlHeader
        atlasPalette={atlasPalette}
        onAtlasPaletteChange={setAtlasPalette}
        guideExpanded={guideExpanded}
        onToggleGuide={() => setGuideExpanded((prev) => !prev)}
        sessionHeaderText={
          dataset
            ? `${dataset.ticker} · ${dataset.sessionDate} · ${dataset.bookLabel}`
            : `${loadedTicker} · loading live session...`
        }
        sessionOptions={sessionOptions}
        selectedSessionValue={selectedSessionIso || livePayload?.sessionDate || ""}
        onSessionChange={handleSessionChange}
        tickerInput={tickerInput}
        onTickerInputChange={setTickerInput}
        loadedTicker={loadedTicker}
        isLoading={isLoading}
        onLoadTicker={handleLoadTicker}
        exposureMode={exposureMode}
        onExposureModeChange={setExposureMode}
        expFilter={expFilter}
        nextExpPillLabel={nextExpPillLabel}
        selectedDateExp={selectedDateExp}
        expirationOptions={expirationOptions}
        onSelectExpPill={(id) => {
          setSelectedDateExp("");
          setExpFilter(id);
        }}
        onSelectDateExp={(val) => {
          setSelectedDateExp(val);
          setExpFilter(val || "ALL");
        }}
        fluxFocusMode={fluxFocusMode}
        onToggleFluxFocusMode={() => {
          setFluxFocusMode((prev) => {
            const next = !prev;
            setDividerRatio(next ? 0.88 : 0.65);
            return next;
          });
        }}
        onFrameRthCorridor={() => {
          const canvasW = canvasRef.current?.clientWidth || 1050;
          const totalPlotW = Math.max(200, canvasW - CHART_PAD_LEFT - CHART_RIGHT_AXIS_WIDTH);
          const dividerX = Math.round(CHART_PAD_LEFT + totalPlotW * dividerRatio);
          const approxSessionW = dividerX - CHART_PAD_LEFT;
          const axisStartMins = startHour === 0 ? 0 : startHour === 7 ? 420 : startHour === 8 ? 480 : 570;
          const axisEndMins = startHour === 0 ? 1440 : 1020;
          const totalSlots = Math.round((axisEndMins - axisStartMins) / 5);
          const rthOpenSlot = Math.max(0, (570 - axisStartMins) / 5);
          const paddedRthSlots = 82; // 78 RTH bars (9:30-4:00) + 2-slot symmetric margin
          const nextXScale = Math.min(4.0, totalSlots / paddedRthSlots);
          const nextStepX = (approxSessionW / totalSlots) * nextXScale;
          const nextXPan = 2 * nextStepX - rthOpenSlot * nextStepX;
          setXScale(nextXScale);
          setXPanOffset(nextXPan);
          setYScale(1.0);
          setYPanOffset(0);
        }}
        onResetView={handleResetView}
        showAutoWidthReset={
          chartWidth !== null ||
          dividerRatio !== (fluxFocusMode ? 0.88 : 0.76) ||
          Math.abs(xScale - 1.0) > 1e-3 ||
          Math.abs(xPanOffset) > 1e-3 ||
          startHour !== 9
        }
        onAutoWidthReset={() => {
          setChartWidth(null);
          setDividerRatio(fluxFocusMode ? 0.88 : 0.76);
          resetViewportTo24H();
        }}
        scopePreset={scopePreset}
        onSelectScopePreset={(preset) => {
          setScopePreset(preset);
          setYScale(1.0);
          setYPanOffset(0);
        }}
        yScale={yScale}
        isZoomedOrPanned={
          Math.abs(yScale - 1.0) > 1e-3 ||
          Math.abs(yPanOffset) > 1e-3 ||
          Math.abs(xScale - 1.0) > 1e-3 ||
          Math.abs(xPanOffset) > 1e-3 ||
          startHour !== 9
        }
        onZoomOut={() => setYScale((s) => Math.max(0.2, s * 0.82))}
        onResetZoom={handleResetZoom}
        onZoomIn={() => setYScale((s) => Math.min(10.0, s * 1.22))}
        errorMsg={errorMsg}
        onRetryLiveFeed={() => fetchLiveGaia(loadedTicker, selectedSessionIso)}
      />

      {/* 2D. Pre-Chart Telemetry & Legend Strip */}
      {dataset && activeCandle && activeBookCol && (
        <GaiaPreChartTelemetryStrip
          sigma1Move={dataset.sigma1Move}
          activeCandle={activeCandle}
          activeBookCol={activeBookCol}
          headerBookCol={structuralBookCol ?? activeBookCol}
          exposureMode={exposureMode}
          expFilter={expFilter}
          liveAllExpKingStrike={liveAllExpKingStrike}
          liveFilteredKingStrike={liveFilteredKingStrike}
          has0DteActive={has0DteActive}
          nextExpShortDate={nextExpShortDate}
          isSma34Bullish={isSma34Bullish}
        />
      )}

      {/* 3 & 4A. Core Chart Canvas Card + Interactive Session Replay Bar (Above the fold on 1280x720 & 1920x1080) */}
      <div
        ref={containerRef}
        className="bg-[#0d111a] border border-[#1e2638] rounded-2xl p-4 space-y-3 relative transition-all"
        style={{
          width: chartWidth ? `${chartWidth}px` : "100%",
          maxWidth: "100%",
          minWidth: 0,
        }}
      >
        {/* Right Edge Horizontal Resize Handle */}
        <div
          onMouseDown={(e) => {
            e.preventDefault();
            const startX = e.clientX;
            const startW = containerRef.current?.getBoundingClientRect().width ?? 1000;
            const onMove = (moveEvt: MouseEvent) => {
              const delta = moveEvt.clientX - startX;
              setChartWidth(Math.max(640, Math.min(2600, Math.round(startW + delta))));
            };
            const onUp = () => {
              window.removeEventListener("mousemove", onMove);
              window.removeEventListener("mouseup", onUp);
            };
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
          }}
          onDoubleClick={() => setChartWidth(null)}
          title="Drag horizontally to resize chart width (Double-click to reset to 100%)"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Chart horizontal width resize handle. Use Left and Right arrow keys to adjust width."
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              setChartWidth((w) =>
                Math.max(640, (w ?? (containerRef.current?.getBoundingClientRect().width || 1000)) - 30)
              );
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              setChartWidth((w) =>
                Math.min(2600, (w ?? (containerRef.current?.getBoundingClientRect().width || 1000)) + 30)
              );
            }
          }}
          className="absolute right-0 top-0 bottom-0 w-3 cursor-ew-resize hover:bg-cyan-500/10 active:bg-cyan-500/20 transition-colors flex items-center justify-center group z-30 select-none rounded-r-2xl"
        >
          <div className="w-1 h-12 bg-white/20 group-hover:bg-cyan-400 group-active:bg-cyan-400 rounded-full transition-colors" />
        </div>

        {/* Dual Width + Height Corner Grip */}
        <div
          onMouseDown={(e) => {
            e.preventDefault();
            const startX = e.clientX;
            const startY = e.clientY;
            const startW = containerRef.current?.getBoundingClientRect().width ?? 1000;
            const startH = chartHeight;
            const onMove = (moveEvt: MouseEvent) => {
              const deltaX = moveEvt.clientX - startX;
              const deltaY = moveEvt.clientY - startY;
              setChartWidth(Math.max(640, Math.min(2600, Math.round(startW + deltaX))));
              setChartHeight(Math.max(380, Math.min(950, Math.round(startH + deltaY))));
            };
            const onUp = () => {
              window.removeEventListener("mousemove", onMove);
              window.removeEventListener("mouseup", onUp);
            };
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
          }}
          onDoubleClick={() => {
            setChartWidth(null);
            setChartHeight(540);
          }}
          title="Drag corner to resize both chart width & height simultaneously (Double-click to reset)"
          className="absolute right-1 bottom-1 w-5 h-5 cursor-nwse-resize text-slate-500 hover:text-cyan-400 flex items-center justify-center z-30 select-none"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" className="rotate-90">
            <path
              d="M11 1L1 11M11 6L6 11M11 11H11.01"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </svg>
        </div>

        {/* Screen Reader Live Region for Accessibility */}
        <div className="sr-only" aria-live="polite" aria-atomic="true">
          {activeCandle
            ? `${dataset?.ticker} candle at ${activeCandle.timeLabel}: Close $${activeCandle.close.toFixed(2)}, High $${activeCandle.high.toFixed(2)}, Low $${activeCandle.low.toFixed(2)}, SMA34 $${activeCandle.sma34.toFixed(2)}, RSI ${activeCandle.rsi14.toFixed(1)}.`
            : ""}
        </div>

        {/* Minimalist MTF Divergence Status Strip (Non-occluding header bar above canvas aligned to CHART_PAD_LEFT=24) */}
        {dataset && DIVSYM.has(loadedTicker.toUpperCase()) && (
          <GaiaMtfDivergenceStrip
            candles={dataset.candles}
            safeActiveIdx={safeActiveIdx}
            priorClose={dataset.priorClose}
            flowVwapPoints={flowVwapPoints}
            isHistoricalOrReplay={isHistoricalOrReplay}
            zeroGamma={gammaLevels?.zeroGamma}
          />
        )}

        <div
          className="relative w-full overflow-hidden flex items-center justify-center rounded-xl"
          style={{ minHeight: `${chartHeight}px` }}
        >
          {!dataset && isLoading && (
            <div className="text-xs font-mono text-slate-400">
              Loading live intraday candles &amp; options book for {loadedTicker}...
            </div>
          )}

          <canvas
            ref={canvasRef}
            role="img"
            tabIndex={0}
            aria-label={`Interactive intraday chart for ${dataset?.ticker || loadedTicker} on ${dataset?.sessionDate || "current session"}. Showing 5-minute candles starting at ${startHour === 0 ? "12:00 AM (24H)" : startHour === 7 ? "7:00 AM" : startHour === 8 ? "8:00 AM" : "9:30 AM"} to ${startHour === 0 ? "12:00 AM" : "4:00 PM"} ET with hourly time ticks. Use Left/Right Arrow keys to step through candles, Home/End to jump to open and close, Space to toggle replay, and Plus/Minus to zoom.`}
            onKeyDown={handleCanvasKeyDown}
            onMouseDown={handleCanvasMouseDown}
            onMouseMove={handleCanvasMouseMove}
            onMouseLeave={handleCanvasMouseLeave}
            onMouseUp={handleCanvasMouseUp}
            onWheel={handleCanvasWheel}
            onDoubleClick={handleCanvasDoubleClick}
            className={cn(
              "block w-full select-none focus:outline-none focus-visible:ring-2 focus-visible:ring-[#38bdf8] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d111a] rounded-xl",
              !dataset && "hidden"
            )}
            style={{ height: `${chartHeight}px`, cursor: cursorStyle }}
          />

          {/* Floating Auto-Fit Reset Button on Canvas when zoomed / panned */}
          {(Math.abs(xScale - 1.0) > 1e-3 || Math.abs(xPanOffset) > 1e-3 || Math.abs(yScale - 1.0) > 1e-3 || Math.abs(yPanOffset) > 1e-3 || startHour !== 9 || scopePreset !== "cone") && (
            <button
              type="button"
              onClick={handleCanvasDoubleClick}
              title="Click to reset window (or double-click canvas)"
              className="absolute bottom-4 right-20 z-20 px-2.5 py-1 rounded-md bg-[#0e131d]/90 border border-cyan-400/50 text-[10px] font-mono font-bold text-cyan-300 shadow-[0_0_12px_rgba(34,211,238,0.25)] backdrop-blur-md hover:bg-cyan-500/20 transition flex items-center gap-1.5 cursor-pointer"
            >
              <span>Auto-Fit · {(xScale * 100).toFixed(0)}%X · {(yScale * 100).toFixed(0)}%Y</span>
            </button>
          )}
        </div>

        {/* Draggable Chart Height Resizer Grip */}
        <div
          onMouseDown={(e) => {
            e.preventDefault();
            const startY = e.clientY;
            const startH = chartHeight;
            const onMove = (moveEvt: MouseEvent) => {
              const delta = moveEvt.clientY - startY;
              setChartHeight(
                Math.max(380, Math.min(950, Math.round(startH + delta)))
              );
            };
            const onUp = () => {
              window.removeEventListener("mousemove", onMove);
              window.removeEventListener("mouseup", onUp);
            };
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
          }}
          title="Drag up or down to adjust chart window height (or use Up/Down arrow keys)"
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-valuenow={chartHeight}
          aria-valuemin={380}
          aria-valuemax={950}
          aria-label="Chart height resize handle. Use Up and Down arrow keys to adjust height."
          onKeyDown={(e) => {
            if (e.key === "ArrowUp") {
              e.preventDefault();
              setChartHeight((h) => Math.max(380, h - 25));
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              setChartHeight((h) => Math.min(950, h + 25));
            }
          }}
          className="w-full h-3 -my-1 flex items-center justify-center cursor-row-resize hover:bg-cyan-500/10 active:bg-cyan-500/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#38bdf8] rounded transition-colors group z-20 select-none"
        >
          <div className="w-16 h-1 rounded-full bg-white/15 group-hover:bg-cyan-400/60 group-active:bg-cyan-400 transition-colors" />
        </div>

        {/* 4A. Interactive Session Replay Bar */}
        {dataset && (
          <div className="bg-[#101520] border border-[#1e2638] rounded-xl px-4 py-2.5 flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={handleToggleReplay}
                aria-label={isReplaying ? "Pause session replay" : "Start session replay"}
                className="bg-gradient-to-r from-[#38bdf8] to-[#818cf8] text-[#090d16] font-bold text-xs px-4 py-1.5 rounded-full hover:opacity-95 transition cursor-pointer shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                {isReplaying ? "Pause" : "Replay"}
              </button>
              <button
                type="button"
                onClick={() => handleStepBar(-1)}
                disabled={safeActiveIdx <= minBarIdx}
                aria-label="Step back one candle"
                title="Previous candle (ArrowLeft)"
                className="w-7 h-7 flex items-center justify-center rounded-full border border-[#232d42] bg-[#151b28] text-slate-200 hover:text-white hover:border-[#38bdf8] disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer text-[11px]"
              >
                ◀
              </button>
              <button
                type="button"
                onClick={() => handleStepBar(1)}
                disabled={safeActiveIdx >= maxBarIdx}
                aria-label="Step forward one candle"
                title="Next candle (ArrowRight)"
                className="w-7 h-7 flex items-center justify-center rounded-full border border-[#232d42] bg-[#151b28] text-slate-200 hover:text-white hover:border-[#38bdf8] disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer text-[11px]"
              >
                ▶
              </button>
              <div
                className="flex items-center bg-[#151b28] border border-[#232d42] rounded-full p-0.5 font-mono text-[10px]"
                role="group"
                aria-label="Replay speed"
              >
                {([1, 2, 4] as const).map((spd) => (
                  <button
                    key={spd}
                    type="button"
                    onClick={() => setReplaySpeed(spd)}
                    aria-pressed={replaySpeed === spd}
                    className={cn(
                      "px-2 py-0.5 rounded-full font-bold transition cursor-pointer",
                      replaySpeed === spd
                        ? "bg-[#38bdf8] text-[#090d16]"
                        : "text-slate-400 hover:text-white"
                    )}
                  >
                    {spd}x
                  </button>
                ))}
              </div>
            </div>

            {/* Custom Glowing Cyan Range Scrubber */}
            <div className="relative flex-1 min-w-[160px] flex items-center h-5">
              <div className="w-full h-1.5 rounded-full bg-[#1e2638] overflow-hidden">
                <div
                  className="h-full bg-[#22d3ee] shadow-[0_0_8px_#22d3ee]"
                  style={{ width: `${sliderProgressPct}%` }}
                />
              </div>
              <div
                className="pointer-events-none absolute w-4 h-4 rounded-full bg-[#22d3ee] shadow-[0_0_10px_#22d3ee] -translate-x-1/2"
                style={{ left: `${sliderProgressPct}%` }}
              />
              <input
                type="range"
                min={minBarIdx}
                max={maxBarIdx}
                value={safeActiveIdx}
                aria-label="Session replay scrubber"
                aria-valuemin={minBarIdx}
                aria-valuemax={maxBarIdx}
                aria-valuenow={safeActiveIdx}
                aria-valuetext={`Time ${dataset.candles[safeActiveIdx]?.timeLabel ?? ""}, Price $${activeCandle?.close.toFixed(2) ?? ""}`}
                onChange={(e) => {
                  isReplayingRef.current = false;
                  setIsReplaying(false);
                  isReplayFrozenRef.current = true;
                  setIsReplayFrozen(true);
                  setActiveBarIndex(Number(e.target.value));
                }}
                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer focus:outline-none focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-[#38bdf8]"
              />
            </div>

            <span className="font-mono text-xs text-slate-300 tabular-nums shrink-0">
              {dataset.candles[safeActiveIdx]?.timeLabel ?? "3:55 PM"}
            </span>

            <button
              type="button"
              onClick={handleSnapToLive}
              aria-label="Snap to live candle"
              title="Jump to latest live bar and resume polling (End)"
              className={cn(
                "px-2.5 py-1 rounded-full font-mono text-[11px] font-bold border transition cursor-pointer shrink-0",
                !isReplaying && !isReplayFrozen && safeActiveIdx >= maxBarIdx
                  ? "bg-emerald-500/15 border-emerald-400/60 text-emerald-300"
                  : "bg-[#151b28] border-[#232d42] text-slate-300 hover:text-white hover:border-emerald-400/60"
              )}
            >
              Live
            </button>
          </div>
        )}
      </div>

      {/* 4A-2. Live Gaia Call/Put Bias & PRZM Tactical HUD */}
      {(() => {
        const replayBar = dataset?.candles?.[safeActiveIdx];
        const replayTsRaw = Number(replayBar?.timestamp ?? 0);
        const replayBarTsSec = replayTsRaw > 0 ? toEpochSec(replayTsRaw) : 0;
        return (
      <GaiaCallPutBiasHud
        symbol={loadedTicker}
        candles={dataset?.candles?.slice(0, safeActiveIdx + 1).map((c) => ({
          timestamp: c.timestamp,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: (c as GaiaIntradayCandle & { volume?: number }).volume,
          timeLabel: c.timeLabel,
        }))}
        flowVwapPoints={flowVwapPoints.slice(0, safeActiveIdx + 1)}
        sigma1Move={dataset?.sigma1Move}
        liveSpot={activeCandle ? activeCandle.close : null}
        serverTrades={effectiveServerTrades}
        supervisorPolicy={
          isHistoricalSession
            ? historicalSupervisorPolicy
            : loadedTicker.toUpperCase() === storeTicker.toUpperCase()
              ? storeSupervisorPolicy
              : null
        }
        sessionDate={chartSessionDate}
        dividerRatio={dividerRatio}
        isReplayMode={isHistoricalOrReplay}
        replayBarTsSec={replayBarTsSec > 0 ? replayBarTsSec : undefined}
        replayBarClose={replayBar?.close}
        startHour={startHour}
        xScale={xScale}
        xPanOffset={xPanOffset}
        containerWidthPx={canvasWidth}
        onXViewportChange={(s, p) => {
          setXScale(s);
          setXPanOffset(p);
        }}
        onResetViewport={() => {
          setStartHour(9);
          setXScale(1.0);
          setXPanOffset(0);
          setYScale(1.0);
          setYPanOffset(0);
          setDividerRatio(fluxFocusMode ? 0.88 : 0.76);
          setScopePreset("cone");
        }}
        onSignalsEvaluated={setPrzmHudSignals}
        onSymbolChange={(sym) => {
          const cleaned = sym.trim().toUpperCase() || "SPY";
          prevStoreTickerRef.current = cleaned;
          setTickerInput(cleaned);
          setStoreTicker(cleaned);
          isReplayingRef.current = false;
          setIsReplaying(false);
          isReplayFrozenRef.current = false;
          setIsReplayFrozen(false);
          setSelectedSessionIso("");
          resetViewportTo24H();
          syncTickerUrlParam(cleaned);
          if (cleaned !== loadedTicker) {
            setLivePayload(null);
            setLoadedTicker(cleaned);
          } else {
            void fetchLiveGaia(cleaned, "", startHour);
          }
        }}
      />
        );
      })()}

      {/* 4B. Range Outlook Summary Card */}
      {dataset && (
        <div className="bg-[#101520] border border-[#1e2638] rounded-xl p-4 space-y-2.5">
          <div className="text-[11px] font-bold uppercase tracking-wider text-[#38bdf8]">
            RANGE OUTLOOK
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <span className="bg-[#151b28] border border-[#232d42] rounded-full px-3.5 py-1.5 text-xs font-mono font-bold text-white">
              Prior close ${dataset.priorClose.toFixed(2)}
            </span>
            <span className="bg-[#151b28] border border-[#232d42] rounded-full px-3.5 py-1.5 text-xs font-mono font-bold text-white">
              ±1σ ${(dataset.priorClose - dataset.sigma1Move).toFixed(2)} – $
              {(dataset.priorClose + dataset.sigma1Move).toFixed(2)}
            </span>
            <span className="bg-[#151b28] border border-[#232d42] rounded-full px-3.5 py-1.5 text-xs font-mono font-bold text-white">
              ±2σ ${(dataset.priorClose - dataset.sigma2Move).toFixed(2)} – $
              {(dataset.priorClose + dataset.sigma2Move).toFixed(2)}
            </span>
          </div>

          <p className="text-[11px] text-slate-400">
            Probabilistic range from options pricing. Not a forecast. Not
            financial advice.
          </p>
        </div>
      )}
    </div>
  );
}

export default GaiaView;
