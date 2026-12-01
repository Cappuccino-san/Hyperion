/**
 * Lossless Append-Only Live Dealer-Flow Tape Recorder (`SPY`, `QQQ`, `IWM`)
 *
 * Captures 1 compact JSONL snapshot per ticker per >= 60s during RTH (09:30-16:00 ET,
 * respecting NYSE early-close bounds) into:
 *   `${HYPERION_CACHE_DIR || ".cache"}/dealer-flow-tape/${sessionDateEt}-${ticker}.jsonl`
 *
 * Designed for strict failure isolation:
 * - Zero writes off-hours or on non-trading days.
 * - Non-blocking background sweep hook for `lib/liveBotDaemon.ts` (zero execution latency impact).
 * - Preserves full All-Exp + 0DTE + Weekly dealer surfaces (`GEX`, `VEX`, `DEX`, `Charm`),
 *   `dealerFlowMetrics.ts` outputs, causal snapshot-to-snapshot `±2%` near-spot deltas,
 *   25Δ skew, real executable NBBO quotes (`0DTE` + `1-2 DTE` Near-ATM & `<= $1.00` tiers),
 *   and a clean `OpraPrintSummary | null` seam (zero synthetic sweeps).
 */

import fs from "fs";
import path from "path";
import {
  computeOptionsAnalytics,
  globalContractsCache,
  resolveOptionsQuoteProvider,
  type NormalizedOptionContract,
  type OptionsAnalyticsPayload,
} from "@/lib/optionsExposure";
import {
  computeDealerFlowSummary,
  type DealerFlowSummary,
} from "@/lib/dealerFlowMetrics";
import {
  etMinutesOfDay,
  getSessionBoundsEt,
  getTodayEt,
  toEpochSec,
} from "@/lib/gaiaSessionGuards";
import {
  countTradingSessionsBetween,
  fetchLiveCboeOptions,
  getCachedSpotPrice,
} from "@/lib/execution/optionPricing";
import { fetchLiveTickQuote } from "@/lib/liveTick";
import { getTickerPreset } from "@/lib/tickerPresets";
import type { OpraPrintAdapter, OpraPrintSummary } from "@/lib/zeroFlowFilter";

export const DEALER_FLOW_TAPE_TICKERS = ["SPY", "QQQ", "IWM"] as const;
export const DEALER_FLOW_TAPE_SUBDIR = "dealer-flow-tape";
export const DEALER_FLOW_DEDUP_INTERVAL_SEC = 60;

export type TapeDataSource = "CBOE_MARKET_DATA" | "TRADIER_LIVE";

export interface DealerSurfaceSlice {
  netGex: number; // $B
  netVex: number; // $M
  netDex: number; // $M
  netCharm: number; // $M
  callWall: number;
  putWall: number;
  callWallGex: number; // $M
  putWallGex: number; // $M
  zeroGamma: number;
  hasZeroGammaFlip: boolean;
}

export interface DealerFlowNearSpotRaw {
  callVol0Dte: number;
  putVol0Dte: number;
  callGex0Dte: number; // $M
  putGex0Dte: number; // $M
}

export interface DealerFlowDeltas {
  hasPrior: boolean;
  dtSec: number;
  dCallVol0Dte: number;
  dPutVol0Dte: number;
  dNetCallPutVol0Dte: number;
  dCallGex0Dte: number;
  dPutGex0Dte: number;
  dNetGexAll: number;
  dNetVexAll: number;
  dNetCharmAll: number;
  dAtmIv0Dte: number | null;
  dSkew25d: number | null;
}

export interface QuotedContractSnapshot {
  tier: "NEAR_ATM" | "SMALL_ACCOUNT";
  dteBucket: "0DTE" | "1_2DTE";
  occ: string;
  dte: number;
  strike: number;
  type: "C" | "P";
  bid: number;
  ask: number;
  spreadPct: number;
  iv: number;
  delta: number;
  gamma: number;
  theta: number;
  volume: number;
  openInterest: number;
}

export interface DealerFlowTapeRecord {
  // Metadata & Spot
  ts: number;
  etTime: string;
  sessionDateEt: string;
  ticker: string;
  dataSource: TapeDataSource;
  isStale: boolean;
  spotPrice: number;
  quoteLagPct: number;
  atmIv0Dte: number | null;
  atmIv1Dte: number | null;
  emDaily: number | null;
  skew25d: number | null;

  // Full Dealer Surface (All-Exp + 0DTE + Weekly)
  netGex: number; // $B
  netVex: number; // $M
  netDex: number; // $M
  netCharm: number; // $M
  callWall: number;
  putWall: number;
  callWallGex: number;
  putWallGex: number;
  zeroGamma: number;
  hasZeroGammaFlip: boolean;
  allExpKing: number;
  zeroDteKing: number;
  weeklyKing: number;
  zeroDteSurface: DealerSurfaceSlice;
  weeklySurface: DealerSurfaceSlice;

  // dealerFlowMetrics.ts outputs
  centerOfGammaMass: number;
  hedgingFlowPerPtM: number;
  cushionIndex: number;
  pinConvictionScore: number;
  hedgingBehavior: DealerFlowSummary["hedgingBehavior"];

  // Near-spot ±2% 0DTE aggregates & causal snapshot-to-snapshot deltas
  nearSpot0Dte: DealerFlowNearSpotRaw;
  deltas: DealerFlowDeltas;

  // Real Executable Option NBBO Quotes
  quotedContracts: QuotedContractSnapshot[];

  // Clean OPRA Print Seam (null until live print adapter wired; zero synthetic sweeps)
  opraFlow: OpraPrintSummary | null;
}

export interface RecordDealerFlowSnapshotInput {
  ticker: string;
  spotPrice: number;
  contracts: ReadonlyArray<NormalizedOptionContract>;
  nowMs?: number;
  previousClose?: number;
  dataSource?: TapeDataSource;
  referenceSpot?: number;
  fetchedAtMs?: number;
  analytics?: OptionsAnalyticsPayload | null;
  opraAdapter?: OpraPrintAdapter | null;
  cacheDirOverride?: string;
}

export interface RecordDealerFlowResult {
  written: boolean;
  skippedReason?:
    | "OUTSIDE_RTH"
    | "DEDUP_INTERVAL"
    | "INVALID_INPUT"
    | "IO_ERROR";
  filePath?: string;
  record?: DealerFlowTapeRecord;
}

export interface DealerFlowTapeHealthStats {
  sessionsRecorded: number;
  snapshotsToday: number;
  tickersCovered: string[];
  dataSource: TapeDataSource;
  lastRecordedAt: string | null;
}

interface PriorTapeMemo {
  ts: number;
  sessionDateEt: string;
  netGex: number;
  netVex: number;
  netCharm: number;
  atmIv0Dte: number | null;
  skew25d: number | null;
  nearSpot0Dte: DealerFlowNearSpotRaw;
}

const globalForRecorder = globalThis as unknown as {
  __hyperionDealerFlowPriorMap?: Map<string, PriorTapeMemo>;
  __hyperionDealerFlowSweepInFlight?: boolean;
};

function getPriorMap(): Map<string, PriorTapeMemo> {
  if (!globalForRecorder.__hyperionDealerFlowPriorMap) {
    globalForRecorder.__hyperionDealerFlowPriorMap = new Map<string, PriorTapeMemo>();
  }
  return globalForRecorder.__hyperionDealerFlowPriorMap;
}

export function resetDealerFlowRecorderMemoryForTests(): void {
  getPriorMap().clear();
  globalForRecorder.__hyperionDealerFlowSweepInFlight = false;
}

export function resolveDealerFlowTapeDir(cacheDirOverride?: string): string {
  const base =
    cacheDirOverride?.trim() ||
    process.env.HYPERION_CACHE_DIR?.trim() ||
    path.join(process.cwd(), ".cache");
  return path.join(base, DEALER_FLOW_TAPE_SUBDIR);
}

const ET_HMS_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
  hourCycle: "h23",
});

function formatEtHms(nowMs: number): string {
  try {
    return `${ET_HMS_FMT.format(new Date(nowMs))} ET`;
  } catch {
    return new Date(nowMs).toISOString().slice(11, 19) + " UTC";
  }
}

function roundNum(val: number, decimals = 4): number {
  if (!Number.isFinite(val)) return 0;
  const p = Math.pow(10, decimals);
  return Math.round(val * p) / p;
}

function safeFinite(val: number | undefined | null, fallback = 0): number {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function sanitizeContracts(
  contracts: ReadonlyArray<NormalizedOptionContract> | null | undefined
): NormalizedOptionContract[] {
  if (!Array.isArray(contracts)) return [];
  const clean: NormalizedOptionContract[] = [];
  for (const c of contracts) {
    if (!c || typeof c !== "object") continue;
    const strike = Number(c.strike);
    const optType = c.optionType === "C" || c.optionType === "P" ? c.optionType : null;
    const exp = typeof c.expiration === "string" ? c.expiration.trim() : "";
    if (!optType || !Number.isFinite(strike) || strike <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(exp)) {
      continue;
    }
    clean.push({
      symbol: typeof c.symbol === "string" ? c.symbol : `${exp}-${optType}-${strike}`,
      expiration: exp,
      optionType: optType,
      strike,
      openInterest: Number.isFinite(Number(c.openInterest)) ? Math.max(0, Number(c.openInterest)) : 0,
      volume: Number.isFinite(Number(c.volume)) ? Math.max(0, Number(c.volume)) : 0,
      iv: Number.isFinite(Number(c.iv)) && Number(c.iv) > 0 ? Number(c.iv) : 0,
      delta: Number.isFinite(Number(c.delta)) ? Number(c.delta) : 0,
      gamma: Number.isFinite(Number(c.gamma)) ? Math.max(0, Number(c.gamma)) : 0,
      vega: Number.isFinite(Number(c.vega)) ? Number(c.vega) : 0,
      theta: typeof c.theta === "number" && Number.isFinite(c.theta) ? c.theta : undefined,
      percentChange: Number.isFinite(Number(c.percentChange)) ? Number(c.percentChange) : 0,
      bid: typeof c.bid === "number" && Number.isFinite(c.bid) ? c.bid : undefined,
      ask: typeof c.ask === "number" && Number.isFinite(c.ask) ? c.ask : undefined,
      last: typeof c.last === "number" && Number.isFinite(c.last) ? c.last : undefined,
      quoteSource: c.quoteSource,
    });
  }
  return clean;
}

/**
 * Computes closest-ATM IV for a target trading-session DTE (e.g., 0 for 0DTE, 1 for 1DTE).
 */
export function computeAtmIvForDte(
  contracts: ReadonlyArray<NormalizedOptionContract>,
  spotPrice: number,
  sessionDateEt: string,
  targetDteSessions: number
): number | null {
  if (!Number.isFinite(spotPrice) || spotPrice <= 0 || contracts.length === 0) return null;
  const maxDist = Math.max(1.0, spotPrice * 0.015);
  const candidates: Array<{ iv: number; dist: number }> = [];

  for (const c of contracts) {
    if (!(c.iv > 0.01 && c.iv < 3.5)) continue;
    const dte = countTradingSessionsBetween(sessionDateEt, c.expiration);
    if (dte !== targetDteSessions) continue;
    const dist = Math.abs(c.strike - spotPrice);
    if (dist <= maxDist) {
      candidates.push({ iv: c.iv, dist });
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.dist - b.dist);
  // Strictly average the nearest ATM strike pair (Call + Put at minDist) without polluting with OTM wings
  const minDist = candidates[0].dist;
  const atmPair = candidates.filter((c) => c.dist <= minDist + 1e-6);
  const avg = atmPair.reduce((s, x) => s + x.iv, 0) / atmPair.length;
  return roundNum(avg, 5);
}

/**
 * Computes 25-delta IV skew = IV(25Δ Put) - IV(25Δ Call) using near-term (0DTE, falling back to 1-2 DTE)
 * contracts with valid IV and |delta| in [0.15, 0.35].
 */
export function computeSkew25Delta(
  contracts: ReadonlyArray<NormalizedOptionContract>,
  sessionDateEt: string
): number | null {
  const findForDteWindow = (minDte: number, maxDte: number): number | null => {
    let bestPut: { iv: number; err: number } | null = null;
    let bestCall: { iv: number; err: number } | null = null;

    for (const c of contracts) {
      if (!(c.iv > 0.01 && c.iv < 3.5)) continue;
      const dte = countTradingSessionsBetween(sessionDateEt, c.expiration);
      if (dte < minDte || dte > maxDte) continue;
      const absD = Math.abs(c.delta);
      if (absD < 0.15 || absD > 0.35) continue;
      const err = Math.abs(absD - 0.25);

      if (c.optionType === "P") {
        if (!bestPut || err < bestPut.err) bestPut = { iv: c.iv, err };
      } else if (c.optionType === "C") {
        if (!bestCall || err < bestCall.err) bestCall = { iv: c.iv, err };
      }
    }

    if (bestPut && bestCall) {
      return roundNum(bestPut.iv - bestCall.iv, 5);
    }
    return null;
  };

  return findForDteWindow(0, 0) ?? findForDteWindow(1, 2);
}

/**
 * Computes strictly ±2% near-spot 0DTE call/put volume and dollar-gamma aggregates ($M per 1% move).
 */
export function computeNearSpot0DteAggregates(
  contracts: ReadonlyArray<NormalizedOptionContract>,
  spotPrice: number,
  sessionDateEt: string
): DealerFlowNearSpotRaw {
  let callVol0Dte = 0;
  let putVol0Dte = 0;
  let callGex0Dte = 0;
  let putGex0Dte = 0;

  if (!Number.isFinite(spotPrice) || spotPrice <= 0) {
    return { callVol0Dte: 0, putVol0Dte: 0, callGex0Dte: 0, putGex0Dte: 0 };
  }

  for (const c of contracts) {
    const dte = countTradingSessionsBetween(sessionDateEt, c.expiration);
    if (dte !== 0) continue;
    if (Math.abs(c.strike - spotPrice) / spotPrice > 0.02 + 1e-9) continue;

    const effOi = c.openInterest > 0 ? c.openInterest : c.volume * 0.35;
    const gexM = (c.gamma * effOi * 100 * spotPrice * spotPrice * 0.01) / 1e6;

    if (c.optionType === "C") {
      callVol0Dte += c.volume;
      callGex0Dte += gexM;
    } else if (c.optionType === "P") {
      putVol0Dte += c.volume;
      putGex0Dte -= gexM;
    }
  }

  return {
    callVol0Dte: Math.round(callVol0Dte),
    putVol0Dte: Math.round(putVol0Dte),
    callGex0Dte: roundNum(callGex0Dte, 3),
    putGex0Dte: roundNum(putGex0Dte, 3),
  };
}

/**
 * Extracts real executable NBBO option quotes for both `0DTE` and `1-2 DTE`,
 * both Call & Put, at both `NEAR_ATM` (~0.40-0.50Δ) and `SMALL_ACCOUNT` (`ask <= $1.00`, highest |delta|).
 */
export function selectQuotedContractSnapshots(
  contracts: ReadonlyArray<NormalizedOptionContract>,
  sessionDateEt: string
): QuotedContractSnapshot[] {
  const out: QuotedContractSnapshot[] = [];
  const buckets: Array<{ label: "0DTE" | "1_2DTE"; minDte: number; maxDte: number }> = [
    { label: "0DTE", minDte: 0, maxDte: 0 },
    { label: "1_2DTE", minDte: 1, maxDte: 2 },
  ];

  const toSnapshot = (
    c: NormalizedOptionContract,
    dte: number,
    tier: "NEAR_ATM" | "SMALL_ACCOUNT",
    dteBucket: "0DTE" | "1_2DTE"
  ): QuotedContractSnapshot => {
    const bid = roundNum(c.bid ?? 0, 2);
    const ask = roundNum(c.ask ?? 0, 2);
    const spreadPct = ask > 0 ? roundNum(((ask - bid) / ask) * 100, 2) : 0;
    return {
      tier,
      dteBucket,
      occ: c.symbol,
      dte,
      strike: c.strike,
      type: c.optionType,
      bid,
      ask,
      spreadPct,
      iv: roundNum(c.iv, 5),
      delta: roundNum(c.delta, 4),
      gamma: roundNum(c.gamma, 5),
      theta: roundNum(safeFinite(c.theta, 0), 4),
      volume: Math.round(c.volume),
      openInterest: Math.round(c.openInterest),
    };
  };

  for (const bucket of buckets) {
    for (const optType of ["C", "P"] as const) {
      let bestNearAtm: { c: NormalizedOptionContract; dte: number; err: number } | null = null;
      let bestSmallAcct: { c: NormalizedOptionContract; dte: number; absDelta: number } | null = null;

      for (const c of contracts) {
        if (c.optionType !== optType) continue;
        const dte = countTradingSessionsBetween(sessionDateEt, c.expiration);
        if (dte < bucket.minDte || dte > bucket.maxDte) continue;
        const bid = typeof c.bid === "number" && Number.isFinite(c.bid) ? c.bid : 0;
        const ask = typeof c.ask === "number" && Number.isFinite(c.ask) ? c.ask : 0;
        if (!(bid > 0 && ask >= bid)) continue;

        const absDelta = Math.abs(c.delta);
        if (absDelta >= 0.25 && absDelta <= 0.65) {
          const err = Math.abs(absDelta - 0.45);
          if (!bestNearAtm || err < bestNearAtm.err) {
            bestNearAtm = { c, dte, err };
          }
        }

        if (ask <= 1.0 && ask >= 0.1 && absDelta > 0) {
          if (!bestSmallAcct || absDelta > bestSmallAcct.absDelta) {
            bestSmallAcct = { c, dte, absDelta };
          }
        }
      }

      if (bestNearAtm) {
        out.push(toSnapshot(bestNearAtm.c, bestNearAtm.dte, "NEAR_ATM", bucket.label));
      }
      if (bestSmallAcct) {
        out.push(toSnapshot(bestSmallAcct.c, bestSmallAcct.dte, "SMALL_ACCOUNT", bucket.label));
      }
    }
  }

  return out;
}

function buildSurfaceSlice(
  analytics: OptionsAnalyticsPayload,
  filterKey: "0DTE" | "THIS_WEEK"
): DealerSurfaceSlice {
  const levels = analytics.gammaLevelsByFilter?.[filterKey];
  const colIds = new Set(
    (analytics.expirations || [])
      .filter((e) => (filterKey === "0DTE" ? e.filterGroup === "0DTE" : e.inThisWeek))
      .map((e) => e.id)
  );

  let sumGexM = 0;
  let sumVexM = 0;
  let sumDexM = 0;
  let sumCharmM = 0;
  for (const row of analytics.strikes || []) {
    for (const colId of Array.from(colIds)) {
      sumGexM += safeFinite(row.gex?.[colId], 0);
      sumVexM += safeFinite(row.vex?.[colId], 0);
      sumDexM += safeFinite(row.dex?.[colId], 0);
      sumCharmM += safeFinite(row.charm?.[colId], 0);
    }
  }

  return {
    netGex: roundNum(sumGexM / 1000, 3),
    netVex: roundNum(sumVexM, 2),
    netDex: roundNum(sumDexM, 2),
    netCharm: roundNum(sumCharmM, 2),
    callWall: safeFinite(levels?.callWall, 0),
    putWall: safeFinite(levels?.putWall, 0),
    callWallGex: roundNum(safeFinite(levels?.callWallGex, 0), 2),
    putWallGex: roundNum(safeFinite(levels?.putWallGex, 0), 2),
    zeroGamma: safeFinite(levels?.zeroGamma, 0),
    hasZeroGammaFlip: Boolean(levels?.hasZeroGammaFlip),
  };
}

function loadPriorMemoFromDisk(filePath: string): PriorTapeMemo | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return null;
    const lastNl = raw.lastIndexOf("\n");
    const lastLine = lastNl >= 0 ? raw.slice(lastNl + 1) : raw;
    const parsed = JSON.parse(lastLine) as Partial<DealerFlowTapeRecord>;
    if (
      typeof parsed.ts === "number" &&
      typeof parsed.sessionDateEt === "string" &&
      parsed.nearSpot0Dte
    ) {
      return {
        ts: parsed.ts,
        sessionDateEt: parsed.sessionDateEt,
        netGex: safeFinite(parsed.netGex, 0),
        netVex: safeFinite(parsed.netVex, 0),
        netCharm: safeFinite(parsed.netCharm, 0),
        atmIv0Dte: typeof parsed.atmIv0Dte === "number" ? parsed.atmIv0Dte : null,
        skew25d: typeof parsed.skew25d === "number" ? parsed.skew25d : null,
        nearSpot0Dte: {
          callVol0Dte: safeFinite(parsed.nearSpot0Dte.callVol0Dte, 0),
          putVol0Dte: safeFinite(parsed.nearSpot0Dte.putVol0Dte, 0),
          callGex0Dte: safeFinite(parsed.nearSpot0Dte.callGex0Dte, 0),
          putGex0Dte: safeFinite(parsed.nearSpot0Dte.putGex0Dte, 0),
        },
      };
    }
  } catch {
    // Non-fatal recovery failure
  }
  return null;
}

/**
 * Records one compact JSONL dealer-flow snapshot during RTH (09:30-16:00 ET),
 * deduped to at most once every 60 seconds per `(sessionDateEt, ticker)`.
 * Completely fail-safe: never throws and never impacts execution state.
 */
export function recordDealerFlowTapeSnapshot(
  input: RecordDealerFlowSnapshotInput
): RecordDealerFlowResult {
  try {
    const ticker = String(input.ticker || "").trim().toUpperCase();
    const spotPrice = Number(input.spotPrice);
    if (!ticker || !Number.isFinite(spotPrice) || spotPrice <= 0) {
      return { written: false, skippedReason: "INVALID_INPUT" };
    }

    const nowMs =
      typeof input.nowMs === "number" && Number.isFinite(input.nowMs) && input.nowMs > 0
        ? input.nowMs
        : Date.now();
    const nowTs = toEpochSec(nowMs);
    const sessionDateEt = getTodayEt(new Date(nowMs));
    const bounds = getSessionBoundsEt(sessionDateEt);
    const etMins = etMinutesOfDay(nowMs);

    // Strictly RTH only (09:30-16:00 ET, or 09:30-13:00 ET on early-close days; zero off-hours writes)
    if (!bounds.isTradingDay || etMins < bounds.rthOpenMins || etMins >= bounds.rthCloseMins) {
      return { written: false, skippedReason: "OUTSIDE_RTH" };
    }

    const tapeDir = resolveDealerFlowTapeDir(input.cacheDirOverride);
    const filePath = path.join(tapeDir, `${sessionDateEt}-${ticker}.jsonl`);
    const memoKey = `${tapeDir}::${sessionDateEt}::${ticker}`;
    const priorMap = getPriorMap();

    let prior = priorMap.get(memoKey) ?? null;
    if (!prior) {
      prior = loadPriorMemoFromDisk(filePath);
      if (prior) priorMap.set(memoKey, prior);
    }

    // Strict 60-second dedup per (sessionDateEt, ticker)
    if (prior && prior.sessionDateEt === sessionDateEt && nowTs - prior.ts < DEALER_FLOW_DEDUP_INTERVAL_SEC) {
      return { written: false, skippedReason: "DEDUP_INTERVAL", filePath };
    }

    const cleanContracts = sanitizeContracts(input.contracts);
    const cachedChain = globalContractsCache.get(ticker);
    const inferredSource: TapeDataSource =
      input.dataSource ??
      (cleanContracts.some((c) => c.quoteSource === "TRADIER_LIVE") ||
      cachedChain?.quoteSource === "TRADIER_LIVE" ||
      resolveOptionsQuoteProvider() === "TRADIER_LIVE"
        ? "TRADIER_LIVE"
        : "CBOE_MARKET_DATA");

    const refSpot =
      typeof input.referenceSpot === "number" && Number.isFinite(input.referenceSpot) && input.referenceSpot > 0
        ? input.referenceSpot
        : cachedChain?.referenceSpot && cachedChain.referenceSpot > 0
          ? cachedChain.referenceSpot
          : spotPrice;
    const quoteLagPct = roundNum((Math.abs(spotPrice - refSpot) / Math.max(0.01, spotPrice)) * 100, 4);

    const fetchedAtMs =
      typeof input.fetchedAtMs === "number" && Number.isFinite(input.fetchedAtMs) && input.fetchedAtMs > 0
        ? input.fetchedAtMs
        : cachedChain?.fetchedAtMs ?? nowMs;
    const isStale =
      cleanContracts.length === 0 ||
      nowMs - fetchedAtMs > 90_000 ||
      quoteLagPct > 0.5;

    const atmIv0Dte = computeAtmIvForDte(cleanContracts, spotPrice, sessionDateEt, 0);
    const atmIv1Dte = computeAtmIvForDte(cleanContracts, spotPrice, sessionDateEt, 1);
    const skew25d = computeSkew25Delta(cleanContracts, sessionDateEt);

    const fallbackIv =
      atmIv0Dte ??
      atmIv1Dte ??
      getTickerPreset(ticker, spotPrice).impliedVolatility;

    const analytics =
      input.analytics ??
      computeOptionsAnalytics({
        ticker,
        dataSource: inferredSource,
        spotPrice,
        previousClose:
          typeof input.previousClose === "number" && input.previousClose > 0
            ? input.previousClose
            : spotPrice,
        impliedVolatility: fallbackIv,
        contracts: cleanContracts,
      });

    const netGex = roundNum(safeFinite(analytics.netMetrics?.netGex, 0), 3);
    const netVex = roundNum(safeFinite(analytics.netMetrics?.netVex, 0), 2);
    const netDex = roundNum(safeFinite(analytics.netMetrics?.netDex, 0), 2);
    const netCharm = roundNum(safeFinite(analytics.netMetrics?.netCharm, 0), 2);

    const callWall = safeFinite(analytics.gammaLevels?.callWall, 0);
    const putWall = safeFinite(analytics.gammaLevels?.putWall, 0);
    const callWallGex = roundNum(safeFinite(analytics.gammaLevels?.callWallGex, 0), 2);
    const putWallGex = roundNum(safeFinite(analytics.gammaLevels?.putWallGex, 0), 2);
    const zeroGamma = safeFinite(analytics.gammaLevels?.zeroGamma, 0);
    const hasZeroGammaFlip = Boolean(analytics.gammaLevels?.hasZeroGammaFlip);
    const allExpKing = safeFinite(analytics.kingNode?.allExpKing, 0);
    const zeroDteKing = safeFinite(analytics.kingNode?.zeroDteKing, 0);
    const weeklyKing = safeFinite(analytics.kingNode?.weeklyKing, 0);
    const emDaily =
      typeof analytics.expectedMoves?.daily?.em === "number" &&
      Number.isFinite(analytics.expectedMoves.daily.em)
        ? roundNum(analytics.expectedMoves.daily.em, 2)
        : null;

    const zeroDteSurface = buildSurfaceSlice(analytics, "0DTE");
    const weeklySurface = buildSurfaceSlice(analytics, "THIS_WEEK");

    const dealerFlow = computeDealerFlowSummary({
      spot: spotPrice,
      netGexM: netGex * 1000,
      zeroGammaFlip: hasZeroGammaFlip && zeroGamma > 0 ? zeroGamma : null,
      kingStrike: zeroDteKing > 0 ? zeroDteKing : allExpKing > 0 ? allExpKing : null,
      allExpKingStrike: allExpKing > 0 ? allExpKing : null,
      callWall: callWall > 0 ? callWall : null,
      putWall: putWall > 0 ? putWall : null,
      strikes: (analytics.strikes || []).map((row) => ({
        strike: row.strike,
        netGex: row.totalNetGex,
      })),
    });

    const nearSpot0Dte = computeNearSpot0DteAggregates(cleanContracts, spotPrice, sessionDateEt);

    const hasPrior = Boolean(prior && prior.sessionDateEt === sessionDateEt);
    const dCallVol0Dte = hasPrior ? nearSpot0Dte.callVol0Dte - prior!.nearSpot0Dte.callVol0Dte : 0;
    const dPutVol0Dte = hasPrior ? nearSpot0Dte.putVol0Dte - prior!.nearSpot0Dte.putVol0Dte : 0;

    const deltas: DealerFlowDeltas = {
      hasPrior,
      dtSec: hasPrior ? Math.max(0, nowTs - prior!.ts) : 0,
      dCallVol0Dte,
      dPutVol0Dte,
      dNetCallPutVol0Dte: dCallVol0Dte - dPutVol0Dte,
      dCallGex0Dte: hasPrior ? roundNum(nearSpot0Dte.callGex0Dte - prior!.nearSpot0Dte.callGex0Dte, 3) : 0,
      dPutGex0Dte: hasPrior ? roundNum(nearSpot0Dte.putGex0Dte - prior!.nearSpot0Dte.putGex0Dte, 3) : 0,
      dNetGexAll: hasPrior ? roundNum(netGex - prior!.netGex, 3) : 0,
      dNetVexAll: hasPrior ? roundNum(netVex - prior!.netVex, 2) : 0,
      dNetCharmAll: hasPrior ? roundNum(netCharm - prior!.netCharm, 2) : 0,
      dAtmIv0Dte:
        hasPrior && atmIv0Dte !== null && prior!.atmIv0Dte !== null
          ? roundNum(atmIv0Dte - prior!.atmIv0Dte, 5)
          : null,
      dSkew25d:
        hasPrior && skew25d !== null && prior!.skew25d !== null
          ? roundNum(skew25d - prior!.skew25d, 5)
          : null,
    };

    const quotedContracts = selectQuotedContractSnapshots(cleanContracts, sessionDateEt);

    let opraFlow: OpraPrintSummary | null = null;
    if (input.opraAdapter) {
      try {
        opraFlow = input.opraAdapter.getWindowSummary({
          ticker,
          startTsSec: hasPrior ? prior!.ts : nowTs - DEALER_FLOW_DEDUP_INTERVAL_SEC,
          endTsSec: nowTs,
          spotPrice,
        });
      } catch {
        opraFlow = null;
      }
    }

    const record: DealerFlowTapeRecord = {
      ts: nowTs,
      etTime: formatEtHms(nowMs),
      sessionDateEt,
      ticker,
      dataSource: inferredSource,
      isStale,
      spotPrice: roundNum(spotPrice, 2),
      quoteLagPct,
      atmIv0Dte,
      atmIv1Dte,
      emDaily,
      skew25d,
      netGex,
      netVex,
      netDex,
      netCharm,
      callWall,
      putWall,
      callWallGex,
      putWallGex,
      zeroGamma,
      hasZeroGammaFlip,
      allExpKing,
      zeroDteKing,
      weeklyKing,
      zeroDteSurface,
      weeklySurface,
      centerOfGammaMass: roundNum(dealerFlow.centerOfGammaMass, 2),
      hedgingFlowPerPtM: roundNum(dealerFlow.hedgingFlowPerPtM, 2),
      cushionIndex: dealerFlow.cushionIndex,
      pinConvictionScore: dealerFlow.pinConvictionScore,
      hedgingBehavior: dealerFlow.hedgingBehavior,
      nearSpot0Dte,
      deltas,
      quotedContracts,
      opraFlow,
    };

    fs.mkdirSync(tapeDir, { recursive: true });
    fs.appendFileSync(filePath, JSON.stringify(record) + "\n", "utf8");

    priorMap.set(memoKey, {
      ts: nowTs,
      sessionDateEt,
      netGex,
      netVex,
      netCharm,
      atmIv0Dte,
      skew25d,
      nearSpot0Dte,
    });

    return { written: true, filePath, record };
  } catch {
    return { written: false, skippedReason: "IO_ERROR" };
  }
}

/**
 * Non-blocking, concurrency-guarded background sweep for `SPY`, `QQQ`, and `IWM`.
 * Safe to fire-and-forget from `lib/liveBotDaemon.ts` on every RTH tick:
 * - Skips any ticker already recorded within the last 60s without making a network request.
 * - Reuses `prefetched` chain/spot snapshots when already fetched by the daemon.
 * - Never throws and never delays live execution.
 */
export async function triggerDealerFlowTapeSweep(options?: {
  tickers?: ReadonlyArray<string>;
  prefetched?: Record<
    string,
    {
      spotPrice: number;
      contracts: ReadonlyArray<NormalizedOptionContract>;
      previousClose?: number;
      analytics?: OptionsAnalyticsPayload | null;
    }
  >;
  opraAdapter?: OpraPrintAdapter | null;
  cacheDirOverride?: string;
}): Promise<void> {
  if (globalForRecorder.__hyperionDealerFlowSweepInFlight) return;
  const nowMs = Date.now();
  const sessionDateEt = getTodayEt(new Date(nowMs));
  const bounds = getSessionBoundsEt(sessionDateEt);
  const etMins = etMinutesOfDay(nowMs);
  if (!bounds.isTradingDay || etMins < bounds.rthOpenMins || etMins >= bounds.rthCloseMins) {
    return;
  }

  globalForRecorder.__hyperionDealerFlowSweepInFlight = true;
  try {
    const tickers = options?.tickers ?? DEALER_FLOW_TAPE_TICKERS;
    const tapeDir = resolveDealerFlowTapeDir(options?.cacheDirOverride);
    const priorMap = getPriorMap();
    const nowTs = toEpochSec(nowMs);

    for (const rawTicker of tickers) {
      const ticker = rawTicker.trim().toUpperCase();
      if (!ticker) continue;
      const memoKey = `${tapeDir}::${sessionDateEt}::${ticker}`;
      const prior = priorMap.get(memoKey);
      if (prior && prior.sessionDateEt === sessionDateEt && nowTs - prior.ts < DEALER_FLOW_DEDUP_INTERVAL_SEC) {
        continue;
      }

      try {
        const pre = options?.prefetched?.[ticker];
        if (pre && pre.spotPrice > 0 && pre.contracts.length > 0) {
          recordDealerFlowTapeSnapshot({
            ticker,
            spotPrice: pre.spotPrice,
            contracts: pre.contracts,
            previousClose: pre.previousClose,
            analytics: pre.analytics,
            nowMs: Date.now(),
            opraAdapter: options?.opraAdapter ?? null,
            cacheDirOverride: options?.cacheDirOverride,
          });
          continue;
        }

        const sig = AbortSignal.timeout(8_000);
        const [contracts, tickQuote] = await Promise.all([
          fetchLiveCboeOptions(ticker, sig).catch(() => [] as NormalizedOptionContract[]),
          fetchLiveTickQuote(ticker).catch(() => null),
        ]);
        const cached = globalContractsCache.get(ticker);
        const spotPrice =
          (tickQuote?.spot && tickQuote.spot > 0 ? tickQuote.spot : 0) ||
          getCachedSpotPrice(ticker) ||
          (cached?.referenceSpot && cached.referenceSpot > 0 ? cached.referenceSpot : 0);

        if (spotPrice > 0 && contracts.length > 0) {
          recordDealerFlowTapeSnapshot({
            ticker,
            spotPrice,
            contracts,
            previousClose: tickQuote?.prevClose,
            referenceSpot: cached?.referenceSpot,
            fetchedAtMs: cached?.fetchedAtMs,
            nowMs: Date.now(),
            opraAdapter: options?.opraAdapter ?? null,
            cacheDirOverride: options?.cacheDirOverride,
          });
        }
      } catch {
        // Strictly isolated per ticker
      }
    }
  } catch {
    // Non-fatal
  } finally {
    globalForRecorder.__hyperionDealerFlowSweepInFlight = false;
  }
}

/**
 * Lightweight tape telemetry for `GET /api/health`.
 */
export function getDealerFlowTapeStats(options?: {
  todayDateEt?: string;
  cacheDirOverride?: string;
}): DealerFlowTapeHealthStats {
  const defaultSource: TapeDataSource =
    resolveOptionsQuoteProvider() === "TRADIER_LIVE" ? "TRADIER_LIVE" : "CBOE_MARKET_DATA";
  try {
    const tapeDir = resolveDealerFlowTapeDir(options?.cacheDirOverride);
    const today = options?.todayDateEt ?? getTodayEt();
    if (!fs.existsSync(tapeDir)) {
      return {
        sessionsRecorded: 0,
        snapshotsToday: 0,
        tickersCovered: [],
        dataSource: defaultSource,
        lastRecordedAt: null,
      };
    }

    const files = fs.readdirSync(tapeDir).filter((f) => f.endsWith(".jsonl")).sort();
    const sessionDates = new Set<string>();
    const tickers = new Set<string>();
    let snapshotsToday = 0;
    let latestRecordTs = 0;
    let latestSource: TapeDataSource = defaultSource;

    for (const f of files) {
      const m = f.match(/^(\d{4}-\d{2}-\d{2})-([A-Z0-9._-]+)\.jsonl$/);
      if (!m) continue;
      const [, fileDate, fileTicker] = m;
      sessionDates.add(fileDate);
      tickers.add(fileTicker);

      const fullPath = path.join(tapeDir, f);
      try {
        const content = fs.readFileSync(fullPath, "utf8").trim();
        if (!content) continue;
        const lines = content.split("\n");
        if (fileDate === today) {
          snapshotsToday += lines.length;
        }
        const last = JSON.parse(lines[lines.length - 1]) as Partial<DealerFlowTapeRecord>;
        if (typeof last.ts === "number" && last.ts >= latestRecordTs) {
          latestRecordTs = last.ts;
          if (last.dataSource === "TRADIER_LIVE" || last.dataSource === "CBOE_MARKET_DATA") {
            latestSource = last.dataSource;
          }
        }
      } catch {
        // Ignore malformed line
      }
    }

    return {
      sessionsRecorded: sessionDates.size,
      snapshotsToday,
      tickersCovered: Array.from(tickers).sort(),
      dataSource: latestSource,
      lastRecordedAt: latestRecordTs > 0 ? new Date(latestRecordTs * 1000).toISOString() : null,
    };
  } catch {
    return {
      sessionsRecorded: 0,
      snapshotsToday: 0,
      tickersCovered: [],
      dataSource: defaultSource,
      lastRecordedAt: null,
    };
  }
}
