/**
 * 100-Trading-Day Walk-Forward Backtest, Loss-Attribution & 4-Axis Ablation Audit (SPY & QQQ)
 *
 * Strictly zero-lookahead, 1:1 production engine replay (`evaluateTradeSignals`,
 * `computeBarFlowGammaVwapSeries`, `evaluateActivePositionStepA`, `evaluateBtoCandidateSetup`,
 * `selectSmallAccountContract`, `computeTradeRealizedPnl`, `runPostMarketAttribution`)
 * isolated inside a temporary `HYPERION_CACHE_DIR` so live production ledgers
 * (`.cache/active-trades-*.json`, `.cache/alpha-priors.json`) are NEVER modified.
 *
 * Usage:
 *   npx tsx scripts/audit100DayBacktest.ts --ticker=SPY --days=100
 *   npx tsx scripts/audit100DayBacktest.ts --ticker=QQQ --days=100 --ablation
 *   npx tsx scripts/audit100DayBacktest.ts --ticker=SPY --days=100 --exp=EXP_C_TRAIL
 *   npx tsx scripts/audit100DayBacktest.ts --ticker=SPY --days=100 --refresh
 *
 * Individual Research Flags (default = frozen production BASELINE):
 *   --exp=BASELINE|EXP_A|EXP_B_TRAIL|EXP_B_TP65|EXP_C_TRAIL|EXP_C_TP65|EXP_D_100|EXP_D_200|EXP_D_250
 *   --ablation                     Run all 5 controlled IS/OOS ablation experiments
 *   --unstarve-priors              Bypass scoreSetupExpectancy / calibrateWalkForward feedback lockouts
 *   --intrabar-ratchet=off|trail|tp65
 *   --max-entry-lag=<minutes>      Enforce max lag since Flow VWAP cross / local 5m turn
 *   --no-proxy-zg                  Disable Zero-Gamma Flip setups on proxy structural levels
 *   --outlay-cap=100|200|250       Single-leg outlay cap ($100 default)
 *   --dte-delta-band=<min>-<max>   Preferred 1-2 DTE |delta| band for >$100 counterfactuals
 */

import fs from "fs";
import os from "os";
import path from "path";
import {
  estimateDynamicAtmIv,
  evaluateTradeSignals,
  loadTradeStore,
  priceOptionWithSkew,
  saveTradeStore,
  type DailyTradeStore,
  type OptionTradePosition,
} from "../lib/tradeSignalEngine";
import {
  clampOptionPriceToGreekEnvelope,
  clampToCandleRange,
  computeRemainingYearsForExpirationIso,
  countTradingSessionsBetween,
  formatEtIsoDate,
  formatTimeEt,
  getContractMidPrice,
  getNowEtTime,
  MIN_REALISTIC_OPTION_IV,
  repriceOptionBS,
  solveImpliedVol,
} from "../lib/execution/optionPricing";
import { computeTradeRealizedPnl } from "../lib/execution/pnlAccounting";
import { computeBarFlowGammaVwapSeries, type StructuralFlowNodes } from "../lib/flowGammaVwap";
import {
  aggregateBarsTo30m,
  detectGlobalPivotSignals,
  enrichBarsWithRsiAndMacd,
  evaluateTfStatusAtTimestamp,
} from "../lib/divergenceDetector";
import { evaluateOptionRiskStop } from "../lib/bracketOrderEngine";
import {
  getRemainingRthMinutes,
  getSessionBoundsEt,
  OTM_0DTE_BAN_REM_MINS,
  STRICT_OTM_0DTE_BAN_REM_MINS,
} from "../lib/gaiaSessionGuards";
import type { NormalizedOptionContract } from "../lib/optionsExposure";
import {
  classifyMarketRegime,
  LEG1_MIN_EXPECTANCY_R,
  LEG2_MIN_EXPECTANCY_R,
  scoreSetupExpectancy,
} from "../lib/alphaScorer";
import {
  calibrateWalkForwardExpectancy,
  evaluateBtoCandidateSetup,
} from "../lib/execution/signalScoring";
import { evaluateActivePositionStepA } from "../lib/execution/bracketStateMachine";
import { formatExpirationHuman, selectSmallAccountContract } from "../lib/execution/contractRouter";
import type {
  SelectedOptionContract,
  TradeEvaluationParams,
  TradeLifecycleAlert,
} from "../lib/execution/types";
import {
  cloneDefaultAlphaPriors,
  runPostMarketAttribution,
} from "../lib/agenticSupervisor";
import {
  readAlphaPriorsSync,
  resetPersistenceMemCachesForTests,
  writeAlphaPriorsSync,
  type AlphaPriorsState,
} from "../lib/persistenceStore";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Bar5m {
  ts: number;
  date: string;
  timeEt: string;
  totalMinutes: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  sma34: number;
}

type ProviderId = "ALPACA_SIP" | "ALPACA_IEX" | "POLYGON" | "MASSIVE" | "YAHOO_FALLBACK";

interface CachedBacktestDataset {
  version: number;
  ticker: string;
  requestedDays: number;
  provider: ProviderId;
  fetchedAt: string;
  sessionCount: number;
  dateRange: { start: string; end: string };
  bars: Array<Omit<Bar5m, "sma34">>;
  vixDaily: Record<string, number>;
}

interface LiveWallPoint {
  ts: number;
  spot: number;
  callWall: number;
  putWall: number;
  zeroGamma: number;
  king?: number;
}

type SetupBucket = "Advection" | "Zero-Gamma Flip" | "Bounce/Rejection" | "Leg-2" | "King Magnet";
type TimeWindowBucket = "09:35-10:30" | "10:30-12:00" | "12:00-14:30";
type DteBucket = "0DTE" | "1-2 DTE";
type VixBucket = "< 15" | "15-20" | "> 20" | "Unknown";
type VixXrayBucket = "< 14" | "14-17" | "17-20" | "> 20" | "Unknown";
type LagBucket = "<= 15m" | "15-30m" | "> 30m";
type IntrabarRatchetMode = "OFF" | "TRAIL" | "TP65";

interface ExperimentConfig {
  id: string;
  label: string;
  /** True ONLY for exact frozen production BASELINE (calls evaluateTradeSignals directly) */
  useFrozenEvaluateTradeSignals: boolean;
  /** Bypass posterior feedback lockouts (LOW_WIN_RATE, NEGATIVE_OR_WEAK_EXPECTANCY, 14d EB calibration) */
  unstarvePriors: boolean;
  /** Intrabar option profit ratchet mode */
  intrabarRatchet: IntrabarRatchetMode;
  /** Override fixed TP % when intrabarRatchet === "TP65" (default 65) */
  intrabarTpPct?: number;
  /** Override BE (+2%) arm threshold %; null disables BE lock (default 35) */
  intrabarBeArmPct?: number | null;
  /** Override BE / profit lock floor % once armed (default 2) */
  intrabarBeLockPct?: number;
  /** Max allowed entry lag (minutes) since Flow VWAP cross / local 5m turn */
  maxEntryLagMins: number | null;
  /** Disable Zero-Gamma Flip setups when wallSource === "PROXY" */
  disableProxyZeroGamma: boolean;
  /** Single-leg outlay cap in USD (default $100) */
  outlayCapDollars: number;
  /** Preferred 1-2 DTE |delta| range for >$100 counterfactuals */
  multiDteDeltaMin: number;
  multiDteDeltaMax: number;
  /** P1: Minimum ((|delta|*1.25*atr5m) - spread - thetaWindow) / ask clearance ratio */
  minTollClearanceRatio?: number | null;
  /** A4: Optional upper fragility cap on tollClearanceRatio (e.g. 0.48 rejects glass-jaw contracts) */
  maxTollClearanceRatio?: number | null;
  /** P1A: Theta window in minutes for toll clearance (default 15, P1A uses 30) */
  tollThetaWindowMins?: number;
  /** P1A: Minimum contract |delta| floor (e.g. 0.25 to ban 0.18-0.24d lottos) */
  minEntryAbsDelta?: number | null;
  /** P1B: Replace 75m -38% stall with 25m Failed-Impulse Exit (held>=25m & peak<20% & cur<=-15%) */
  useEarlyStall25m?: boolean;
  /** P1B: Hard option stop-loss % (default 45; P1B compares 35 vs 45) */
  hardStopPct?: number;
  /** P2: Prune proxy Put Wall bounces to true oversold (zVwap<=-1.25 & close<SMA10) + unblock Advection Breakout & 09:40 Breakdown */
  enableP2MomentumUpgrade?: boolean;
  /** P1D: Unblock Gaia Advection Breakout strictly for >= 10:30 ET (chi>=0.60, Pe>=1.25, div5m!==BEAR) */
  enablePost1030Breakout?: boolean;
}

interface AuditedTrade {
  id: string;
  date: string;
  split: "IS" | "OOS";
  ticker: string;
  direction: "CALL" | "PUT";
  setupName: string;
  setupBucket: SetupBucket;
  tradeIndexInDay: number;
  entryTimeEt: string;
  exitTimeEt: string;
  entryEtMins: number;
  exitEtMins: number;
  timeWindow: TimeWindowBucket;
  dteSessions: number;
  dteBucket: DteBucket;
  expiration: string;
  strike: number;
  contractLabel: string;
  contractsQty: number;
  outlay: number;
  entrySpot: number;
  exitSpot: number;
  entryAsk: number;
  exitBid: number;
  entryDelta: number;
  entrySpreadPct: number;
  entrySpreadDollars: number;
  entryThetaPerDay: number;
  holdMins: number;
  pnlDollars: number;
  pnlOptionPct: number;
  rMultiple: number;
  exitReason: string;
  won: boolean;
  vixPriorClose: number | null;
  vixBucket: VixBucket;
  vixXrayBucket: VixXrayBucket;
  entryLagMins: number;
  lagBucket: LagBucket;
  peakOptionMfePct: number;
  wallSource: "LIVE_CACHE" | "PROXY";
  entryRegime: string;
  entryAtr5m: number;
  spotHit1xBeforeNeg1x: boolean;
  spotHit1_5xBeforeNeg1x: boolean;
  sma10Daily: number | null;
  trendAligned: "With SMA10_daily" | "Counter-Trend" | "Unknown";
  or30RangePct: number | null;
}

interface InvariantAudit {
  outlayViolations: number;
  qtyViolations: number;
  overlappingViolations: number;
  entryOutsideRthWindowViolations: number;
  exitPastMocViolations: number;
  expiredContractViolations: number;
  discordDispatchViolations: number;
}

interface GateFunnelStats {
  firewallBlocks: number;
  candidateBtoIS: number;
  candidateBtoOOS: number;
  rrFailIS: number;
  rrFailOOS: number;
  alphaVetoIS: number;
  alphaVetoOOS: number;
  calibVetoIS: number;
  calibVetoOOS: number;
  lagVetoIS: number;
  lagVetoOOS: number;
  proxyZgVetoIS: number;
  proxyZgVetoOOS: number;
  tollVetoIS: number;
  tollVetoOOS: number;
  fragVetoIS: number;
  fragVetoOOS: number;
  deltaVetoIS: number;
  deltaVetoOOS: number;
  contractFailIS: number;
  contractFailOOS: number;
  executedIS: number;
  executedOOS: number;
  /** Detailed scoreSetupExpectancy rejection reasons (IS + OOS) */
  alphaVetoReasons: Record<string, { is: number; oos: number }>;
}

interface GroupStats {
  label: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netDollars: number;
  avgWinR: number;
  avgWinPct: number;
  avgLossR: number;
  avgLossPct: number;
  profitFactor: number | null;
  expectancyR: number;
  maxDrawdownDollars: number;
}

interface SimulationOutput {
  config: ExperimentConfig;
  ticker: string;
  isDays: number;
  oosDays: number;
  totalDays: number;
  sessionsWithLiveWalls: number;
  sessionsWithProxyOnly: number;
  trades: AuditedTrade[];
  isStats: GroupStats;
  oosStats: GroupStats;
  combinedStats: GroupStats;
  zeroDteCount: number;
  multiDteCount: number;
  invariants: InvariantAudit;
  totalViolations: number;
  gateFunnel: GateFunnelStats;
}

// ---------------------------------------------------------------------------
// Environment & Time Helpers
// ---------------------------------------------------------------------------

function loadDotEnvLocalKeys(): void {
  const envPath = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(envPath)) return;
  try {
    const raw = fs.readFileSync(envPath, "utf-8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key === "DISCORD_WEBHOOK_URL") continue;
      if (!process.env[key] && val) {
        process.env[key] = val;
      }
    }
  } catch {
    // Non-fatal
  }
}

const ET_HM_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  hourCycle: "h23",
});

function parseEtMinutes(tsSec: number): { date: string; timeEt: string; totalMinutes: number } {
  const d = new Date(tsSec * 1000);
  const date = formatEtIsoDate(d);
  const parts = ET_HM_FMT.formatToParts(d);
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
  }
  return {
    date,
    timeEt: formatTimeEt(d),
    totalMinutes: hour * 60 + minute,
  };
}

function addNyseTradingDaysIso(isoDate: string, tradingDays: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1, 12, 0, 0));
  let remaining = Math.max(0, Math.floor(tradingDays));
  while (remaining > 0) {
    dt.setUTCDate(dt.getUTCDate() + 1);
    const iso = dt.toISOString().slice(0, 10);
    if (getSessionBoundsEt(iso).isTradingDay) {
      remaining--;
    }
  }
  return dt.toISOString().slice(0, 10);
}

function isoDaysAgo(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  return d.toISOString().slice(0, 10);
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Multi-Provider Historical 5m & Daily ^VIX Data Loader + Disk Cache
// ---------------------------------------------------------------------------

async function fetchVixDailyCloses(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  try {
    const res = await fetch(
      "https://query1.finance.yahoo.com/v8/finance/chart/%5EVIX?interval=1d&range=1y&includePrePost=false",
      {
        headers: {
          Accept: "application/json",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) HyperionAudit/1.0",
        },
        cache: "no-store",
        signal: AbortSignal.timeout(12_000),
      }
    );
    if (!res.ok) return out;
    const json = await res.json();
    const result = json?.chart?.result?.[0];
    const timestamps: number[] = result?.timestamp ?? [];
    const closes: Array<number | null> = result?.indicators?.quote?.[0]?.close ?? [];
    for (let i = 0; i < timestamps.length; i++) {
      const ts = timestamps[i];
      const c = closes[i];
      if (typeof ts === "number" && typeof c === "number" && Number.isFinite(c) && c > 0) {
        const date = formatEtIsoDate(new Date(ts * 1000));
        out[date] = Number(c.toFixed(2));
      }
    }
  } catch (err) {
    console.warn(`Warning: Failed to fetch daily ^VIX closes (${err instanceof Error ? err.message : String(err)}).`);
  }
  return out;
}

function getPriorCompletedTradingDayIso(now = new Date()): string {
  const todayEt = formatEtIsoDate(now);
  const [y, m, d] = todayEt.split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1, 12, 0, 0));
  for (let i = 0; i < 14; i++) {
    dt.setUTCDate(dt.getUTCDate() - 1);
    const iso = dt.toISOString().slice(0, 10);
    if (getSessionBoundsEt(iso).isTradingDay) {
      return iso;
    }
  }
  return isoDaysAgo(1);
}

async function fetchAlpaca5mBars(
  ticker: string,
  targetDays: number,
  apiKey: string,
  apiSecret: string
): Promise<{ provider: "ALPACA_SIP" | "ALPACA_IEX"; bars: Array<Omit<Bar5m, "sma34">> } | null> {
  const lookbackCalendarDays = Math.max(180, Math.ceil(targetDays * 1.65) + 25);
  const priorCompletedDay = getPriorCompletedTradingDayIso();
  const startIso = `${isoDaysAgo(lookbackCalendarDays)}T09:00:00Z`;
  // Clamp end strictly to prior completed RTH session (21:15Z >= 16:15 EST / 17:15 EDT)
  // so requests stay cleanly outside Alpaca's 15-minute real-time SIP restriction.
  const endIso = `${priorCompletedDay}T21:15:00Z`;

  for (const feed of ["sip", "iex"] as const) {
    const bars: Array<Omit<Bar5m, "sma34">> = [];
    let pageToken: string | null = null;
    let failedEntitlement = false;

    for (let page = 0; page < 40; page++) {
      const url = new URL("https://data.alpaca.markets/v2/stocks/bars");
      url.searchParams.set("symbols", ticker);
      url.searchParams.set("timeframe", "5Min");
      url.searchParams.set("start", startIso);
      url.searchParams.set("end", endIso);
      url.searchParams.set("limit", "10000");
      url.searchParams.set("adjustment", "split");
      url.searchParams.set("feed", feed);
      if (pageToken) url.searchParams.set("page_token", pageToken);

      const res = await fetch(url.toString(), {
        headers: {
          Accept: "application/json",
          "APCA-API-KEY-ID": apiKey,
          "APCA-API-SECRET-KEY": apiSecret,
        },
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });

      if (res.status === 403 || res.status === 422) {
        const errText = await res.text().catch(() => "");
        console.warn(`[ALPACA] feed=${feed} returned HTTP ${res.status} (${errText.slice(0, 120)}); trying fallback...`);
        failedEntitlement = true;
        break;
      }
      if (!res.ok) {
        throw new Error(`Alpaca ${feed} HTTP ${res.status}`);
      }

      const json = await res.json();
      const tickerBars: Array<{ t: string; o: number; h: number; l: number; c: number; v: number }> =
        json?.bars?.[ticker] ?? [];
      for (const b of tickerBars) {
        const tsSec = Math.floor(Date.parse(b.t) / 1000);
        if (!Number.isFinite(tsSec) || !(b.c > 0)) continue;
        const { date, timeEt, totalMinutes } = parseEtMinutes(tsSec);
        const bounds = getSessionBoundsEt(date);
        if (!bounds.isTradingDay) continue;
        if (totalMinutes < bounds.rthOpenMins || totalMinutes >= bounds.rthCloseMins) continue;
        bars.push({
          ts: tsSec,
          date,
          timeEt,
          totalMinutes,
          open: Number(b.o.toFixed(2)),
          high: Number(b.h.toFixed(2)),
          low: Number(b.l.toFixed(2)),
          close: Number(b.c.toFixed(2)),
          volume: Math.max(1, Math.round(b.v || 1000)),
        });
      }

      pageToken = json?.next_page_token ?? null;
      if (!pageToken) break;
    }

    if (!failedEntitlement && bars.length > 0) {
      bars.sort((a, b) => a.ts - b.ts);
      return { provider: feed === "sip" ? "ALPACA_SIP" : "ALPACA_IEX", bars };
    }
  }
  return null;
}

async function fetchPolygonOrMassive5mBars(
  ticker: string,
  targetDays: number,
  apiKey: string,
  useMassiveHost: boolean
): Promise<{ provider: "POLYGON" | "MASSIVE"; bars: Array<Omit<Bar5m, "sma34">> }> {
  const host = useMassiveHost ? "https://api.massive.com" : "https://api.polygon.io";
  const lookbackCalendarDays = Math.max(170, Math.ceil(targetDays * 1.65) + 20);
  const bars: Array<Omit<Bar5m, "sma34">> = [];
  const seenTs = new Set<number>();

  const chunks: Array<{ from: string; to: string }> = [];
  for (let offset = lookbackCalendarDays; offset > 0; offset -= 30) {
    const from = isoDaysAgo(offset);
    const to = isoDaysAgo(Math.max(0, offset - 29));
    chunks.push({ from, to });
  }

  let reqCount = 0;
  for (const chunk of chunks) {
    if (reqCount > 0 && reqCount % 4 === 0) {
      await sleepMs(13_000);
    }
    let url: string | null = `${host}/v2/aggs/ticker/${encodeURIComponent(
      ticker
    )}/range/5/minute/${chunk.from}/${chunk.to}?adjusted=true&sort=asc&limit=50000&apiKey=${encodeURIComponent(
      apiKey
    )}`;

    while (url) {
      reqCount++;
      let res: Response = await fetch(url, {
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 429) {
        await sleepMs(15_000);
        res = await fetch(url, {
          headers: { Accept: "application/json" },
          cache: "no-store",
          signal: AbortSignal.timeout(15_000),
        });
      }
      if (!res.ok) {
        throw new Error(`${useMassiveHost ? "Massive" : "Polygon"} HTTP ${res.status} on ${chunk.from}..${chunk.to}`);
      }
      const json: {
        results?: Array<{ t: number; o: number; h: number; l: number; c: number; v?: number }>;
        next_url?: string;
      } = await res.json();
      const rows = json?.results ?? [];
      for (const r of rows) {
        const tsSec = Math.floor(r.t / 1000);
        if (!Number.isFinite(tsSec) || seenTs.has(tsSec) || !(r.c > 0)) continue;
        const { date, timeEt, totalMinutes } = parseEtMinutes(tsSec);
        const bounds = getSessionBoundsEt(date);
        if (!bounds.isTradingDay) continue;
        if (totalMinutes < bounds.rthOpenMins || totalMinutes >= bounds.rthCloseMins) continue;
        seenTs.add(tsSec);
        bars.push({
          ts: tsSec,
          date,
          timeEt,
          totalMinutes,
          open: Number(r.o.toFixed(2)),
          high: Number(r.h.toFixed(2)),
          low: Number(r.l.toFixed(2)),
          close: Number(r.c.toFixed(2)),
          volume: Math.max(1, Math.round(r.v ?? 1000)),
        });
      }
      const nextUrl: string | null = typeof json?.next_url === "string" ? json.next_url : null;
      url = nextUrl
        ? `${nextUrl}${nextUrl.includes("?") ? "&" : "?"}apiKey=${encodeURIComponent(apiKey)}`
        : null;
    }
  }

  bars.sort((a, b) => a.ts - b.ts);
  return { provider: useMassiveHost ? "MASSIVE" : "POLYGON", bars };
}

async function fetchYahooFallback5mBars(ticker: string): Promise<Array<Omit<Bar5m, "sma34">>> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    ticker
  )}?interval=5m&range=60d&includePrePost=false`;
  const res = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) HyperionAudit/1.0",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Yahoo Finance 5m fetch failed: HTTP ${res.status}`);
  }
  const json = await res.json();
  const result = json?.chart?.result?.[0];
  const timestamps: number[] = result?.timestamp ?? [];
  const quote = result?.indicators?.quote?.[0];
  if (!quote || timestamps.length < 20) {
    throw new Error(`Insufficient 5m bars returned by Yahoo Finance for ${ticker}`);
  }
  const opens: Array<number | null> = quote.open ?? [];
  const highs: Array<number | null> = quote.high ?? [];
  const lows: Array<number | null> = quote.low ?? [];
  const closes: Array<number | null> = quote.close ?? [];
  const volumes: Array<number | null> = quote.volume ?? [];

  const bars: Array<Omit<Bar5m, "sma34">> = [];
  const seenTs = new Set<number>();
  for (let i = 0; i < timestamps.length; i++) {
    const ts = timestamps[i];
    const o = opens[i];
    const h = highs[i];
    const l = lows[i];
    const c = closes[i];
    const v = volumes[i];
    if (
      typeof ts !== "number" ||
      typeof o !== "number" ||
      typeof h !== "number" ||
      typeof l !== "number" ||
      typeof c !== "number" ||
      !(c > 0) ||
      seenTs.has(ts)
    ) {
      continue;
    }
    const { date, timeEt, totalMinutes } = parseEtMinutes(ts);
    const bounds = getSessionBoundsEt(date);
    if (!bounds.isTradingDay) continue;
    if (totalMinutes < bounds.rthOpenMins || totalMinutes >= bounds.rthCloseMins) continue;
    seenTs.add(ts);
    bars.push({
      ts,
      date,
      timeEt,
      totalMinutes,
      open: Number(o.toFixed(2)),
      high: Number(h.toFixed(2)),
      low: Number(l.toFixed(2)),
      close: Number(c.toFixed(2)),
      volume: typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 10000,
    });
  }
  bars.sort((a, b) => a.ts - b.ts);
  return bars;
}

function groupCompleteRthSessions(
  rawBars: Array<Omit<Bar5m, "sma34">>,
  maxDays: number
): { sessions: Map<string, Bar5m[]>; orderedDates: string[]; skippedIncompleteDates: string[] } {
  const bars: Bar5m[] = rawBars.map((b, i) => {
    const startIdx = Math.max(0, i - 33);
    let sum = 0;
    let count = 0;
    for (let k = startIdx; k <= i; k++) {
      sum += rawBars[k].close;
      count++;
    }
    return {
      ...b,
      sma34: Number((sum / Math.max(1, count)).toFixed(2)),
    };
  });

  const byDate = new Map<string, Bar5m[]>();
  for (const b of bars) {
    const bounds = getSessionBoundsEt(b.date);
    if (b.totalMinutes >= bounds.rthOpenMins && b.totalMinutes <= bounds.eodFlatMins) {
      let arr = byDate.get(b.date);
      if (!arr) {
        arr = [];
        byDate.set(b.date, arr);
      }
      arr.push(b);
    }
  }

  const completeDates: string[] = [];
  const skippedIncompleteDates: string[] = [];
  for (const date of Array.from(byDate.keys()).sort()) {
    const dayBars = byDate.get(date)!;
    const bounds = getSessionBoundsEt(date);
    const lastBar = dayBars[dayBars.length - 1];
    const minBarsRequired = bounds.isEarlyClose ? 25 : 45;
    const reachedMocWindow = lastBar && lastBar.totalMinutes >= bounds.eodFlatMins - 15;
    if (dayBars.length >= minBarsRequired && reachedMocWindow) {
      completeDates.push(date);
    } else {
      skippedIncompleteDates.push(date);
    }
  }

  const slicedDates = completeDates.slice(-maxDays);
  const sessions = new Map<string, Bar5m[]>();
  for (const d of slicedDates) {
    sessions.set(d, byDate.get(d)!);
  }
  return { sessions, orderedDates: slicedDates, skippedIncompleteDates };
}

async function loadOrFetchHistoricalDataset(params: {
  ticker: string;
  days: number;
  refresh: boolean;
  realCacheDir: string;
}): Promise<CachedBacktestDataset> {
  const { ticker, days, refresh, realCacheDir } = params;
  const cachePath = path.join(realCacheDir, `backtest-5m-${ticker}-${days}d.json`);

  if (!refresh && fs.existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, "utf-8")) as CachedBacktestDataset;
      if (parsed && Array.isArray(parsed.bars) && parsed.bars.length > 50) {
        console.log(
          `[DATA CACHE] Loaded ${parsed.sessionCount} RTH sessions for ${ticker} from ${path.relative(
            process.cwd(),
            cachePath
          )} (provider=${parsed.provider}, range=${parsed.dateRange.start}..${parsed.dateRange.end})`
        );
        return parsed;
      }
    } catch {
      // Re-fetch on malformed cache
    }
  }

  const alpacaKey = (process.env.ALPACA_API_KEY || process.env.APCA_API_KEY_ID || "").trim();
  const alpacaSecret = (process.env.ALPACA_API_SECRET || process.env.APCA_API_SECRET_KEY || "").trim();
  const polygonKey = (process.env.POLYGON_API_KEY || "").trim();
  const massiveKey = (process.env.MASSIVE_API_KEY || "").trim();

  let provider: ProviderId = "YAHOO_FALLBACK";
  let fetchedBars: Array<Omit<Bar5m, "sma34">> = [];

  if (alpacaKey && alpacaSecret) {
    console.log(`[DATA LOADER] Priority 1: Fetching ${days}d RTH 5m bars for ${ticker} via Alpaca Market Data...`);
    try {
      const alp = await fetchAlpaca5mBars(ticker, days, alpacaKey, alpacaSecret);
      if (alp && alp.bars.length > 0) {
        provider = alp.provider;
        fetchedBars = alp.bars;
      }
    } catch (err) {
      console.warn(`[DATA LOADER] Alpaca fetch failed (${err instanceof Error ? err.message : String(err)}); falling through.`);
    }
  }

  if (fetchedBars.length === 0 && (massiveKey || polygonKey)) {
    const useMassive = Boolean(massiveKey && !polygonKey);
    const key = massiveKey || polygonKey;
    console.log(
      `[DATA LOADER] Priority 2: Fetching ${days}d RTH 5m bars for ${ticker} via ${
        useMassive ? "Massive" : "Polygon"
      } (30d chunks)...`
    );
    try {
      const poly = await fetchPolygonOrMassive5mBars(ticker, days, key, useMassive);
      provider = poly.provider;
      fetchedBars = poly.bars;
    } catch (err) {
      if (massiveKey && !useMassive) {
        try {
          const mass = await fetchPolygonOrMassive5mBars(ticker, days, massiveKey, true);
          provider = mass.provider;
          fetchedBars = mass.bars;
        } catch (err2) {
          console.warn(`[DATA LOADER] Massive/Polygon fetch failed (${err2 instanceof Error ? err2.message : String(err2)}); falling through.`);
        }
      } else {
        console.warn(`[DATA LOADER] Polygon/Massive fetch failed (${err instanceof Error ? err.message : String(err)}); falling through.`);
      }
    }
  }

  if (fetchedBars.length === 0) {
    console.log(`[DATA LOADER] Priority 3 (Fallback): Fetching 60d RTH 5m bars for ${ticker} via Yahoo Finance...`);
    provider = "YAHOO_FALLBACK";
    fetchedBars = await fetchYahooFallback5mBars(ticker);
  }

  const vixDaily = await fetchVixDailyCloses();
  const { orderedDates } = groupCompleteRthSessions(fetchedBars, days);
  const dataset: CachedBacktestDataset = {
    version: 1,
    ticker,
    requestedDays: days,
    provider,
    fetchedAt: new Date().toISOString(),
    sessionCount: orderedDates.length,
    dateRange: {
      start: orderedDates[0] ?? "",
      end: orderedDates[orderedDates.length - 1] ?? "",
    },
    bars: fetchedBars,
    vixDaily,
  };

  if (!fs.existsSync(realCacheDir)) {
    fs.mkdirSync(realCacheDir, { recursive: true });
  }
  fs.writeFileSync(cachePath, JSON.stringify(dataset), "utf-8");
  console.log(
    `[DATA CACHE] Saved ${dataset.sessionCount} complete RTH sessions for ${ticker} to ${path.relative(
      process.cwd(),
      cachePath
    )}`
  );

  return dataset;
}

// ---------------------------------------------------------------------------
// Live-Cached Intraday Walls Loader (Zero Lookahead)
// ---------------------------------------------------------------------------

function loadLiveCachedWallsForTicker(
  realCacheDir: string,
  ticker: string
): Map<string, LiveWallPoint[]> {
  const map = new Map<string, LiveWallPoint[]>();
  if (!fs.existsSync(realCacheDir)) return map;

  const files = fs
    .readdirSync(realCacheDir)
    .filter((f) => /^intraday-\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort();

  for (const file of files) {
    const dateIso = file.slice("intraday-".length, "intraday-".length + 10);
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(realCacheDir, file), "utf-8"));
      const entry = parsed?.tickers?.[ticker];
      if (!entry) continue;
      const rawPts: Array<{
        ts?: number;
        spot?: number;
        callWall?: number;
        cw?: number;
        putWall?: number;
        pw?: number;
        zeroGamma?: number;
        zg?: number;
        king?: number;
      }> = Array.isArray(entry.rthHistory) && entry.rthHistory.length > 0
        ? entry.rthHistory
        : Array.isArray(entry.history)
          ? entry.history
          : [];

      const bounds = getSessionBoundsEt(dateIso);
      const pts: LiveWallPoint[] = [];
      for (const p of rawPts) {
        if (!p || typeof p.ts !== "number" || !(p.ts > 0) || typeof p.spot !== "number" || !(p.spot > 0)) {
          continue;
        }
        const cw = Number(p.callWall ?? p.cw ?? 0);
        const pw = Number(p.putWall ?? p.pw ?? 0);
        const zg = Number(p.zeroGamma ?? p.zg ?? 0);
        if (!(cw > pw && pw > 0)) continue;
        const { date: ptDate, totalMinutes: ptMins } = parseEtMinutes(p.ts);
        if (ptDate !== dateIso) continue;
        if (ptMins < bounds.rthOpenMins || ptMins >= bounds.rthCloseMins) continue;
        pts.push({
          ts: p.ts,
          spot: p.spot,
          callWall: cw,
          putWall: pw,
          zeroGamma: zg > 0 ? zg : Number(((cw + pw) / 2).toFixed(2)),
          king: typeof p.king === "number" && p.king > 0 ? p.king : undefined,
        });
      }
      if (pts.length > 0) {
        pts.sort((a, b) => a.ts - b.ts);
        map.set(dateIso, pts);
      }
    } catch {
      // Ignore corrupt intraday cache file
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// Synthetic BS Option Chain Generator & Counterfactual Budget Router
// ---------------------------------------------------------------------------

function buildBsOptionChainForBar(params: {
  ticker: string;
  sessionDate: string;
  barTsSec: number;
  evalSpot: number;
  atmIv: number;
  activePos: OptionTradePosition | null;
  activePosAtmIv?: number;
}): NormalizedOptionContract[] {
  const { ticker, sessionDate, barTsSec, evalSpot, atmIv, activePos, activePosAtmIv } = params;
  const strikeStep = evalSpot < 250 ? 0.5 : 1;
  const contracts: NormalizedOptionContract[] = [];
  const includedKeys = new Set<string>();

  const pushContract = (
    expIso: string,
    strike: number,
    optionType: "C" | "P",
    atmIvOverride?: number
  ) => {
    const key = `${expIso}:${optionType}:${strike}`;
    if (includedKeys.has(key)) return;
    includedKeys.add(key);

    const remainingYears = computeRemainingYearsForExpirationIso(barTsSec * 1000, expIso);
    const quote = priceOptionWithSkew({
      spot: evalSpot,
      strike,
      direction: optionType === "C" ? "LONG" : "SHORT",
      remainingYears,
      atmIv: atmIvOverride ?? atmIv,
    });
    const expCompact = expIso.replace(/-/g, "").slice(2);
    const strikeStr = String(Math.round(strike * 1000)).padStart(8, "0");

    contracts.push({
      symbol: `${ticker}${expCompact}${optionType}${strikeStr}`,
      strike,
      expiration: expIso,
      optionType,
      bid: quote.bid,
      ask: quote.ask,
      last: quote.mid,
      volume: 22_000,
      openInterest: 14_000,
      delta: quote.delta,
      gamma: quote.gamma,
      theta: quote.thetaPerDay,
      vega: 0.1,
      iv: quote.iv,
      percentChange: 0,
      quoteSource: "DELAYED_CBOE",
    });
  };

  if (activePos && activePos.strike > 0 && activePos.expiration) {
    const optType: "C" | "P" = activePos.contractType === "CALL" ? "C" : "P";
    const anchorAtmIv =
      typeof activePosAtmIv === "number" && activePosAtmIv >= 0.08 && activePosAtmIv <= 2.5
        ? activePosAtmIv
        : atmIv;
    pushContract(activePos.expiration, activePos.strike, optType, anchorAtmIv);
  }

  const baseCallStrike = Math.ceil(evalSpot / strikeStep) * strikeStep;
  const basePutStrike = Math.floor(evalSpot / strikeStep) * strikeStep;

  for (const dteSessions of [0, 1, 2]) {
    const expIso = addNyseTradingDaysIso(sessionDate, dteSessions);
    for (let step = -3; step <= 18; step++) {
      const callStrike = Number((baseCallStrike + step * strikeStep).toFixed(2));
      if (callStrike > 0) pushContract(expIso, callStrike, "C");
      const putStrike = Number((basePutStrike - step * strikeStep).toFixed(2));
      if (putStrike > 0) pushContract(expIso, putStrike, "P");
    }
  }

  return contracts;
}

/**
 * Counterfactual single-leg budget router for EXP_D ($200 / $250 caps).
 * Prioritizes 1-2 DTE within the requested |delta| band (0.30-0.45Δ or 0.35-0.48Δ),
 * falling back to 0DTE under the same cap only if no 1-2 DTE contract qualifies.
 * Preserves all spread (<= 24%), expired-contract, early-close 0DTE, and wall bounds.
 */
function selectBudgetCounterfactualContract(params: {
  ticker: string;
  contractType: "CALL" | "PUT";
  spotPrice: number;
  target1Spot: number;
  target2Spot: number;
  stopLossSpot: number;
  contracts: NormalizedOptionContract[];
  nowEt: Date;
  sessionDate: string;
  callWall: number;
  putWall: number;
  outlayCapDollars: number;
  minDelta: number;
  maxDelta: number;
}): SelectedOptionContract | null {
  const {
    ticker,
    contractType,
    spotPrice,
    target1Spot,
    target2Spot,
    stopLossSpot,
    contracts,
    nowEt,
    sessionDate,
    callWall,
    putWall,
    outlayCapDollars,
    minDelta,
    maxDelta,
  } = params;

  const isCall = contractType === "CALL";
  const typeLetter = isCall ? "C" : "P";
  const maxAsk = Number((outlayCapDollars / 100).toFixed(2));
  const sessionBounds = getSessionBoundsEt(sessionDate);
  const etTime = getNowEtTime(nowEt);
  const minsRemaining = getRemainingRthMinutes(etTime.totalMinutes, sessionBounds);
  const isShortHorizon0Dte = sessionBounds.isEarlyClose || minsRemaining <= OTM_0DTE_BAN_REM_MINS;

  interface ScoredCandidate {
    c: NormalizedOptionContract;
    dteSessions: number;
    expHuman: string;
    robinhoodExp: string;
    robinhoodTab: string;
    dteCal: number;
    bid: number;
    ask: number;
    mid: number;
    absDelta: number;
    score: number;
  }

  const multiDtePool: ScoredCandidate[] = [];
  const zeroDteFallbackPool: ScoredCandidate[] = [];

  for (const c of contracts) {
    if (c.optionType !== typeLetter) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(c.expiration) || c.expiration < sessionDate) continue;
    const dteSessions = countTradingSessionsBetween(sessionDate, c.expiration);
    if (dteSessions < 0) continue;

    const ask = typeof c.ask === "number" && c.ask > 0 ? c.ask : getContractMidPrice(c);
    const bid = typeof c.bid === "number" && c.bid > 0 ? c.bid : 0;
    if (ask < 0.15 || ask > maxAsk || bid <= 0 || bid > ask) continue;
    const spreadPct = (ask - bid) / ask;
    if (spreadPct > 0.24) continue;

    const absDelta = typeof c.delta === "number" && Number.isFinite(c.delta) ? Math.abs(c.delta) : 0;
    if (absDelta < minDelta || absDelta > maxDelta) continue;

    // Wall ceiling/floor bounds
    if (isCall && callWall > spotPrice && c.strike > callWall) continue;
    const putFloorBuf = Math.max(0.5, spotPrice * 0.0027);
    if (!isCall && putWall > 0 && putWall < spotPrice && c.strike < putWall - putFloorBuf) continue;

    // 0DTE late-session & early-close guards
    if (dteSessions === 0) {
      if (sessionBounds.isEarlyClose) continue;
      if (isShortHorizon0Dte) {
        const strict = minsRemaining <= STRICT_OTM_0DTE_BAN_REM_MINS;
        const banned = strict
          ? isCall
            ? c.strike > spotPrice
            : c.strike < spotPrice
          : isCall
            ? c.strike > Math.ceil(spotPrice)
            : c.strike < Math.floor(spotPrice);
        if (banned) continue;
      }
      if (ask < 0.45) continue;
    }

    const mid = Number(((bid + ask) / 2).toFixed(2));
    const { expHuman, robinhoodExp, robinhoodTab, dte: dteCal } = formatExpirationHuman(c.expiration, sessionDate);
    const gamma = Math.max(0, c.gamma ?? 0);
    const thetaAbs = Math.max(0.01, Math.abs(c.theta ?? 0.15));
    const gammaThetaRatio = gamma / thetaAbs;
    const deltaCenter = (minDelta + maxDelta) / 2;
    const deltaFit = 1 - Math.abs(absDelta - deltaCenter) / Math.max(0.05, maxDelta - minDelta);
    const spreadPenalty = spreadPct * 35;
    // Prefer 1 DTE over 2 DTE slightly for responsiveness, and high Gamma/|Theta| + tight spread
    const dteBonus = dteSessions === 1 ? 10 : dteSessions === 2 ? 7 : 0;
    const score = deltaFit * 40 + Math.min(30, gammaThetaRatio * 18) + dteBonus - spreadPenalty;

    const item: ScoredCandidate = {
      c,
      dteSessions,
      expHuman,
      robinhoodExp,
      robinhoodTab,
      dteCal,
      bid,
      ask,
      mid,
      absDelta,
      score,
    };

    if (dteSessions >= 1) multiDtePool.push(item);
    else zeroDteFallbackPool.push(item);
  }

  const pool = multiDtePool.length > 0 ? multiDtePool : zeroDteFallbackPool;
  if (pool.length === 0) return null;
  pool.sort((a, b) => b.score - a.score);
  const chosen = pool[0];

  const entryAsk = chosen.ask;
  const totalOutlay = Number((entryAsk * 100).toFixed(2));
  if (totalOutlay > outlayCapDollars) return null;

  const tYears = computeRemainingYearsForExpirationIso(nowEt.getTime(), chosen.c.expiration);
  const solvedIv = Math.max(
    MIN_REALISTIC_OPTION_IV,
    solveImpliedVol(chosen.mid, spotPrice, chosen.c.strike, tYears, isCall)
  );
  const t1Est = Number(Math.max(0.05, repriceOptionBS(target1Spot, chosen.c.strike, tYears, solvedIv, isCall)).toFixed(2));
  const t2Est = Number(Math.max(t1Est, repriceOptionBS(target2Spot, chosen.c.strike, tYears, solvedIv, isCall)).toFixed(2));
  const slEst = Number(Math.max(0.05, repriceOptionBS(stopLossSpot, chosen.c.strike, tYears, solvedIv, isCall)).toFixed(2));

  return {
    symbol: chosen.c.symbol,
    strike: chosen.c.strike,
    expiration: chosen.c.expiration,
    expHuman: chosen.expHuman,
    robinhoodExp: chosen.robinhoodExp,
    robinhoodTab: chosen.robinhoodTab,
    dte: chosen.dteCal,
    contractType,
    contractLabel: `${ticker} $${chosen.c.strike} ${contractType} (${chosen.dteSessions}DTE)`,
    optionBid: chosen.bid,
    optionAsk: entryAsk,
    optionMid: chosen.mid,
    delta: chosen.absDelta,
    contractsQty: 1,
    totalOutlay,
    estTp1Mid: t1Est,
    estTp2Mid: t2Est,
    estStopMid: slEst,
    tp1Pct: Math.round(((t1Est - entryAsk) / Math.max(0.01, entryAsk)) * 100),
    tp2Pct: Math.round(((t2Est - entryAsk) / Math.max(0.01, entryAsk)) * 100),
    entryIv: Number(solvedIv.toFixed(4)),
    entryTYears: tYears,
  };
}

// ---------------------------------------------------------------------------
// Classification & Attribution Bucketing Helpers
// ---------------------------------------------------------------------------

function resolveCausalPriorVix(vixDaily: Record<string, number>, sessionDate: string): number | null {
  const dates = Object.keys(vixDaily).filter((d) => d < sessionDate).sort();
  if (dates.length === 0) return null;
  const val = vixDaily[dates[dates.length - 1]];
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : null;
}

function classifyVixBucket(vix: number | null): VixBucket {
  if (vix === null || !Number.isFinite(vix)) return "Unknown";
  if (vix < 15) return "< 15";
  if (vix <= 20) return "15-20";
  return "> 20";
}

function classifyVixXrayBucket(vix: number | null): VixXrayBucket {
  if (vix === null || !Number.isFinite(vix)) return "Unknown";
  if (vix < 14) return "< 14";
  if (vix < 17) return "14-17";
  if (vix <= 20) return "17-20";
  return "> 20";
}

/**
 * Evaluates strictly forward spot-edge outcomes from bar (entryIdx + 1) through RTH session end
 * using pessimistic intrabar ordering (adverse -1.0x ATR checked BEFORE favorable +1.0x / +1.5x ATR).
 */
function evaluateForwardSpotAtrEdge(params: {
  sessionBars: Bar5m[];
  entryIdx: number;
  entrySpot: number;
  entryAtr5m: number;
  direction: "CALL" | "PUT";
}): { hit1xBeforeNeg1x: boolean; hit1_5xBeforeNeg1x: boolean } {
  const { sessionBars, entryIdx, entrySpot, entryAtr5m, direction } = params;
  const atr = Math.max(0.05, entryAtr5m > 0 ? entryAtr5m : entrySpot * 0.0015);
  const isCall = direction === "CALL";
  const stopSpot = isCall ? entrySpot - atr : entrySpot + atr;
  const target1x = isCall ? entrySpot + atr : entrySpot - atr;
  const target1_5x = isCall ? entrySpot + 1.5 * atr : entrySpot - 1.5 * atr;

  let hit1x: boolean | null = null;
  let hit1_5x: boolean | null = null;

  for (let i = Math.max(0, entryIdx) + 1; i < sessionBars.length; i++) {
    const b = sessionBars[i];
    const hitAdverse = isCall ? b.low <= stopSpot : b.high >= stopSpot;
    const reached1x = isCall ? b.high >= target1x : b.low <= target1x;
    const reached1_5x = isCall ? b.high >= target1_5x : b.low <= target1_5x;

    // Pessimistic intrabar ordering: adverse stop checked FIRST
    if (hitAdverse) {
      if (hit1x === null) hit1x = false;
      if (hit1_5x === null) hit1_5x = false;
      break;
    }
    if (hit1x === null && reached1x) hit1x = true;
    if (hit1_5x === null && reached1_5x) hit1_5x = true;
    if (hit1x !== null && hit1_5x !== null) break;
  }

  return {
    hit1xBeforeNeg1x: hit1x === true,
    hit1_5xBeforeNeg1x: hit1_5x === true,
  };
}

function computeCausalDailySma10Map(rawBars: Array<Omit<Bar5m, "sma34">>): Map<string, number> {
  const closeByDate = new Map<string, number>();
  for (const b of rawBars) {
    const bounds = getSessionBoundsEt(b.date);
    if (b.totalMinutes >= bounds.rthOpenMins && b.totalMinutes <= bounds.eodFlatMins) {
      closeByDate.set(b.date, b.close);
    }
  }
  const allDates = Array.from(closeByDate.keys()).sort();
  const smaMap = new Map<string, number>();
  for (let i = 0; i < allDates.length; i++) {
    const start = Math.max(0, i - 10);
    const priorCloses: number[] = [];
    for (let k = start; k < i; k++) {
      priorCloses.push(closeByDate.get(allDates[k])!);
    }
    if (priorCloses.length > 0) {
      const avg = priorCloses.reduce((s, v) => s + v, 0) / priorCloses.length;
      smaMap.set(allDates[i], Number(avg.toFixed(2)));
    }
  }
  return smaMap;
}

function computeOpening30mRangePctMap(sessions: Map<string, Bar5m[]>): Map<string, number> {
  const out = new Map<string, number>();
  for (const [date, bars] of Array.from(sessions.entries())) {
    if (bars.length === 0) continue;
    const orBars = bars.filter((b) => b.totalMinutes >= 570 && b.totalMinutes < 600);
    const refBars = orBars.length > 0 ? orBars : bars.slice(0, Math.min(6, bars.length));
    const openPx = refBars[0].open;
    if (!(openPx > 0)) continue;
    const hi = Math.max(...refBars.map((b) => b.high));
    const lo = Math.min(...refBars.map((b) => b.low));
    out.set(date, Number((((hi - lo) / openPx) * 100).toFixed(4)));
  }
  return out;
}

function classifyTimeWindow(etMins: number): TimeWindowBucket {
  if (etMins < 630) return "09:35-10:30";
  if (etMins < 720) return "10:30-12:00";
  return "12:00-14:30";
}

function classifySetupBucket(setupName: string, tradeIndexInDay: number): SetupBucket {
  if (tradeIndexInDay >= 2 || /Leg-2/i.test(setupName)) {
    return "Leg-2";
  }
  if (/Advection/i.test(setupName)) {
    return "Advection";
  }
  if (/Zero-Gamma|Bearish Open/i.test(setupName)) {
    return "Zero-Gamma Flip";
  }
  if (/King Magnet/i.test(setupName)) {
    return "King Magnet";
  }
  return "Bounce/Rejection";
}

function classifyLagBucket(lagMins: number): LagBucket {
  if (lagMins <= 15) return "<= 15m";
  if (lagMins <= 30) return "15-30m";
  return "> 30m";
}

function normalizeAlphaVetoCategory(reason: string | null | undefined): string {
  if (!reason) return "UNKNOWN";
  if (reason.startsWith("REGIME_VETO:")) {
    if (reason.includes("Weak PDE advection")) return "REGIME_VETO: Weak PDE advection (|Pe| < 1.20)";
    if (reason.includes("Compressed intraday volatility")) return "REGIME_VETO: Compressed intraday volatility";
    if (reason.includes("Compressed wall corridor")) return "REGIME_VETO: Compressed wall corridor";
    return "REGIME_VETO: Other stand-aside";
  }
  if (reason.startsWith("WEAK_ALPHA_CONFLUENCE")) return "WEAK_ALPHA_CONFLUENCE (flux < 0.45 or score < 0.55)";
  if (reason.startsWith("LOW_WIN_RATE")) return "LOW_WIN_RATE (Posterior priors feedback lockout)";
  if (reason.startsWith("NEGATIVE_OR_WEAK_EXPECTANCY")) return "NEGATIVE_OR_WEAK_EXPECTANCY (Posterior priors feedback lockout)";
  if (reason.startsWith("RR_BELOW_1_5")) return "RR_BELOW_1_5";
  return reason.slice(0, 52);
}

function isFeedbackOnlyAlphaVeto(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return reason.startsWith("LOW_WIN_RATE") || reason.startsWith("NEGATIVE_OR_WEAK_EXPECTANCY");
}

function computeGroupStats(label: string, trades: AuditedTrade[]): GroupStats {
  const n = trades.length;
  if (n === 0) {
    return {
      label,
      trades: 0,
      wins: 0,
      losses: 0,
      winRatePct: 0,
      netDollars: 0,
      avgWinR: 0,
      avgWinPct: 0,
      avgLossR: 0,
      avgLossPct: 0,
      profitFactor: null,
      expectancyR: 0,
      maxDrawdownDollars: 0,
    };
  }

  let wins = 0;
  let losses = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let sumWinR = 0;
  let sumWinPct = 0;
  let sumLossR = 0;
  let sumLossPct = 0;
  let sumR = 0;
  let equity = 0;
  let peak = 0;
  let maxDd = 0;

  for (const t of trades) {
    sumR += t.rMultiple;
    equity += t.pnlDollars;
    if (equity > peak) peak = equity;
    maxDd = Math.max(maxDd, peak - equity);

    if (t.pnlDollars > 0) {
      wins++;
      grossWin += t.pnlDollars;
      sumWinR += t.rMultiple;
      sumWinPct += t.pnlOptionPct;
    } else {
      losses++;
      grossLoss += Math.abs(t.pnlDollars);
      sumLossR += t.rMultiple;
      sumLossPct += t.pnlOptionPct;
    }
  }

  return {
    label,
    trades: n,
    wins,
    losses,
    winRatePct: Number(((wins / n) * 100).toFixed(1)),
    netDollars: Number(equity.toFixed(2)),
    avgWinR: wins > 0 ? Number((sumWinR / wins).toFixed(2)) : 0,
    avgWinPct: wins > 0 ? Number((sumWinPct / wins).toFixed(1)) : 0,
    avgLossR: losses > 0 ? Number((sumLossR / losses).toFixed(2)) : 0,
    avgLossPct: losses > 0 ? Number((sumLossPct / losses).toFixed(1)) : 0,
    profitFactor: grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? Infinity : 0,
    expectancyR: Number((sumR / n).toFixed(2)),
    maxDrawdownDollars: Number(maxDd.toFixed(2)),
  };
}

// ---------------------------------------------------------------------------
// Controlled Zero-Lookahead Single-Experiment Replay Engine
// ---------------------------------------------------------------------------

interface SharedReplayData {
  ticker: string;
  dataset: CachedBacktestDataset;
  sessions: Map<string, Bar5m[]>;
  orderedDates: string[];
  isDates: Set<string>;
  oosDates: Set<string>;
  liveWallsByDate: Map<string, LiveWallPoint[]>;
  sma10DailyByDate: Map<string, number>;
  or30RangePctByDate: Map<string, number>;
  enriched5m: ReturnType<typeof enrichBarsWithRsiAndMacd<Bar5m>>;
  sig5m: ReturnType<typeof detectGlobalPivotSignals>;
  enriched30m: ReturnType<typeof enrichBarsWithRsiAndMacd>;
  sig30m: ReturnType<typeof detectGlobalPivotSignals>;
}

function recordAlphaVeto(funnel: GateFunnelStats, reason: string | null | undefined, split: "IS" | "OOS"): void {
  const cat = normalizeAlphaVetoCategory(reason);
  if (!funnel.alphaVetoReasons[cat]) {
    funnel.alphaVetoReasons[cat] = { is: 0, oos: 0 };
  }
  if (split === "IS") funnel.alphaVetoReasons[cat].is++;
  else funnel.alphaVetoReasons[cat].oos++;
}

async function runExperimentSimulation(
  shared: SharedReplayData,
  config: ExperimentConfig
): Promise<SimulationOutput> {
  const {
    ticker,
    dataset,
    sessions,
    orderedDates,
    isDates,
    oosDates,
    liveWallsByDate,
    enriched5m,
    sig5m,
    enriched30m,
    sig30m,
  } = shared;

  const tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), `hyperion-audit100-${ticker}-${config.id}-`));
  const prevCacheEnv = process.env.HYPERION_CACHE_DIR;
  const prevDiscordEnv = process.env.DISCORD_WEBHOOK_URL;
  process.env.HYPERION_CACHE_DIR = tempCacheDir;
  delete process.env.DISCORD_WEBHOOK_URL;
  resetPersistenceMemCachesForTests();

  const causalPriors: AlphaPriorsState = cloneDefaultAlphaPriors();
  writeAlphaPriorsSync(causalPriors);

  const allTrades: AuditedTrade[] = [];
  const invariants: InvariantAudit = {
    outlayViolations: 0,
    qtyViolations: 0,
    overlappingViolations: 0,
    entryOutsideRthWindowViolations: 0,
    exitPastMocViolations: 0,
    expiredContractViolations: 0,
    discordDispatchViolations: 0,
  };
  const gateFunnel: GateFunnelStats = {
    firewallBlocks: 0,
    candidateBtoIS: 0,
    candidateBtoOOS: 0,
    rrFailIS: 0,
    rrFailOOS: 0,
    alphaVetoIS: 0,
    alphaVetoOOS: 0,
    calibVetoIS: 0,
    calibVetoOOS: 0,
    lagVetoIS: 0,
    lagVetoOOS: 0,
    proxyZgVetoIS: 0,
    proxyZgVetoOOS: 0,
    tollVetoIS: 0,
    tollVetoOOS: 0,
    fragVetoIS: 0,
    fragVetoOOS: 0,
    deltaVetoIS: 0,
    deltaVetoOOS: 0,
    contractFailIS: 0,
    contractFailOOS: 0,
    executedIS: 0,
    executedOOS: 0,
    alphaVetoReasons: {},
  };

  let sessionsWithLiveWalls = 0;
  let sessionsWithProxyOnly = 0;
  let priorDayClose = 0;

  const origWarn = console.warn;
  console.warn = (...warnArgs: unknown[]) => {
    const msg = String(warnArgs[0] ?? "");
    if (msg.includes("[FIREWALL]")) {
      gateFunnel.firewallBlocks++;
      return;
    }
    origWarn(...warnArgs);
  };

  const commitManualClose = (params: {
    store: DailyTradeStore;
    pos: OptionTradePosition;
    bar: Bar5m;
    exitSpot: number;
    exitFillBid: number;
    reason: string;
  }): OptionTradePosition => {
    const { store, pos, bar, exitSpot, exitFillBid, reason } = params;
    const isCall = pos.contractType === "CALL";
    const entryAsk = pos.btoOptionAsk ?? pos.optionAsk ?? pos.btoOptionMid;
    const spotMovePct = isCall
      ? ((exitSpot - pos.btoSpotPrice) / Math.max(0.01, pos.btoSpotPrice)) * 100
      : ((pos.btoSpotPrice - exitSpot) / Math.max(0.01, pos.btoSpotPrice)) * 100;
    const clampedFill = Number(Math.max(0.01, exitFillBid).toFixed(2));
    const optPnlPct = Number((((clampedFill - entryAsk) / Math.max(0.01, entryAsk)) * 100).toFixed(2));

    pos.status = "CLOSED";
    pos.remainingQty = 0;
    pos.closedAt = bar.timeEt;
    pos.closedTs = bar.ts;
    pos.btoOptionAsk = entryAsk;
    pos.closedSpotPrice = Number(exitSpot.toFixed(2));
    pos.closedOptionBid = clampedFill;
    pos.closedOptionMid = clampedFill;
    pos.exitQuoteSource = "DELAYED_CBOE_BID";
    pos.exitReason = reason;
    pos.pnlSpotPct = Number(spotMovePct.toFixed(2));
    pos.pnlOptionPct = optPnlPct;

    store.closedPositions.unshift(pos);
    delete store.activePositions[ticker];
    saveTradeStore(store);
    return pos;
  };

  try {
    for (const date of orderedDates) {
      const sessionBars = sessions.get(date)!;
      const bounds = getSessionBoundsEt(date);
      const split: "IS" | "OOS" = isDates.has(date) ? "IS" : "OOS";
      const liveSnaps = liveWallsByDate.get(date) ?? [];
      if (liveSnaps.length > 0) sessionsWithLiveWalls++;
      else sessionsWithProxyOnly++;

      const vixPrior = resolveCausalPriorVix(dataset.vixDaily, date);
      const vixBucket = classifyVixBucket(vixPrior);
      const vixXrayBucket = classifyVixXrayBucket(vixPrior);
      const sma10Daily = shared.sma10DailyByDate.get(date) ?? null;
      const or30RangePct = shared.or30RangePctByDate.get(date) ?? null;
      const vixScale = ticker === "QQQ" ? 1.18 : 1.0;
      const causalVixIv =
        vixPrior !== null ? Math.max(0.09, Math.min(0.85, (vixPrior / 100) * vixScale)) : undefined;

      const unifiedBars = sessionBars.map((b) => ({
        timestampMs: b.ts * 1000,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      }));

      const firstLiveSnapAtOpen =
        liveSnaps.length > 0 && liveSnaps[0].ts <= sessionBars[0].ts + 300 ? liveSnaps[0] : null;
      const initialEmHalf = causalVixIv
        ? Math.max(sessionBars[0].open * 0.0065, sessionBars[0].open * (causalVixIv / Math.sqrt(252)))
        : Math.max(sessionBars[0].open * 0.0065, sessionBars[0].open * 0.010);
      const openingStructuralNodes: StructuralFlowNodes = {
        floorNode: firstLiveSnapAtOpen
          ? firstLiveSnapAtOpen.putWall
          : Math.floor(sessionBars[0].open - initialEmHalf),
        ceilingNode: firstLiveSnapAtOpen
          ? firstLiveSnapAtOpen.callWall
          : Math.ceil(sessionBars[0].open + initialEmHalf),
        zeroGamma: firstLiveSnapAtOpen
          ? firstLiveSnapAtOpen.zeroGamma
          : priorDayClose > 0
            ? priorDayClose
            : sessionBars[0].open,
      };

      const sessionFlow = computeBarFlowGammaVwapSeries(
        sessionBars.map((b) => ({
          timestamp: b.ts,
          etMins: b.totalMinutes,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
          volume: b.volume,
        })),
        undefined,
        openingStructuralNodes
      );

      const initStore: DailyTradeStore = {
        date,
        activePositions: {},
        closedPositions: [],
        alerts: [],
        prevSpotPrices: priorDayClose > 0 ? { [ticker]: priorDayClose } : {},
        backfilledTickers: { [ticker]: true },
      };
      saveTradeStore(initStore);

      let lastBullVwapCrossTs = sessionBars[0].ts;
      let lastBearVwapCrossTs = sessionBars[0].ts;
      let lastBull5mTurnTs = sessionBars[0].ts;
      let lastBear5mTurnTs = sessionBars[0].ts;
      let runningHigh = sessionBars[0].high;
      let runningLow = sessionBars[0].low;
      let liveSnapCursor = -1;

      const openMeta = new Map<
        string,
        {
          tradeIndexInDay: number;
          entryLagMins: number;
          peakOptionMfePct: number;
          wallSource: "LIVE_CACHE" | "PROXY";
          entryEtMins: number;
          dteSessions: number;
          entryAtmIv: number;
          entryIdx: number;
          entryAtr5m: number;
          entryDelta: number;
          entrySpreadPct: number;
          entrySpreadDollars: number;
          entryThetaPerDay: number;
        }
      >();
      let dayTradeSeq = 0;

      const recordClosedTrade = (
        closedPos: OptionTradePosition,
        bar: Bar5m,
        wallSource: "LIVE_CACHE" | "PROXY",
        intrabarAdverseStopTriggered: boolean
      ) => {
        const meta = openMeta.get(closedPos.id);
        const pnl = computeTradeRealizedPnl(closedPos);
        const exitEt = parseEtMinutes(closedPos.closedTs ?? bar.ts);
        if (exitEt.totalMinutes > bounds.eodFlatMins) {
          invariants.exitPastMocViolations++;
        }
        const finalPeakMfe = Number(
          Math.max(
            meta?.peakOptionMfePct ?? 0,
            closedPos.peakOptionPnlPct ?? 0,
            !intrabarAdverseStopTriggered ? pnl.pnlOptionPct : 0
          ).toFixed(1)
        );
        const entryEtMins = meta?.entryEtMins ?? parseEtMinutes(closedPos.openedTs ?? bar.ts).totalMinutes;
        const tradeIdx = meta?.tradeIndexInDay ?? 1;
        const dteSessions = meta?.dteSessions ?? Math.max(0, countTradingSessionsBetween(date, closedPos.expiration));
        const lagMins = meta?.entryLagMins ?? 0;
        const entryIdx = meta?.entryIdx ?? 1;
        const entryAtr5m =
          meta?.entryAtr5m ??
          (typeof closedPos.atr5m === "number" && closedPos.atr5m > 0
            ? closedPos.atr5m
            : closedPos.btoSpotPrice * 0.0015);
        const spotEdge = evaluateForwardSpotAtrEdge({
          sessionBars,
          entryIdx,
          entrySpot: closedPos.btoSpotPrice,
          entryAtr5m,
          direction: closedPos.contractType,
        });
        const trendAligned: AuditedTrade["trendAligned"] =
          sma10Daily === null
            ? "Unknown"
            : closedPos.contractType === "CALL"
              ? closedPos.btoSpotPrice >= sma10Daily
                ? "With SMA10_daily"
                : "Counter-Trend"
              : closedPos.btoSpotPrice <= sma10Daily
                ? "With SMA10_daily"
                : "Counter-Trend";
        const holdMins = Math.max(
          0,
          Math.round(((closedPos.closedTs ?? bar.ts) - (closedPos.openedTs ?? bar.ts)) / 60)
        );

        allTrades.push({
          id: closedPos.id,
          date,
          split,
          ticker,
          direction: closedPos.contractType,
          setupName: closedPos.setupName,
          setupBucket: classifySetupBucket(closedPos.setupName, tradeIdx),
          tradeIndexInDay: tradeIdx,
          entryTimeEt: closedPos.openedAt,
          exitTimeEt: closedPos.closedAt ?? bar.timeEt,
          entryEtMins,
          exitEtMins: exitEt.totalMinutes,
          timeWindow: classifyTimeWindow(entryEtMins),
          dteSessions,
          dteBucket: dteSessions === 0 ? "0DTE" : "1-2 DTE",
          expiration: closedPos.expiration,
          strike: closedPos.strike,
          contractLabel: closedPos.contractLabel,
          contractsQty: closedPos.contractsQty,
          outlay: pnl.outlay,
          entrySpot: closedPos.btoSpotPrice,
          exitSpot: closedPos.closedSpotPrice ?? bar.close,
          entryAsk: pnl.entryPrice,
          exitBid: pnl.exitPrice,
          entryDelta: Number((meta?.entryDelta ?? 0.3).toFixed(3)),
          entrySpreadPct: Number((meta?.entrySpreadPct ?? 0).toFixed(1)),
          entrySpreadDollars: Number((meta?.entrySpreadDollars ?? 0.02).toFixed(2)),
          entryThetaPerDay: Number((meta?.entryThetaPerDay ?? -0.15).toFixed(4)),
          holdMins,
          pnlDollars: pnl.realizedDollarPnl,
          pnlOptionPct: pnl.pnlOptionPct,
          rMultiple: pnl.rMultiple,
          exitReason: closedPos.exitReason ?? "CLOSED",
          won: pnl.realizedDollarPnl > 0,
          vixPriorClose: vixPrior,
          vixBucket,
          vixXrayBucket,
          entryLagMins: lagMins,
          lagBucket: classifyLagBucket(lagMins),
          peakOptionMfePct: finalPeakMfe,
          wallSource: meta?.wallSource ?? wallSource,
          entryRegime: closedPos.entryRegime ?? "UNKNOWN",
          entryAtr5m: Number(entryAtr5m.toFixed(4)),
          spotHit1xBeforeNeg1x: spotEdge.hit1xBeforeNeg1x,
          spotHit1_5xBeforeNeg1x: spotEdge.hit1_5xBeforeNeg1x,
          sma10Daily,
          trendAligned,
          or30RangePct,
        });
      };

      for (let idx = 1; idx < sessionBars.length; idx++) {
        const bar = sessionBars[idx];
        const prevBar = sessionBars[idx - 1];
        const flowSnap = sessionFlow[idx] ?? null;
        const prevFlowSnap = sessionFlow[idx - 1] ?? null;

        runningHigh = Math.max(runningHigh, bar.high);
        runningLow = Math.min(runningLow, bar.low);

        const curVwap = flowSnap?.flowVwap ?? bar.sma34;
        const prevVwap = prevFlowSnap?.flowVwap ?? prevBar.sma34;
        if (prevBar.close <= prevVwap && bar.close > curVwap) lastBullVwapCrossTs = bar.ts;
        if (prevBar.close >= prevVwap && bar.close < curVwap) lastBearVwapCrossTs = bar.ts;

        const prev2Bar = idx >= 2 ? sessionBars[idx - 2] : prevBar;
        if (bar.close > bar.open && (bar.low <= prevBar.low || prevBar.close < prevBar.open) && bar.close > prevBar.open) {
          if (prevBar.low <= prev2Bar.low || prevBar.close <= prevBar.open) lastBull5mTurnTs = bar.ts;
        }
        if (bar.close < bar.open && (bar.high >= prevBar.high || prevBar.close > prevBar.open) && bar.close < prevBar.open) {
          if (prevBar.high >= prev2Bar.high || prevBar.close >= prevBar.open) lastBear5mTurnTs = bar.ts;
        }

        while (liveSnapCursor + 1 < liveSnaps.length && liveSnaps[liveSnapCursor + 1].ts <= bar.ts) {
          liveSnapCursor++;
        }
        const liveSnap = liveSnapCursor >= 0 ? liveSnaps[liveSnapCursor] : null;
        const wallSource: "LIVE_CACHE" | "PROXY" = liveSnap ? "LIVE_CACHE" : "PROXY";

        const strikeStep = bar.close < 250 ? 0.5 : 1;
        const emHalf = causalVixIv
          ? Math.max(bar.close * 0.0065, sessionBars[0].open * (causalVixIv / Math.sqrt(252)))
          : Math.max(bar.close * 0.0065, sessionBars[0].open * 0.010);
        const dailyEm = {
          low: Number((sessionBars[0].open - emHalf).toFixed(2)),
          high: Number((sessionBars[0].open + emHalf).toFixed(2)),
        };

        const proxyPutWall = Number((Math.floor(Math.min(runningLow, dailyEm.low) / strikeStep) * strikeStep).toFixed(2));
        const proxyCallWall = Number((Math.ceil(Math.max(runningHigh, dailyEm.high) / strikeStep) * strikeStep).toFixed(2));
        const proxyZeroGamma =
          flowSnap?.flowVwap && flowSnap.flowVwap > 0
            ? flowSnap.flowVwap
            : priorDayClose > 0
              ? priorDayClose
              : bar.sma34;

        const barCallWall = liveSnap ? liveSnap.callWall : proxyCallWall;
        const barPutWall = liveSnap ? liveSnap.putWall : proxyPutWall;
        const barZeroGamma = liveSnap ? liveSnap.zeroGamma : proxyZeroGamma;
        const barFilteredKing =
          liveSnap?.king && Math.abs(liveSnap.king - bar.close) / Math.max(1, bar.close) <= 0.015
            ? liveSnap.king
            : undefined;
        const barAllExpKing = liveSnap?.king;
        const barBookCenter = Number(((barCallWall + barPutWall) / 2).toFixed(2));
        const barNetGex =
          bar.close >= barZeroGamma
            ? Math.abs(bar.close - barZeroGamma) * 12
            : -Math.abs(barZeroGamma - bar.close) * 12;

        const div5m = evaluateTfStatusAtTimestamp(enriched5m, sig5m, bar.ts);
        const completed30mCutoffTs = Math.floor(bar.ts / 1800) * 1800 - 1;
        const div30m = evaluateTfStatusAtTimestamp(enriched30m, sig30m, completed30mCutoffTs);

        const atmIv = estimateDynamicAtmIv(unifiedBars, idx, 0.085, causalVixIv);
        const storeBefore = loadTradeStore(date);
        const openPosBefore = storeBefore.activePositions[ticker] ?? null;

        let evalSpot = bar.close;
        let intrabarAdverseStopTriggered = false;
        let barFavOptMfePct = 0;
        let openAtmIv: number | undefined = undefined;

        const latestCandle = {
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          sma34: bar.sma34,
          timestamp: bar.ts,
          prevLow: prevBar.low,
          prevHigh: prevBar.high,
          sessionOpen: sessionBars[0].open,
          flowSnapshot: flowSnap,
        };

        if (openPosBefore) {
          const isCall = openPosBefore.contractType === "CALL";
          const entryAsk = openPosBefore.btoOptionAsk ?? openPosBefore.optionAsk ?? openPosBefore.btoOptionMid;
          const meta = openMeta.get(openPosBefore.id);
          const posAtmIv = meta?.entryAtmIv ?? atmIv;
          openAtmIv = posAtmIv;
          const remYears = computeRemainingYearsForExpirationIso(bar.ts * 1000, openPosBefore.expiration);
          const advSpot = isCall ? bar.low : bar.high;
          const favSpot = isCall ? bar.high : bar.low;
          const advQuote = priceOptionWithSkew({
            spot: advSpot,
            strike: openPosBefore.strike,
            direction: isCall ? "LONG" : "SHORT",
            remainingYears: remYears,
            atmIv: posAtmIv,
          });
          const favQuote = priceOptionWithSkew({
            spot: favSpot,
            strike: openPosBefore.strike,
            direction: isCall ? "LONG" : "SHORT",
            remainingYears: remYears,
            atmIv: posAtmIv,
          });
          barFavOptMfePct = ((Math.max(0.01, favQuote.bid) - entryAsk) / Math.max(0.01, entryAsk)) * 100;

          const heldMins = Math.max(0, (bar.ts - (openPosBefore.openedTs || bar.ts)) / 60);
          const advStopCheck = evaluateOptionRiskStop({
            entryPrice: entryAsk,
            currentPrice: advQuote.bid,
            heldMinutes: heldMins,
            peakPnlPct: openPosBefore.peakOptionPnlPct ?? 0,
            stallMinutes: 999_999,
          });
          if (advStopCheck.triggered) {
            intrabarAdverseStopTriggered = true;
            if (!config.useFrozenEvaluateTradeSignals) {
              evalSpot = advSpot;
            }
          }
        }

        const barContracts = buildBsOptionChainForBar({
          ticker,
          sessionDate: date,
          barTsSec: bar.ts,
          evalSpot,
          atmIv,
          activePos: openPosBefore,
          activePosAtmIv: openAtmIv,
        });

        const evalParams: TradeEvaluationParams = {
          ticker,
          spotPrice: evalSpot,
          prevSpotPrice: prevBar.close,
          callWall: barCallWall,
          putWall: barPutWall,
          zeroGamma: barZeroGamma,
          zeroDteCallWall: barCallWall,
          zeroDtePutWall: barPutWall,
          zeroDteZeroGamma: barZeroGamma,
          dailyExpectedMove: dailyEm,
          filteredKing: barFilteredKing,
          allExpKing: barAllExpKing,
          bookCenter: barBookCenter,
          netGex: barNetGex,
          priorClose: priorDayClose > 0 ? priorDayClose : sessionBars[0].open,
          premarketFlowVwap: priorDayClose > 0 ? priorDayClose : sessionBars[0].open,
          divergence5m: div5m,
          divergence30m: div30m,
          latest5mCandle: latestCandle,
          contracts: barContracts,
          dataSource: "CBOE_MARKET_DATA",
          contractsAlreadyAnchored: true,
          hasLiveStructuralWalls: wallSource === "LIVE_CACHE",
          nowEt: new Date(bar.ts * 1000),
          webhookUrl: undefined,
          isHistoricalBackfill: true,
        };

        // -------------------------------------------------------------------
        // PATH 1: EXACT FROZEN PRODUCTION BASELINE (`evaluateTradeSignals`)
        // -------------------------------------------------------------------
        if (config.useFrozenEvaluateTradeSignals) {
          const res = await evaluateTradeSignals(evalParams);
          const storeAfter = loadTradeStore(date);

          if (storeAfter.dispatchedAlertIds && Object.keys(storeAfter.dispatchedAlertIds).length > 0) {
            invariants.discordDispatchViolations += Object.keys(storeAfter.dispatchedAlertIds).length;
          }
          if (Object.keys(storeAfter.activePositions).length > 1) {
            invariants.overlappingViolations++;
          }

          // Gate funnel & exact scoreSetupExpectancy veto reason probe
          const btoFiredThisBar = res.emittedAlerts.some((a) => a.action === "BUY_TO_OPEN");
          if (
            !openPosBefore &&
            bar.totalMinutes >= bounds.entryStartMins &&
            bar.totalMinutes <= bounds.entryCutoffMins
          ) {
            if (btoFiredThisBar) {
              if (split === "IS") {
                gateFunnel.candidateBtoIS++;
                gateFunnel.executedIS++;
              } else {
                gateFunnel.candidateBtoOOS++;
                gateFunnel.executedOOS++;
              }
            } else if (storeBefore.closedPositions.length < 4) {
              const cloneStore: DailyTradeStore = JSON.parse(JSON.stringify(storeBefore));
              const lastClosedBefore = cloneStore.closedPositions[0];
              const probe = evaluateBtoCandidateSetup({
                normalizedTicker: ticker,
                spotPrice: evalSpot,
                prevSpotPrice: prevBar.close,
                params: evalParams,
                store: cloneStore,
                latest5mCandle: latestCandle,
                divergence5m: div5m,
                divergence30m: div30m,
                etTotalMinutes: bar.totalMinutes,
                nowTs: bar.ts,
                sessionDate: date,
                isPhase2ReclaimWindow: cloneStore.closedPositions.length >= 1,
                lastClosed: lastClosedBefore,
                sameTickerClosedCount: cloneStore.closedPositions.length,
              });
              if (probe.candidateBto) {
                if (split === "IS") gateFunnel.candidateBtoIS++;
                else gateFunnel.candidateBtoOOS++;
                const c = probe.candidateBto;
                const rDist = Math.abs(evalSpot - c.stopLossSpot);
                const t1Dist = Math.abs(c.target1Spot - evalSpot);
                const rr = rDist > 0 ? t1Dist / rDist : 0;
                if (rr < 1.5) {
                  if (split === "IS") gateFunnel.rrFailIS++;
                  else gateFunnel.rrFailOOS++;
                } else {
                  const reg = classifyMarketRegime({
                    spotPrice: evalSpot,
                    callWall: probe.tacticalCw,
                    putWall: probe.tacticalPw,
                    zeroGamma: probe.effectiveZeroGamma,
                    zeroDteKing: barFilteredKing,
                    bookCenter: probe.tacticalBookCenter,
                    flowVwap: probe.effectiveFlowVwap,
                    netGex: probe.resolvedNetGex,
                    flowSnapshot: probe.flowSnap,
                    directionHint: c.contractType,
                    candleHigh: bar.high,
                    candleLow: bar.low,
                  });
                  const sc = scoreSetupExpectancy({
                    direction: c.contractType,
                    setupName: c.setupName,
                    spotPrice: evalSpot,
                    stopLossSpot: c.stopLossSpot,
                    target1Spot: c.target1Spot,
                    target2Spot: c.target2Spot,
                    callWall: probe.tacticalCw,
                    putWall: probe.tacticalPw,
                    zeroGamma: probe.effectiveZeroGamma,
                    zeroDteKing: barFilteredKing,
                    bookCenter: probe.tacticalBookCenter,
                    divergence5m: div5m,
                    divergence30m: div30m,
                    flowSnapshot: probe.flowSnap,
                    regimeClassification: reg,
                    priors: readAlphaPriorsSync(),
                    minExpectancyR:
                      cloneStore.closedPositions.length >= 1 ? LEG2_MIN_EXPECTANCY_R : LEG1_MIN_EXPECTANCY_R,
                  });
                  const cal = await calibrateWalkForwardExpectancy(ticker, date);
                  if (!sc.passesGate) {
                    if (split === "IS") gateFunnel.alphaVetoIS++;
                    else gateFunnel.alphaVetoOOS++;
                    recordAlphaVeto(gateFunnel, sc.rejectionReason, split);
                  } else if (!cal.passesGate) {
                    if (split === "IS") gateFunnel.calibVetoIS++;
                    else gateFunnel.calibVetoOOS++;
                  } else {
                    if (split === "IS") gateFunnel.contractFailIS++;
                    else gateFunnel.contractFailOOS++;
                  }
                }
              }
            }
          }

          if (openPosBefore && storeAfter.activePositions[ticker]?.id === openPosBefore.id) {
            const meta = openMeta.get(openPosBefore.id);
            if (meta) {
              meta.peakOptionMfePct = Number(
                Math.max(meta.peakOptionMfePct, barFavOptMfePct, storeAfter.activePositions[ticker].peakOptionPnlPct ?? 0).toFixed(1)
              );
            }
          }

          const btoAlert = res.emittedAlerts.find((a) => a.action === "BUY_TO_OPEN");
          if (btoAlert && storeAfter.activePositions[ticker]) {
            const opened = storeAfter.activePositions[ticker];
            dayTradeSeq++;
            const isCall = opened.contractType === "CALL";
            const triggerTs = Math.max(
              isCall ? lastBullVwapCrossTs : lastBearVwapCrossTs,
              isCall ? lastBull5mTurnTs : lastBear5mTurnTs
            );
            const entryLagMins = Math.max(0, Math.round((bar.ts - triggerTs) / 60));
            const dteSessions = countTradingSessionsBetween(date, opened.expiration);
            if (opened.contractsQty !== 1) invariants.qtyViolations++;
            if (opened.totalOutlay > config.outlayCapDollars) invariants.outlayViolations++;
            if (bar.totalMinutes < bounds.entryStartMins || bar.totalMinutes > bounds.entryCutoffMins) {
              invariants.entryOutsideRthWindowViolations++;
            }
            if (dteSessions < 0 || opened.expiration < date) invariants.expiredContractViolations++;

            const matchedOpenC = barContracts.find(
              (c) =>
                c.strike === opened.strike &&
                c.expiration === opened.expiration &&
                c.optionType === (opened.contractType === "CALL" ? "C" : "P")
            );
            const openAsk = opened.btoOptionAsk ?? opened.optionAsk ?? opened.btoOptionMid;
            const openBid = opened.optionBid ?? matchedOpenC?.bid ?? Math.max(0.01, openAsk - 0.02);
            const openSpread = Math.max(0.01, openAsk - openBid);
            openMeta.set(opened.id, {
              tradeIndexInDay: dayTradeSeq,
              entryLagMins,
              peakOptionMfePct: 0,
              wallSource,
              entryEtMins: bar.totalMinutes,
              dteSessions,
              entryAtmIv: atmIv,
              entryIdx: idx,
              entryAtr5m:
                typeof opened.atr5m === "number" && opened.atr5m > 0
                  ? opened.atr5m
                  : flowSnap?.atr5m ?? Math.max(0.05, bar.high - bar.low),
              entryDelta: Math.abs(matchedOpenC?.delta ?? 0.3),
              entrySpreadPct: openAsk > 0 ? (openSpread / openAsk) * 100 : 0,
              entrySpreadDollars: openSpread,
              entryThetaPerDay: matchedOpenC?.theta ?? -0.15,
            });
          }

          const stcAlert = res.emittedAlerts.find((a) => a.action === "SELL_TO_CLOSE");
          if (stcAlert && openPosBefore) {
            const closedPos = storeAfter.closedPositions.find((p) => p.id === openPosBefore.id);
            if (closedPos) {
              recordClosedTrade(closedPos, bar, wallSource, intrabarAdverseStopTriggered);
            }
          }
          continue;
        }

        // -------------------------------------------------------------------
        // PATH 2: CONTROLLED ABLATION ENGINE (Reuses exact lib/ primitives)
        // -------------------------------------------------------------------
        const store = loadTradeStore(date);
        const nowDate = new Date(bar.ts * 1000);
        const etTime = getNowEtTime(nowDate);
        const emittedAlerts: TradeLifecycleAlert[] = [];
        let activePos: OptionTradePosition | null = store.activePositions[ticker] ?? null;
        const hadActiveAtStart = Boolean(activePos);

        // --- STEP A: Active Position Management ---
        if (activePos && (activePos.status === "OPEN" || activePos.status === "PARTIAL_TP1")) {
          if (config.intrabarRatchet === "OFF") {
            activePos = evaluateActivePositionStepA({
              activePos,
              normalizedTicker: ticker,
              positionKey: ticker,
              isSpxw: false,
              spotPrice: evalSpot,
              putWall: barPutWall,
              callWall: barCallWall,
              zeroGamma: barZeroGamma,
              latest5mCandle: latestCandle,
              divergence5m: div5m,
              contracts: barContracts,
              dataSource: "CBOE_MARKET_DATA",
              nowTs: bar.ts,
              timeStr: bar.timeEt,
              etHours: etTime.hours,
              etMinutes: etTime.minutes,
              etTotalMinutes: bar.totalMinutes,
              sessionDate: date,
              isHistoricalBackfill: true,
              store,
              emittedAlerts,
            });
            saveTradeStore(store);
          } else {
            // Strict pessimistic zero-lookahead intrabar option ratchet (EXP_B / EXP_C / EXP_D)
            const isCall = activePos.contractType === "CALL";
            const entryAsk = activePos.btoOptionAsk ?? activePos.optionAsk ?? activePos.btoOptionMid;
            const meta = openMeta.get(activePos.id);
            const posAtmIv = meta?.entryAtmIv ?? atmIv;
            const prevPeakMfe = meta?.peakOptionMfePct ?? activePos.peakOptionPnlPct ?? 0;
            const remYears = computeRemainingYearsForExpirationIso(bar.ts * 1000, activePos.expiration);
            const openQ = priceOptionWithSkew({
              spot: bar.open,
              strike: activePos.strike,
              direction: isCall ? "LONG" : "SHORT",
              remainingYears: remYears,
              atmIv: posAtmIv,
            });
            const advSpot = isCall ? bar.low : bar.high;
            const favSpot = isCall ? bar.high : bar.low;
            const advQ = priceOptionWithSkew({
              spot: advSpot,
              strike: activePos.strike,
              direction: isCall ? "LONG" : "SHORT",
              remainingYears: remYears,
              atmIv: posAtmIv,
            });
            const favQ = priceOptionWithSkew({
              spot: favSpot,
              strike: activePos.strike,
              direction: isCall ? "LONG" : "SHORT",
              remainingYears: remYears,
              atmIv: posAtmIv,
            });
            const closeQ = priceOptionWithSkew({
              spot: bar.close,
              strike: activePos.strike,
              direction: isCall ? "LONG" : "SHORT",
              remainingYears: remYears,
              atmIv: posAtmIv,
            });
            const openBidPnl = ((Math.max(0.01, openQ.bid) - entryAsk) / Math.max(0.01, entryAsk)) * 100;
            const advBidPnl = ((Math.max(0.01, advQ.bid) - entryAsk) / Math.max(0.01, entryAsk)) * 100;
            const favBidPnl = ((Math.max(0.01, favQ.bid) - entryAsk) / Math.max(0.01, entryAsk)) * 100;
            const closeBidPnl = ((Math.max(0.01, closeQ.bid) - entryAsk) / Math.max(0.01, entryAsk)) * 100;

            const heldMins = Math.max(0, (bar.ts - (activePos.openedTs || bar.ts)) / 60);
            const isEod = bar.totalMinutes >= bounds.eodFlatMins;
            const activeHardStopPct =
              typeof config.hardStopPct === "number" && config.hardStopPct > 0 ? config.hardStopPct : 45;
            const hardStopEval = config.useEarlyStall25m
              ? evaluateOptionRiskStop({
                  entryPrice: entryAsk,
                  currentPrice: advQ.bid,
                  heldMinutes: heldMins,
                  peakPnlPct: prevPeakMfe,
                  hardStopLossPct: activeHardStopPct,
                  stallMinutes: 999999,
                })
              : evaluateOptionRiskStop({
                  entryPrice: entryAsk,
                  currentPrice: advQ.bid,
                  heldMinutes: heldMins,
                  peakPnlPct: prevPeakMfe,
                  hardStopLossPct: activeHardStopPct,
                });

            // Standing ratchet floor armed strictly BEFORE bar t (from prevPeakMfe)
            const beArmThreshold =
              config.intrabarBeArmPct === undefined ? 35 : config.intrabarBeArmPct;
            const beLockFloorPct =
              typeof config.intrabarBeLockPct === "number" ? config.intrabarBeLockPct : 2;
            const fixedTpThreshold =
              typeof config.intrabarTpPct === "number" && config.intrabarTpPct > 0
                ? config.intrabarTpPct
                : 65;
            let standingFloorPct: number | null = null;
            let standingReason = "";
            if (prevPeakMfe >= 100) {
              standingFloorPct = 60;
              standingReason = "INTRABAR RATCHET (+100% -> +60% LOCK)";
            } else if (prevPeakMfe >= 60) {
              standingFloorPct = 30;
              standingReason = "INTRABAR RATCHET (+60% -> +30% LOCK)";
            } else if (beArmThreshold !== null && prevPeakMfe >= beArmThreshold) {
              standingFloorPct = beLockFloorPct;
              standingReason =
                beLockFloorPct >= 10
                  ? `INTRABAR PROFIT LOCK (+${beArmThreshold}% -> +${beLockFloorPct}% LOCK)`
                  : `INTRABAR RATCHET (+${beArmThreshold}% -> +${beLockFloorPct}% BE LOCK)`;
            }

            let closedManually: OptionTradePosition | null = null;
            // 1. EOD Hard MOC Cutoff
            if (isEod) {
              closedManually = commitManualClose({
                store,
                pos: activePos,
                bar,
                exitSpot: bar.close,
                exitFillBid: closeQ.bid,
                reason: bounds.isEarlyClose
                  ? "12:55 PM ET HARD EARLY-CLOSE MARKET CUTOFF"
                  : "15:55 PM ET HARD MARKET CLOSE CUTOFF",
              });
            }
            // 2. Standing Hard Stop (-45% or -35%) / Legacy 75m -38% Stall Stop (adverse extreme FIRST)
            else if (hardStopEval.triggered) {
              const hardStopFillBid =
                config.useEarlyStall25m && activeHardStopPct < 45
                  ? Math.max(
                      0.01,
                      entryAsk *
                        (1 + Math.max(advBidPnl, Math.min(openBidPnl, -(activeHardStopPct + 2))) / 100)
                    )
                  : advQ.bid;
              closedManually = commitManualClose({
                store,
                pos: activePos,
                bar,
                exitSpot: advSpot,
                exitFillBid: hardStopFillBid,
                reason:
                  hardStopEval.reason === "OPTION_STALL_STOP_25"
                    ? `OPTION STALL STOP HIT (-${hardStopEval.activeStopLossPct}% 75M THETA CAP)`
                    : `OPTION HARD STOP HIT (-${activeHardStopPct}% MAX LOSS)`,
              });
              intrabarAdverseStopTriggered = true;
            }
            // 3. Standing Intrabar Profit Ratchet Floor (armed < t, tested against adverse extreme BEFORE fav)
            else if (standingFloorPct !== null && advBidPnl <= standingFloorPct) {
              const fillPct = Math.min(openBidPnl, standingFloorPct);
              const fillBid = Math.max(0.01, entryAsk * (1 + fillPct / 100));
              closedManually = commitManualClose({
                store,
                pos: activePos,
                bar,
                exitSpot: bar.close,
                exitFillBid: fillBid,
                reason: standingReason,
              });
            }
            // 4. Fixed +TP% Limit Harvest (ONLY if no standing stop was hit on bar t!)
            else if (config.intrabarRatchet === "TP65" && favBidPnl >= fixedTpThreshold) {
              const fillPct = Math.min(favBidPnl, Math.max(fixedTpThreshold, openBidPnl));
              const fillBid = Math.max(0.01, entryAsk * (1 + fillPct / 100));
              closedManually = commitManualClose({
                store,
                pos: activePos,
                bar,
                exitSpot: favSpot,
                exitFillBid: fillBid,
                reason: `INTRABAR FIXED TP1 HARVEST (+${fixedTpThreshold}%)`,
              });
            }
            // 5. P1B 25m Failed-Impulse Exit (replaces 75m -38% stall stop; evaluated on bar close at Bid)
            else if (
              config.useEarlyStall25m &&
              heldMins >= 25 &&
              Math.max(prevPeakMfe, favBidPnl) < 20 &&
              closeBidPnl <= -15
            ) {
              closedManually = commitManualClose({
                store,
                pos: activePos,
                bar,
                exitSpot: bar.close,
                exitFillBid: closeQ.bid,
                reason: "EARLY FAILED-IMPULSE EXIT (25M <20% MFE <=-15%)",
              });
            }

            if (closedManually) {
              activePos = null;
              recordClosedTrade(closedManually, bar, wallSource, intrabarAdverseStopTriggered);
            } else {
              // Update causal peak MFE for bar t+1, and run production Step A for non-ratchet exits
              // (underlying stop loss, structural wall harvest, flux reversal, TP1/TP2) without letting
              // Step A's old close-only ratchet (or legacy 75m stall when useEarlyStall25m=true) double-fire
              const nextPeak = Number(Math.max(prevPeakMfe, favBidPnl).toFixed(1));
              if (meta) meta.peakOptionMfePct = nextPeak;
              activePos.peakOptionPnlPct = config.useEarlyStall25m ? 20 : 0;
              const stepARes = evaluateActivePositionStepA({
                activePos,
                normalizedTicker: ticker,
                positionKey: ticker,
                isSpxw: false,
                spotPrice: bar.close,
                putWall: barPutWall,
                callWall: barCallWall,
                zeroGamma: barZeroGamma,
                latest5mCandle: latestCandle,
                divergence5m: div5m,
                contracts: barContracts,
                dataSource: "CBOE_MARKET_DATA",
                nowTs: bar.ts,
                timeStr: bar.timeEt,
                etHours: etTime.hours,
                etMinutes: etTime.minutes,
                etTotalMinutes: bar.totalMinutes,
                sessionDate: date,
                isHistoricalBackfill: true,
                store,
                emittedAlerts,
              });
              if (stepARes) {
                stepARes.peakOptionPnlPct = nextPeak;
              }
              saveTradeStore(store);
              activePos = stepARes;
              if (!activePos && openPosBefore) {
                const closedPos = store.closedPositions.find((p) => p.id === openPosBefore.id);
                if (closedPos) {
                  recordClosedTrade(closedPos, bar, wallSource, false);
                }
              }
            }
          }

          // For intrabarRatchet === "OFF" path: update MFE or record STC
          if (config.intrabarRatchet === "OFF") {
            const afterStepA = loadTradeStore(date);
            if (openPosBefore && afterStepA.activePositions[ticker]?.id === openPosBefore.id) {
              const meta = openMeta.get(openPosBefore.id);
              if (meta) {
                meta.peakOptionMfePct = Number(
                  Math.max(meta.peakOptionMfePct, barFavOptMfePct, afterStepA.activePositions[ticker].peakOptionPnlPct ?? 0).toFixed(1)
                );
              }
            } else if (openPosBefore && !afterStepA.activePositions[ticker]) {
              const closedPos = afterStepA.closedPositions.find((p) => p.id === openPosBefore.id);
              if (closedPos) {
                recordClosedTrade(closedPos, bar, wallSource, intrabarAdverseStopTriggered);
              }
            }
          }
        }

        // --- STEP B: BTO Entry Rules (Exact production pipeline + toggleable ablation gates) ---
        const storeForBto = loadTradeStore(date);
        const sameTickerClosed = storeForBto.closedPositions.filter((p) => p.ticker === ticker);
        const lastClosed = sameTickerClosed.reduce<OptionTradePosition | undefined>(
          (latest, cur) => (!latest || (cur.closedTs ?? 0) >= (latest.closedTs ?? 0) ? cur : latest),
          undefined
        );
        const callClosedCount = sameTickerClosed.filter((p) => p.contractType === "CALL").length;
        const putClosedCount = sameTickerClosed.filter((p) => p.contractType === "PUT").length;
        const losingClosedCount = sameTickerClosed.filter(
          (p) => typeof p.pnlOptionPct === "number" && p.pnlOptionPct < 0
        ).length;
        const realizedDailyPnlDollars = sameTickerClosed.reduce((acc, p) => {
          const pnl = computeTradeRealizedPnl(p);
          return acc + pnl.realizedDollarPnl;
        }, 0);
        // Scale daily dollar kill-switch proportionally when testing $200/$250 outlay counterfactuals
        const dailyLossDollarLimit = -Math.round(config.outlayCapDollars * 0.75);
        const isDailyLossKillSwitchHit =
          losingClosedCount >= 2 || realizedDailyPnlDollars <= dailyLossDollarLimit;

        const isPhase2CooldownMet =
          sameTickerClosed.length >= 1 &&
          sameTickerClosed.length < 4 &&
          typeof lastClosed?.closedTs === "number" &&
          bar.ts - lastClosed.closedTs >= 1800;
        const isLeg1RatchetShakeout =
          sameTickerClosed.length === 1 &&
          typeof lastClosed?.pnlOptionPct === "number" &&
          lastClosed.pnlOptionPct >= -5 &&
          lastClosed.pnlOptionPct < 25 &&
          /RATCHET|BREAKEVEN/i.test(lastClosed.exitReason || "");
        const isShakeoutRecoveryWindow =
          !isDailyLossKillSwitchHit &&
          isLeg1RatchetShakeout &&
          typeof lastClosed?.closedTs === "number" &&
          bar.ts - lastClosed.closedTs >= 900 &&
          bar.totalMinutes <= Math.min(840, bounds.entryCutoffMins);
        const isWinningTrendContinuationWindow =
          !isDailyLossKillSwitchHit &&
          sameTickerClosed.length >= 1 &&
          sameTickerClosed.length < 4 &&
          typeof lastClosed?.closedTs === "number" &&
          typeof lastClosed?.pnlOptionPct === "number" &&
          !(callClosedCount >= 1 && putClosedCount >= 1) &&
          lastClosed.pnlOptionPct >= 25 &&
          bar.ts - lastClosed.closedTs >= 900 &&
          bar.totalMinutes >= 630 &&
          bar.totalMinutes <= bounds.entryCutoffMins &&
          ((lastClosed.contractType === "CALL" && callClosedCount < 2) ||
            (lastClosed.contractType === "PUT" && putClosedCount < 2));
        const isPhase2ReclaimWindow =
          !isDailyLossKillSwitchHit &&
          sameTickerClosed.length >= 1 &&
          sameTickerClosed.length < 4 &&
          isPhase2CooldownMet &&
          bar.totalMinutes >= 630 &&
          bar.totalMinutes <= bounds.entryCutoffMins;

        const hasCompletedTradeToday =
          sameTickerClosed.length >= 4 ||
          isDailyLossKillSwitchHit ||
          (sameTickerClosed.length >= 1 &&
            !isPhase2ReclaimWindow &&
            !isShakeoutRecoveryWindow &&
            !isWinningTrendContinuationWindow);
        const isEodCutoff = bar.totalMinutes >= bounds.eodFlatMins;
        const isWithinRthEntryWindow =
          bar.totalMinutes >= bounds.entryStartMins && bar.totalMinutes <= bounds.entryCutoffMins;

        if (
          !hadActiveAtStart &&
          !storeForBto.activePositions[ticker] &&
          !hasCompletedTradeToday &&
          !isEodCutoff &&
          isWithinRthEntryWindow
        ) {
          const setupEval = evaluateBtoCandidateSetup({
            normalizedTicker: ticker,
            spotPrice: bar.close,
            prevSpotPrice: prevBar.close,
            params: evalParams,
            store: storeForBto,
            latest5mCandle: latestCandle,
            divergence5m: div5m,
            divergence30m: div30m,
            etTotalMinutes: bar.totalMinutes,
            nowTs: bar.ts,
            sessionDate: date,
            isPhase2ReclaimWindow: isPhase2ReclaimWindow || isShakeoutRecoveryWindow,
            isShakeoutRecoveryWindow,
            lastClosed,
            sameTickerClosedCount: sameTickerClosed.length,
          });

          let cand = setupEval.candidateBto;

          // P2 Physics Upgrade (research-only):
          // (a) Prune noisy proxy-wall Put Wall / King Node bounces unless genuinely oversold (zVwap <= -1.25 & close < SMA10_daily)
          // (b) If slot is empty (or pruned proxy bounce / proxy ZG), unblock Gaia Advection Breakout (CALL)
          //     and 09:40+ ET Gaia Advection Breakdown (PUT) cleanly without proxy-ZG/firewall swallowing.
          if (config.enableP2MomentumUpgrade) {
            const p2FlowVwap = setupEval.effectiveFlowVwap;
            const p2Sigma = Math.max(0.05, flowSnap?.sigma ?? bar.close * 0.0025);
            const p2ZVwap = p2FlowVwap > 0 ? (bar.close - p2FlowVwap) / p2Sigma : 0;

            if (cand && wallSource === "PROXY") {
              const candBucketPre = classifySetupBucket(cand.setupName, dayTradeSeq + 1);
              if (
                cand.setupName.includes("Put Wall / King Node & Flux Extremity Reclaim") &&
                !(p2ZVwap <= -1.25 && sma10Daily !== null && bar.close < sma10Daily)
              ) {
                cand = null;
              } else if (config.disableProxyZeroGamma && candBucketPre === "Zero-Gamma Flip") {
                cand = null;
              }
            }

            if (!cand && flowSnap && idx >= 2 && bar.totalMinutes >= 580) {
              const p2Chi = flowSnap.ceilingShareChi ?? 0.5;
              const p2Pe = flowSnap.pecletNumber ?? 0;
              const p2Flux = flowSnap.netFluxJ ?? 0;
              const p2Atr = setupEval.entryAtr5m;
              const p2MinRisk = Math.max(0.15, p2Atr * 0.9, bar.close * 0.001);
              const p2MinWallClear = bar.close >= 400 ? Math.max(2.25, bar.close * 0.0032) : bar.close * 0.0032;
              const p2BarRange = Math.max(1e-6, bar.high - bar.low);
              const p2UpperWick = (bar.high - Math.max(bar.open, bar.close)) / p2BarRange;
              const p2LowerWick = (Math.min(bar.open, bar.close) - bar.low) / p2BarRange;
              const p2CloseRatio = (bar.close - bar.low) / p2BarRange;
              const p2BearWick = p2UpperWick >= 0.4 || (p2CloseRatio <= 0.45 && bar.close <= bar.open);
              const p2BullWick = p2LowerWick >= 0.4 || (p2CloseRatio >= 0.55 && bar.close >= bar.open);
              const p2BarBody = Math.abs(bar.close - bar.open);
              const p2MaxBody = setupEval.entryMetrics.maxSignalBarBody;

              const p2FreshBullFlip = bar.open <= flowSnap.flowVwap + p2Atr * 0.15 && bar.close > flowSnap.flowVwap;
              const p2FreshBearFlip = bar.open >= flowSnap.flowVwap - p2Atr * 0.15 && bar.close < flowSnap.flowVwap;

              // Direction & cooldown parity checks for Leg-2
              const canTakeCall =
                callClosedCount < 2 &&
                (!lastClosed ||
                  lastClosed.contractType !== "CALL" ||
                  isShakeoutRecoveryWindow ||
                  isWinningTrendContinuationWindow) &&
                (!lastClosed ||
                  lastClosed.contractType === "CALL" ||
                  (typeof lastClosed.closedTs === "number" &&
                    bar.ts - lastClosed.closedTs >= 1800 &&
                    bar.totalMinutes >= 630));
              const canTakePut =
                putClosedCount < 2 &&
                (!lastClosed ||
                  lastClosed.contractType !== "PUT" ||
                  isShakeoutRecoveryWindow ||
                  isWinningTrendContinuationWindow) &&
                (!lastClosed ||
                  lastClosed.contractType === "PUT" ||
                  (typeof lastClosed.closedTs === "number" &&
                    bar.ts - lastClosed.closedTs >= 1800 &&
                    bar.totalMinutes >= 630));

              const cwCeil = setupEval.tacticalCw > bar.close ? setupEval.tacticalCw : 0;
              const pwFloor = setupEval.tacticalPw > 0 && setupEval.tacticalPw < bar.close ? setupEval.tacticalPw : 0;

              // Unblocked Gaia Advection Breakout [CALL]
              if (
                canTakeCall &&
                bar.close > flowSnap.flowVwap &&
                bar.close > bar.sma34 &&
                bar.close > bar.open &&
                p2Chi >= 0.58 &&
                p2Pe >= 1.15 &&
                p2Flux > 0 &&
                div5m !== "BEAR" &&
                !p2BearWick &&
                p2ZVwap <= 1.25 &&
                Math.abs(bar.close - flowSnap.flowVwap) <= p2Atr * (p2FreshBullFlip ? 1.25 : 0.9) &&
                p2BarBody <= p2MaxBody * (p2FreshBullFlip ? 1.35 : 1.0) &&
                (cwCeil === 0 || cwCeil - bar.close >= p2MinWallClear)
              ) {
                const stopLoss = Number(
                  Math.min(bar.close - p2MinRisk, Math.min(flowSnap.flowVwap, bar.low) - bar.close * 0.0005).toFixed(2)
                );
                const risk = Math.max(p2MinRisk, bar.close - stopLoss);
                if (cwCeil === 0 || cwCeil - bar.close >= risk * 1.5) {
                  const minT1 = Math.ceil((bar.close + risk * 1.5 - 1e-9) * 100) / 100;
                  const s1T = cwCeil > 0 ? Math.min(cwCeil, flowSnap.upper1Sigma) : flowSnap.upper1Sigma;
                  const rawT1 = Number((Math.ceil((Math.max(minT1, s1T) - 1e-9) * 100) / 100).toFixed(2));
                  const target1 = cwCeil > 0 ? Math.min(cwCeil, rawT1) : rawT1;
                  const rawT2 = Number(
                    Math.max(target1 + Math.max(0.05, bar.close * 0.0005), flowSnap.upper2Sigma, cwCeil).toFixed(2)
                  );
                  const target2 = cwCeil > 0 ? Number(Math.max(target1, Math.min(cwCeil, rawT2)).toFixed(2)) : rawT2;
                  if (target1 > bar.close && target2 >= target1 && (target1 - bar.close) / risk >= 1.5 - 1e-6) {
                    cand = {
                      contractType: "CALL",
                      setupName: `Gaia Advection Breakout (χ=${(p2Chi * 100).toFixed(0)}%, Pe=+${p2Pe.toFixed(2)})`,
                      stopLossSpot: stopLoss,
                      target1Spot: target1,
                      target2Spot: target2,
                    };
                  }
                }
              }
              // Unblocked 09:40+ ET Gaia Advection Breakdown [PUT]
              else if (
                canTakePut &&
                bar.close < flowSnap.flowVwap &&
                bar.close < bar.sma34 &&
                bar.close < bar.open &&
                p2Chi <= 0.40 &&
                p2Pe <= -1.25 &&
                p2Flux < 0 &&
                div5m !== "BULL" &&
                !p2BullWick &&
                p2ZVwap >= -1.25 &&
                Math.abs(bar.close - flowSnap.flowVwap) <= p2Atr * (p2FreshBearFlip ? 1.25 : 0.9) &&
                p2BarBody <= p2MaxBody * (p2FreshBearFlip ? 1.35 : 1.0) &&
                (pwFloor === 0 || bar.close - pwFloor >= p2MinWallClear)
              ) {
                const stopLoss = Number(
                  Math.max(bar.close + p2MinRisk, Math.max(flowSnap.flowVwap, bar.high) + bar.close * 0.0005).toFixed(2)
                );
                const risk = Math.max(p2MinRisk, stopLoss - bar.close);
                if (pwFloor === 0 || bar.close - pwFloor >= risk * 1.5) {
                  const maxT1 = Math.floor((bar.close - risk * 1.5 + 1e-9) * 100) / 100;
                  const s1T = pwFloor > 0 ? Math.max(pwFloor, flowSnap.lower1Sigma) : flowSnap.lower1Sigma;
                  const rawT1 = Number((Math.floor((Math.min(maxT1, s1T) + 1e-9) * 100) / 100).toFixed(2));
                  const target1 = pwFloor > 0 ? Math.max(pwFloor, rawT1) : rawT1;
                  const rawT2 = Number(
                    Math.min(
                      target1 - Math.max(0.05, bar.close * 0.0005),
                      flowSnap.lower2Sigma,
                      pwFloor > 0 ? pwFloor : flowSnap.lower2Sigma
                    ).toFixed(2)
                  );
                  const target2 = pwFloor > 0 ? Number(Math.min(target1, Math.max(pwFloor, rawT2)).toFixed(2)) : rawT2;
                  if (target1 < bar.close && target2 <= target1 && (bar.close - target1) / risk >= 1.5 - 1e-6) {
                    cand = {
                      contractType: "PUT",
                      setupName: `Gaia Advection Breakdown (χ=${(p2Chi * 100).toFixed(0)}%, Pe=${p2Pe.toFixed(2)})`,
                      stopLossSpot: stopLoss,
                      target1Spot: target1,
                      target2Spot: target2,
                    };
                  }
                }
              }
            }
          }

          // P1D Post-10:30 ET Breakout Unblock (research-only):
          // Keep all non-ZG setups intact, and if slot is empty (or swallowed by proxy Zero-Gamma Flip)
          // strictly at >= 10:30 ET (no 09:35-10:30 opening-chop breakouts), allow Gaia Advection Breakout
          // with full production thresholds (chi >= 0.60, Pe >= 1.25, netFluxJ > 0, div5m !== BEAR).
          if (!config.enableP2MomentumUpgrade && config.enablePost1030Breakout && bar.totalMinutes >= 630) {
            if (cand && wallSource === "PROXY" && config.disableProxyZeroGamma) {
              const candBucketPre = classifySetupBucket(cand.setupName, dayTradeSeq + 1);
              if (candBucketPre === "Zero-Gamma Flip") {
                cand = null;
              }
            }
            if (!cand && flowSnap) {
              const dChi = flowSnap.ceilingShareChi ?? 0.5;
              const dPe = flowSnap.pecletNumber ?? 0;
              const dFlux = flowSnap.netFluxJ ?? 0;
              const dAtr = setupEval.entryAtr5m;
              const dSigma = Math.max(0.05, flowSnap.sigma ?? bar.close * 0.0025);
              const dZVwap = flowSnap.flowVwap > 0 ? (bar.close - flowSnap.flowVwap) / dSigma : 0;
              const dMinRisk = Math.max(0.15, dAtr * 0.9, bar.close * 0.001);
              const dMinWallClear = bar.close >= 400 ? Math.max(2.25, bar.close * 0.0032) : bar.close * 0.0032;
              const dBarRange = Math.max(1e-6, bar.high - bar.low);
              const dUpperWick = (bar.high - Math.max(bar.open, bar.close)) / dBarRange;
              const dCloseRatio = (bar.close - bar.low) / dBarRange;
              const dBearWick = dUpperWick >= 0.4 || (dCloseRatio <= 0.45 && bar.close <= bar.open);
              const dBarBody = Math.abs(bar.close - bar.open);
              const dMaxBody = setupEval.entryMetrics.maxSignalBarBody;
              const dFreshBullFlip = bar.open <= flowSnap.flowVwap + dAtr * 0.15 && bar.close > flowSnap.flowVwap;
              const dCanTakeCall =
                callClosedCount < 2 &&
                (!lastClosed ||
                  lastClosed.contractType !== "CALL" ||
                  isShakeoutRecoveryWindow ||
                  isWinningTrendContinuationWindow) &&
                (!lastClosed ||
                  lastClosed.contractType === "CALL" ||
                  (typeof lastClosed.closedTs === "number" &&
                    bar.ts - lastClosed.closedTs >= 1800 &&
                    bar.totalMinutes >= 630));
              const cwCeil = setupEval.tacticalCw > bar.close ? setupEval.tacticalCw : 0;

              if (
                dCanTakeCall &&
                bar.close > flowSnap.flowVwap &&
                bar.close > bar.sma34 &&
                bar.close > bar.open &&
                dChi >= 0.6 &&
                dPe >= 1.25 &&
                dFlux > 0 &&
                div5m !== "BEAR" &&
                !dBearWick &&
                dZVwap <= 1.25 &&
                Math.abs(bar.close - flowSnap.flowVwap) <= dAtr * (dFreshBullFlip ? 1.25 : 0.9) &&
                dBarBody <= dMaxBody * (dFreshBullFlip ? 1.35 : 1.0) &&
                (cwCeil === 0 || cwCeil - bar.close >= dMinWallClear)
              ) {
                const stopLoss = Number(
                  Math.min(bar.close - dMinRisk, Math.min(flowSnap.flowVwap, bar.low) - bar.close * 0.0005).toFixed(2)
                );
                const risk = Math.max(dMinRisk, bar.close - stopLoss);
                if (cwCeil === 0 || cwCeil - bar.close >= risk * 1.5) {
                  const minT1 = Math.ceil((bar.close + risk * 1.5 - 1e-9) * 100) / 100;
                  const s1T = cwCeil > 0 ? Math.min(cwCeil, flowSnap.upper1Sigma) : flowSnap.upper1Sigma;
                  const rawT1 = Number((Math.ceil((Math.max(minT1, s1T) - 1e-9) * 100) / 100).toFixed(2));
                  const target1 = cwCeil > 0 ? Math.min(cwCeil, rawT1) : rawT1;
                  const rawT2 = Number(
                    Math.max(target1 + Math.max(0.05, bar.close * 0.0005), flowSnap.upper2Sigma, cwCeil).toFixed(2)
                  );
                  const target2 = cwCeil > 0 ? Number(Math.max(target1, Math.min(cwCeil, rawT2)).toFixed(2)) : rawT2;
                  if (target1 > bar.close && target2 >= target1 && (target1 - bar.close) / risk >= 1.5 - 1e-6) {
                    cand = {
                      contractType: "CALL",
                      setupName: `Gaia Advection Breakout (χ=${(dChi * 100).toFixed(0)}%, Pe=+${dPe.toFixed(2)})`,
                      stopLossSpot: stopLoss,
                      target1Spot: target1,
                      target2Spot: target2,
                    };
                  }
                }
              }
            }
          }

          if (cand) {
            if (split === "IS") gateFunnel.candidateBtoIS++;
            else gateFunnel.candidateBtoOOS++;

            const entryClampedSpot = clampToCandleRange(bar.close, latestCandle);
            const isCandCall = cand.contractType === "CALL";
            const hasValidBounds = isCandCall
              ? cand.target1Spot > entryClampedSpot && cand.stopLossSpot < entryClampedSpot
              : cand.target1Spot < entryClampedSpot && cand.stopLossSpot > entryClampedSpot;
            const risk = Math.abs(entryClampedSpot - cand.stopLossSpot);
            const reward1 = Math.abs(cand.target1Spot - entryClampedSpot);
            const rrRatio = hasValidBounds && risk > 0 ? Number((reward1 / risk).toFixed(2)) : 0;

            if (rrRatio < 1.5) {
              if (split === "IS") gateFunnel.rrFailIS++;
              else gateFunnel.rrFailOOS++;
            } else {
              let regimeClassification = classifyMarketRegime({
                spotPrice: entryClampedSpot,
                callWall: setupEval.tacticalCw,
                putWall: setupEval.tacticalPw,
                zeroGamma: setupEval.effectiveZeroGamma,
                zeroDteKing: barFilteredKing,
                bookCenter: setupEval.tacticalBookCenter,
                flowVwap: setupEval.effectiveFlowVwap,
                netGex: setupEval.resolvedNetGex,
                flowSnapshot: setupEval.flowSnap,
                directionHint: cand.contractType,
                candleHigh: bar.high,
                candleLow: bar.low,
              });

              if (
                config.enableP2MomentumUpgrade &&
                cand.setupName.startsWith("Gaia Advection Breakout") &&
                regimeClassification.regime === "LOW_EDGE_CHOP" &&
                regimeClassification.absPeclet >= 1.15 &&
                /Weak PDE advection/i.test(regimeClassification.reason)
              ) {
                regimeClassification = {
                  ...regimeClassification,
                  regime: "NEG_GAMMA_TREND",
                  favoredStrategies: ["Gaia Advection Breakout"],
                  preferredDte: "0DTE",
                  shouldStandAside: false,
                  reason: `P2 unblocked breakout momentum (|Pe|=${regimeClassification.absPeclet.toFixed(2)} >= 1.15)`,
                };
              }

              const alphaScore = scoreSetupExpectancy({
                direction: cand.contractType,
                setupName: cand.setupName,
                spotPrice: entryClampedSpot,
                stopLossSpot: cand.stopLossSpot,
                target1Spot: cand.target1Spot,
                target2Spot: cand.target2Spot,
                callWall: setupEval.tacticalCw,
                putWall: setupEval.tacticalPw,
                zeroGamma: setupEval.effectiveZeroGamma,
                zeroDteKing: barFilteredKing,
                bookCenter: setupEval.tacticalBookCenter,
                divergence5m: div5m,
                divergence30m: div30m,
                flowSnapshot: setupEval.flowSnap,
                regimeClassification,
                priors: readAlphaPriorsSync(),
                minExpectancyR:
                  isShakeoutRecoveryWindow || isWinningTrendContinuationWindow
                    ? 0.4
                    : isPhase2ReclaimWindow
                      ? LEG2_MIN_EXPECTANCY_R
                      : LEG1_MIN_EXPECTANCY_R,
              });

              const calibration = await calibrateWalkForwardExpectancy(ticker, date);

              // Determine if blocked by physics vs posterior feedback lockout
              const alphaBlocked = !alphaScore.passesGate && !(config.unstarvePriors && isFeedbackOnlyAlphaVeto(alphaScore.rejectionReason));
              const calibBlocked = !calibration.passesGate && !config.unstarvePriors;

              if (alphaBlocked) {
                if (split === "IS") gateFunnel.alphaVetoIS++;
                else gateFunnel.alphaVetoOOS++;
                recordAlphaVeto(gateFunnel, alphaScore.rejectionReason, split);
              } else if (calibBlocked) {
                if (split === "IS") gateFunnel.calibVetoIS++;
                else gateFunnel.calibVetoOOS++;
              } else {
                // EXP_C Axis 3 Filters (Fresh Entry Lag + Disable Proxy Zero-Gamma Flip)
                const triggerTs = Math.max(
                  isCandCall ? lastBullVwapCrossTs : lastBearVwapCrossTs,
                  isCandCall ? lastBull5mTurnTs : lastBear5mTurnTs
                );
                const entryLagMins = Math.max(0, Math.round((bar.ts - triggerTs) / 60));
                const nextTradeIdx = dayTradeSeq + 1;
                const candBucket = classifySetupBucket(cand.setupName, nextTradeIdx);

                if (config.maxEntryLagMins !== null && entryLagMins > config.maxEntryLagMins) {
                  if (split === "IS") gateFunnel.lagVetoIS++;
                  else gateFunnel.lagVetoOOS++;
                } else if (config.disableProxyZeroGamma && wallSource === "PROXY" && candBucket === "Zero-Gamma Flip") {
                  if (split === "IS") gateFunnel.proxyZgVetoIS++;
                  else gateFunnel.proxyZgVetoOOS++;
                } else {
                  const absImpPe = Math.abs(setupEval.flowSnap?.impulsePeclet ?? setupEval.flowSnap?.pecletNumber ?? 0);
                  const remSessionMins = Math.max(15, bounds.rthCloseMins - bar.totalMinutes);
                  const remEm = Number(
                    ((((dailyEm.high - dailyEm.low) / 2) * Math.sqrt(remSessionMins / 390))).toFixed(2)
                  );

                  const optimalContract: SelectedOptionContract | null =
                    config.outlayCapDollars <= 100
                      ? await selectSmallAccountContract({
                          ticker,
                          contractType: cand.contractType,
                          spotPrice: entryClampedSpot,
                          target1Spot: cand.target1Spot,
                          target2Spot: cand.target2Spot,
                          stopLossSpot: cand.stopLossSpot,
                          contracts: barContracts,
                          conviction: Math.max(70, alphaScore.dataConvictionScore),
                          nowEt: nowDate,
                          zeroDteCallWall: barCallWall,
                          zeroDtePutWall: barPutWall,
                          preferredDte: setupEval.flowSnap ? regimeClassification.preferredDte : undefined,
                          regime: regimeClassification.regime,
                          absImpulsePeclet: absImpPe,
                          remainingExpectedMove: remEm,
                          atr5m: setupEval.entryAtr5m,
                          dataSource: "CBOE_MARKET_DATA",
                          contractsAlreadyAnchored: true,
                        })
                      : selectBudgetCounterfactualContract({
                          ticker,
                          contractType: cand.contractType,
                          spotPrice: entryClampedSpot,
                          target1Spot: cand.target1Spot,
                          target2Spot: cand.target2Spot,
                          stopLossSpot: cand.stopLossSpot,
                          contracts: barContracts,
                          nowEt: nowDate,
                          sessionDate: date,
                          callWall: barCallWall,
                          putWall: barPutWall,
                          outlayCapDollars: config.outlayCapDollars,
                          minDelta: config.multiDteDeltaMin,
                          maxDelta: config.multiDteDeltaMax,
                        });

                  if (!optimalContract) {
                    if (split === "IS") gateFunnel.contractFailIS++;
                    else gateFunnel.contractFailOOS++;
                  } else {
                    const matchedC = barContracts.find(
                      (c) =>
                        c.strike === optimalContract.strike &&
                        c.expiration === optimalContract.expiration &&
                        c.optionType === (optimalContract.contractType === "CALL" ? "C" : "P")
                    );
                    const fillAsk =
                      typeof optimalContract.optionAsk === "number" && optimalContract.optionAsk > 0
                        ? optimalContract.optionAsk
                        : optimalContract.optionMid;
                    const fillBid =
                      typeof optimalContract.optionBid === "number" && optimalContract.optionBid > 0
                        ? optimalContract.optionBid
                        : matchedC?.bid ?? Math.max(0.01, fillAsk - 0.02);
                    const optSpread = Math.max(0.01, fillAsk - fillBid);
                    const optAbsDelta = Math.abs(optimalContract.delta || matchedC?.delta || 0.3);
                    const optThetaPerDay = matchedC?.theta ?? -0.15;
                    const tollThetaMins =
                      typeof config.tollThetaWindowMins === "number" && config.tollThetaWindowMins > 0
                        ? config.tollThetaWindowMins
                        : 15;
                    const thetaWindow = Math.abs(optThetaPerDay) * (tollThetaMins / 390);
                    const tollClearanceRatio =
                      (optAbsDelta * 1.25 * setupEval.entryAtr5m - optSpread - thetaWindow) /
                      Math.max(0.01, fillAsk);

                    if (
                      typeof config.minEntryAbsDelta === "number" &&
                      optAbsDelta < config.minEntryAbsDelta
                    ) {
                      if (split === "IS") gateFunnel.deltaVetoIS++;
                      else gateFunnel.deltaVetoOOS++;
                    } else if (
                      typeof config.minTollClearanceRatio === "number" &&
                      tollClearanceRatio < config.minTollClearanceRatio
                    ) {
                      if (split === "IS") gateFunnel.tollVetoIS++;
                      else gateFunnel.tollVetoOOS++;
                    } else if (
                      typeof config.maxTollClearanceRatio === "number" &&
                      tollClearanceRatio > config.maxTollClearanceRatio
                    ) {
                      if (split === "IS") gateFunnel.fragVetoIS++;
                      else gateFunnel.fragVetoOOS++;
                    } else {
                      const posInitialRisk = Number(
                        Math.max(Math.max(0.03, entryClampedSpot * 0.0001), Math.abs(entryClampedSpot - cand.stopLossSpot)).toFixed(2)
                      );
                      const positionId = `${ticker}-${cand.contractType}-${bar.ts}`;
                      const newPos: OptionTradePosition = {
                        id: positionId,
                        ticker,
                        contractType: cand.contractType,
                        contractLabel: optimalContract.contractLabel,
                        strike: optimalContract.strike,
                        expiration: optimalContract.expiration,
                        expHuman: optimalContract.expHuman,
                        robinhoodExp: optimalContract.robinhoodExp,
                        robinhoodTab: optimalContract.robinhoodTab,
                        setupName: cand.setupName,
                        status: "OPEN",
                        btoSpotPrice: entryClampedSpot,
                        btoOptionMid: optimalContract.optionMid,
                        btoOptionAsk: fillAsk,
                        optionBid: optimalContract.optionBid,
                        optionAsk: optimalContract.optionAsk,
                        contractsQty: 1,
                        remainingQty: 1,
                        totalOutlay: optimalContract.totalOutlay,
                        estTp1Mid: optimalContract.estTp1Mid,
                        estTp2Mid: optimalContract.estTp2Mid,
                        estStopMid: optimalContract.estStopMid,
                        tp1Pct: optimalContract.tp1Pct,
                        tp2Pct: optimalContract.tp2Pct,
                        target1Spot: cand.target1Spot,
                        target2Spot: cand.target2Spot,
                        stopLossSpot: cand.stopLossSpot,
                        openedAt: bar.timeEt,
                        openedTs: bar.ts,
                        rrRatio,
                        initialRisk: posInitialRisk,
                        prevBarLow: prevBar.low,
                        prevBarHigh: prevBar.high,
                        lastCandleTs: bar.ts,
                        atr5m: Number(setupEval.entryAtr5m.toFixed(4)),
                        lastPrevClose: bar.close,
                        entryIv: optimalContract.entryIv,
                        entryTYears: optimalContract.entryTYears,
                        calibratedWinRate: alphaScore.calibratedWinRate,
                        calibratedExpectancyR: alphaScore.calibratedExpectancyR,
                        dataConvictionScore: alphaScore.dataConvictionScore,
                        flowVwap: setupEval.flowSnap?.flowVwap,
                        ceilingShareChi: setupEval.flowSnap?.ceilingShareChi,
                        pecletNumber: setupEval.flowSnap?.pecletNumber,
                        entryRegime: regimeClassification.regime,
                        divergence5m: div5m,
                        divergence30m: div30m,
                        callWall: setupEval.tacticalCw,
                        putWall: setupEval.tacticalPw,
                        zeroGamma: setupEval.effectiveZeroGamma,
                        originBackfill: true,
                      };

                      const dteSessions = countTradingSessionsBetween(date, newPos.expiration);
                      if (newPos.contractsQty !== 1) invariants.qtyViolations++;
                      if (newPos.totalOutlay > config.outlayCapDollars) invariants.outlayViolations++;
                      if (bar.totalMinutes < bounds.entryStartMins || bar.totalMinutes > bounds.entryCutoffMins) {
                        invariants.entryOutsideRthWindowViolations++;
                      }
                      if (dteSessions < 0 || newPos.expiration < date) invariants.expiredContractViolations++;

                      storeForBto.activePositions[ticker] = newPos;
                      storeForBto.prevSpotPrices[ticker] = bar.close;
                      saveTradeStore(storeForBto);

                      dayTradeSeq++;
                      if (split === "IS") gateFunnel.executedIS++;
                      else gateFunnel.executedOOS++;

                      openMeta.set(newPos.id, {
                        tradeIndexInDay: dayTradeSeq,
                        entryLagMins,
                        peakOptionMfePct: 0,
                        wallSource,
                        entryEtMins: bar.totalMinutes,
                        dteSessions,
                        entryAtmIv: atmIv,
                        entryIdx: idx,
                        entryAtr5m: setupEval.entryAtr5m,
                        entryDelta: optAbsDelta,
                        entrySpreadPct: fillAsk > 0 ? (optSpread / fillAsk) * 100 : 0,
                        entrySpreadDollars: optSpread,
                        entryThetaPerDay: optThetaPerDay,
                      });
                    }
                  }
                }
              }
            }
          } else {
            storeForBto.prevSpotPrices[ticker] = bar.close;
            saveTradeStore(storeForBto);
          }
        }
      }

      // Defensive EOD close if any position somehow remained open at final bar
      const endStore = loadTradeStore(date);
      if (endStore.activePositions[ticker]) {
        const lastBar = sessionBars[sessionBars.length - 1];
        const eodTs = lastBar.ts + Math.max(0, bounds.eodFlatMins - lastBar.totalMinutes) * 60;
        const pos = endStore.activePositions[ticker];
        const eodMeta = openMeta.get(pos.id);
        const remY = computeRemainingYearsForExpirationIso(eodTs * 1000, pos.expiration);
        const eodQ = priceOptionWithSkew({
          spot: lastBar.close,
          strike: pos.strike,
          direction: pos.contractType === "CALL" ? "LONG" : "SHORT",
          remainingYears: remY,
          atmIv: eodMeta?.entryAtmIv ?? causalVixIv ?? 0.16,
        });
        const closed = commitManualClose({
          store: endStore,
          pos,
          bar: { ...lastBar, ts: eodTs, timeEt: formatTimeEt(eodTs), totalMinutes: bounds.eodFlatMins },
          exitSpot: lastBar.close,
          exitFillBid: eodQ.bid,
          reason: bounds.isEarlyClose
            ? "12:55 PM ET HARD EARLY-CLOSE MARKET CUTOFF"
            : "15:55 PM ET HARD MARKET CLOSE CUTOFF",
        });
        recordClosedTrade(closed, { ...lastBar, ts: eodTs, timeEt: formatTimeEt(eodTs), totalMinutes: bounds.eodFlatMins }, eodMeta?.wallSource ?? "PROXY", false);
      }

      // Check same-day overlapping intervals in closedPositions
      const finalDayStore = loadTradeStore(date);
      const dayClosed = [...finalDayStore.closedPositions].sort((a, b) => (a.openedTs ?? 0) - (b.openedTs ?? 0));
      for (let i = 1; i < dayClosed.length; i++) {
        const prev = dayClosed[i - 1];
        const curr = dayClosed[i];
        if (typeof prev.closedTs === "number" && typeof curr.openedTs === "number" && curr.openedTs < prev.closedTs) {
          invariants.overlappingViolations++;
        }
      }

      // Causal EOD post-market attribution -> updates alpha-priors ONLY inside tempCacheDir for [D+1]
      if (dayClosed.length > 0 && !config.unstarvePriors) {
        try {
          const lastBar = sessionBars[sessionBars.length - 1];
          const lastSnap = liveSnaps.length > 0 ? liveSnaps[liveSnaps.length - 1] : null;
          const attr = await runPostMarketAttribution({
            sessionDate: date,
            ticker,
            bars: sessionBars.map((b) => ({
              ts: b.ts,
              open: b.open,
              high: b.high,
              low: b.low,
              close: b.close,
              sma34: b.sma34,
            })),
            flowSeries: sessionFlow,
            callWall: lastSnap ? lastSnap.callWall : Math.ceil(runningHigh),
            putWall: lastSnap ? lastSnap.putWall : Math.floor(runningLow),
            zeroGamma: lastSnap ? lastSnap.zeroGamma : sessionFlow[sessionFlow.length - 1]?.flowVwap ?? lastBar.close,
            executedTrades: dayClosed,
            candidateSetups: [],
            persist: false,
            priorsOverride: causalPriors,
          });
          for (const rec of attr.records.filter((r) => r.wasExecuted)) {
            const stat = causalPriors.regimeStats[rec.regime];
            if (stat) {
              if (rec.realizedOptionR > 0) stat.wins += 1;
              else stat.losses += 1;
              stat.sumR = Number((stat.sumR + rec.realizedOptionR).toFixed(2));
              const n = Math.max(1, stat.wins + stat.losses);
              stat.avgR = Number((stat.sumR / n).toFixed(2));
              stat.winRatePct = Number(((stat.wins / n) * 100).toFixed(1));
              stat.lastUpdatedDate = date;
            }
          }
          writeAlphaPriorsSync(causalPriors);
        } catch {
          // Non-fatal
        }
      }

      priorDayClose = sessionBars[sessionBars.length - 1]?.close ?? priorDayClose;
    }

    const isTrades = allTrades.filter((t) => t.split === "IS");
    const oosTrades = allTrades.filter((t) => t.split === "OOS");
    const totalViolations =
      invariants.outlayViolations +
      invariants.qtyViolations +
      invariants.overlappingViolations +
      invariants.entryOutsideRthWindowViolations +
      invariants.exitPastMocViolations +
      invariants.expiredContractViolations +
      invariants.discordDispatchViolations;

    return {
      config,
      ticker,
      isDays: isDates.size,
      oosDays: oosDates.size,
      totalDays: orderedDates.length,
      sessionsWithLiveWalls,
      sessionsWithProxyOnly,
      trades: allTrades,
      isStats: computeGroupStats("IS", isTrades),
      oosStats: computeGroupStats("OOS", oosTrades),
      combinedStats: computeGroupStats("Combined", allTrades),
      zeroDteCount: allTrades.filter((t) => t.dteSessions === 0).length,
      multiDteCount: allTrades.filter((t) => t.dteSessions >= 1).length,
      invariants,
      totalViolations,
      gateFunnel,
    };
  } finally {
    console.warn = origWarn;
    resetPersistenceMemCachesForTests();
    if (prevCacheEnv === undefined) delete process.env.HYPERION_CACHE_DIR;
    else process.env.HYPERION_CACHE_DIR = prevCacheEnv;
    if (prevDiscordEnv === undefined) delete process.env.DISCORD_WEBHOOK_URL;
    else process.env.DISCORD_WEBHOOK_URL = prevDiscordEnv;
    try {
      fs.rmSync(tempCacheDir, { recursive: true, force: true });
    } catch {
      // Non-fatal cleanup
    }
  }
}

// ---------------------------------------------------------------------------
// Pretty Formatters & Reporting
// ---------------------------------------------------------------------------

function fmtDollar(v: number): string {
  const sign = v >= 0 ? "+" : "-";
  return `${sign}$${Math.abs(v).toFixed(2)}`;
}

function fmtSigned(v: number, digits = 2, suffix = ""): string {
  const sign = v >= 0 ? "+" : "";
  return `${sign}${v.toFixed(digits)}${suffix}`;
}

function fmtPf(pf: number | null): string {
  if (pf === null) return "N/A";
  if (!Number.isFinite(pf)) return "INF";
  return pf.toFixed(2);
}

function fmtCompactSplit(s: GroupStats): string {
  if (s.trades === 0) return "0 | - | - | - | +$0";
  return `${String(s.trades).padStart(2)} | ${s.winRatePct.toFixed(1).padStart(5)}% | ${fmtSigned(
    s.expectancyR,
    2,
    "R"
  ).padStart(6)} | ${fmtPf(s.profitFactor).padStart(4)} | ${fmtDollar(s.netDollars).padStart(8)}`;
}

function printAttributionTable(title: string, rows: GroupStats[], oosRowsByLabel?: Map<string, GroupStats>): void {
  console.log(`\n### ${title}`);
  const hasOos = Boolean(oosRowsByLabel && oosRowsByLabel.size > 0);
  const header = hasOos
    ? "| Bucket                         | Trades |  W-L   |   WR % |     Net $ | AvgWin(R / %)    | AvgLoss(R / %)    |   PF |  Exp(R) | OOS N | OOS WR | OOS Exp |"
    : "| Bucket                         | Trades |  W-L   |   WR % |     Net $ | AvgWin(R / %)    | AvgLoss(R / %)    |   PF |  Exp(R) |   MaxDD |";
  const sep = "-".repeat(header.length);
  console.log(sep);
  console.log(header);
  console.log(sep);

  for (const r of rows) {
    const wl = `${r.wins}-${r.losses}`.padStart(6);
    const avgW = r.wins > 0 ? `${fmtSigned(r.avgWinR, 2, "R")} / ${fmtSigned(r.avgWinPct, 1, "%")}` : "-";
    const avgL = r.losses > 0 ? `${fmtSigned(r.avgLossR, 2, "R")} / ${fmtSigned(r.avgLossPct, 1, "%")}` : "-";
    if (hasOos) {
      const o = oosRowsByLabel!.get(r.label);
      const oN = String(o?.trades ?? 0).padStart(5);
      const oWr = o && o.trades > 0 ? `${o.winRatePct.toFixed(1)}%`.padStart(6) : "   N/A";
      const oExp = o && o.trades > 0 ? fmtSigned(o.expectancyR, 2, "R").padStart(7) : "    N/A";
      console.log(
        `| ${r.label.slice(0, 30).padEnd(30)} | ${String(r.trades).padStart(6)} | ${wl} | ${r.winRatePct
          .toFixed(1)
          .padStart(5)}% | ${fmtDollar(r.netDollars).padStart(9)} | ${avgW.padStart(16)} | ${avgL.padStart(
          17
        )} | ${fmtPf(r.profitFactor).padStart(4)} | ${fmtSigned(r.expectancyR, 2, "R").padStart(
          7
        )} | ${oN} | ${oWr} | ${oExp} |`
      );
    } else {
      console.log(
        `| ${r.label.slice(0, 30).padEnd(30)} | ${String(r.trades).padStart(6)} | ${wl} | ${r.winRatePct
          .toFixed(1)
          .padStart(5)}% | ${fmtDollar(r.netDollars).padStart(9)} | ${avgW.padStart(16)} | ${avgL.padStart(
          17
        )} | ${fmtPf(r.profitFactor).padStart(4)} | ${fmtSigned(r.expectancyR, 2, "R").padStart(
          7
        )} | ${("$" + r.maxDrawdownDollars.toFixed(2)).padStart(7)} |`
      );
    }
  }
  console.log(sep);
}

function printAlphaVetoBreakdown(ticker: string, funnel: GateFunnelStats): void {
  const entries = Object.entries(funnel.alphaVetoReasons).sort((a, b) => b[1].is + b[1].oos - (a[1].is + a[1].oos));
  const totalAlpha = funnel.alphaVetoIS + funnel.alphaVetoOOS;
  console.log(`\n### scoreSetupExpectancy VETO REASON BREAKDOWN (${ticker} BASELINE · ${totalAlpha} total vetoes)`);
  console.log("--------------------------------------------------------------------------------------------------------");
  console.log("| Exact Veto Reason inside scoreSetupExpectancy                        |    IS |   OOS | Total |   Share |");
  console.log("--------------------------------------------------------------------------------------------------------");
  for (const [reason, counts] of entries) {
    const tot = counts.is + counts.oos;
    const share = totalAlpha > 0 ? `${((tot / totalAlpha) * 100).toFixed(1)}%` : "0.0%";
    console.log(
      `| ${reason.slice(0, 68).padEnd(68)} | ${String(counts.is).padStart(5)} | ${String(counts.oos).padStart(
        5
      )} | ${String(tot).padStart(5)} | ${share.padStart(7)} |`
    );
  }
  console.log(
    `| ${"calibrateWalkForwardExpectancy (14d EB lockout, separate gate)".padEnd(68)} | ${String(
      funnel.calibVetoIS
    ).padStart(5)} | ${String(funnel.calibVetoOOS).padStart(5)} | ${String(
      funnel.calibVetoIS + funnel.calibVetoOOS
    ).padStart(5)} | ${"N/A".padStart(7)} |`
  );
  console.log("--------------------------------------------------------------------------------------------------------");
}

function printFullSingleReport(out: SimulationOutput): void {
  const { ticker, trades, isStats, oosStats, combinedStats, invariants, totalViolations, gateFunnel } = out;
  const oosTrades = trades.filter((t) => t.split === "OOS");

  console.log(
    `\n  Structural Wall Sources: ${out.sessionsWithLiveWalls} sessions with live-cached .cache/intraday walls | ${out.sessionsWithProxyOnly} sessions with causal proxy levels`
  );
  console.log(
    `  Trades by Wall Source:  ${trades.filter((t) => t.wallSource === "LIVE_CACHE").length} live-wall trades | ${
      trades.filter((t) => t.wallSource === "PROXY").length
    } proxy-wall trades`
  );

  console.log(`\n### 1. OVERALL WALK-FORWARD SCORECARD (${ticker} · ${out.config.label})`);
  const hdr1 =
    "| Split                     | Days | Trades |  W-L   |   WR % |     Net $ | AvgWin(R / %)    | AvgLoss(R / %)    |   PF |  Exp(R) |   MaxDD | Viol |";
  const sep1 = "-".repeat(hdr1.length);
  console.log(sep1);
  console.log(hdr1);
  console.log(sep1);
  const rows = [
    { label: "In-Sample (First 60%)", days: out.isDays, stats: isStats },
    { label: "Out-of-Sample (Last 40%)", days: out.oosDays, stats: oosStats },
    { label: "Full Window Combined", days: out.totalDays, stats: combinedStats },
  ];
  for (const row of rows) {
    const r = row.stats;
    const wl = `${r.wins}-${r.losses}`.padStart(6);
    const avgW = r.wins > 0 ? `${fmtSigned(r.avgWinR, 2, "R")} / ${fmtSigned(r.avgWinPct, 1, "%")}` : "-";
    const avgL = r.losses > 0 ? `${fmtSigned(r.avgLossR, 2, "R")} / ${fmtSigned(r.avgLossPct, 1, "%")}` : "-";
    console.log(
      `| ${row.label.padEnd(25)} | ${String(row.days).padStart(4)} | ${String(r.trades).padStart(6)} | ${wl} | ${r.winRatePct
        .toFixed(1)
        .padStart(5)}% | ${fmtDollar(r.netDollars).padStart(9)} | ${avgW.padStart(16)} | ${avgL.padStart(
        17
      )} | ${fmtPf(r.profitFactor).padStart(4)} | ${fmtSigned(r.expectancyR, 2, "R").padStart(
        7
      )} | ${("$" + r.maxDrawdownDollars.toFixed(2)).padStart(7)} | ${String(totalViolations).padStart(4)} |`
    );
  }
  console.log(sep1);
  console.log(
    `  Invariant Audit: Outlay>$${out.config.outlayCapDollars}=${invariants.outlayViolations}, Qty!=1=${invariants.qtyViolations}, Overlap=${invariants.overlappingViolations}, OutsideRTH=${invariants.entryOutsideRthWindowViolations}, PastMOC=${invariants.exitPastMocViolations}, ExpiredDTE=${invariants.expiredContractViolations}, Discord=${invariants.discordDispatchViolations}`
  );

  printAlphaVetoBreakdown(ticker, gateFunnel);

  const buildOosMap = (keys: string[], getter: (t: AuditedTrade) => string): Map<string, GroupStats> => {
    const m = new Map<string, GroupStats>();
    for (const k of keys) m.set(k, computeGroupStats(k, oosTrades.filter((t) => getter(t) === k)));
    return m;
  };

  const setupKeys: SetupBucket[] = ["Advection", "Zero-Gamma Flip", "Bounce/Rejection", "Leg-2"];
  if (trades.some((t) => t.setupBucket === "King Magnet")) setupKeys.push("King Magnet");
  printAttributionTable(
    `2A. BY SETUP TYPE (${ticker})`,
    setupKeys.map((k) => computeGroupStats(k, trades.filter((t) => t.setupBucket === k))),
    buildOosMap(setupKeys, (t) => t.setupBucket)
  );

  const dirTimeKeys = [
    "CALL | 09:35-10:30",
    "CALL | 10:30-12:00",
    "CALL | 12:00-14:30",
    "PUT  | 09:35-10:30",
    "PUT  | 10:30-12:00",
    "PUT  | 12:00-14:30",
  ];
  const dirTimeKeyOf = (t: AuditedTrade) => `${t.direction.padEnd(4)} | ${t.timeWindow}`;
  printAttributionTable(
    `2B. BY DIRECTION & TIME WINDOW (${ticker})`,
    dirTimeKeys.map((k) => computeGroupStats(k, trades.filter((t) => dirTimeKeyOf(t) === k))),
    buildOosMap(dirTimeKeys, dirTimeKeyOf)
  );

  const dteKeys: DteBucket[] = ["0DTE", "1-2 DTE"];
  printAttributionTable(
    `2C. BY DTE BUCKET (${ticker})`,
    dteKeys.map((k) => computeGroupStats(k, trades.filter((t) => t.dteBucket === k))),
    buildOosMap(dteKeys, (t) => t.dteBucket)
  );

  const vixKeys: VixBucket[] = ["< 15", "15-20", "> 20"];
  if (trades.some((t) => t.vixBucket === "Unknown")) vixKeys.push("Unknown");
  printAttributionTable(
    `2D. BY VIX REGIME (${ticker})`,
    vixKeys.map((k) => computeGroupStats(k, trades.filter((t) => t.vixBucket === k))),
    buildOosMap(vixKeys, (t) => t.vixBucket)
  );

  const lagKeys: LagBucket[] = ["<= 15m", "15-30m", "> 30m"];
  printAttributionTable(
    `2E. BY ENTRY LAG SINCE FLOW VWAP CROSS / LOCAL 5M TURN (${ticker})`,
    lagKeys.map((k) => computeGroupStats(k, trades.filter((t) => t.lagBucket === k))),
    buildOosMap(lagKeys, (t) => t.lagBucket)
  );

  const exitReasons = Array.from(new Set(trades.map((t) => t.exitReason))).sort();
  if (exitReasons.length > 0) {
    printAttributionTable(
      `2F. BY EXIT REASON (${ticker})`,
      exitReasons.map((k) => computeGroupStats(k, trades.filter((t) => t.exitReason === k))),
      buildOosMap(exitReasons, (t) => t.exitReason)
    );
  }

  const losers = trades.filter((t) => !t.won);
  const oosLosers = oosTrades.filter((t) => !t.won);
  const thresholds = [15, 25, 35, 50];
  console.log(`\n### 2G. LOSER OPTION MFE DISTRIBUTION (${ticker})`);
  console.log("--------------------------------------------------------------------------------------");
  console.log("| Option MFE Threshold Before Loss | Combined Losers (n / %) |   OOS Losers (n / %)   | Avg Realized Loss % |");
  console.log("--------------------------------------------------------------------------------------");
  for (const th of thresholds) {
    const combHit = losers.filter((t) => t.peakOptionMfePct >= th);
    const oosHit = oosLosers.filter((t) => t.peakOptionMfePct >= th);
    const combPct = losers.length > 0 ? ((combHit.length / losers.length) * 100).toFixed(1) : "0.0";
    const oosPct = oosLosers.length > 0 ? ((oosHit.length / oosLosers.length) * 100).toFixed(1) : "0.0";
    const avgLoss =
      combHit.length > 0
        ? `${(combHit.reduce((s, t) => s + t.pnlOptionPct, 0) / combHit.length).toFixed(1)}%`
        : "N/A";
    console.log(
      `| Reached >= +${String(th).padStart(2)}% option MFE       | ${`${combHit.length}/${losers.length} (${combPct}%)`.padStart(
        23
      )} | ${`${oosHit.length}/${oosLosers.length} (${oosPct}%)`.padStart(22)} | ${avgLoss.padStart(19)} |`
    );
  }
  console.log("--------------------------------------------------------------------------------------\n");
}

function printAblationComparisonTable(ticker: string, results: SimulationOutput[]): void {
  const baseline = results[0];
  printAlphaVetoBreakdown(ticker, baseline.gateFunnel);

  console.log(`\n### 4-AXIS CONTROLLED WALK-FORWARD ABLATION MATRIX (${ticker} · IS=${baseline.isDays}d / OOS=${baseline.oosDays}d)`);
  const hdr =
    "| Experiment                              | Cap  | IS (N | WR% | E[R] | PF | Net$)       | OOS (N | WR% | E[R] | PF | Net$)      | Combined (N | WR% | E[R] | PF | Net$) | 0DTE/1-2D |  MaxDD  | Viol |";
  const sep = "-".repeat(hdr.length);
  console.log(sep);
  console.log(hdr);
  console.log(sep);
  for (const r of results) {
    const capStr = `$${r.config.outlayCapDollars}`.padStart(4);
    const dteSplit = `${r.zeroDteCount}/${r.multiDteCount}`.padStart(9);
    const ddStr = `$${r.combinedStats.maxDrawdownDollars.toFixed(0)}`.padStart(7);
    console.log(
      `| ${r.config.label.slice(0, 39).padEnd(39)} | ${capStr} | ${fmtCompactSplit(r.isStats).padEnd(37)} | ${fmtCompactSplit(
        r.oosStats
      ).padEnd(37)} | ${fmtCompactSplit(r.combinedStats).padEnd(37)} | ${dteSplit} | ${ddStr} | ${String(
        r.totalViolations
      ).padStart(4)} |`
    );
  }
  console.log(sep);

  // Also print Gate Funnel comparison across experiments for transparency
  console.log(`\n### ABLATION GATE FUNNEL SUMMARY (${ticker})`);
  const fHdr =
    "| Experiment                              | Cand(IS/OOS) | AlphaVeto | CalibVeto | LagVeto | ProxyZG | RouterFail | Exec(IS/OOS) |";
  const fSep = "-".repeat(fHdr.length);
  console.log(fSep);
  console.log(fHdr);
  console.log(fSep);
  for (const r of results) {
    const f = r.gateFunnel;
    console.log(
      `| ${r.config.label.slice(0, 39).padEnd(39)} | ${`${f.candidateBtoIS}/${f.candidateBtoOOS}`.padStart(
        12
      )} | ${String(f.alphaVetoIS + f.alphaVetoOOS).padStart(9)} | ${String(f.calibVetoIS + f.calibVetoOOS).padStart(
        9
      )} | ${String(f.lagVetoIS + f.lagVetoOOS).padStart(7)} | ${String(f.proxyZgVetoIS + f.proxyZgVetoOOS).padStart(
        7
      )} | ${String(f.contractFailIS + f.contractFailOOS).padStart(10)} | ${`${f.executedIS}/${f.executedOOS}`.padStart(
        12
      )} |`
    );
  }
  console.log(fSep + "\n");
}

function normalizeExactSetupFamily(setupName: string): string {
  // Collapse dynamic telemetry suffixes like "(χ=73%, Pe=+2.14)" so setups group cleanly
  return setupName.replace(/\s*\(χ=[^)]*\)\s*$/i, "").trim();
}

function summarizeXraySlice(trades: AuditedTrade[]): {
  n: number;
  spotWr1x: number;
  spotWr1_5x: number;
  optWr: number;
  expR: number;
  netDollars: number;
  spotWonOptLostCount: number;
  spotWonCount: number;
  spotWonOptLostOfAllPct: number;
  spotWonOptLostOfSpotWinsPct: number;
} {
  const n = trades.length;
  if (n === 0) {
    return {
      n: 0,
      spotWr1x: 0,
      spotWr1_5x: 0,
      optWr: 0,
      expR: 0,
      netDollars: 0,
      spotWonOptLostCount: 0,
      spotWonCount: 0,
      spotWonOptLostOfAllPct: 0,
      spotWonOptLostOfSpotWinsPct: 0,
    };
  }
  const s = computeGroupStats("slice", trades);
  const spotWon1x = trades.filter((t) => t.spotHit1xBeforeNeg1x);
  const spotWon1_5x = trades.filter((t) => t.spotHit1_5xBeforeNeg1x);
  const spotWonOptLost = spotWon1x.filter((t) => !t.won);
  return {
    n,
    spotWr1x: Number(((spotWon1x.length / n) * 100).toFixed(1)),
    spotWr1_5x: Number(((spotWon1_5x.length / n) * 100).toFixed(1)),
    optWr: s.winRatePct,
    expR: s.expectancyR,
    netDollars: s.netDollars,
    spotWonOptLostCount: spotWonOptLost.length,
    spotWonCount: spotWon1x.length,
    spotWonOptLostOfAllPct: Number(((spotWonOptLost.length / n) * 100).toFixed(1)),
    spotWonOptLostOfSpotWinsPct:
      spotWon1x.length > 0 ? Number(((spotWonOptLost.length / spotWon1x.length) * 100).toFixed(1)) : 0,
  };
}

function fmtXrayCell(trades: AuditedTrade[]): string {
  const s = summarizeXraySlice(trades);
  if (s.n === 0) return " 0 |   -   |   -   |   -    |       - ";
  return `${String(s.n).padStart(2)} | ${s.spotWr1x.toFixed(1).padStart(5)}% | ${s.optWr
    .toFixed(1)
    .padStart(5)}% | ${fmtSigned(s.expR, 2, "R").padStart(6)} | ${fmtDollar(s.netDollars).padStart(8)}`;
}

function printXraySideBySideTable(
  title: string,
  rowKeys: string[],
  isTrades: AuditedTrade[],
  oosTrades: AuditedTrade[],
  keyFn: (t: AuditedTrade) => string
): void {
  console.log(`\n### ${title}`);
  const hdr =
    "| Bucket                                       | IS  (N | SpotWR | OptWR |  E[R] |     Net$) | OOS (N | SpotWR | OptWR |  E[R] |     Net$) |";
  const sep = "-".repeat(hdr.length);
  console.log(sep);
  console.log(hdr);
  console.log(sep);
  for (const k of rowKeys) {
    const isSub = isTrades.filter((t) => keyFn(t) === k);
    const oosSub = oosTrades.filter((t) => keyFn(t) === k);
    console.log(`| ${k.slice(0, 44).padEnd(44)} | ${fmtXrayCell(isSub)} | ${fmtXrayCell(oosSub)} |`);
  }
  console.log(sep);
}

function computeQuartileCutoffs(values: number[]): [number, number, number] {
  const sorted = [...values].filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length < 4) return [0.4, 0.65, 0.95];
  const qAt = (p: number) => {
    const idx = p * (sorted.length - 1);
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    const frac = idx - lo;
    return Number((sorted[lo] * (1 - frac) + sorted[hi] * frac).toFixed(2));
  };
  return [qAt(0.25), qAt(0.5), qAt(0.75)];
}

async function runAndPrintXrayReport(shared: SharedReplayData): Promise<void> {
  const { ticker, isDates, or30RangePctByDate } = shared;
  const baseCfg = makePresetConfig("EXP_C_TP65");
  const baseOut = await runExperimentSimulation(shared, baseCfg);
  const allTrades = baseOut.trades;
  const isTrades = allTrades.filter((t) => t.split === "IS");
  const oosTrades = allTrades.filter((t) => t.split === "OOS");

  console.log(
    `\n================================================================================`
  );
  console.log(
    `   --XRAY DIAGNOSTIC AUDIT (${ticker} · EXP_C_FRESH_NO_PROXY_ZG [TP65] · $100 CAP · N=${allTrades.length})`
  );
  console.log(
    `================================================================================`
  );

  // 1. Spot Edge vs. Option Friction
  console.log(`\n### XRAY-1. SPOT EDGE VS. OPTION FRICTION (${ticker})`);
  const h1 =
    "| Split        |  N | Spot +1.0x ATR | Spot +1.5x ATR | Option WR% | Option E[R] | Spot Won (+1x) Yet Option Lost (n / %SpotWins / %All) |";
  const s1 = "-".repeat(h1.length);
  console.log(s1);
  console.log(h1);
  console.log(s1);
  const splitSlices: Array<[string, AuditedTrade[]]> = [
    ["IS (60d)", isTrades],
    ["OOS (40d)", oosTrades],
    ["Combined", allTrades],
  ];
  for (const [label, arr] of splitSlices) {
    const st = summarizeXraySlice(arr);
    const frictionStr = `${st.spotWonOptLostCount}/${st.spotWonCount} (${st.spotWonOptLostOfSpotWinsPct.toFixed(
      1
    )}% of spot wins; ${st.spotWonOptLostOfAllPct.toFixed(1)}% of all)`;
    console.log(
      `| ${label.padEnd(12)} | ${String(st.n).padStart(2)} | ${`${st.spotWr1x.toFixed(1)}%`.padStart(14)} | ${`${st.spotWr1_5x.toFixed(
        1
      )}%`.padStart(14)} | ${`${st.optWr.toFixed(1)}%`.padStart(10)} | ${fmtSigned(st.expR, 2, "R").padStart(
        11
      )} | ${frictionStr.padEnd(53)} |`
    );
  }
  console.log(s1);

  // 2. Exact Setup Name Breakdown (normalized family name)
  const setupFamilies = Array.from(new Set(allTrades.map((t) => normalizeExactSetupFamily(t.setupName)))).sort();
  printXraySideBySideTable(
    `XRAY-2. EXACT SETUP NAME BREAKDOWN (${ticker})`,
    setupFamilies,
    isTrades,
    oosTrades,
    (t) => normalizeExactSetupFamily(t.setupName)
  );

  // 3. Direction x 10-Day Trend Alignment (SMA10_daily)
  const trendKeys = [
    "CALL | With SMA10_daily",
    "CALL | Counter-Trend",
    "PUT  | With SMA10_daily",
    "PUT  | Counter-Trend",
  ];
  printXraySideBySideTable(
    `XRAY-3. DIRECTION x 10-DAY TREND ALIGNMENT (${ticker})`,
    trendKeys,
    isTrades,
    oosTrades,
    (t) => `${t.direction.padEnd(4)} | ${t.trendAligned}`
  );

  // 4A. VIX Regime (<14, 14-17, 17-20, >20)
  const vixKeys: VixXrayBucket[] = ["< 14", "14-17", "17-20", "> 20"];
  if (allTrades.some((t) => t.vixXrayBucket === "Unknown")) vixKeys.push("Unknown");
  printXraySideBySideTable(
    `XRAY-4A. VIX REGIME BREAKDOWN (${ticker})`,
    vixKeys,
    isTrades,
    oosTrades,
    (t) => t.vixXrayBucket
  );

  // 4B. Opening 30m Range % Quartiles (cutoffs frozen strictly from IS 60d sessions)
  const isOr30Vals = Array.from(isDates)
    .map((d) => or30RangePctByDate.get(d))
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const [q25, q50, q75] = computeQuartileCutoffs(isOr30Vals);
  const qLabels = [
    `Q1 (< ${q25.toFixed(2)}%)`,
    `Q2 (${q25.toFixed(2)}-${q50.toFixed(2)}%)`,
    `Q3 (${q50.toFixed(2)}-${q75.toFixed(2)}%)`,
    `Q4 (>= ${q75.toFixed(2)}%)`,
  ];
  const classifyOr30Q = (t: AuditedTrade): string => {
    const v = t.or30RangePct;
    if (v === null || !Number.isFinite(v)) return "Unknown";
    if (v < q25) return qLabels[0];
    if (v < q50) return qLabels[1];
    if (v < q75) return qLabels[2];
    return qLabels[3];
  };
  printXraySideBySideTable(
    `XRAY-4B. OPENING 30M RANGE % QUARTILES — IS-FROZEN CUTOFFS (${ticker})`,
    qLabels,
    isTrades,
    oosTrades,
    classifyOr30Q
  );

  // 5. Time-of-Day x Direction
  const todKeys = [
    "CALL | 09:35-10:30",
    "CALL | 10:30-12:00",
    "CALL | 12:00-14:30",
    "PUT  | 09:35-10:30",
    "PUT  | 10:30-12:00",
    "PUT  | 12:00-14:30",
  ];
  printXraySideBySideTable(
    `XRAY-5. TIME-OF-DAY x DIRECTION (${ticker})`,
    todKeys,
    isTrades,
    oosTrades,
    (t) => `${t.direction.padEnd(4)} | ${t.timeWindow}`
  );

  // 6. Exit Sensitivity Grid (-45% stop fixed): TP (+35/+45/+55/+65/+80%) x BE Lock (off / +25% / +35%)
  const tpGrid = [35, 45, 55, 65, 80];
  const beGrid: Array<{ label: string; arm: number | null }> = [
    { label: "off", arm: null },
    { label: "+25%", arm: 25 },
    { label: "+35%", arm: 35 },
  ];

  console.log(`\n### XRAY-6. EXIT SENSITIVITY GRID — -45% STOP FIXED (${ticker} · EXP_C $100 CAP)`);
  const h6 =
    "| TP / BE Lock   | IS (N | OptWR | E[R] | PF | Net$)      | OOS (N | OptWR | E[R] | PF | Net$)     | Combined (N | OptWR | E[R] | PF | Net$) |  MaxDD  | Viol |";
  const s6 = "-".repeat(h6.length);
  console.log(s6);
  console.log(h6);
  console.log(s6);

  let gridViolations = baseOut.totalViolations;
  for (const tp of tpGrid) {
    for (const be of beGrid) {
      const cellOut =
        tp === 65 && be.arm === 35
          ? baseOut
          : await runExperimentSimulation(shared, {
              ...baseCfg,
              id: `XRAY_TP${tp}_BE${be.arm ?? "OFF"}`,
              label: `TP +${tp}% / BE ${be.label}`,
              intrabarTpPct: tp,
              intrabarBeArmPct: be.arm,
            });
      gridViolations += cellOut.totalViolations;
      const cellLabel = `TP +${tp}% / BE ${be.label}`;
      console.log(
        `| ${cellLabel.padEnd(14)} | ${fmtCompactSplit(cellOut.isStats).padEnd(37)} | ${fmtCompactSplit(
          cellOut.oosStats
        ).padEnd(37)} | ${fmtCompactSplit(cellOut.combinedStats).padEnd(39)} | ${`$${cellOut.combinedStats.maxDrawdownDollars.toFixed(
          0
        )}`.padStart(7)} | ${String(cellOut.totalViolations).padStart(4)} |`
      );
    }
  }
  console.log(s6);

  if (gridViolations > 0) {
    console.error(`>> [WARNING] ${gridViolations} invariant violation(s) detected in ${ticker} --xray audit. <<`);
    process.exitCode = 1;
  } else {
    console.log(`>> [CERTIFIED] 0 invariant violations across --xray base + 15 exit-sensitivity runs for ${ticker}. <<\n`);
  }
}

// ---------------------------------------------------------------------------
// --xray-phase2: Autopsy, Starvation Clause Counter & Controlled Physics Matrix
// ---------------------------------------------------------------------------

interface ClauseCounterRow {
  clause: string;
  isCount: number;
  oosCount: number;
}

function runStarvationClauseAudit(shared: SharedReplayData): {
  breakoutRows: ClauseCounterRow[];
  openPutRows: ClauseCounterRow[];
} {
  const { ticker, dataset, sessions, orderedDates, isDates, liveWallsByDate, enriched5m, sig5m, enriched30m, sig30m } =
    shared;

  const makeCounter = (clauses: string[]) => {
    const map = new Map<string, ClauseCounterRow>();
    for (const c of clauses) {
      map.set(c, { clause: c, isCount: 0, oosCount: 0 });
    }
    const inc = (c: string, split: "IS" | "OOS") => {
      const row = map.get(c);
      if (!row) return;
      if (split === "IS") row.isCount++;
      else row.oosCount++;
    };
    return { map, inc };
  };

  const boClauses = [
    "Total bullish RTH entry bars (close>open & close>flowVwap)",
    "  [Slot] Swallowed by Setup 1B (Put Wall / King Node Reclaim)",
    "  [Slot] Swallowed by Setup 1C (Zero-Gamma Flip)",
    "  [Slot] Swallowed by Setup 1C & killed by Proxy-ZG disable",
    "  [Slot] Swallowed by Flow Band Bounce (-2s/-1s)",
    "  [Gate] isPositiveGammaRegime && |Pe| < 1.50",
    "  [Gate] chi < 0.60",
    "  [Gate] Pe < 1.25",
    "  [Gate] netFluxJ <= 0",
    "  [Gate] close <= sma34",
    "  [Gate] divergence5m === BEAR",
    "  [Gate] Opposing Call Wall room fail (!hasAdequateCallRoom)",
    "  [Gate] isAdvectionBreakoutExhausted (any sub-clause)",
    "    -> Exhausted: spot >= upper1Sigma w/o VWAP pullback",
    "    -> Exhausted: fluxZScore > 1.25 (or > 1.0 weak Pe)",
    "    -> Exhausted: bearish wick rejection",
    "  [Gate] VWAP stretch > 0.75*ATR (1.25*ATR fresh flip)",
    "  [Gate] barBody > maxSignalBarBody",
    "  [Gate] Counter-Trend CALL Firewall (isCounterTrendCallBlocked)",
    "    -> Firewall sub: spot < zeroGamma",
    "    -> Firewall sub: isOpeningRange (< 09:45) & (chi<0.50 | openNegG)",
    "    -> Firewall sub: chi < 0.50",
    "  [Pass] Raw physics pass (ignoring slot swallowing & firewall)",
    "  [Pass] Actually emitted as Gaia Advection Breakout by prod engine",
    "  [Pass] Emitted AND entryLag <= 15m",
  ];

  const putClauses = [
    "Total 09:35-10:30 bearish bars (close<open & close<flowVwap)",
    "  [Slot] Swallowed by Setup 1A (Pre-Mkt Rej / Bearish ZG Flush)",
    "    -> Setup 1A killed by EXP_C Proxy-ZG bucket match",
    "    -> Setup 1A on LIVE_CACHE walls (not proxy-ZG killed)",
    "  [Slot] Swallowed by Flow Band +2s/+1s Rejection",
    "  [Warmup] Early bar idx < 2 OR flowSnap Pe == 0",
    "  [Gate] chi > 0.40",
    "  [Gate] Pe > -1.25",
    "  [Gate] netFluxJ >= 0",
    "  [Gate] close >= sma34",
    "  [Gate] divergence5m === BULL",
    "  [Gate] Opposing Put Wall room fail (!hasAdequatePutRoom)",
    "  [Gate] isAdvectionBreakdownExhausted (any sub-clause)",
    "    -> Exhausted: spot <= lower1Sigma w/o VWAP pullback",
    "    -> Exhausted: isFluxExhausted (z < -1.0/-1.25)",
    "    -> Exhausted: bullish wick rejection",
    "  [Gate] VWAP stretch > 0.75*ATR (1.25*ATR fresh flip)",
    "  [Gate] barBody > maxSignalBarBody",
    "  [Pass] Raw Breakdown physics pass (ignoring Setup 1A slot)",
    "  [Pass] Emitted as Gaia Advection Breakdown (09:35-10:30)",
    "  [Pass] Emitted as ANY non-Proxy-ZG PUT (09:35-10:30)",
  ];

  const bo = makeCounter(boClauses);
  const op = makeCounter(putClauses);

  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    const msg = typeof args[0] === "string" ? args[0] : "";
    if (msg.includes("[FIREWALL]")) return;
    origWarn(...args);
  };

  try {
    let priorDayClose = 0;

    for (const date of orderedDates) {
      const sessionBars = sessions.get(date)!;
      if (sessionBars.length < 10) continue;
      const split: "IS" | "OOS" = isDates.has(date) ? "IS" : "OOS";
      const bounds = getSessionBoundsEt(date);
      const liveSnaps = liveWallsByDate.get(date) ?? [];
      const vixPrior = resolveCausalPriorVix(dataset.vixDaily, date);
      const vixScale = ticker === "QQQ" ? 1.18 : 1.0;
      const causalVixIv =
        vixPrior !== null ? Math.max(0.09, Math.min(0.85, (vixPrior / 100) * vixScale)) : undefined;

      const firstLiveSnapAtOpen =
        liveSnaps.length > 0 && liveSnaps[0].ts <= sessionBars[0].ts + 300 ? liveSnaps[0] : null;
      const initialEmHalf = causalVixIv
        ? Math.max(sessionBars[0].open * 0.0065, sessionBars[0].open * (causalVixIv / Math.sqrt(252)))
        : Math.max(sessionBars[0].open * 0.0065, sessionBars[0].open * 0.01);
      const openingStructuralNodes: StructuralFlowNodes = {
        floorNode: firstLiveSnapAtOpen
          ? firstLiveSnapAtOpen.putWall
          : Math.floor(sessionBars[0].open - initialEmHalf),
        ceilingNode: firstLiveSnapAtOpen
          ? firstLiveSnapAtOpen.callWall
          : Math.ceil(sessionBars[0].open + initialEmHalf),
        zeroGamma: firstLiveSnapAtOpen
          ? firstLiveSnapAtOpen.zeroGamma
          : priorDayClose > 0
            ? priorDayClose
            : sessionBars[0].open,
      };

      const sessionFlow = computeBarFlowGammaVwapSeries(
        sessionBars.map((b) => ({
          timestamp: b.ts,
          etMins: b.totalMinutes,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
          volume: b.volume,
        })),
        undefined,
        openingStructuralNodes
      );
      let liveSnapCursor = -1;
      let runningHigh = sessionBars[0].high;
      let runningLow = sessionBars[0].low;
      let lastBullVwapCrossTs = sessionBars[0].ts;
      let lastBull5mTurnTs = sessionBars[0].ts;

      for (let idx = 1; idx < sessionBars.length; idx++) {
        const bar = sessionBars[idx];
        const prevBar = sessionBars[idx - 1];
        const flowSnap = sessionFlow[idx] ?? null;
        const prevFlowSnap = sessionFlow[idx - 1] ?? null;

        runningHigh = Math.max(runningHigh, bar.high);
        runningLow = Math.min(runningLow, bar.low);

        const curVwap = flowSnap?.flowVwap ?? bar.sma34;
        const prevVwap = prevFlowSnap?.flowVwap ?? prevBar.sma34;
        if (prevBar.close <= prevVwap && bar.close > curVwap) lastBullVwapCrossTs = bar.ts;
        const prev2Bar = idx >= 2 ? sessionBars[idx - 2] : prevBar;
        if (bar.close > bar.open && (bar.low <= prevBar.low || prevBar.close < prevBar.open) && bar.close > prevBar.open) {
          if (prevBar.low <= prev2Bar.low || prevBar.close <= prevBar.open) lastBull5mTurnTs = bar.ts;
        }

        while (liveSnapCursor + 1 < liveSnaps.length && liveSnaps[liveSnapCursor + 1].ts <= bar.ts) {
          liveSnapCursor++;
        }
        const liveSnap = liveSnapCursor >= 0 ? liveSnaps[liveSnapCursor] : null;
        const wallSource: "LIVE_CACHE" | "PROXY" = liveSnap ? "LIVE_CACHE" : "PROXY";

        if (bar.totalMinutes < bounds.entryStartMins || bar.totalMinutes > bounds.entryCutoffMins) continue;

        const strikeStep = bar.close < 250 ? 0.5 : 1;
        const emHalf = causalVixIv
          ? Math.max(bar.close * 0.0065, sessionBars[0].open * (causalVixIv / Math.sqrt(252)))
          : Math.max(bar.close * 0.0065, sessionBars[0].open * 0.01);
        const dailyEm = {
          low: Number((sessionBars[0].open - emHalf).toFixed(2)),
          high: Number((sessionBars[0].open + emHalf).toFixed(2)),
        };
        const proxyPutWall = Number((Math.floor(Math.min(runningLow, dailyEm.low) / strikeStep) * strikeStep).toFixed(2));
        const proxyCallWall = Number((Math.ceil(Math.max(runningHigh, dailyEm.high) / strikeStep) * strikeStep).toFixed(2));
        const proxyZeroGamma =
          flowSnap?.flowVwap && flowSnap.flowVwap > 0
            ? flowSnap.flowVwap
            : priorDayClose > 0
              ? priorDayClose
              : bar.sma34;

        const barCallWall = liveSnap ? liveSnap.callWall : proxyCallWall;
        const barPutWall = liveSnap ? liveSnap.putWall : proxyPutWall;
        const barZeroGamma = liveSnap ? liveSnap.zeroGamma : proxyZeroGamma;
        const barFilteredKing =
          liveSnap?.king && Math.abs(liveSnap.king - bar.close) / Math.max(1, bar.close) <= 0.015
            ? liveSnap.king
            : undefined;
        const barAllExpKing = liveSnap?.king;
        const barBookCenter = Number(((barCallWall + barPutWall) / 2).toFixed(2));
        const barNetGex =
          bar.close >= barZeroGamma
            ? Math.abs(bar.close - barZeroGamma) * 12
            : -Math.abs(barZeroGamma - bar.close) * 12;

        const div5m = evaluateTfStatusAtTimestamp(enriched5m, sig5m, bar.ts);
        const completed30mCutoffTs = Math.floor(bar.ts / 1800) * 1800 - 1;
        const div30m = evaluateTfStatusAtTimestamp(enriched30m, sig30m, completed30mCutoffTs);

        const latestCandle = {
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          sma34: bar.sma34,
          timestamp: bar.ts,
          prevLow: prevBar.low,
          prevHigh: prevBar.high,
          sessionOpen: sessionBars[0].open,
          flowSnapshot: flowSnap,
        };

        const dummyStore: DailyTradeStore = {
          date,
          activePositions: {},
          closedPositions: [],
          alerts: [],
          prevSpotPrices: { [ticker]: prevBar.close },
          dispatchedAlertIds: {},
        };

        const evalParams: TradeEvaluationParams = {
          ticker,
          spotPrice: bar.close,
          prevSpotPrice: prevBar.close,
          callWall: barCallWall,
          putWall: barPutWall,
          zeroGamma: barZeroGamma,
          zeroDteCallWall: barCallWall,
          zeroDtePutWall: barPutWall,
          zeroDteZeroGamma: barZeroGamma,
          dailyExpectedMove: dailyEm,
          filteredKing: barFilteredKing,
          allExpKing: barAllExpKing,
          bookCenter: barBookCenter,
          netGex: barNetGex,
          priorClose: priorDayClose > 0 ? priorDayClose : sessionBars[0].open,
          premarketFlowVwap: priorDayClose > 0 ? priorDayClose : sessionBars[0].open,
          divergence5m: div5m,
          divergence30m: div30m,
          latest5mCandle: latestCandle,
          contracts: [],
          dataSource: "CBOE_MARKET_DATA",
          contractsAlreadyAnchored: true,
          nowEt: new Date(bar.ts * 1000),
          webhookUrl: undefined,
          isHistoricalBackfill: true,
        };

        const setupEval = evaluateBtoCandidateSetup({
          normalizedTicker: ticker,
          spotPrice: bar.close,
          prevSpotPrice: prevBar.close,
          params: evalParams,
          store: dummyStore,
          latest5mCandle: latestCandle,
          divergence5m: div5m,
          divergence30m: div30m,
          etTotalMinutes: bar.totalMinutes,
          nowTs: bar.ts,
          sessionDate: date,
          isPhase2ReclaimWindow: false,
          sameTickerClosedCount: 0,
        });

        // Shared physics quantities matching lib/execution/signalScoring.ts exactly
        const spot = bar.close;
        const atr5m = setupEval.entryAtr5m;
        const maxBody = setupEval.entryMetrics.maxSignalBarBody;
        const barBodyAbs = Math.abs(bar.close - bar.open);
        const effZg = setupEval.effectiveZeroGamma;
        const effVwap = setupEval.effectiveFlowVwap;
        const fluxSigma = flowSnap && flowSnap.sigma > 0 ? flowSnap.sigma : Math.max(0.05, spot * 0.0025);
        const fluxZ = effVwap > 0 ? (spot - effVwap) / fluxSigma : 0;
        const isOpeningRange = bar.totalMinutes < 585;
        const rawChi0 = typeof flowSnap?.ceilingShareChi === "number" ? flowSnap.ceilingShareChi : 0.5;
        const priorRef = priorDayClose > 0 ? priorDayClose : sessionBars[0].open;
        const isOpeningNegGamma =
          isOpeningRange &&
          rawChi0 < 0.5 &&
          ((barZeroGamma > 0 && spot < barZeroGamma) || spot < priorRef);
        const chi = isOpeningNegGamma ? 0.35 : rawChi0;
        const pe = typeof flowSnap?.pecletNumber === "number" ? flowSnap.pecletNumber : 0;
        const netFlux = typeof flowSnap?.netFluxJ === "number" ? flowSnap.netFluxJ : 0;
        const isPosGamma = effZg > 0 && spot > effZg && barNetGex > 0;
        const minWallClear = spot >= 400 ? Math.max(2.25, spot * 0.0032) : spot * 0.0032;
        const cwOpp = barCallWall > spot ? barCallWall : 0;
        const pwOpp = barPutWall > 0 && barPutWall < spot ? barPutWall : 0;
        const hasCallRoom =
          cwOpp <= 0 ||
          (spot > cwOpp && chi >= 0.56 && pe >= 1.5) ||
          (spot <= cwOpp && cwOpp - spot >= minWallClear);
        const hasPutRoom =
          pwOpp <= 0 ||
          (spot < pwOpp && chi <= 0.44 && pe <= -1.5) ||
          (spot >= pwOpp && spot - pwOpp >= minWallClear);

        const barRange = Math.max(1e-6, bar.high - bar.low);
        const upperWick = (bar.high - Math.max(bar.open, bar.close)) / barRange;
        const lowerWick = (Math.min(bar.open, bar.close) - bar.low) / barRange;
        const closeRatio = (bar.close - bar.low) / barRange;
        const bearWick = upperWick >= 0.4 || (closeRatio <= 0.45 && bar.close <= bar.open);
        const bullWick = lowerWick >= 0.4 || (closeRatio >= 0.55 && bar.close >= bar.open);

        const testedBullPb = Boolean(
          flowSnap && (bar.low <= flowSnap.flowVwap + atr5m * 0.25 || prevBar.low <= flowSnap.flowVwap + atr5m * 0.25)
        );
        const testedBearPb = Boolean(
          flowSnap && (bar.high >= flowSnap.flowVwap - atr5m * 0.25 || prevBar.high >= flowSnap.flowVwap - atr5m * 0.25)
        );
        const maxUnreclMove = Math.max(atr5m * 1.6, emHalf * 1.05);
        const rallyFromOpen = Math.max(0, spot - sessionBars[0].open);
        const flushFromOpen = Math.max(0, sessionBars[0].open - spot);

        const cand = setupEval.candidateBto;
        const candName = cand?.setupName ?? "";

        // (a) Gaia Advection Breakout Starvation Audit
        if (flowSnap && bar.close > bar.open && spot > flowSnap.flowVwap) {
          bo.inc("Total bullish RTH entry bars (close>open & close>flowVwap)", split);

          if (candName.includes("Put Wall / King Node & Flux Extremity Reclaim")) {
            bo.inc("  [Slot] Swallowed by Setup 1B (Put Wall / King Node Reclaim)", split);
          } else if (candName.includes("Zero-Gamma Flip & Flux Reclaim")) {
            bo.inc("  [Slot] Swallowed by Setup 1C (Zero-Gamma Flip)", split);
            if (wallSource === "PROXY") {
              bo.inc("  [Slot] Swallowed by Setup 1C & killed by Proxy-ZG disable", split);
            }
          } else if (candName.includes("Flow Bounce")) {
            bo.inc("  [Slot] Swallowed by Flow Band Bounce (-2s/-1s)", split);
          }

          const failPosG = isPosGamma && Math.abs(pe) < 1.5;
          const failChi = chi < 0.6;
          const failPe = pe < 1.25;
          const failFlux = netFlux <= 0;
          const failSma = bar.close <= bar.sma34;
          const failDiv = div5m === "BEAR";
          const failCwRoom = !hasCallRoom;
          const exhUpper1s = Boolean(flowSnap.upper1Sigma > 0 && spot >= flowSnap.upper1Sigma * 0.9992 && !testedBullPb);
          const exhZ = fluxZ > (netFlux <= 0 || pe < 0.75 ? 1.0 : 1.25);
          const exhRally = rallyFromOpen > maxUnreclMove && !testedBullPb;
          const exhVwapPct = effVwap > 0 && (spot - effVwap) / spot > 0.0065;
          const failExh = exhUpper1s || exhZ || bearWick || exhRally || exhVwapPct;
          const freshBull = bar.open <= flowSnap.flowVwap + atr5m * 0.15;
          const failStretch = Math.abs(spot - flowSnap.flowVwap) > atr5m * (freshBull ? 1.25 : 0.75);
          const failBody = barBodyAbs > maxBody * (freshBull ? 1.35 : 1.0);

          const fwSpotLtZg = barZeroGamma > 0 && spot < barZeroGamma;
          const fwChiLt50 = chi < 0.5;
          const fwOpenRange = isOpeningRange && (chi < 0.5 || isOpeningNegGamma);
          const fwAny =
            fwSpotLtZg || spot < flowSnap.flowVwap || spot < bar.sma34 || fwChiLt50 || isOpeningNegGamma || fwOpenRange;

          if (failPosG) bo.inc("  [Gate] isPositiveGammaRegime && |Pe| < 1.50", split);
          if (failChi) bo.inc("  [Gate] chi < 0.60", split);
          if (failPe) bo.inc("  [Gate] Pe < 1.25", split);
          if (failFlux) bo.inc("  [Gate] netFluxJ <= 0", split);
          if (failSma) bo.inc("  [Gate] close <= sma34", split);
          if (failDiv) bo.inc("  [Gate] divergence5m === BEAR", split);
          if (failCwRoom) bo.inc("  [Gate] Opposing Call Wall room fail (!hasAdequateCallRoom)", split);
          if (failExh) bo.inc("  [Gate] isAdvectionBreakoutExhausted (any sub-clause)", split);
          if (exhUpper1s) bo.inc("    -> Exhausted: spot >= upper1Sigma w/o VWAP pullback", split);
          if (exhZ) bo.inc("    -> Exhausted: fluxZScore > 1.25 (or > 1.0 weak Pe)", split);
          if (bearWick) bo.inc("    -> Exhausted: bearish wick rejection", split);
          if (failStretch) bo.inc("  [Gate] VWAP stretch > 0.75*ATR (1.25*ATR fresh flip)", split);
          if (failBody) bo.inc("  [Gate] barBody > maxSignalBarBody", split);
          if (fwAny) bo.inc("  [Gate] Counter-Trend CALL Firewall (isCounterTrendCallBlocked)", split);
          if (fwSpotLtZg) bo.inc("    -> Firewall sub: spot < zeroGamma", split);
          if (fwOpenRange) bo.inc("    -> Firewall sub: isOpeningRange (< 09:45) & (chi<0.50 | openNegG)", split);
          if (fwChiLt50) bo.inc("    -> Firewall sub: chi < 0.50", split);

          const rawBoPass =
            !failPosG &&
            !failChi &&
            !failPe &&
            !failFlux &&
            !failSma &&
            !failDiv &&
            !failCwRoom &&
            !failExh &&
            !failStretch &&
            !failBody;
          if (rawBoPass) bo.inc("  [Pass] Raw physics pass (ignoring slot swallowing & firewall)", split);

          if (candName.startsWith("Gaia Advection Breakout")) {
            bo.inc("  [Pass] Actually emitted as Gaia Advection Breakout by prod engine", split);
            const trigTs = Math.max(lastBullVwapCrossTs, lastBull5mTurnTs);
            if (Math.round((bar.ts - trigTs) / 60) <= 15) {
              bo.inc("  [Pass] Emitted AND entryLag <= 15m", split);
            }
          }
        }

        // (b) 09:35-10:30 PUT Starvation Audit
        if (bar.totalMinutes >= 575 && bar.totalMinutes < 630 && flowSnap && bar.close < bar.open && spot < flowSnap.flowVwap) {
          op.inc("Total 09:35-10:30 bearish bars (close<open & close<flowVwap)", split);

          const isSetup1A =
            candName.includes("Bearish Open") || candName.includes("Bearish Zero-Gamma Flush");
          if (isSetup1A) {
            op.inc("  [Slot] Swallowed by Setup 1A (Pre-Mkt Rej / Bearish ZG Flush)", split);
            if (wallSource === "PROXY" && classifySetupBucket(candName, 1) === "Zero-Gamma Flip") {
              op.inc("    -> Setup 1A killed by EXP_C Proxy-ZG bucket match", split);
            } else {
              op.inc("    -> Setup 1A on LIVE_CACHE walls (not proxy-ZG killed)", split);
            }
          } else if (candName.includes("Flow Rejection")) {
            op.inc("  [Slot] Swallowed by Flow Band +2s/+1s Rejection", split);
          }

          if (idx < 2 || pe === 0) op.inc("  [Warmup] Early bar idx < 2 OR flowSnap Pe == 0", split);
          const failChi = chi > 0.4;
          const failPe = pe > -1.25;
          const failFlux = netFlux >= 0;
          const failSma = bar.close >= bar.sma34;
          const failDiv = div5m === "BULL";
          const failPwRoom = !hasPutRoom;
          const maxNegZ = netFlux >= 0 || pe > -0.75 ? -1.0 : -1.25;
          const isFluxExh = fluxZ < maxNegZ || (effVwap > 0 && (effVwap - spot) / spot > 0.0065);
          const exhLower1s = Boolean(flowSnap.lower1Sigma > 0 && spot <= flowSnap.lower1Sigma * 1.0008 && !testedBearPb);
          const exhFlush = flushFromOpen > maxUnreclMove && !testedBearPb;
          const failExh = isFluxExh || bullWick || exhLower1s || exhFlush;
          const freshBear = bar.open >= flowSnap.flowVwap - atr5m * 0.15;
          const failStretch = Math.abs(spot - flowSnap.flowVwap) > atr5m * (freshBear ? 1.25 : 0.75);
          const failBody = barBodyAbs > maxBody * (freshBear ? 1.35 : 1.0);

          if (failChi) op.inc("  [Gate] chi > 0.40", split);
          if (failPe) op.inc("  [Gate] Pe > -1.25", split);
          if (failFlux) op.inc("  [Gate] netFluxJ >= 0", split);
          if (failSma) op.inc("  [Gate] close >= sma34", split);
          if (failDiv) op.inc("  [Gate] divergence5m === BULL", split);
          if (failPwRoom) op.inc("  [Gate] Opposing Put Wall room fail (!hasAdequatePutRoom)", split);
          if (failExh) op.inc("  [Gate] isAdvectionBreakdownExhausted (any sub-clause)", split);
          if (exhLower1s) op.inc("    -> Exhausted: spot <= lower1Sigma w/o VWAP pullback", split);
          if (isFluxExh) op.inc("    -> Exhausted: isFluxExhausted (z < -1.0/-1.25)", split);
          if (bullWick) op.inc("    -> Exhausted: bullish wick rejection", split);
          if (failStretch) op.inc("  [Gate] VWAP stretch > 0.75*ATR (1.25*ATR fresh flip)", split);
          if (failBody) op.inc("  [Gate] barBody > maxSignalBarBody", split);

          const rawBdPass =
            !failChi && !failPe && !failFlux && !failSma && !failDiv && !failPwRoom && !failExh && !failStretch && !failBody;
          if (rawBdPass) op.inc("  [Pass] Raw Breakdown physics pass (ignoring Setup 1A slot)", split);

          if (candName.startsWith("Gaia Advection Breakdown")) {
            op.inc("  [Pass] Emitted as Gaia Advection Breakdown (09:35-10:30)", split);
          }
          if (
            cand &&
            cand.contractType === "PUT" &&
            !(wallSource === "PROXY" && classifySetupBucket(candName, 1) === "Zero-Gamma Flip")
          ) {
            op.inc("  [Pass] Emitted as ANY non-Proxy-ZG PUT (09:35-10:30)", split);
          }
        }
      }

      priorDayClose = sessionBars[sessionBars.length - 1].close;
    }
  } finally {
    console.warn = origWarn;
  }

  return {
    breakoutRows: Array.from(bo.map.values()),
    openPutRows: Array.from(op.map.values()),
  };
}

function fmtPhase2SplitCell(trades: AuditedTrade[]): string {
  const gs = computeGroupStats("s", trades);
  if (gs.trades === 0) return "  0 |   0.0% |   0.0% |  +0.00R |  0.00 |     $0";
  const spotWr = (trades.filter((t) => t.spotHit1xBeforeNeg1x).length / gs.trades) * 100;
  const pfStr = gs.profitFactor === null ? "N/A" : gs.profitFactor === Infinity ? "INF" : gs.profitFactor.toFixed(2);
  const erStr = `${gs.expectancyR >= 0 ? "+" : ""}${gs.expectancyR.toFixed(2)}R`;
  const netStr = `${gs.netDollars >= 0 ? "+" : "-"}$${Math.abs(gs.netDollars).toFixed(0)}`;
  return `${String(gs.trades).padStart(3)} | ${spotWr.toFixed(1).padStart(5)}% | ${gs.winRatePct
    .toFixed(1)
    .padStart(5)}% | ${erStr.padStart(7)} | ${pfStr.padStart(5)} | ${netStr.padStart(6)}`;
}

async function runAndPrintXrayPhase2Report(shared: SharedReplayData): Promise<void> {
  const { ticker } = shared;
  console.log("\n================================================================================");
  console.log(`   HYPERION --XRAY-PHASE2 FORENSIC AUTOPSY & PHYSICS UPGRADE MATRIX (${ticker})`);
  console.log("================================================================================");

  // -------------------------------------------------------------------------
  // PART 1.1: Autopsy of "Spot Won (+1.0x ATR) Yet Option Lost" on EXP_C [TP65]
  // -------------------------------------------------------------------------
  const expCTp65Cfg = makePresetConfig("EXP_C_TP65");
  const expCOut = await runExperimentSimulation(shared, expCTp65Cfg);
  const leakTrades = expCOut.trades.filter((t) => t.spotHit1xBeforeNeg1x && !t.won);

  console.log(
    `\n### PART 1.1 — AUTOPSY: SPOT WON (+1.0x ATR) YET OPTION LOST (${ticker} · EXP_C [TP65] · ${leakTrades.length} trades)`
  );
  const ah =
    "| Split | Date       | Time  | Setup                                  |  Ask  | Delta | Sprd% | ATR5m | 1.25*ATR*d/Ask | PeakMFE |  Real% | Hold | ExitReason                       |";
  const asep = "-".repeat(ah.length);
  console.log(asep);
  console.log(ah);
  console.log(asep);

  for (const t of leakTrades) {
    const isBreakdown = /Gaia Advection Breakdown/i.test(t.setupName);
    const setupShort = `${isBreakdown ? "[BD*] " : ""}${normalizeExactSetupFamily(t.setupName)}`.slice(0, 38);
    const ratio125 = (1.25 * t.entryAtr5m * Math.abs(t.entryDelta)) / Math.max(0.01, t.entryAsk);
    const realStr = `${t.pnlOptionPct >= 0 ? "+" : ""}${t.pnlOptionPct.toFixed(1)}%`;
    const mfeStr = `${t.peakOptionMfePct >= 0 ? "+" : ""}${t.peakOptionMfePct.toFixed(1)}%`;
    console.log(
      `| ${t.split.padEnd(5)} | ${t.date} | ${t.entryTimeEt.slice(0, 5)} | ${setupShort.padEnd(38)} | $${t.entryAsk
        .toFixed(2)
        .padStart(4)} | ${Math.abs(t.entryDelta).toFixed(2).padStart(5)} | ${t.entrySpreadPct
        .toFixed(1)
        .padStart(4)}% | ${t.entryAtr5m.toFixed(2).padStart(5)} | ${(ratio125 * 100)
        .toFixed(1)
        .padStart(13)}% | ${mfeStr.padStart(7)} | ${realStr.padStart(6)} | ${`${t.holdMins}m`.padStart(4)} | ${t.exitReason
        .slice(0, 32)
        .padEnd(32)} |`
    );
  }
  console.log(asep);
  if (leakTrades.length > 0) {
    const bdCount = leakTrades.filter((t) => /Gaia Advection Breakdown/i.test(t.setupName)).length;
    const avgRatio =
      (leakTrades.reduce((a, t) => a + (1.25 * t.entryAtr5m * Math.abs(t.entryDelta)) / Math.max(0.01, t.entryAsk), 0) /
        leakTrades.length) *
      100;
    const avgSpreadPct = leakTrades.reduce((a, t) => a + t.entrySpreadPct, 0) / leakTrades.length;
    const avgPeakMfe = leakTrades.reduce((a, t) => a + t.peakOptionMfePct, 0) / leakTrades.length;
    const avgHold = leakTrades.reduce((a, t) => a + t.holdMins, 0) / leakTrades.length;
    console.log(
      `  Summary: ${leakTrades.length} leaked trades (${bdCount} [BD*] Gaia Advection Breakdown) | Avg 1.25*ATR*d/Ask: ${avgRatio.toFixed(
        1
      )}% | Avg Spread: ${avgSpreadPct.toFixed(1)}% | Avg Peak MFE: +${avgPeakMfe.toFixed(1)}% | Avg Hold: ${avgHold.toFixed(0)}m`
    );
  }

  // -------------------------------------------------------------------------
  // PART 1.2: Starvation Clause Counter (signalScoring.ts across all 100 days)
  // -------------------------------------------------------------------------
  const starvation = runStarvationClauseAudit(shared);
  const printClauseTable = (title: string, rows: ClauseCounterRow[]) => {
    console.log(`\n### ${title}`);
    const th = "| Clause / Gate in signalScoring.ts                                   |  IS (60d) | OOS (40d) | Total |";
    const ts = "-".repeat(th.length);
    console.log(ts);
    console.log(th);
    console.log(ts);
    for (const r of rows) {
      const tot = r.isCount + r.oosCount;
      console.log(
        `| ${r.clause.padEnd(67)} | ${String(r.isCount).padStart(9)} | ${String(r.oosCount).padStart(9)} | ${String(
          tot
        ).padStart(5)} |`
      );
    }
    console.log(ts);
  };
  printClauseTable(
    `PART 1.2A — STARVATION CLAUSE COUNTER: GAIA ADVECTION BREAKOUT (${ticker} · 100d)`,
    starvation.breakoutRows
  );
  printClauseTable(
    `PART 1.2B — STARVATION CLAUSE COUNTER: 09:35-10:30 PUT ENTRIES (${ticker} · 100d)`,
    starvation.openPutRows
  );

  // -------------------------------------------------------------------------
  // PART 2: Controlled 100-Day Physics Upgrade Matrix (Strict $100 Cap)
  // -------------------------------------------------------------------------
  const controlBase: ExperimentConfig = {
    ...expCTp65Cfg,
    id: "CONTROL",
    label: "1. CONTROL (EXP_C TP45/BE25)",
    intrabarTpPct: 45,
    intrabarBeArmPct: 25,
    minTollClearanceRatio: null,
    enableP2MomentumUpgrade: false,
  };

  const variants: ExperimentConfig[] = [
    controlBase,
    {
      ...controlBase,
      id: "P1_TOLL_CLEARANCE",
      label: "2. P1_TOLL_CLEARANCE (>=0.30)",
      minTollClearanceRatio: 0.3,
    },
    {
      ...controlBase,
      id: "P2_UNBLOCK_MOMENTUM",
      label: "3. P2_MOMENTUM+PRUNE (TP45/BE25)",
      minTollClearanceRatio: 0.3,
      enableP2MomentumUpgrade: true,
    },
    {
      ...controlBase,
      id: "P3A_MOMENTUM_TP65_BE25",
      label: "4a. P3_MOMENTUM (TP65/BE25)",
      minTollClearanceRatio: 0.3,
      enableP2MomentumUpgrade: true,
      intrabarTpPct: 65,
      intrabarBeArmPct: 25,
    },
    {
      ...controlBase,
      id: "P3B_MOMENTUM_TP65_BE35",
      label: "4b. P3_MOMENTUM (TP65/BE35)",
      minTollClearanceRatio: 0.3,
      enableP2MomentumUpgrade: true,
      intrabarTpPct: 65,
      intrabarBeArmPct: 35,
    },
  ];

  const variantOuts: SimulationOutput[] = [];
  let totalViolations = expCOut.totalViolations;
  for (const v of variants) {
    const out = await runExperimentSimulation(shared, v);
    variantOuts.push(out);
    totalViolations += out.totalViolations;
  }

  console.log(`\n### PART 2 — CONTROLLED 100-DAY PHYSICS UPGRADE MATRIX (${ticker} · STRICT $100 CAP)`);
  const ph =
    "| Variant                          | IS (N | SpotWR | OptWR | E[R] | PF | Net$)     | OOS (N | SpotWR | OptWR | E[R] | PF | Net$)    | Combined (N | SpotWR | OptWR | E[R] | PF | Net$) |  MaxDD  | TollVeto | Viol |";
  const ps = "-".repeat(ph.length);
  console.log(ps);
  console.log(ph);
  console.log(ps);
  for (const o of variantOuts) {
    const isT = o.trades.filter((t) => t.split === "IS");
    const oosT = o.trades.filter((t) => t.split === "OOS");
    const tollTot = o.gateFunnel.tollVetoIS + o.gateFunnel.tollVetoOOS;
    console.log(
      `| ${o.config.label.padEnd(32)} | ${fmtPhase2SplitCell(isT).padEnd(46)} | ${fmtPhase2SplitCell(oosT).padEnd(
        46
      )} | ${fmtPhase2SplitCell(o.trades).padEnd(48)} | ${`$${o.combinedStats.maxDrawdownDollars.toFixed(0)}`.padStart(
        7
      )} | ${String(tollTot).padStart(8)} | ${String(o.totalViolations).padStart(4)} |`
    );
  }
  console.log(ps);

  // Best variant among P2 / P3a / P3b (by Combined E[R], tie-broken by OOS E[R])
  const p2p3Candidates = variantOuts.slice(2);
  const bestVariant = p2p3Candidates.reduce((best, cur) => {
    if (cur.combinedStats.expectancyR !== best.combinedStats.expectancyR) {
      return cur.combinedStats.expectancyR > best.combinedStats.expectancyR ? cur : best;
    }
    return cur.oosStats.expectancyR > best.oosStats.expectancyR ? cur : best;
  }, p2p3Candidates[0]);

  const bestIs = bestVariant.trades.filter((t) => t.split === "IS");
  const bestOos = bestVariant.trades.filter((t) => t.split === "OOS");
  const bestFamilies = Array.from(new Set(bestVariant.trades.map((t) => normalizeExactSetupFamily(t.setupName)))).sort();
  printXraySideBySideTable(
    `PART 2B — EXACT SETUP NAME BREAKDOWN FOR BEST VARIANT: ${bestVariant.config.label} (${ticker})`,
    bestFamilies,
    bestIs,
    bestOos,
    (t) => normalizeExactSetupFamily(t.setupName)
  );

  // Also print Direction x Time-of-Day for the best variant to confirm 09:35-10:30 PUT & CALL unblocking
  const todKeys = [
    "CALL | 09:35-10:30",
    "CALL | 10:30-12:00",
    "CALL | 12:00-14:30",
    "PUT  | 09:35-10:30",
    "PUT  | 10:30-12:00",
    "PUT  | 12:00-14:30",
  ];
  printXraySideBySideTable(
    `PART 2C — TIME-OF-DAY x DIRECTION FOR BEST VARIANT: ${bestVariant.config.label} (${ticker})`,
    todKeys,
    bestIs,
    bestOos,
    (t) => `${t.direction.padEnd(4)} | ${t.timeWindow}`
  );

  if (totalViolations > 0) {
    console.error(`>> [WARNING] ${totalViolations} invariant violation(s) detected in ${ticker} --xray-phase2. <<`);
    process.exitCode = 1;
  } else {
    console.log(
      `>> [CERTIFIED] 0 invariant violations across EXP_C autopsy + 5 controlled physics upgrade runs for ${ticker}. <<\n`
    );
  }
}

// ---------------------------------------------------------------------------
// --xray-phase3: P1 Payoff/Exit Autopsy & 5 Controlled Microstructure Upgrades
// ---------------------------------------------------------------------------

function normalizeExitReasonBucket(reason: string): string {
  const r = reason.toUpperCase();
  if (r.includes("FIXED TP1 HARVEST") || r.includes("TP1")) return "TP45/TP50 Fixed Harvest";
  if (r.includes("PROFIT LOCK") || r.includes("BE LOCK") || r.includes("RATCHET")) return "BE / Profit Lock Ratchet";
  if (r.includes("EARLY FAILED-IMPULSE")) return "25m Failed-Impulse Exit";
  if (r.includes("STALL STOP") || r.includes("75M THETA")) return "75m -38% Stall Stop";
  if (r.includes("HARD STOP")) return "-45%/-35% Hard Stop";
  if (r.includes("FLUX") || r.includes("REVERSAL")) return "Flux Reversal Lock";
  if (r.includes("CUTOFF") || r.includes("CLOSE") || r.includes("MOC")) return "EOD 15:55 Cutoff";
  if (r.includes("STOP LOSS") || r.includes("INVALIDATION")) return "Spot Stop / Invalidation";
  if (r.includes("WALL") || r.includes("TARGET") || r.includes("HARVEST")) return "Structural Wall Harvest";
  return reason.slice(0, 26);
}

function classifyDeltaBucket(absDelta: number): string {
  if (absDelta < 0.24) return "|delta| < 0.24";
  if (absDelta < 0.28) return "0.24 <= |delta| < 0.28";
  return "|delta| >= 0.28";
}

function fmtPhase3ExitCell(trades: AuditedTrade[]): string {
  const n = trades.length;
  if (n === 0) return "  0 |     -  |    - |       - ";
  const avgPct = trades.reduce((a, t) => a + t.pnlOptionPct, 0) / n;
  const avgHold = trades.reduce((a, t) => a + t.holdMins, 0) / n;
  const net = trades.reduce((a, t) => a + t.pnlDollars, 0);
  const pctStr = `${avgPct >= 0 ? "+" : ""}${avgPct.toFixed(1)}%`;
  const netStr = `${net >= 0 ? "+" : "-"}$${Math.abs(net).toFixed(0)}`;
  return `${String(n).padStart(3)} | ${pctStr.padStart(6)} | ${`${avgHold.toFixed(0)}m`.padStart(4)} | ${netStr.padStart(8)}`;
}

function fmtPhase3DeltaCell(trades: AuditedTrade[]): string {
  const gs = computeGroupStats("d", trades);
  if (gs.trades === 0) return "  0 |     -  |     -  |    -   |       - ";
  const realWinPct = (trades.filter((t) => t.pnlOptionPct >= 10).length / gs.trades) * 100;
  const erStr = `${gs.expectancyR >= 0 ? "+" : ""}${gs.expectancyR.toFixed(2)}R`;
  const netStr = `${gs.netDollars >= 0 ? "+" : "-"}$${Math.abs(gs.netDollars).toFixed(0)}`;
  return `${String(gs.trades).padStart(3)} | ${realWinPct.toFixed(1).padStart(5)}% | ${gs.winRatePct
    .toFixed(1)
    .padStart(5)}% | ${erStr.padStart(6)} | ${netStr.padStart(8)}`;
}

function fmtPhase3MetricsRow(trades: AuditedTrade[]): string {
  const gs = computeGroupStats("m", trades);
  if (gs.trades === 0) {
    return "  0 |   0.0% |   0.0% |   +0.0% |   +0.0% |  +0.00R |  0.00 |     $0";
  }
  const realWins = trades.filter((t) => t.pnlOptionPct >= 10).length;
  const realWinPct = (realWins / gs.trades) * 100;
  const pfStr = gs.profitFactor === null ? "N/A" : gs.profitFactor === Infinity ? "INF" : gs.profitFactor.toFixed(2);
  const erStr = `${gs.expectancyR >= 0 ? "+" : ""}${gs.expectancyR.toFixed(2)}R`;
  const avgWinStr = `+${gs.avgWinPct.toFixed(1)}%`;
  const avgLossStr = `${gs.avgLossPct.toFixed(1)}%`;
  const netStr = `${gs.netDollars >= 0 ? "+" : "-"}$${Math.abs(gs.netDollars).toFixed(0)}`;
  return `${String(gs.trades).padStart(3)} | ${realWinPct.toFixed(1).padStart(5)}% | ${gs.winRatePct
    .toFixed(1)
    .padStart(5)}% | ${avgWinStr.padStart(7)} | ${avgLossStr.padStart(7)} | ${erStr.padStart(7)} | ${pfStr.padStart(
    5
  )} | ${netStr.padStart(6)}`;
}

async function runAndPrintXrayPhase3Report(shared: SharedReplayData): Promise<void> {
  const { ticker } = shared;
  console.log("\n================================================================================");
  console.log(`   HYPERION --XRAY-PHASE3 P1 PAYOFF AUTOPSY & MICROSTRUCTURE UPGRADES (${ticker})`);
  console.log("================================================================================");

  const expCBase = makePresetConfig("EXP_C_TP65");

  // 1. P1_BASE (exact control matching Phase 2 P1_TOLL_CLEARANCE)
  const p1BaseCfg: ExperimentConfig = {
    ...expCBase,
    id: "P1_BASE",
    label: "1. P1_BASE (Toll15>=.30 TP45/BE25)",
    intrabarTpPct: 45,
    intrabarBeArmPct: 25,
    intrabarBeLockPct: 2,
    minTollClearanceRatio: 0.3,
    tollThetaWindowMins: 15,
    minEntryAbsDelta: null,
    useEarlyStall25m: false,
    hardStopPct: 45,
    enableP2MomentumUpgrade: false,
    enablePost1030Breakout: false,
  };

  const p1BaseOut = await runExperimentSimulation(shared, p1BaseCfg);
  const p1Is = p1BaseOut.trades.filter((t) => t.split === "IS");
  const p1Oos = p1BaseOut.trades.filter((t) => t.split === "OOS");

  // -------------------------------------------------------------------------
  // PART 1.1: P1 Exit Reason Breakdown + Real Profit vs BE Scratch Separation
  // -------------------------------------------------------------------------
  const exitOrder = [
    "TP45/TP50 Fixed Harvest",
    "BE / Profit Lock Ratchet",
    "75m -38% Stall Stop",
    "-45%/-35% Hard Stop",
    "Flux Reversal Lock",
    "EOD 15:55 Cutoff",
    "Spot Stop / Invalidation",
    "Structural Wall Harvest",
  ];
  const observedExits = Array.from(new Set(p1BaseOut.trades.map((t) => normalizeExitReasonBucket(t.exitReason))));
  const allExitKeys = [
    ...exitOrder.filter((k) => observedExits.includes(k)),
    ...observedExits.filter((k) => !exitOrder.includes(k)),
  ];

  console.log(`\n### PART 1.1A — P1_BASE EXIT REASON BREAKDOWN (${ticker} · N=${p1BaseOut.trades.length})`);
  const eh =
    "| Exit Reason                | IS  (N | AvgOpt% | Hold |    Total$) | OOS (N | AvgOpt% | Hold |    Total$) | All (N | AvgOpt% | Hold |    Total$) |";
  const es = "-".repeat(eh.length);
  console.log(es);
  console.log(eh);
  console.log(es);
  for (const key of allExitKeys) {
    const isSub = p1Is.filter((t) => normalizeExitReasonBucket(t.exitReason) === key);
    const oosSub = p1Oos.filter((t) => normalizeExitReasonBucket(t.exitReason) === key);
    const allSub = p1BaseOut.trades.filter((t) => normalizeExitReasonBucket(t.exitReason) === key);
    console.log(
      `| ${key.padEnd(26)} | ${fmtPhase3ExitCell(isSub).padEnd(36)} | ${fmtPhase3ExitCell(oosSub).padEnd(
        36
      )} | ${fmtPhase3ExitCell(allSub).padEnd(36)} |`
    );
  }
  console.log(es);

  // Explicit 3-tier payoff separation: Real Profit Wins (>= +10%) vs BE Scratches (0%..+9.9%) vs Losses (<0%)
  const tierDefs: Array<{ label: string; pred: (t: AuditedTrade) => boolean }> = [
    { label: "Real Profit Wins (>= +10%)", pred: (t) => t.pnlOptionPct >= 10 },
    { label: "BE Scratches (0% to +9.9%)", pred: (t) => t.pnlOptionPct >= 0 && t.pnlOptionPct < 10 },
    { label: "Losses (< 0%)", pred: (t) => t.pnlOptionPct < 0 },
  ];
  console.log(`\n### PART 1.1B — P1_BASE PAYOFF TIERS: REAL WINS vs. BE SCRATCHES (${ticker})`);
  const th =
    "| Payoff Tier                | IS  (N | AvgOpt% | Hold |    Total$) | OOS (N | AvgOpt% | Hold |    Total$) | All (N | AvgOpt% | Hold |    Total$) |";
  const ts = "-".repeat(th.length);
  console.log(ts);
  console.log(th);
  console.log(ts);
  for (const td of tierDefs) {
    const isSub = p1Is.filter(td.pred);
    const oosSub = p1Oos.filter(td.pred);
    const allSub = p1BaseOut.trades.filter(td.pred);
    console.log(
      `| ${td.label.padEnd(26)} | ${fmtPhase3ExitCell(isSub).padEnd(36)} | ${fmtPhase3ExitCell(oosSub).padEnd(
        36
      )} | ${fmtPhase3ExitCell(allSub).padEnd(36)} |`
    );
  }
  console.log(ts);

  // -------------------------------------------------------------------------
  // PART 1.2: P1 Delta Bucket Breakdown (IS vs OOS)
  // -------------------------------------------------------------------------
  const deltaKeys = ["|delta| < 0.24", "0.24 <= |delta| < 0.28", "|delta| >= 0.28"];
  console.log(`\n### PART 1.2 — P1_BASE DELTA BUCKET BREAKDOWN (${ticker})`);
  const dh =
    "| Delta Bucket               | IS  (N | RealW% | OptWR% |   E[R] |    Net$) | OOS (N | RealW% | OptWR% |   E[R] |    Net$) |";
  const ds = "-".repeat(dh.length);
  console.log(ds);
  console.log(dh);
  console.log(ds);
  for (const dk of deltaKeys) {
    const isSub = p1Is.filter((t) => classifyDeltaBucket(Math.abs(t.entryDelta)) === dk);
    const oosSub = p1Oos.filter((t) => classifyDeltaBucket(Math.abs(t.entryDelta)) === dk);
    console.log(
      `| ${dk.padEnd(26)} | ${fmtPhase3DeltaCell(isSub).padEnd(44)} | ${fmtPhase3DeltaCell(oosSub).padEnd(44)} |`
    );
  }
  console.log(ds);

  // -------------------------------------------------------------------------
  // PART 2: 5 Controlled Microstructure Upgrades on Top of P1 ($100 Cap)
  // -------------------------------------------------------------------------
  const pickBetter = (a: SimulationOutput, b: SimulationOutput): SimulationOutput => {
    if (a.combinedStats.expectancyR !== b.combinedStats.expectancyR) {
      return a.combinedStats.expectancyR > b.combinedStats.expectancyR ? a : b;
    }
    return a.oosStats.expectancyR >= b.oosStats.expectancyR ? a : b;
  };

  // 2. P1A: |delta| >= 0.25 + 30m-theta toll clearance >= 0.30
  const p1aCfg: ExperimentConfig = {
    ...p1BaseCfg,
    id: "P1A_DELTA_THETA30",
    label: "2. P1A_DELTA25_THETA30",
    minEntryAbsDelta: 0.25,
    tollThetaWindowMins: 30,
  };
  const p1aOut = await runExperimentSimulation(shared, p1aCfg);

  // 3a & 3b. P1B: Early 25m Failed-Impulse Exit, comparing hard stop -45% vs -35%
  const p1b45Cfg: ExperimentConfig = {
    ...p1aCfg,
    id: "P1B_STALL25_STOP45",
    label: "3a. P1B_STALL25 (Stop -45%)",
    useEarlyStall25m: true,
    hardStopPct: 45,
  };
  const p1b35Cfg: ExperimentConfig = {
    ...p1aCfg,
    id: "P1B_STALL25_STOP35",
    label: "3b. P1B_STALL25 (Stop -35%)",
    useEarlyStall25m: true,
    hardStopPct: 35,
  };
  const p1b45Out = await runExperimentSimulation(shared, p1b45Cfg);
  const p1b35Out = await runExperimentSimulation(shared, p1b35Cfg);
  const bestP1b = pickBetter(p1b45Out, p1b35Out);

  // 4a & 4b. P1C: Profit Floor Upgrade on top of best P1B hard stop
  const p1cLock12Cfg: ExperimentConfig = {
    ...bestP1b.config,
    id: "P1C_LOCK12_TP50",
    label: `4a. P1C (+28->+12, TP50, S-${bestP1b.config.hardStopPct ?? 45})`,
    intrabarBeArmPct: 28,
    intrabarBeLockPct: 12,
    intrabarTpPct: 50,
  };
  const p1cLock5Cfg: ExperimentConfig = {
    ...bestP1b.config,
    id: "P1C_LOCK5_TP45",
    label: `4b. P1C (+25->+5,  TP45, S-${bestP1b.config.hardStopPct ?? 45})`,
    intrabarBeArmPct: 25,
    intrabarBeLockPct: 5,
    intrabarTpPct: 45,
  };
  const p1cLock12Out = await runExperimentSimulation(shared, p1cLock12Cfg);
  const p1cLock5Out = await runExperimentSimulation(shared, p1cLock5Cfg);

  const bestP1bc = [p1b45Out, p1b35Out, p1cLock12Out, p1cLock5Out].reduce((best, cur) => pickBetter(best, cur));

  // 5. P1D: Best of P1B/P1C + Post-10:30 ET Breakout Unblock
  const p1dCfg: ExperimentConfig = {
    ...bestP1bc.config,
    id: "P1D_POST_1030_BREAKOUT",
    label: "5. P1D_POST_1030_BREAKOUT",
    enablePost1030Breakout: true,
  };
  const p1dOut = await runExperimentSimulation(shared, p1dCfg);

  const allOuts = [p1BaseOut, p1aOut, p1b45Out, p1b35Out, p1cLock12Out, p1cLock5Out, p1dOut];
  const totalViolations = allOuts.reduce((a, o) => a + o.totalViolations, 0);

  console.log(
    `\n  [Selection Trace] Best P1B stop = -${bestP1b.config.hardStopPct ?? 45}% (${bestP1b.config.id}) | Best P1B/P1C base for P1D = ${bestP1bc.config.id}`
  );

  // Print clean 3-panel tables (IS, OOS, Combined + MaxDD + Vetos + Viol) with ALL requested metrics
  const printPanel = (title: string, mode: "IS" | "OOS" | "COMBINED") => {
    console.log(`\n### ${title}`);
    const extraCols = mode === "COMBINED" ? " |  MaxDD  | dVeto | tVeto | Viol |" : " |";
    const hdr = `| Variant                            |   N | RealW% | TotWR% | AvgWin% | AvgLos% |    E[R] |    PF |   Net$${extraCols}`;
    const sep = "-".repeat(hdr.length);
    console.log(sep);
    console.log(hdr);
    console.log(sep);
    for (const o of allOuts) {
      const subset =
        mode === "IS"
          ? o.trades.filter((t) => t.split === "IS")
          : mode === "OOS"
            ? o.trades.filter((t) => t.split === "OOS")
            : o.trades;
      const tail =
        mode === "COMBINED"
          ? ` | ${`$${o.combinedStats.maxDrawdownDollars.toFixed(0)}`.padStart(7)} | ${String(
              o.gateFunnel.deltaVetoIS + o.gateFunnel.deltaVetoOOS
            ).padStart(5)} | ${String(o.gateFunnel.tollVetoIS + o.gateFunnel.tollVetoOOS).padStart(5)} | ${String(
              o.totalViolations
            ).padStart(4)} |`
          : " |";
      console.log(`| ${o.config.label.padEnd(34)} | ${fmtPhase3MetricsRow(subset)}${tail}`);
    }
    console.log(sep);
  };

  printPanel(`PART 2A — P1 MICROSTRUCTURE MATRIX: IN-SAMPLE 60d (${ticker} · $100 CAP)`, "IS");
  printPanel(`PART 2B — P1 MICROSTRUCTURE MATRIX: OUT-OF-SAMPLE 40d (${ticker} · $100 CAP)`, "OOS");
  printPanel(`PART 2C — P1 MICROSTRUCTURE MATRIX: COMBINED 100d (${ticker} · $100 CAP)`, "COMBINED");

  // Part 2D: Exact Setup Name Breakdown (IS vs OOS) for P1D_POST_1030_BREAKOUT
  const p1dIs = p1dOut.trades.filter((t) => t.split === "IS");
  const p1dOos = p1dOut.trades.filter((t) => t.split === "OOS");
  const p1dFamilies = Array.from(new Set(p1dOut.trades.map((t) => normalizeExactSetupFamily(t.setupName)))).sort();
  printXraySideBySideTable(
    `PART 2D — EXACT SETUP NAME BREAKDOWN: 5. P1D_POST_1030_BREAKOUT (${ticker})`,
    p1dFamilies,
    p1dIs,
    p1dOos,
    (t) => normalizeExactSetupFamily(t.setupName)
  );

  if (totalViolations > 0) {
    console.error(`>> [WARNING] ${totalViolations} invariant violation(s) detected in ${ticker} --xray-phase3. <<`);
    process.exitCode = 1;
  } else {
    console.log(
      `>> [CERTIFIED] 0 invariant violations across all ${allOuts.length} --xray-phase3 runs for ${ticker}. <<\n`
    );
  }
}

// ---------------------------------------------------------------------------
// --xray-phase4: Unstarved P1 Microstructure & Goldilocks-Leverage ($100 vs $200)
// ---------------------------------------------------------------------------

async function runAndPrintXrayPhase4Report(shared: SharedReplayData): Promise<void> {
  const { ticker } = shared;
  console.log("\n================================================================================");
  console.log(`   HYPERION --XRAY-PHASE4 UNSTARVED P1 & GOLDILOCKS LEVERAGE ($100 vs $200 · ${ticker})`);
  console.log("================================================================================");

  const expCBase = makePresetConfig("EXP_C_TP65");
  const pickBetter = (a: SimulationOutput, b: SimulationOutput): SimulationOutput => {
    if (a.combinedStats.expectancyR !== b.combinedStats.expectancyR) {
      return a.combinedStats.expectancyR > b.combinedStats.expectancyR ? a : b;
    }
    return a.oosStats.expectancyR >= b.oosStats.expectancyR ? a : b;
  };

  // --- BLOCK A: STRICT $100 CAP (NO |delta|>=0.25 starvation floor; keep Toll15>=0.30) ---
  const a0Cfg: ExperimentConfig = {
    ...expCBase,
    id: "A0_P1_BASE",
    label: "A0. P1_BASE ($100 TP45/BE25->2)",
    outlayCapDollars: 100,
    intrabarTpPct: 45,
    intrabarBeArmPct: 25,
    intrabarBeLockPct: 2,
    minTollClearanceRatio: 0.3,
    maxTollClearanceRatio: null,
    tollThetaWindowMins: 15,
    minEntryAbsDelta: null,
    useEarlyStall25m: false,
    hardStopPct: 45,
    enableP2MomentumUpgrade: false,
    enablePost1030Breakout: false,
  };
  const a0Out = await runExperimentSimulation(shared, a0Cfg);

  const a1Cfg: ExperimentConfig = {
    ...a0Cfg,
    id: "A1_STALL25_STOP45",
    label: "A1. STALL25 + Stop -45% ($100)",
    useEarlyStall25m: true,
    hardStopPct: 45,
  };
  const a1Out = await runExperimentSimulation(shared, a1Cfg);

  const a2Cfg: ExperimentConfig = {
    ...a1Cfg,
    id: "A2_STALL25_STOP35",
    label: "A2. STALL25 + Stop -35% ($100)",
    hardStopPct: 35,
  };
  const a2Out = await runExperimentSimulation(shared, a2Cfg);

  const bestA12 = pickBetter(a1Out, a2Out);

  const a3aCfg: ExperimentConfig = {
    ...bestA12.config,
    id: "A3A_LOCK12_TP50",
    label: `A3a. TP50/Lock+28->12 (S-${bestA12.config.hardStopPct ?? 45})`,
    intrabarTpPct: 50,
    intrabarBeArmPct: 28,
    intrabarBeLockPct: 12,
  };
  const a3bCfg: ExperimentConfig = {
    ...bestA12.config,
    id: "A3B_LOCK10_TP45",
    label: `A3b. TP45/Lock+25->10 (S-${bestA12.config.hardStopPct ?? 45})`,
    intrabarTpPct: 45,
    intrabarBeArmPct: 25,
    intrabarBeLockPct: 10,
  };
  const a3aOut = await runExperimentSimulation(shared, a3aCfg);
  const a3bOut = await runExperimentSimulation(shared, a3bCfg);

  const bestA3 = pickBetter(a3aOut, a3bOut);

  const a4aCfg: ExperimentConfig = {
    ...bestA3.config,
    id: "A4A_GOLDILOCKS_BAND",
    label: "A4a. GOLDILOCKS [0.30..0.48]",
    maxTollClearanceRatio: 0.48,
  };
  const a4bCfg: ExperimentConfig = {
    ...a4aCfg,
    id: "A4B_GOLDILOCKS_POST1030",
    label: "A4b. GOLDILOCKS + Post-10:30 BO",
    enablePost1030Breakout: true,
  };
  const a4aOut = await runExperimentSimulation(shared, a4aCfg);
  const a4bOut = await runExperimentSimulation(shared, a4bCfg);

  // --- BLOCK B: $200 CAP COUNTERFACTUAL (Full Sample w/ |delta|>=0.25 & 1-2 DTE Eligible) ---
  const b1Cfg: ExperimentConfig = {
    ...expCBase,
    id: "B1_CAP200_DELTA25_P1C",
    label: "B1. $200 |d|>=.25 T30>=.25 S-35",
    outlayCapDollars: 200,
    multiDteDeltaMin: 0.25,
    multiDteDeltaMax: 0.45,
    minEntryAbsDelta: 0.25,
    minTollClearanceRatio: 0.25,
    maxTollClearanceRatio: null,
    tollThetaWindowMins: 30,
    useEarlyStall25m: true,
    hardStopPct: 35,
    intrabarTpPct: 50,
    intrabarBeArmPct: 28,
    intrabarBeLockPct: 12,
    enableP2MomentumUpgrade: false,
    enablePost1030Breakout: false,
  };
  const b1Out = await runExperimentSimulation(shared, b1Cfg);

  const b2Cfg: ExperimentConfig = {
    ...b1Cfg,
    id: "B2_CAP200_WITH_POST1030",
    label: "B2. $200 B1 + Post-10:30 BO",
    enablePost1030Breakout: true,
  };
  const b2Out = await runExperimentSimulation(shared, b2Cfg);

  const blockAOuts = [a0Out, a1Out, a2Out, a3aOut, a3bOut, a4aOut, a4bOut];
  const blockBOuts = [b1Out, b2Out];
  const allOuts = [...blockAOuts, ...blockBOuts];
  const totalViolations = allOuts.reduce((a, o) => a + o.totalViolations, 0);

  const bestBlockA = blockAOuts.reduce((best, cur) => pickBetter(best, cur));
  const bestBlockB = blockBOuts.reduce((best, cur) => pickBetter(best, cur));

  console.log(
    `\n  [Selection Trace] Best A1/A2 = ${bestA12.config.id} | Best A3 = ${bestA3.config.id} | Winner Block A ($100) = ${bestBlockA.config.id} | Winner Block B ($200) = ${bestBlockB.config.id}`
  );

  const printPhase4Panel = (title: string, mode: "IS" | "OOS" | "COMBINED") => {
    console.log(`\n### ${title}`);
    const extraCols =
      mode === "COMBINED" ? " |  MaxDD  | 0DTE/1-2D | fVeto | Viol |" : " |";
    const hdr = `| Variant                            |   N | RealW% | TotWR% | AvgWin% | AvgLos% |    E[R] |    PF |   Net$${extraCols}`;
    const sep = "-".repeat(hdr.length);
    console.log(sep);
    console.log(hdr);
    console.log(sep);
    for (const o of allOuts) {
      if (o === b1Out) {
        console.log(sep);
      }
      const subset =
        mode === "IS"
          ? o.trades.filter((t) => t.split === "IS")
          : mode === "OOS"
            ? o.trades.filter((t) => t.split === "OOS")
            : o.trades;
      const dteStr = `${o.zeroDteCount}/${o.multiDteCount}`;
      const fVeto = o.gateFunnel.fragVetoIS + o.gateFunnel.fragVetoOOS;
      const tail =
        mode === "COMBINED"
          ? ` | ${`$${o.combinedStats.maxDrawdownDollars.toFixed(0)}`.padStart(7)} | ${dteStr.padStart(9)} | ${String(
              fVeto
            ).padStart(5)} | ${String(o.totalViolations).padStart(4)} |`
          : " |";
      console.log(`| ${o.config.label.padEnd(34)} | ${fmtPhase3MetricsRow(subset)}${tail}`);
    }
    console.log(sep);
  };

  printPhase4Panel(`PHASE4-1A — IN-SAMPLE 60d (${ticker} · BLOCK A $100 vs BLOCK B $200)`, "IS");
  printPhase4Panel(`PHASE4-1B — OUT-OF-SAMPLE 40d (${ticker} · BLOCK A $100 vs BLOCK B $200)`, "OOS");
  printPhase4Panel(`PHASE4-1C — COMBINED 100d (${ticker} · BLOCK A $100 vs BLOCK B $200)`, "COMBINED");

  // Print Exit Reason + Exact Setup Breakdown for Winner of Block A ($100) and Winner of Block B ($200)
  const printWinnerDetail = (tag: string, out: SimulationOutput) => {
    const isT = out.trades.filter((t) => t.split === "IS");
    const oosT = out.trades.filter((t) => t.split === "OOS");
    console.log(
      `\n### ${tag} WINNER BREAKDOWN: ${out.config.label} (${ticker} · 0DTE=${out.zeroDteCount} / 1-2DTE=${out.multiDteCount})`
    );
    const exitKeys = Array.from(new Set(out.trades.map((t) => normalizeExitReasonBucket(t.exitReason)))).sort();
    const eh =
      "| Exit Reason                | IS  (N | AvgOpt% | Hold |    Total$) | OOS (N | AvgOpt% | Hold |    Total$) | All (N | AvgOpt% | Hold |    Total$) |";
    const es = "-".repeat(eh.length);
    console.log(es);
    console.log(eh);
    console.log(es);
    for (const k of exitKeys) {
      const isSub = isT.filter((t) => normalizeExitReasonBucket(t.exitReason) === k);
      const oosSub = oosT.filter((t) => normalizeExitReasonBucket(t.exitReason) === k);
      const allSub = out.trades.filter((t) => normalizeExitReasonBucket(t.exitReason) === k);
      console.log(
        `| ${k.padEnd(26)} | ${fmtPhase3ExitCell(isSub).padEnd(36)} | ${fmtPhase3ExitCell(oosSub).padEnd(
          36
        )} | ${fmtPhase3ExitCell(allSub).padEnd(36)} |`
      );
    }
    console.log(es);

    const fams = Array.from(new Set(out.trades.map((t) => normalizeExactSetupFamily(t.setupName)))).sort();
    printXraySideBySideTable(
      `${tag} WINNER EXACT SETUP BREAKDOWN: ${out.config.label} (${ticker})`,
      fams,
      isT,
      oosT,
      (t) => normalizeExactSetupFamily(t.setupName)
    );
  };

  printWinnerDetail("BLOCK A ($100)", bestBlockA);
  printWinnerDetail("BLOCK B ($200)", bestBlockB);

  if (totalViolations > 0) {
    console.error(`>> [WARNING] ${totalViolations} invariant violation(s) detected in ${ticker} --xray-phase4. <<`);
    process.exitCode = 1;
  } else {
    console.log(
      `>> [CERTIFIED] 0 invariant violations across all ${allOuts.length} --xray-phase4 runs for ${ticker}. <<\n`
    );
  }
}

// ---------------------------------------------------------------------------
// Preset Experiment Definitions & CLI Parsing
// ---------------------------------------------------------------------------

function makePresetConfig(presetId: string): ExperimentConfig {
  const base: ExperimentConfig = {
    id: "BASELINE",
    label: "1. BASELINE (Frozen Prod)",
    useFrozenEvaluateTradeSignals: true,
    unstarvePriors: false,
    intrabarRatchet: "OFF",
    maxEntryLagMins: null,
    disableProxyZeroGamma: false,
    outlayCapDollars: 100,
    multiDteDeltaMin: 0.3,
    multiDteDeltaMax: 0.45,
  };

  switch (presetId.toUpperCase()) {
    case "BASELINE":
      return base;
    case "EXP_A":
    case "EXP_A_UNSTARVED_PRIORS":
      return {
        ...base,
        id: "EXP_A_UNSTARVED_PRIORS",
        label: "2. EXP_A_UNSTARVED_PRIORS",
        useFrozenEvaluateTradeSignals: false,
        unstarvePriors: true,
      };
    case "EXP_B_TRAIL":
      return {
        ...base,
        id: "EXP_B_TRAIL",
        label: "3a. EXP_B_INTRABAR_RATCHET [TRAIL]",
        useFrozenEvaluateTradeSignals: false,
        unstarvePriors: true,
        intrabarRatchet: "TRAIL",
      };
    case "EXP_B_TP65":
      return {
        ...base,
        id: "EXP_B_TP65",
        label: "3b. EXP_B_INTRABAR_RATCHET [TP65]",
        useFrozenEvaluateTradeSignals: false,
        unstarvePriors: true,
        intrabarRatchet: "TP65",
      };
    case "EXP_C_TRAIL":
      return {
        ...base,
        id: "EXP_C_TRAIL",
        label: "4a. EXP_C_FRESH_NO_PROXY_ZG [TRAIL]",
        useFrozenEvaluateTradeSignals: false,
        unstarvePriors: true,
        intrabarRatchet: "TRAIL",
        maxEntryLagMins: 15,
        disableProxyZeroGamma: true,
      };
    case "EXP_C_TP65":
      return {
        ...base,
        id: "EXP_C_TP65",
        label: "4b. EXP_C_FRESH_NO_PROXY_ZG [TP65]",
        useFrozenEvaluateTradeSignals: false,
        unstarvePriors: true,
        intrabarRatchet: "TP65",
        maxEntryLagMins: 15,
        disableProxyZeroGamma: true,
      };
    case "EXP_D_100":
      return {
        ...base,
        id: "EXP_D_100",
        label: "5a. EXP_D_BUDGET [TRAIL $100]",
        useFrozenEvaluateTradeSignals: false,
        unstarvePriors: true,
        intrabarRatchet: "TRAIL",
        maxEntryLagMins: 15,
        disableProxyZeroGamma: true,
        outlayCapDollars: 100,
      };
    case "EXP_D_200":
    case "EXP_D_200_TRAIL":
      return {
        ...base,
        id: "EXP_D_200_TRAIL",
        label: "5b. EXP_D_BUDGET [TRAIL $200 0.30-45d]",
        useFrozenEvaluateTradeSignals: false,
        unstarvePriors: true,
        intrabarRatchet: "TRAIL",
        maxEntryLagMins: 15,
        disableProxyZeroGamma: true,
        outlayCapDollars: 200,
        multiDteDeltaMin: 0.3,
        multiDteDeltaMax: 0.45,
      };
    case "EXP_D_250":
    case "EXP_D_250_TRAIL":
      return {
        ...base,
        id: "EXP_D_250_TRAIL",
        label: "5c. EXP_D_BUDGET [TRAIL $250 0.35-48d]",
        useFrozenEvaluateTradeSignals: false,
        unstarvePriors: true,
        intrabarRatchet: "TRAIL",
        maxEntryLagMins: 15,
        disableProxyZeroGamma: true,
        outlayCapDollars: 250,
        multiDteDeltaMin: 0.35,
        multiDteDeltaMax: 0.48,
      };
    case "EXP_D_200_TP65":
      return {
        ...base,
        id: "EXP_D_200_TP65",
        label: "5d. EXP_D_BUDGET [TP65  $200 0.30-45d]",
        useFrozenEvaluateTradeSignals: false,
        unstarvePriors: true,
        intrabarRatchet: "TP65",
        maxEntryLagMins: 15,
        disableProxyZeroGamma: true,
        outlayCapDollars: 200,
        multiDteDeltaMin: 0.3,
        multiDteDeltaMax: 0.45,
      };
    case "EXP_D_250_TP65":
      return {
        ...base,
        id: "EXP_D_250_TP65",
        label: "5e. EXP_D_BUDGET [TP65  $250 0.35-48d]",
        useFrozenEvaluateTradeSignals: false,
        unstarvePriors: true,
        intrabarRatchet: "TP65",
        maxEntryLagMins: 15,
        disableProxyZeroGamma: true,
        outlayCapDollars: 250,
        multiDteDeltaMin: 0.35,
        multiDteDeltaMax: 0.48,
      };
    default:
      return base;
  }
}

// ---------------------------------------------------------------------------
// Main Entrypoint
// ---------------------------------------------------------------------------

async function run100DayAudit(): Promise<void> {
  loadDotEnvLocalKeys();

  const args = process.argv.slice(2);
  const ticker = (args.find((a) => a.startsWith("--ticker="))?.split("=")[1] || "SPY")
    .trim()
    .toUpperCase();
  const requestedDaysRaw = Number(args.find((a) => a.startsWith("--days="))?.split("=")[1] || "100");
  const requestedDays = Number.isFinite(requestedDaysRaw) && requestedDaysRaw >= 5 ? Math.floor(requestedDaysRaw) : 100;
  const refresh = args.includes("--refresh");
  const runAblationMatrix = args.includes("--ablation");
  const runXrayMode = args.includes("--xray");
  const runXrayPhase2Mode = args.includes("--xray-phase2");
  const runXrayPhase3Mode = args.includes("--xray-phase3");
  const runXrayPhase4Mode = args.includes("--xray-phase4");

  const realCacheDir = path.join(process.cwd(), ".cache");
  const dataset = await loadOrFetchHistoricalDataset({
    ticker,
    days: requestedDays,
    refresh,
    realCacheDir,
  });

  const { sessions, orderedDates, skippedIncompleteDates } = groupCompleteRthSessions(
    dataset.bars,
    requestedDays
  );

  if (orderedDates.length === 0) {
    throw new Error(`No complete RTH trading sessions available for ${ticker}.`);
  }

  console.log("\n================================================================================");
  console.log(`   HYPERION 100-DAY WALK-FORWARD PRODUCTION ENGINE AUDIT (${ticker})`);
  console.log("================================================================================");
  console.log(`  Data Provider:          ${dataset.provider}`);
  console.log(
    `  RTH Sessions Retrieved: ${orderedDates.length} / ${requestedDays} requested (${orderedDates[0]} -> ${orderedDates[orderedDates.length - 1]})`
  );
  if (skippedIncompleteDates.length > 0) {
    console.log(`  Excluded In-Progress:   ${skippedIncompleteDates.join(", ")} (incomplete RTH session)`);
  }
  if (dataset.provider === "YAHOO_FALLBACK" && orderedDates.length < requestedDays) {
    console.log("--------------------------------------------------------------------------------");
    console.log(`  [PROVIDER LIMIT BANNER] Yahoo Finance 5m history is capped at range=60d`);
    console.log(`  (${orderedDates.length} complete RTH sessions retrieved vs ${requestedDays} requested). To unlock full 100+ RTH sessions:`);
    console.log(`    • Option 1 (Free Alpaca):  Set ALPACA_API_KEY + ALPACA_API_SECRET in .env.local`);
    console.log(`    • Option 2 (Polygon/Massive): Set POLYGON_API_KEY or MASSIVE_API_KEY in .env.local`);
    console.log(`  Then re-run with --refresh: npx tsx scripts/audit100DayBacktest.ts --ticker=${ticker} --days=${requestedDays} --refresh`);
    console.log("--------------------------------------------------------------------------------");
  }

  const liveWallsByDate = loadLiveCachedWallsForTicker(realCacheDir, ticker);
  const isDayCount = Math.max(1, Math.floor(orderedDates.length * 0.6));
  const isDates = new Set(orderedDates.slice(0, isDayCount));
  const oosDates = new Set(orderedDates.slice(isDayCount));
  console.log(
    `  Walk-Forward Split:     IS = ${isDates.size} days (${orderedDates[0]}..${orderedDates[isDayCount - 1]}) | OOS = ${oosDates.size} days (${orderedDates[isDayCount] ?? "N/A"}..${orderedDates[orderedDates.length - 1]})`
  );

  const allOrderedRthBars: Bar5m[] = [];
  for (const d of orderedDates) {
    allOrderedRthBars.push(...sessions.get(d)!);
  }
  const enriched5m = enrichBarsWithRsiAndMacd(allOrderedRthBars);
  const sig5m = detectGlobalPivotSignals(enriched5m);
  const bars30m = aggregateBarsTo30m(allOrderedRthBars);
  const enriched30m = enrichBarsWithRsiAndMacd(bars30m);
  const sig30m = detectGlobalPivotSignals(enriched30m);

  const sma10DailyByDate = computeCausalDailySma10Map(dataset.bars);
  const or30RangePctByDate = computeOpening30mRangePctMap(sessions);

  const shared: SharedReplayData = {
    ticker,
    dataset,
    sessions,
    orderedDates,
    isDates,
    oosDates,
    liveWallsByDate,
    sma10DailyByDate,
    or30RangePctByDate,
    enriched5m,
    sig5m,
    enriched30m,
    sig30m,
  };

  if (runXrayPhase4Mode) {
    await runAndPrintXrayPhase4Report(shared);
    return;
  }

  if (runXrayPhase3Mode) {
    await runAndPrintXrayPhase3Report(shared);
    return;
  }

  if (runXrayPhase2Mode) {
    await runAndPrintXrayPhase2Report(shared);
    return;
  }

  if (runXrayMode) {
    await runAndPrintXrayReport(shared);
    return;
  }

  if (runAblationMatrix) {
    const presets = [
      "BASELINE",
      "EXP_A_UNSTARVED_PRIORS",
      "EXP_B_TRAIL",
      "EXP_B_TP65",
      "EXP_C_TRAIL",
      "EXP_C_TP65",
      "EXP_D_200_TRAIL",
      "EXP_D_250_TRAIL",
      "EXP_D_200_TP65",
      "EXP_D_250_TP65",
    ];
    const results: SimulationOutput[] = [];
    for (const p of presets) {
      const cfg = makePresetConfig(p);
      results.push(await runExperimentSimulation(shared, cfg));
    }
    printAblationComparisonTable(ticker, results);
    const anyViolations = results.reduce((acc, r) => acc + r.totalViolations, 0);
    if (anyViolations > 0) {
      console.error(`>> [WARNING] ${anyViolations} invariant violation(s) detected across ${ticker} ablation matrix. <<`);
      process.exitCode = 1;
    } else {
      console.log(`>> [CERTIFIED] 0 invariant violations across all ${results.length} ablation runs for ${ticker}. <<\n`);
    }
    return;
  }

  // Single experiment mode (default = BASELINE, or custom flags)
  const expArg = args.find((a) => a.startsWith("--exp="))?.split("=")[1] || "BASELINE";
  const cfg = makePresetConfig(expArg);
  if (args.includes("--unstarve-priors")) {
    cfg.useFrozenEvaluateTradeSignals = false;
    cfg.unstarvePriors = true;
  }
  const ratchetArg = args.find((a) => a.startsWith("--intrabar-ratchet="))?.split("=")[1]?.toUpperCase();
  if (ratchetArg === "TRAIL" || ratchetArg === "TP65" || ratchetArg === "OFF") {
    cfg.useFrozenEvaluateTradeSignals = false;
    cfg.intrabarRatchet = ratchetArg;
  }
  const lagArg = args.find((a) => a.startsWith("--max-entry-lag="))?.split("=")[1];
  if (lagArg !== undefined && Number.isFinite(Number(lagArg))) {
    cfg.useFrozenEvaluateTradeSignals = false;
    cfg.maxEntryLagMins = Number(lagArg);
  }
  if (args.includes("--no-proxy-zg")) {
    cfg.useFrozenEvaluateTradeSignals = false;
    cfg.disableProxyZeroGamma = true;
  }
  const capArg = args.find((a) => a.startsWith("--outlay-cap="))?.split("=")[1];
  if (capArg !== undefined && Number.isFinite(Number(capArg)) && Number(capArg) > 0) {
    cfg.useFrozenEvaluateTradeSignals = false;
    cfg.outlayCapDollars = Number(capArg);
  }
  const deltaArg = args.find((a) => a.startsWith("--dte-delta-band="))?.split("=")[1];
  if (deltaArg && deltaArg.includes("-")) {
    const [dMin, dMax] = deltaArg.split("-").map(Number);
    if (Number.isFinite(dMin) && Number.isFinite(dMax) && dMin > 0 && dMax > dMin) {
      cfg.useFrozenEvaluateTradeSignals = false;
      cfg.multiDteDeltaMin = dMin;
      cfg.multiDteDeltaMax = dMax;
    }
  }

  const out = await runExperimentSimulation(shared, cfg);
  printFullSingleReport(out);
  if (out.totalViolations > 0) {
    console.error(`>> [WARNING] ${out.totalViolations} invariant violation(s) detected during ${ticker} replay. <<`);
    process.exitCode = 1;
  } else {
    console.log(`>> [CERTIFIED] 0 invariant violations across ${out.totalDays} RTH sessions & ${out.trades.length} trades for ${ticker}. <<\n`);
  }
}

run100DayAudit().catch((err) => {
  console.error("100-Day Backtest Audit failed:", err);
  process.exit(1);
});
