import type { StateCreator } from "zustand";
import type { OptionsAnalyticsPayload } from "@/lib/optionsExposure";
import type { PlaybookPayload, PlaybookPick } from "@/lib/types/playbook";
import { evaluateExecutionStatus } from "@/lib/playbookEngine";
import { computeFilteredSummaryMetrics } from "@/lib/filteredSummaryMetrics";
import {
  type GammaLevels,
  type KingNodeMetrics,
  calculateKingStrength,
  getFridayEtShort,
  getStaticTickerPreset,
  getTodayEtShort,
} from "@/lib/tickerPresets";
import { abortInFlightServerTrades } from "@/store/slices/executionSlice";
import {
  EMPTY_GAMMA_LEVELS,
  EMPTY_KING_NODE,
  EMPTY_NET_METRICS,
  type AlertItem,
  type DashboardState,
  type IntradayPoint,
  type MarketDataSlice,
} from "@/store/slices/types";

let optionsAbortCtrl: AbortController | null = null;
let optionsReqSeq = 0;
let flowVwapAbortCtrl: AbortController | null = null;
let flowVwapReqSeq = 0;
let localAlertSeq = 0;

export const createMarketDataSlice: StateCreator<
  DashboardState,
  [],
  [],
  MarketDataSlice
> = (set, get) => ({
  activeTicker: "SPY",
  loadedTicker: "SPY",
  dataSource: "CBOE_MARKET_DATA",
  connectionStatus: "SYNCING",
  isStaleSnapshot: false,
  cboeSpotLagDollars: null,
  optionsCacheAgeSec: null,
  isLoadingChain: true,
  liveTickPrice: null,
  liveTickTimestamp: 0,
  liveTickDirection: "flat",
  liveTickCount: 0,
  liveTickMarketOpen: null,
  lastUpdated: "--:-- ET",
  bookTimestamp: null,
  spotPrice: 0,
  previousClose: 0,
  impliedVolatility: 0,
  strikeStep: 1,
  extendedQuote: null,
  expectedMoves: null,
  netMetrics: { ...EMPTY_NET_METRICS },
  allExpNetMetrics: { ...EMPTY_NET_METRICS },
  gammaLevels: { ...EMPTY_GAMMA_LEVELS },
  allExpGammaLevels: { ...EMPTY_GAMMA_LEVELS },
  gammaLevelsByFilter: null,
  kingNode: { ...EMPTY_KING_NODE },
  allExpKingNode: { ...EMPTY_KING_NODE },
  kingByFilter: null,
  chainExpirations: [],
  chainStrikes: [],
  gridFilters: {
    metric: "GEX",
    expiration: "ALL",
  },
  alerts: [],
  intradayData: [],
  flowGammaVwapData: null,

  playbookPayload: null,

  setPlaybookPayload: (payload) => {
    const currentSpot = get().spotPrice;
    const currentTicker = get().activeTicker.toUpperCase();
    const updatePick = (p: PlaybookPick) => {
      const spot =
        p.ticker.toUpperCase() === currentTicker
          ? currentSpot
          : p.currentSpot ?? p.priorClose;
      return {
        ...p,
        currentSpot: spot,
        status: evaluateExecutionStatus(p, spot),
      };
    };
    set({
      playbookPayload: {
        ...payload,
        picks: payload.picks.map(updatePick),
        topCalls: payload.topCalls?.map(updatePick),
        topPuts: payload.topPuts?.map(updatePick),
      },
    });
  },

  updatePlaybookWithSpot: (ticker, newSpot) => {
    set((state) => {
      if (!state.playbookPayload) return {};
      const target = ticker.toUpperCase();
      const updatePick = (p: PlaybookPick) => {
        if (p.ticker.toUpperCase() === target) {
          return {
            ...p,
            currentSpot: newSpot,
            status: evaluateExecutionStatus(p, newSpot),
          };
        }
        return p;
      };
      return {
        playbookPayload: {
          ...state.playbookPayload,
          picks: state.playbookPayload.picks.map(updatePick),
          topCalls: state.playbookPayload.topCalls?.map(updatePick),
          topPuts: state.playbookPayload.topPuts?.map(updatePick),
        },
      };
    });
  },

  fetchPlaybook: async () => {
    try {
      const res = await fetch("/api/scanner/playbook", { cache: "no-store" });
      if (res.ok) {
        const data: PlaybookPayload = await res.json();
        get().setPlaybookPayload(data);
      }
    } catch {
      // fallback handled gracefully
    }
  },

  setTicker: (rawTicker) => {
    const preset = getStaticTickerPreset(rawTicker);
    if (preset.ticker === get().activeTicker) {
      return;
    }
    optionsAbortCtrl?.abort();
    flowVwapAbortCtrl?.abort();
    abortInFlightServerTrades();
    set((state) => {
      const isStandardFilter =
        state.gridFilters.expiration === "ALL" ||
        state.gridFilters.expiration === "0DTE" ||
        state.gridFilters.expiration === "THIS_WEEK" ||
        state.gridFilters.expiration === "OPEX";
      const safeExpFilter = isStandardFilter
        ? state.gridFilters.expiration
        : "ALL";

      return {
        activeTicker: preset.ticker,
        loadedTicker: preset.ticker,
        isLoadingChain: true,
        connectionStatus: "SYNCING",
        isStaleSnapshot: false,
        lastUpdated: "--:-- ET",
        bookTimestamp: null,
        spotPrice: 0,
        liveTickPrice: null,
        liveTickTimestamp: 0,
        liveTickDirection: "flat",
        previousClose: 0,
        impliedVolatility: 0,
        strikeStep: preset.strikeStep,
        extendedQuote: null,
        expectedMoves: null,
        netMetrics: { ...EMPTY_NET_METRICS },
        allExpNetMetrics: { ...EMPTY_NET_METRICS },
        gammaLevels: { ...EMPTY_GAMMA_LEVELS },
        allExpGammaLevels: { ...EMPTY_GAMMA_LEVELS },
        gammaLevelsByFilter: null,
        kingNode: { ...EMPTY_KING_NODE },
        allExpKingNode: { ...EMPTY_KING_NODE },
        kingByFilter: null,
        chainExpirations: [],
        chainStrikes: [],
        gridFilters: {
          ...state.gridFilters,
          expiration: safeExpFilter,
        },
        alerts: [],
        serverActivePositions: {},
        serverClosedTrades: [],
        serverTradeAlerts: [],
        serverTradesLoaded: false,
        supervisorPolicy: null,
        intradayData: [],
        flowGammaVwapData: null,
      };
    });
  },

  setLiveTick: (ticker, price, timestamp = Date.now(), marketOpen) =>
    set((state) => {
      if (ticker.toUpperCase() !== state.activeTicker.toUpperCase()) return state;
      if (!Number.isFinite(price) || price <= 0) return state;
      const nextMktOpen = typeof marketOpen === "boolean" ? marketOpen : state.liveTickMarketOpen;
      if (
        state.liveTickPrice !== null &&
        Math.abs(price - state.liveTickPrice) < 1e-6 &&
        state.liveTickMarketOpen === nextMktOpen
      ) {
        return { liveTickTimestamp: timestamp };
      }
      const prev = state.liveTickPrice ?? state.spotPrice;
      const direction: "up" | "down" | "flat" =
        price > prev + 0.001 ? "up" : price < prev - 0.001 ? "down" : state.liveTickDirection;
      // Preserve official RTH closing spotPrice when market is closed (off-hours / weekend)
      const nextSpot =
        nextMktOpen === false && state.spotPrice > 0 ? state.spotPrice : price;
      return {
        spotPrice: nextSpot,
        liveTickPrice: price,
        liveTickTimestamp: timestamp,
        liveTickDirection: direction,
        liveTickCount: state.liveTickCount + 1,
        liveTickMarketOpen: nextMktOpen,
      };
    }),

  updateSpot: (newSpot) => {
    if (!Number.isFinite(newSpot) || newSpot <= 0) return;
    const roundedSpot = Number(newSpot.toFixed(2));

    set((state) => {
      let nextPlaybook = state.playbookPayload;
      if (nextPlaybook && nextPlaybook.picks.length > 0) {
        const updatePick = (p: PlaybookPick) => {
          if (p.ticker.toUpperCase() === state.activeTicker.toUpperCase()) {
            return {
              ...p,
              currentSpot: roundedSpot,
              status: evaluateExecutionStatus(p, roundedSpot),
            };
          }
          return p;
        };
        nextPlaybook = {
          ...nextPlaybook,
          picks: nextPlaybook.picks.map(updatePick),
          topCalls: nextPlaybook.topCalls?.map(updatePick),
          topPuts: nextPlaybook.topPuts?.map(updatePick),
        };
      }

      return {
        spotPrice: roundedSpot,
        playbookPayload: nextPlaybook,
      };
    });
  },

  updateGammaWalls: (walls) => {
    set((state) => {
      const updatedWalls: GammaLevels = {
        ...state.gammaLevels,
        ...walls,
      };

      const updatedIntraday =
        state.intradayData.length > 0
          ? [
              ...state.intradayData.slice(0, -1),
              {
                ...state.intradayData[state.intradayData.length - 1],
                callWall: updatedWalls.callWall,
                putWall: updatedWalls.putWall,
                zeroGamma: updatedWalls.zeroGamma,
              },
            ]
          : state.intradayData;

      return {
        gammaLevels: updatedWalls,
        allExpGammaLevels: {
          ...state.allExpGammaLevels,
          ...walls,
        },
        intradayData: updatedIntraday,
      };
    });
  },

  updateKingNode: (partial) => {
    set((state) => {
      const merged = { ...state.kingNode, ...partial };
      const kingStrength = calculateKingStrength(
        merged.kingValue,
        merged.secondLargestValue,
        merged.totalBoardGamma
      );
      const isContested =
        merged.kingValue > 0 &&
        (merged.kingValue - merged.secondLargestValue) / merged.kingValue <=
          0.1;
      return {
        kingNode: {
          ...merged,
          kingStrength,
          isContested,
        },
      };
    });
  },

  addAlert: ({ message, type, timestamp }) => {
    const nowLabel =
      timestamp ??
      new Date().toLocaleTimeString("en-US", {
        hour12: true,
        hour: "numeric",
        minute: "2-digit",
      });

    set((state) => ({
      alerts: [
        ...state.alerts.slice(-49),
        {
          id: `alert-${Date.now()}-${++localAlertSeq}`,
          timestamp: nowLabel,
          message,
          type,
        },
      ],
    }));
  },

  setFilters: (filters) => {
    set((state) => {
      const nextFilters = {
        ...state.gridFilters,
        ...filters,
      };

      if (filters.expiration === undefined && filters.metric === undefined) {
        return { gridFilters: nextFilters };
      }

      if (state.chainStrikes.length === 0) {
        return { gridFilters: nextFilters };
      }

      const preset = getStaticTickerPreset(state.activeTicker);
      const filtered = computeFilteredSummaryMetrics({
        expirationFilter: nextFilters.expiration,
        preset,
        expirations: state.chainExpirations,
        strikes: state.chainStrikes,
        allExpNetMetrics: state.allExpNetMetrics,
        allExpKingNode: state.allExpKingNode,
        allExpGammaLevels: state.allExpGammaLevels,
        gammaLevelsByFilter: state.gammaLevelsByFilter,
        spotPrice: state.spotPrice,
      });

      return {
        gridFilters: nextFilters,
        netMetrics: filtered.netMetrics,
        kingNode: filtered.kingNode,
        gammaLevels: filtered.gammaLevels,
      };
    });
  },

  hydrateFromMarketData: (payload) => {
    set((state) => {
      if (payload.ticker.toUpperCase() !== state.activeTicker.toUpperCase()) {
        return state;
      }

      const preset = getStaticTickerPreset(payload.ticker);
      const baseAllExpKingNode: KingNodeMetrics = {
        ...payload.kingNode,
        zeroDteKing:
          payload.kingNode.zeroDteKing ??
          payload.kingByFilter?.["0DTE"]?.strike ??
          preset.kingPreset.zeroDteKing,
        zeroDteDate:
          payload.kingNode.zeroDteDate ??
          payload.kingByFilter?.["0DTE"]?.label?.match(/\(([^)]+)\)/)?.[1] ??
          getTodayEtShort(),
        hasZeroDte:
          payload.kingNode.hasZeroDte ??
          payload.expirations.some((c) => c.tag === "0DTE"),
        weeklyKing:
          payload.kingNode.weeklyKing ??
          payload.kingByFilter?.THIS_WEEK?.strike ??
          preset.kingPreset.weeklyKing,
        weeklyDate:
          payload.kingNode.weeklyDate ??
          payload.kingByFilter?.THIS_WEEK?.label?.match(/\(([^)]+)\)/)?.[1] ??
          getFridayEtShort(),
      };

      const filtered = computeFilteredSummaryMetrics({
        expirationFilter: state.gridFilters.expiration,
        preset,
        expirations: payload.expirations,
        strikes: payload.strikes,
        allExpNetMetrics: payload.netMetrics,
        allExpKingNode: baseAllExpKingNode,
        allExpGammaLevels: payload.gammaLevels,
        gammaLevelsByFilter: payload.gammaLevelsByFilter ?? null,
        spotPrice: payload.spotPrice,
      });

      const isInitialChainHydration = state.chainStrikes.length === 0;
      const nextAlerts = [...state.alerts];

      const formattedTime = new Date().toLocaleTimeString("en-US", {
        hour12: true,
        hour: "numeric",
        minute: "2-digit",
      });

      const fmtStrike = (s: number) =>
        s % 1 !== 0 ? Number(s.toFixed(2)).toString() : s.toFixed(0);

      if (!isInitialChainHydration) {
        if (
          filtered.kingNode.allExpKing !== state.allExpKingNode.allExpKing &&
          state.allExpKingNode.allExpKing > 0 &&
          filtered.kingNode.allExpKing > 0
        ) {
          nextAlerts.push({
            id: `${payload.ticker}-king-${Date.now() - 1}`,
            timestamp: formattedTime,
            type: "king",
            message: `${payload.ticker} King moved ${fmtStrike(state.allExpKingNode.allExpKing)} → ${fmtStrike(filtered.kingNode.allExpKing)}`,
          });
        }
        if (
          filtered.gammaLevels.callWall !== state.gammaLevels.callWall &&
          state.gammaLevels.callWall > 0 &&
          filtered.gammaLevels.callWall > 0
        ) {
          nextAlerts.push({
            id: `${payload.ticker}-cwall-${Date.now()}`,
            timestamp: formattedTime,
            type: "call",
            message: `${payload.ticker} Call wall moved ${fmtStrike(state.gammaLevels.callWall)} → ${fmtStrike(filtered.gammaLevels.callWall)}`,
          });
        }
        if (
          filtered.gammaLevels.putWall !== state.gammaLevels.putWall &&
          state.gammaLevels.putWall > 0 &&
          filtered.gammaLevels.putWall > 0
        ) {
          nextAlerts.push({
            id: `${payload.ticker}-pwall-${Date.now() + 1}`,
            timestamp: formattedTime,
            type: "put",
            message: `${payload.ticker} Put wall moved ${fmtStrike(state.gammaLevels.putWall)} → ${fmtStrike(filtered.gammaLevels.putWall)}`,
          });
        }
        if (
          state.spotPrice > 0 &&
          state.gammaLevels.zeroGamma > 0 &&
          filtered.gammaLevels.zeroGamma > 0 &&
          ((state.spotPrice < state.gammaLevels.zeroGamma &&
            payload.spotPrice >= filtered.gammaLevels.zeroGamma) ||
            (state.spotPrice >= state.gammaLevels.zeroGamma &&
              payload.spotPrice < filtered.gammaLevels.zeroGamma))
        ) {
          const dir =
            payload.spotPrice >= filtered.gammaLevels.zeroGamma
              ? "above"
              : "below";
          nextAlerts.push({
            id: `${payload.ticker}-zg-${Date.now() + 2}`,
            timestamp: formattedTime,
            type: "zero",
            message: `${payload.ticker} crossed ${dir} zero γ ($${filtered.gammaLevels.zeroGamma.toFixed(2)}) — spot $${payload.spotPrice.toFixed(2)}`,
          });
        }
      }

      const nextIntraday: IntradayPoint[] =
        payload.intradayData && payload.intradayData.length >= 2
          ? payload.intradayData.map((d) => ({
              time: d.time,
              spot: d.spot,
              callWall: d.callWall ?? (d as any).cw ?? payload.gammaLevels.callWall,
              putWall: d.putWall ?? (d as any).pw ?? payload.gammaLevels.putWall,
              zeroGamma: d.zeroGamma ?? (d as any).zg ?? payload.gammaLevels.zeroGamma,
            }))
          : isInitialChainHydration ||
            Math.abs(payload.spotPrice - state.spotPrice) > payload.strikeStep * 10
            ? [
                {
                  time: payload.lastUpdated,
                  spot: payload.spotPrice,
                  callWall: payload.gammaLevels.callWall,
                  putWall: payload.gammaLevels.putWall,
                  zeroGamma: payload.gammaLevels.zeroGamma,
                },
              ]
            : [
                ...state.intradayData.slice(-168),
                {
                  time: payload.lastUpdated,
                  spot: payload.spotPrice,
                  callWall: payload.gammaLevels.callWall,
                  putWall: payload.gammaLevels.putWall,
                  zeroGamma: payload.gammaLevels.zeroGamma,
                },
              ];

      let resolvedAlerts: AlertItem[] = nextAlerts.slice(-50);
      if (Array.isArray(payload.alerts) && payload.alerts.length > 0) {
        const mappedServerAlerts: AlertItem[] = payload.alerts.map((a, i) => ({
          id: a.id || `${payload.ticker}-alert-${i}`,
          timestamp: a.timestamp || (a as any).time || formattedTime,
          message: a.message || (a as any).msg || "",
          type: a.type || "zero",
        }));
        const seenMessages = new Set(mappedServerAlerts.map((a) => a.message));
        const clientNew = nextAlerts.filter((a) => !seenMessages.has(a.message));
        resolvedAlerts = [...mappedServerAlerts, ...clientNew].slice(-50);
      }

      let nextPlaybook = state.playbookPayload;
      if (nextPlaybook && nextPlaybook.picks.length > 0) {
        const target = payload.ticker.toUpperCase();
        const updatePick = (p: PlaybookPick) => {
          if (p.ticker.toUpperCase() === target) {
            return {
              ...p,
              currentSpot: payload.spotPrice,
              gexKing: filtered.kingNode.allExpKing,
              status: evaluateExecutionStatus(p, payload.spotPrice),
            };
          }
          return p;
        };
        nextPlaybook = {
          ...nextPlaybook,
          picks: nextPlaybook.picks.map(updatePick),
          topCalls: nextPlaybook.topCalls?.map(updatePick),
          topPuts: nextPlaybook.topPuts?.map(updatePick),
        };
      }

      const resolvedAllExpKingNode: KingNodeMetrics = {
        ...baseAllExpKingNode,
        allExpKing: filtered.kingNode.allExpKing,
        zeroDteKing: filtered.kingNode.zeroDteKing,
        zeroDteDate: filtered.kingNode.zeroDteDate,
        hasZeroDte: filtered.kingNode.hasZeroDte,
        weeklyKing: filtered.kingNode.weeklyKing,
        weeklyDate: filtered.kingNode.weeklyDate,
      };

      const hasFreshTick =
        state.liveTickMarketOpen === true &&
        state.liveTickPrice !== null &&
        state.liveTickPrice > 0 &&
        Date.now() - state.liveTickTimestamp < 3000 &&
        state.loadedTicker.toUpperCase() === payload.ticker.toUpperCase();

      return {
        dataSource: payload.dataSource,
        isLoadingChain: false,
        lastUpdated: payload.lastUpdated,
        bookTimestamp: payload.bookTimestamp ?? null,
        cboeSpotLagDollars:
          typeof payload.spotLagDollars === "number" ? payload.spotLagDollars : null,
        optionsCacheAgeSec:
          typeof payload.cacheAgeSec === "number" ? payload.cacheAgeSec : 0,
        spotPrice: hasFreshTick ? state.liveTickPrice! : payload.spotPrice,
        previousClose: payload.previousClose,
        impliedVolatility: payload.impliedVolatility,
        strikeStep: payload.strikeStep,
        extendedQuote: payload.extendedQuote ?? null,
        expectedMoves: payload.expectedMoves ?? null,
        netMetrics: filtered.netMetrics,
        allExpNetMetrics: payload.netMetrics,
        gammaLevels: filtered.gammaLevels,
        allExpGammaLevels: payload.gammaLevels,
        gammaLevelsByFilter: payload.gammaLevelsByFilter ?? null,
        kingNode: filtered.kingNode,
        allExpKingNode: resolvedAllExpKingNode,
        kingByFilter: payload.kingByFilter,
        chainExpirations: payload.expirations,
        chainStrikes: payload.strikes,
        alerts: resolvedAlerts,
        intradayData: nextIntraday,
        playbookPayload: nextPlaybook,
      };
    });
  },

  setFlowGammaVwapData: (data) => set({ flowGammaVwapData: data }),

  fetchFlowGammaVwap: async (ticker) => {
    const targetTicker = (ticker ?? get().activeTicker).trim().toUpperCase();
    flowVwapAbortCtrl?.abort();
    const ctrl = new AbortController();
    flowVwapAbortCtrl = ctrl;
    const reqId = ++flowVwapReqSeq;
    try {
      const res = await fetch(
        `/api/flow-vwap?ticker=${encodeURIComponent(targetTicker)}&latest=1`,
        { cache: "no-store", signal: ctrl.signal }
      );
      if (
        !res.ok ||
        ctrl.signal.aborted ||
        reqId !== flowVwapReqSeq ||
        get().activeTicker.toUpperCase() !== targetTicker
      ) {
        return;
      }
      const points = await res.json();
      if (
        ctrl.signal.aborted ||
        reqId !== flowVwapReqSeq ||
        get().activeTicker.toUpperCase() !== targetTicker
      ) {
        return;
      }
      if (Array.isArray(points) && points.length > 0) {
        const latest = points[points.length - 1];
        const flowVwap = Number(latest?.flowVwap);
        const u1 = Number(latest?.upper1s ?? latest?.upper1Sigma);
        const l1 = Number(latest?.lower1s ?? latest?.lower1Sigma);
        const u2 = Number(latest?.upper2s ?? latest?.upper2Sigma);
        const l2 = Number(latest?.lower2s ?? latest?.lower2Sigma);
        const rawSigma = Number(latest?.sigma ?? u1 - flowVwap);
        if (Number.isFinite(flowVwap) && Number.isFinite(rawSigma)) {
          const safeSigma = Math.max(0, rawSigma);
          set({
            flowGammaVwapData: {
              flowVwap: Number(flowVwap.toFixed(2)),
              upper1s: Number(
                (Number.isFinite(u1) ? u1 : flowVwap + safeSigma).toFixed(2)
              ),
              lower1s: Number(
                (Number.isFinite(l1) ? l1 : flowVwap - safeSigma).toFixed(2)
              ),
              upper2s: Number(
                (Number.isFinite(u2) ? u2 : flowVwap + 2 * safeSigma).toFixed(2)
              ),
              lower2s: Number(
                (Number.isFinite(l2) ? l2 : flowVwap - 2 * safeSigma).toFixed(2)
              ),
              sigma: Number(safeSigma.toFixed(3)),
              pecletNumber:
                typeof latest?.pecletNumber === "number" && Number.isFinite(latest.pecletNumber)
                  ? Number(latest.pecletNumber.toFixed(3))
                  : undefined,
              ceilingShareChi:
                typeof latest?.ceilingShareChi === "number" && Number.isFinite(latest.ceilingShareChi)
                  ? Number(latest.ceilingShareChi.toFixed(4))
                  : undefined,
            },
          });
        }
      }
    } catch {
      // Non-fatal background fetch
    }
  },

  fetchOptionsChain: async (ticker, force = false, showToastOnError = false) => {
    const targetTicker = (ticker ?? get().activeTicker).trim().toUpperCase();
    if (targetTicker !== get().activeTicker.toUpperCase()) return;
    optionsAbortCtrl?.abort();
    const ctrl = new AbortController();
    optionsAbortCtrl = ctrl;
    const reqId = ++optionsReqSeq;

    // Seamlessly update Flow VWAP during the 5-second polling cycle
    get().fetchFlowGammaVwap(targetTicker).catch(() => {});
    // Only flip blocking loading state on cold/empty chain or manual refresh (prevents 5s LIVE->CONNECTING flicker)
    if (force || get().chainStrikes.length === 0 || get().loadedTicker.toUpperCase() !== targetTicker) {
      set({ isLoadingChain: true });
    }
    try {
      const res = await fetch(
        `/api/options?ticker=${encodeURIComponent(targetTicker)}${force ? "&force=true" : ""}`,
        { cache: "no-store", signal: ctrl.signal }
      );
      if (
        ctrl.signal.aborted ||
        reqId !== optionsReqSeq ||
        get().activeTicker.toUpperCase() !== targetTicker
      ) {
        return;
      }
      if (!res.ok) {
        // If we already have live data for this ticker, retain the last verified valid snapshot!
        const state = get();
        if (state.activeTicker === targetTicker && state.chainStrikes.length > 0) {
          set({
            isLoadingChain: false,
            connectionStatus: "SYNCING",
            isStaleSnapshot: true,
            toastMessage: showToastOnError ? `Reconnecting to options feed for ${targetTicker}...` : null,
          });
          return;
        }

        // Live-only guarantee: never fall back to simulated mock data
        set({
          isLoadingChain: false,
          connectionStatus: "SYNCING",
          isStaleSnapshot: false,
          toastMessage: showToastOnError
            ? `Syncing live market data for ${targetTicker}...`
            : null,
        });
        return;
      }
      const payload: OptionsAnalyticsPayload = await res.json();
      if (
        ctrl.signal.aborted ||
        reqId !== optionsReqSeq ||
        get().activeTicker.toUpperCase() !== targetTicker
      ) {
        return;
      }
      get().hydrateFromMarketData(payload);

      const status: "LIVE" | "SYNCING" | "RECONNECTING" =
        payload.connectionStatus === "SYNCING" || payload.isStale ? "SYNCING" : "LIVE";

      set({
        isLoadingChain: false,
        connectionStatus: status,
        isStaleSnapshot: !!payload.isStale,
        toastMessage: null,
      });
    } catch {
      if (
        ctrl.signal.aborted ||
        reqId !== optionsReqSeq ||
        get().activeTicker.toUpperCase() !== targetTicker
      ) {
        return;
      }
      // Network fetch failure: if valid data exists, serve last verified valid snapshot with SYNCING indicator
      const state = get();
      if (state.activeTicker === targetTicker && state.chainStrikes.length > 0) {
        set({
          isLoadingChain: false,
          connectionStatus: "SYNCING",
          isStaleSnapshot: true,
          toastMessage: showToastOnError
            ? `Reconnecting to options feed for ${targetTicker}...`
            : null,
        });
      } else {
        set({
          isLoadingChain: false,
          connectionStatus: "SYNCING",
          isStaleSnapshot: false,
          toastMessage: showToastOnError
            ? `Syncing live market data for ${targetTicker}...`
            : null,
        });
      }
    }
  },
});
