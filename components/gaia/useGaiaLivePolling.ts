"use client";

import { useCallback, useEffect, useRef } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { GaiaIntradayCandle, GaiaLivePayload } from "@/app/api/gaia/route";
import {
  etMinutesOfDay,
  getSessionBoundsEt,
  getTodayEt,
  toEpochSec,
} from "@/lib/gaiaSessionGuards";
import {
  formatClientEtTimeLabel,
  getCandleEtMinutes,
} from "@/components/gaia/math/gaiaDatasetBuilder";
import type { ServerTradesState } from "@/components/chart/TradeExecutionMarkersOverlay";
import type { SessionPlaybookPolicy } from "@/lib/persistenceStore";

export interface UseGaiaLivePollingParams {
  storeTicker: string;
  setStoreTicker: (ticker: string) => void;
  loadedTicker: string;
  setLoadedTicker: Dispatch<SetStateAction<string>>;
  setTickerInput: Dispatch<SetStateAction<string>>;
  selectedSessionIso: string;
  setSelectedSessionIso: Dispatch<SetStateAction<string>>;
  livePayload: GaiaLivePayload | null;
  setLivePayload: Dispatch<SetStateAction<GaiaLivePayload | null>>;
  setIsLoading: Dispatch<SetStateAction<boolean>>;
  setErrorMsg: Dispatch<SetStateAction<string | null>>;
  setActiveBarIndex: Dispatch<SetStateAction<number>>;
  setHoverBarIndex: Dispatch<SetStateAction<number | null>>;
  startHour: number;
  isReplaying: boolean;
  setIsReplaying: Dispatch<SetStateAction<boolean>>;
  isReplayFrozen: boolean;
  setIsReplayFrozen: Dispatch<SetStateAction<boolean>>;
  isReplayingRef: MutableRefObject<boolean>;
  isReplayFrozenRef: MutableRefObject<boolean>;
  prevStoreTickerRef: MutableRefObject<string>;
  isHistoricalSession: boolean;
  isHistoricalOrReplay: boolean;
  effectiveRthOpen: boolean;
  liveTickPrice: number | null;
  liveTickCount: number;
  chartSessionDate: string | undefined;
  setBarClockTick: Dispatch<SetStateAction<number>>;
  setServerTrades: Dispatch<SetStateAction<ServerTradesState>>;
  setHistoricalSupervisorPolicy: Dispatch<
    SetStateAction<SessionPlaybookPolicy | null>
  >;
  resetViewportTo24H: () => void;
  syncTickerUrlParam: (sym: string) => void;
}

export function useGaiaLivePolling({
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
}: UseGaiaLivePollingParams) {
  const urlSyncDoneRef = useRef<boolean>(false);
  const gaiaAbortRef = useRef<AbortController | null>(null);
  const gaiaReqSeqRef = useRef<number>(0);
  const gaiaInFlightRef = useRef<boolean>(false);
  const gaiaInFlightSinceRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      gaiaAbortRef.current?.abort();
      gaiaInFlightRef.current = false;
    };
  }, []);

  // Normalize selectedSessionIso: if it equals today's ET date (or latest live session), treat as live ("")
  useEffect(() => {
    if (!selectedSessionIso) return;
    const latestIso = livePayload?.sessions?.[0]?.isoDate;
    if (
      selectedSessionIso === getTodayEt() ||
      (latestIso && selectedSessionIso === latestIso)
    ) {
      setSelectedSessionIso("");
    }
  }, [selectedSessionIso, livePayload?.sessions, setSelectedSessionIso]);

  // 1-second active bar countdown clock during live RTH so right-axis price pill stays continuously live
  useEffect(() => {
    if (isHistoricalOrReplay || !effectiveRthOpen) return;
    const id = setInterval(() => {
      setBarClockTick((n) => (n + 1) % 3600);
    }, 1000);
    return () => clearInterval(id);
  }, [isHistoricalOrReplay, effectiveRthOpen, setBarClockTick]);

  const fetchLiveGaia = useCallback(
    async (
      tickerSymbol: string,
      sessionIso?: string,
      sHour: number = startHour,
      silent: boolean = false
    ) => {
      const nowMs = Date.now();
      if (
        silent &&
        gaiaInFlightRef.current &&
        nowMs - gaiaInFlightSinceRef.current < 12_000
      ) {
        return;
      }
      gaiaAbortRef.current?.abort();
      const controller = new AbortController();
      const fetchTimeout = setTimeout(() => controller.abort(), 12_000);
      gaiaAbortRef.current = controller;
      gaiaInFlightRef.current = true;
      gaiaInFlightSinceRef.current = nowMs;
      const reqSeq = ++gaiaReqSeqRef.current;
      if (!silent) {
        setIsLoading(true);
      }
      setErrorMsg(null);
      try {
        const qs = new URLSearchParams({
          ticker: tickerSymbol,
          start: String(sHour),
        });
        const cleanSession =
          sessionIso && sessionIso !== getTodayEt() ? sessionIso : "";
        if (cleanSession) qs.set("session", cleanSession);
        const res = await fetch(`/api/gaia?${qs.toString()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const data = await res.json();
        if (!res.ok || data?.error) {
          throw new Error(data?.error ?? `HTTP ${res.status}`);
        }
        if (controller.signal.aborted || reqSeq !== gaiaReqSeqRef.current) return;
        const payload = data as GaiaLivePayload;
        setLivePayload(payload);
        if (!isReplayingRef.current && !isReplayFrozenRef.current) {
          const winStart =
            sHour === 0 ? 0 : sHour === 7 ? 420 : sHour === 8 ? 480 : 570;
          const winEnd = sHour === 0 ? 1440 : 1020;
          let lastAllowed = payload.candles.length - 1;
          for (let i = payload.candles.length - 1; i >= 0; i--) {
            const m = getCandleEtMinutes(payload.candles[i]);
            if (m !== null && m >= winStart && m <= winEnd) {
              lastAllowed = i;
              break;
            }
          }
          setActiveBarIndex(Math.max(0, lastAllowed));
          setHoverBarIndex(null);
        }
      } catch (err) {
        if (controller.signal.aborted || reqSeq !== gaiaReqSeqRef.current) return;
        if (!silent) {
          const msg =
            err instanceof Error
              ? err.message
              : "Live market feed unavailable";
          setErrorMsg(msg);
        }
      } finally {
        clearTimeout(fetchTimeout);
        if (reqSeq === gaiaReqSeqRef.current) {
          gaiaInFlightRef.current = false;
          setIsLoading(false);
        }
      }
    },
    [
      startHour,
      setIsLoading,
      setErrorMsg,
      setLivePayload,
      isReplayingRef,
      isReplayFrozenRef,
      setActiveBarIndex,
      setHoverBarIndex,
    ]
  );

  // Browser back/forward ?ticker= URL sync
  useEffect(() => {
    const handlePopState = () => {
      const urlTicker = new URLSearchParams(window.location.search)
        .get("ticker")
        ?.trim()
        .toUpperCase();
      if (urlTicker && urlTicker !== loadedTicker) {
        prevStoreTickerRef.current = urlTicker;
        setTickerInput(urlTicker);
        setLoadedTicker(urlTicker);
        setStoreTicker(urlTicker);
        setLivePayload(null);
        isReplayingRef.current = false;
        setIsReplaying(false);
        isReplayFrozenRef.current = false;
        setIsReplayFrozen(false);
        setSelectedSessionIso("");
        resetViewportTo24H();
      }
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [
    loadedTicker,
    setStoreTicker,
    resetViewportTo24H,
    prevStoreTickerRef,
    setTickerInput,
    setLoadedTicker,
    setLivePayload,
    isReplayingRef,
    setIsReplaying,
    isReplayFrozenRef,
    setIsReplayFrozen,
    setSelectedSessionIso,
  ]);

  // Initial load and sync when global store ticker changes externally
  useEffect(() => {
    if (storeTicker !== prevStoreTickerRef.current) {
      prevStoreTickerRef.current = storeTicker;
      if (storeTicker && storeTicker !== loadedTicker) {
        setTickerInput(storeTicker);
        setLoadedTicker(storeTicker);
        setLivePayload(null);
        setSelectedSessionIso("");
        isReplayingRef.current = false;
        setIsReplaying(false);
        isReplayFrozenRef.current = false;
        setIsReplayFrozen(false);
        resetViewportTo24H();
        syncTickerUrlParam(storeTicker);
      }
    }
  }, [
    storeTicker,
    loadedTicker,
    syncTickerUrlParam,
    resetViewportTo24H,
    prevStoreTickerRef,
    setTickerInput,
    setLoadedTicker,
    setLivePayload,
    setSelectedSessionIso,
    isReplayingRef,
    setIsReplaying,
    isReplayFrozenRef,
    setIsReplayFrozen,
  ]);

  useEffect(() => {
    if (!urlSyncDoneRef.current && typeof window !== "undefined") {
      urlSyncDoneRef.current = true;
      const urlTicker = new URLSearchParams(window.location.search)
        .get("ticker")
        ?.trim()
        .toUpperCase();
      if (urlTicker && urlTicker !== loadedTicker) {
        prevStoreTickerRef.current = urlTicker;
        setTickerInput(urlTicker);
        setLoadedTicker(urlTicker);
        setStoreTicker(urlTicker);
        setLivePayload(null);
        isReplayingRef.current = false;
        setIsReplaying(false);
        isReplayFrozenRef.current = false;
        setIsReplayFrozen(false);
        setSelectedSessionIso("");
        return;
      }
      syncTickerUrlParam(loadedTicker);
    }
    void fetchLiveGaia(
      loadedTicker,
      isHistoricalSession ? selectedSessionIso : "",
      startHour,
      false
    );
  }, [
    loadedTicker,
    isHistoricalSession,
    selectedSessionIso,
    startHour,
    fetchLiveGaia,
    setStoreTicker,
    syncTickerUrlParam,
    prevStoreTickerRef,
    setTickerInput,
    setLoadedTicker,
    setLivePayload,
    isReplayingRef,
    setIsReplaying,
    isReplayFrozenRef,
    setIsReplayFrozen,
    setSelectedSessionIso,
  ]);

  useEffect(() => {
    if (!isReplaying && !isReplayFrozen && !isHistoricalSession) {
      const pollMs = effectiveRthOpen === false ? 45_000 : 8_000;
      const runSilentPoll = () => {
        if (
          !isReplayingRef.current &&
          !isReplayFrozenRef.current &&
          (typeof document === "undefined" ||
            document.visibilityState === "visible")
        ) {
          void fetchLiveGaia(loadedTicker, "", startHour, true);
        }
      };
      const liveInterval = setInterval(runSilentPoll, pollMs);
      const onVisibilityOrFocus = () => {
        if (
          typeof document === "undefined" ||
          document.visibilityState === "visible"
        ) {
          runSilentPoll();
        }
      };
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibilityOrFocus);
      }
      if (typeof window !== "undefined") {
        window.addEventListener("focus", onVisibilityOrFocus);
      }
      return () => {
        clearInterval(liveInterval);
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", onVisibilityOrFocus);
        }
        if (typeof window !== "undefined") {
          window.removeEventListener("focus", onVisibilityOrFocus);
        }
      };
    }
  }, [
    loadedTicker,
    isHistoricalSession,
    startHour,
    isReplaying,
    isReplayFrozen,
    effectiveRthOpen,
    fetchLiveGaia,
    isReplayingRef,
    isReplayFrozenRef,
  ]);

  // Instant 800ms tick reactivity for GaiaView livePayload spot, right-axis pill & forming 5m candle strictly during active RTH
  useEffect(() => {
    if (
      effectiveRthOpen !== true ||
      !liveTickPrice ||
      liveTickPrice <= 0 ||
      isReplaying ||
      isReplayFrozen ||
      isHistoricalSession
    ) {
      return;
    }
    if (storeTicker.toUpperCase() !== loadedTicker.toUpperCase()) return;
    let nextNewBarIdx: number | null = null;
    setLivePayload((prev) => {
      if (
        !prev ||
        prev.ticker.toUpperCase() !== loadedTicker.toUpperCase() ||
        isReplayingRef.current ||
        isReplayFrozenRef.current
      ) {
        return prev;
      }
      const candles = prev.candles;
      if (!candles || candles.length === 0) return prev;
      const lastCandle = candles[candles.length - 1];
      const relDiff =
        Math.abs(liveTickPrice - lastCandle.close) /
        Math.max(1, lastCandle.close);
      if (relDiff > 0.05) return prev;

      const nowSec = Math.floor(Date.now() / 1000);
      const curBucketSec = Math.floor(nowSec / 300) * 300;
      const lastTsSec =
        lastCandle.timestamp > 0 ? toEpochSec(lastCandle.timestamp) : 0;
      const lastBucketSec =
        lastTsSec > 0 ? Math.floor(lastTsSec / 300) * 300 : 0;
      const etMins = etMinutesOfDay(nowSec);
      const bounds = getSessionBoundsEt(getTodayEt());

      if (
        lastBucketSec > 0 &&
        curBucketSec > lastBucketSec &&
        curBucketSec - lastBucketSec <= 900 &&
        etMins >= bounds.rthOpenMins &&
        etMins < bounds.rthCloseMins
      ) {
        const liveP = Number(liveTickPrice.toFixed(2));
        const rolledBar: GaiaIntradayCandle = {
          ...lastCandle,
          index: candles.length,
          timestamp: curBucketSec,
          timeLabel: formatClientEtTimeLabel(curBucketSec),
          open: liveP,
          high: liveP,
          low: liveP,
          close: liveP,
        };
        const updatedCandles = [...candles, rolledBar];
        nextNewBarIdx = updatedCandles.length - 1;
        return {
          ...prev,
          spotPrice: liveP,
          candles: updatedCandles,
        };
      }

      if (
        Math.abs(liveTickPrice - lastCandle.close) < 1e-6 &&
        lastCandle.high >= liveTickPrice &&
        lastCandle.low <= liveTickPrice &&
        Math.abs((prev.spotPrice ?? 0) - liveTickPrice) < 1e-6
      ) {
        return prev;
      }

      const updatedCandles = [...candles];
      const last = { ...updatedCandles[updatedCandles.length - 1] };
      last.close = liveTickPrice;
      last.high = Math.max(last.high, liveTickPrice);
      last.low = Math.min(last.low, liveTickPrice);
      updatedCandles[updatedCandles.length - 1] = last;

      return {
        ...prev,
        spotPrice: liveTickPrice,
        candles: updatedCandles,
      };
    });
    if (
      nextNewBarIdx !== null &&
      !isReplayingRef.current &&
      !isReplayFrozenRef.current
    ) {
      setActiveBarIndex(nextNewBarIdx);
    }
  }, [
    liveTickPrice,
    liveTickCount,
    effectiveRthOpen,
    isReplaying,
    isReplayFrozen,
    isHistoricalSession,
    storeTicker,
    loadedTicker,
    setLivePayload,
    isReplayingRef,
    isReplayFrozenRef,
    setActiveBarIndex,
  ]);

  // Historical Session Trade Signals Hook (live session uses GlobalMarketDataSync store state)
  useEffect(() => {
    if (!isHistoricalSession) {
      setServerTrades({
        activePositions: {},
        closedPositions: [],
        alerts: [],
        loaded: false,
      });
      setHistoricalSupervisorPolicy(null);
      return;
    }
    if (isReplaying || isReplayFrozen) return;
    let isMounted = true;
    const controller = new AbortController();
    async function fetchSignals() {
      try {
        const dateParam = chartSessionDate
          ? `&date=${encodeURIComponent(chartSessionDate)}`
          : "";
        const res = await fetch(
          `/api/signals?ticker=${encodeURIComponent(loadedTicker)}${dateParam}`,
          {
            cache: "no-store",
            signal: controller.signal,
          }
        );
        if (!res.ok) return;
        const data = await res.json();
        if (isMounted && !controller.signal.aborted && data) {
          setServerTrades({
            activePositions: data.activePositions || {},
            closedPositions: data.closedPositions || [],
            alerts: data.alerts || [],
            loaded: true,
          });
          setHistoricalSupervisorPolicy(data.supervisorPolicy ?? null);
        }
      } catch {
        // Silent fallback
      }
    }
    void fetchSignals();
    return () => {
      isMounted = false;
      controller.abort();
    };
  }, [
    loadedTicker,
    chartSessionDate,
    isHistoricalSession,
    isReplaying,
    isReplayFrozen,
    setServerTrades,
    setHistoricalSupervisorPolicy,
  ]);

  return { fetchLiveGaia };
}
