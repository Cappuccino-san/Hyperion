/**
 * Hyperion Phase 1 Forensic Alpha Discovery, Feature IC, Half-Life & Single-Leg Payoff Study
 *
 * STRICTLY READ-ONLY ON PRODUCTION:
 * - Reads cached 100-day ALPACA_SIP 5m datasets (.cache/backtest-5m-{SPY,QQQ,IWM}-100d.json)
 *   and cached live-CBOE intraday wall sessions (.cache/intraday-2026-11-*.json).
 * - Never writes to any production file, ledger, or prior cache.
 * - Strict IS (first 60 eval days: 2026-07-09..2026-10-01) vs OOS (last 40 eval days: 2026-10-02..2026-11-27).
 * - Zero lookahead, zero per-ticker magic numbers, Newey-West HAC t-stats, session-block bootstrap p-values.
 *
 * Usage:
 *   npx tsx scripts/quantAlphaResearch.ts
 */

import fs from "fs";
import path from "path";
import { computeBarFlowGammaVwapSeries, type StructuralFlowNodes } from "../lib/flowGammaVwap";
import {
  aggregateBarsTo30m,
  detectGlobalPivotSignals,
  enrichBarsWithRsiAndMacd,
  evaluateTfStatusAtTimestamp,
} from "../lib/divergenceDetector";
import {
  computeRemainingYearsForExpirationIso,
  estimateDynamicAtmIv,
  priceOptionWithSkew,
} from "../lib/execution/optionPricing";
import { getSessionBoundsEt } from "../lib/gaiaSessionGuards";
import { computeTaylorNetPayoff } from "../lib/positionSizer";
import { evaluateOptionProfitRatchet } from "../lib/execution/profitRatchet";

// ---------------------------------------------------------------------------
// Types & Dataset Loading
// ---------------------------------------------------------------------------

interface RawBar5m {
  ts: number;
  date: string;
  timeEt: string;
  totalMinutes: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface CachedDataset {
  ticker: string;
  provider: string;
  sessionCount: number;
  dateRange: { start: string; end: string };
  bars: RawBar5m[];
  vixDaily: Record<string, number>;
}

interface LiveWallSnap {
  ts: number;
  spot: number;
  callWall: number;
  putWall: number;
  zeroGamma: number;
}

interface BarFeatureRow {
  ticker: string;
  date: string;
  split: "IS" | "OOS";
  sessionIdx: number; // 0..99 eval session index
  barIdxInSession: number;
  ts: number;
  etMins: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  atr5m: number;
  atr20d: number;
  atmIv: number;
  vixPrior: number;
  // Forward labels (strictly within same RTH session, normalized by atr5m)
  fwd5m: number | null;
  fwd15m: number | null;
  fwd30m: number | null;
  fwd60m: number | null;
  // Triple barrier (+1.5x ATR before -1.0x ATR, within same session <= 15:55 ET)
  tbLongR: number;   // realized R for long spot (+1.5, -1.0, or MOC fractional)
  tbShortR: number;  // realized R for short spot (+1.5, -1.0, or MOC fractional)
  tbSignedEdge: number; // tbLongR - tbShortR (positive favors LONG, negative favors SHORT)
  // Causal features dictionary
  f: Record<string, number>;
}

const TICKERS = ["SPY", "QQQ", "IWM"] as const;
type Ticker = (typeof TICKERS)[number];

const VIX_BETA_BY_TICKER: Record<Ticker, number> = {
  SPY: 1.0,
  QQQ: 1.18,
  IWM: 1.28, // Russell 2000 RVX/VIX empirical ratio
};

function loadDataset(ticker: Ticker): CachedDataset {
  const filePath = path.join(process.cwd(), ".cache", `backtest-5m-${ticker}-100d.json`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing dataset: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as CachedDataset;
}

function loadLiveCboeWalls(ticker: string): Map<string, LiveWallSnap[]> {
  const cacheDir = path.join(process.cwd(), ".cache");
  const files = fs
    .readdirSync(cacheDir)
    .filter((f) => f.startsWith("intraday-") && f.endsWith(".json"))
    .sort();
  const out = new Map<string, LiveWallSnap[]>();
  for (const file of files) {
    try {
      const json = JSON.parse(fs.readFileSync(path.join(cacheDir, file), "utf8"));
      const dateIso: string = json.date || file.slice(9, 19);
      const hist = json?.tickers?.[ticker]?.history;
      if (!Array.isArray(hist) || hist.length === 0) continue;
      const snaps: LiveWallSnap[] = [];
      for (const p of hist) {
        const ts = Number(p.ts ?? 0);
        const spot = Number(p.spot ?? 0);
        const cw = Number(p.callWall ?? p.cw ?? 0);
        const pw = Number(p.putWall ?? p.pw ?? 0);
        const zg = Number(p.zeroGamma ?? p.zg ?? 0);
        if (ts > 0 && spot > 0 && cw > 0 && pw > 0) {
          snaps.push({ ts, spot, callWall: cw, putWall: pw, zeroGamma: zg });
        }
      }
      if (snaps.length > 0) {
        snaps.sort((a, b) => a.ts - b.ts);
        out.set(dateIso, snaps);
      }
    } catch {
      // ignore malformed cache files
    }
  }
  return out;
}

function resolveCausalPriorVix(vixDaily: Record<string, number>, sessionDate: string): number {
  const dates = Object.keys(vixDaily).filter((d) => d < sessionDate).sort();
  if (dates.length === 0) return 16.5;
  const val = vixDaily[dates[dates.length - 1]];
  return Number.isFinite(val) && val > 5 ? val : 16.5;
}

function addNyseTradingDaysIso(startIso: string, tradingDays: number): string {
  if (tradingDays <= 0) return startIso;
  const [y, m, d] = startIso.split("-").map(Number);
  const cur = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  let added = 0;
  for (let step = 0; step < 30 && added < tradingDays; step++) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    const iso = cur.toISOString().slice(0, 10);
    if (getSessionBoundsEt(iso).isTradingDay) added++;
  }
  return cur.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Statistical Helpers (Spearman IC, Newey-West HAC t-stat, Decile Spread, Bootstrap)
// ---------------------------------------------------------------------------

function rankArray(vals: number[]): number[] {
  const n = vals.length;
  const idx = Array.from({ length: n }, (_, i) => i);
  idx.sort((a, b) => vals[a] - vals[b]);
  const ranks = new Array<number>(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && vals[idx[j + 1]] === vals[idx[i]]) j++;
    const avgRank = 0.5 * (i + j) + 1;
    for (let k = i; k <= j; k++) ranks[idx[k]] = avgRank;
    i = j + 1;
  }
  return ranks;
}

/**
 * Computes Spearman Rank IC and Newey-West HAC t-statistic (accounting for serial overlap lag L)
 * plus Top-vs-Bottom Decile spread of raw target y.
 */
function computeIcMetrics(
  xs: number[],
  ys: number[],
  hacLag: number
): { ic: number; tStat: number; decileSpread: number; n: number } {
  const n = xs.length;
  if (n < 40) return { ic: 0, tStat: 0, decileSpread: 0, n };

  const rx = rankArray(xs);
  const ry = rankArray(ys);
  let meanX = 0;
  let meanY = 0;
  for (let i = 0; i < n; i++) {
    meanX += rx[i];
    meanY += ry[i];
  }
  meanX /= n;
  meanY /= n;

  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i++) {
    const dx = rx[i] - meanX;
    const dy = ry[i] - meanY;
    varX += dx * dx;
    varY += dy * dy;
  }
  if (varX <= 1e-12 || varY <= 1e-12) return { ic: 0, tStat: 0, decileSpread: 0, n };
  const stdX = Math.sqrt(varX / n);
  const stdY = Math.sqrt(varY / n);

  // Standardized product series z_i = zx_i * zy_i has mean = Spearman IC
  const z = new Array<number>(n);
  let ic = 0;
  for (let i = 0; i < n; i++) {
    const zi = ((rx[i] - meanX) / stdX) * ((ry[i] - meanY) / stdY);
    z[i] = zi;
    ic += zi;
  }
  ic /= n;

  // Newey-West HAC long-run variance of (z_i - ic)
  const L = Math.min(hacLag, Math.floor(n / 4));
  let gamma0 = 0;
  for (let i = 0; i < n; i++) {
    const d = z[i] - ic;
    gamma0 += d * d;
  }
  gamma0 /= n;

  let lrv = gamma0;
  for (let lag = 1; lag <= L; lag++) {
    const w = 1 - lag / (L + 1);
    let g = 0;
    for (let i = lag; i < n; i++) {
      g += (z[i] - ic) * (z[i - lag] - ic);
    }
    g /= n;
    lrv += 2 * w * g;
  }
  const se = Math.sqrt(Math.max(1e-12, lrv) / n);
  const tStat = ic / se;

  // Top-vs-Bottom decile spread in raw y units (ATR)
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => xs[a] - xs[b]);
  const dSize = Math.max(10, Math.floor(n * 0.1));
  let botSum = 0;
  let topSum = 0;
  for (let i = 0; i < dSize; i++) {
    botSum += ys[order[i]];
    topSum += ys[order[n - 1 - i]];
  }
  const decileSpread = topSum / dSize - botSum / dSize;

  return { ic, tStat, decileSpread, n };
}

function pearsonCorr(a: number[], b: number[]): number {
  const n = a.length;
  if (n < 10) return 0;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const xa = a[i] - ma, xb = b[i] - mb;
    num += xa * xb; da += xa * xa; db += xb * xb;
  }
  return da > 1e-12 && db > 1e-12 ? num / Math.sqrt(da * db) : 0;
}

// Deterministic xorshift32 PRNG for reproducible session-block bootstrap
function createRng(seed = 20261130) {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Feature Extraction (Strictly Causal)
// ---------------------------------------------------------------------------

interface DailySummary {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  tr: number;
  atr20d: number;
  sma5d: number;
  sma10d: number;
  close5dAgo: number;
  close10dAgo: number;
  prevHigh: number;
  prevLow: number;
  prevClose: number;
}

function buildFeatureDataset(ticker: Ticker): {
  rows: BarFeatureRow[];
  sessionsByDate: Map<string, RawBar5m[]>;
  evalDates: string[];
  dailyByDate: Map<string, DailySummary>;
} {
  const ds = loadDataset(ticker);
  const barsByDate = new Map<string, RawBar5m[]>();
  for (const b of ds.bars) {
    let arr = barsByDate.get(b.date);
    if (!arr) { arr = []; barsByDate.set(b.date, arr); }
    arr.push(b);
  }
  const allDates = Array.from(barsByDate.keys()).sort();
  const evalStartIdx = Math.max(0, allDates.length - 100);
  const evalDates = allDates.slice(evalStartIdx); // 100 trading days

  // 1. Causal Daily Summaries (strictly prior-day values available at open of date d)
  const dailyList: Array<{ date: string; open: number; high: number; low: number; close: number; tr: number }> = [];
  for (let di = 0; di < allDates.length; di++) {
    const d = allDates[di];
    const sb = barsByDate.get(d)!;
    const o = sb[0].open;
    let h = -Infinity, l = Infinity;
    for (const b of sb) { if (b.high > h) h = b.high; if (b.low < l) l = b.low; }
    const c = sb[sb.length - 1].close;
    const prevC = di > 0 ? dailyList[di - 1].close : o;
    const tr = Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
    dailyList.push({ date: d, open: o, high: h, low: l, close: c, tr });
  }

  const dailyByDate = new Map<string, DailySummary>();
  for (let di = 1; di < dailyList.length; di++) {
    const cur = dailyList[di];
    const prev = dailyList[di - 1];
    // Strictly prior days [0 .. di-1]
    const win20 = dailyList.slice(Math.max(0, di - 20), di);
    const atr20d = win20.reduce((s, x) => s + x.tr, 0) / win20.length;
    const win5 = dailyList.slice(Math.max(0, di - 5), di);
    const sma5d = win5.reduce((s, x) => s + x.close, 0) / win5.length;
    const win10 = dailyList.slice(Math.max(0, di - 10), di);
    const sma10d = win10.reduce((s, x) => s + x.close, 0) / win10.length;
    const close5dAgo = dailyList[Math.max(0, di - 6)].close;
    const close10dAgo = dailyList[Math.max(0, di - 11)].close;

    dailyByDate.set(cur.date, {
      date: cur.date,
      open: cur.open,
      high: cur.high,
      low: cur.low,
      close: cur.close,
      tr: cur.tr,
      atr20d: Math.max(0.1, atr20d),
      sma5d,
      sma10d,
      close5dAgo,
      close10dAgo,
      prevHigh: prev.high,
      prevLow: prev.low,
      prevClose: prev.close,
    });
  }

  // 2. Global causal RSI14 + MACD + 5m & 30m divergence across full bar history (including 30d warmup!)
  const allOhlc = ds.bars.map((b) => ({
    ts: b.ts,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
  }));
  const enriched5m = enrichBarsWithRsiAndMacd(allOhlc);
  const sig5m = detectGlobalPivotSignals(enriched5m);

  const bars30m = aggregateBarsTo30m(allOhlc);
  const enriched30m = enrichBarsWithRsiAndMacd(bars30m);
  const sig30m = detectGlobalPivotSignals(enriched30m);

  // Map ts -> global index in ds.bars for fast causal lookup
  const tsToGlobalIdx = new Map<number, number>();
  for (let i = 0; i < ds.bars.length; i++) tsToGlobalIdx.set(ds.bars[i].ts, i);

  // Causal SMA34 and 20-bar volume MA over full bar series
  const sma34Arr = new Array<number>(ds.bars.length);
  const volMa20Arr = new Array<number>(ds.bars.length);
  let sum34 = 0;
  let sumVol20 = 0;
  for (let i = 0; i < ds.bars.length; i++) {
    sum34 += ds.bars[i].close;
    if (i >= 34) sum34 -= ds.bars[i - 34].close;
    sma34Arr[i] = sum34 / Math.min(34, i + 1);

    sumVol20 += ds.bars[i].volume;
    if (i >= 20) sumVol20 -= ds.bars[i - 20].volume;
    volMa20Arr[i] = Math.max(1, sumVol20 / Math.min(20, i + 1));
  }

  // Precompute active 5m and 30m divergence status causally at each global bar index
  const div5mArr = new Array<number>(ds.bars.length).fill(0);
  {
    let sigPtr = 0;
    const active: typeof sig5m = [];
    for (let i = 0; i < ds.bars.length; i++) {
      while (sigPtr < sig5m.length && sig5m[sigPtr].confirmedGlobalIdx <= i) {
        active.push(sig5m[sigPtr]);
        sigPtr++;
      }
      let latest: (typeof sig5m)[0] | null = null;
      for (const s of active) {
        if (i >= s.confirmedGlobalIdx && i - s.p2GlobalIdx <= 30) {
          if (!latest || s.p2GlobalIdx >= latest.p2GlobalIdx) latest = s;
        }
      }
      div5mArr[i] = latest ? (latest.type === "BULL" ? 1 : -1) : 0;
    }
  }
  const div30mArr = new Array<number>(ds.bars.length).fill(0);
  {
    // Evaluate 30m divergence ONLY on completed 30m bars (bucket end <= bar.ts)
    for (let i = 0; i < ds.bars.length; i++) {
      const completedBucketStart = Math.floor(ds.bars[i].ts / 1800) * 1800 - 1800;
      const st = evaluateTfStatusAtTimestamp(enriched30m, sig30m, completedBucketStart);
      div30mArr[i] = st === "BULL" ? 1 : st === "BEAR" ? -1 : 0;
    }
  }

  // 3. Process each of the 100 evaluation sessions
  const rows: BarFeatureRow[] = [];
  for (let evalIdx = 0; evalIdx < evalDates.length; evalIdx++) {
    const date = evalDates[evalIdx];
    const split: "IS" | "OOS" = evalIdx < 60 ? "IS" : "OOS";
    const sessionBars = barsByDate.get(date)!;
    const daily = dailyByDate.get(date)!;
    const bounds = getSessionBoundsEt(date);
    const vixPrior = resolveCausalPriorVix(ds.vixDaily, date);
    const causalVixIv = Math.max(0.09, Math.min(0.85, (vixPrior / 100) * VIX_BETA_BY_TICKER[ticker]));

    // Build candle input for production PDE series
    const pdeCandles = sessionBars.map((b) => ({
      timestamp: b.ts,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume,
      etMins: b.totalMinutes,
    }));

    // Track 1A: Production Proxy-Wall PDE series (exact logic from audit100DayBacktest.ts)
    const initialEmHalf = Math.max(
      sessionBars[0].open * 0.0065,
      sessionBars[0].open * (causalVixIv / Math.sqrt(252))
    );
    const proxyNodes: StructuralFlowNodes = {
      floorNode: Math.floor(sessionBars[0].open - initialEmHalf),
      ceilingNode: Math.ceil(sessionBars[0].open + initialEmHalf),
    };
    const pdeProxySeries = computeBarFlowGammaVwapSeries(pdeCandles, undefined, proxyNodes);

    // Track 1B: Pure Wall-Free PDE series (no synthetic proxy walls!)
    const pdeWallFreeSeries = computeBarFlowGammaVwapSeries(pdeCandles, undefined, undefined);

    // Standard intraday VWAP & Opening Range (first 6 bars = 09:30..09:55 ET)
    let cumPV = 0;
    let cumV = 0;
    const vwapArr: number[] = [];
    let orHigh = -Infinity;
    let orLow = Infinity;
    let orHigh6 = -Infinity;
    let orLow6 = Infinity;

    let lastVwapCrossBar = -999;
    let lastVwapCrossSign = 0;

    // Unified bars for causal ATM IV estimation
    const unifiedBars = sessionBars.map((b) => ({
      timestampMs: b.ts * 1000,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume,
    }));

    for (let i = 0; i < sessionBars.length; i++) {
      const b = sessionBars[i];
      const tp = (b.high + b.low + b.close) / 3;
      cumPV += tp * b.volume;
      cumV += b.volume;
      const vwap = cumPV / Math.max(1, cumV);
      vwapArr.push(vwap);

      if (i < 6) {
        if (b.high > orHigh6) orHigh6 = b.high;
        if (b.low < orLow6) orLow6 = b.low;
      }
      if (i === 0) {
        orHigh = b.high;
        orLow = b.low;
      } else if (i < 6) {
        orHigh = Math.max(orHigh, b.high);
        orLow = Math.min(orLow, b.low);
      }

      if (i > 0) {
        const prevB = sessionBars[i - 1];
        const prevV = vwapArr[i - 1];
        if (prevB.close <= prevV && b.close > vwap) {
          lastVwapCrossBar = i;
          lastVwapCrossSign = 1;
        } else if (prevB.close >= prevV && b.close < vwap) {
          lastVwapCrossBar = i;
          lastVwapCrossSign = -1;
        }
      }

      // Restrict feature evaluation strictly to RTH entry window [09:35..entryCutoffMins]
      if (b.totalMinutes < bounds.entryStartMins || b.totalMinutes > bounds.entryCutoffMins) {
        continue;
      }

      const gIdx = tsToGlobalIdx.get(b.ts)!;
      const pdeP = pdeProxySeries[i];
      const pdeWF = pdeWallFreeSeries[i];
      const atr5m = Math.max(b.close * 0.0005, pdeP.atr5m ?? (b.high - b.low));
      const atmIv = estimateDynamicAtmIv(unifiedBars, i, 0.085, causalVixIv);

      // Compute strictly intra-session forward labels
      const getFwd = (hBars: number): number | null => {
        if (i + hBars >= sessionBars.length) return null;
        return (sessionBars[i + hBars].close - b.close) / atr5m;
      };
      const fwd5m = getFwd(1);
      const fwd15m = getFwd(3);
      const fwd30m = getFwd(6);
      const fwd60m = getFwd(12);

      // Compute Triple-Barrier (+1.5x ATR before -1.0x ATR, up to 15:55 ET MOC)
      const evalTripleBarrier = (dir: 1 | -1): number => {
        const tpPrice = b.close + dir * 1.5 * atr5m;
        const slPrice = b.close - dir * 1.0 * atr5m;
        let lastPrice = b.close;
        for (let k = i + 1; k < sessionBars.length; k++) {
          const nb = sessionBars[k];
          lastPrice = nb.close;
          const hitSl = dir === 1 ? nb.low <= slPrice : nb.high >= slPrice;
          const hitTp = dir === 1 ? nb.high >= tpPrice : nb.low <= tpPrice;
          // Pessimistic intrabar ordering: stop before TP if both touched in same bar
          if (hitSl) return -1.0;
          if (hitTp) return 1.5;
          if (nb.totalMinutes >= bounds.eodFlatMins) {
            return Math.max(-1.0, Math.min(1.5, ((nb.close - b.close) * dir) / atr5m));
          }
        }
        return Math.max(-1.0, Math.min(1.5, ((lastPrice - b.close) * dir) / atr5m));
      };

      const tbLongR = evalTripleBarrier(1);
      const tbShortR = evalTripleBarrier(-1);

      // Build causal feature vector
      const sma34 = sma34Arr[gIdx];
      const sma34Prev6 = sma34Arr[Math.max(0, gIdx - 6)];
      const vwapPrev4 = vwapArr[Math.max(0, i - 4)];
      const barRange = Math.max(0.01, b.high - b.low);
      const bodyAsym = (b.close - b.open) / barRange;
      const lowerWick = Math.min(b.open, b.close) - b.low;
      const upperWick = b.high - Math.max(b.open, b.close);
      const wickAsym = (lowerWick - upperWick) / barRange;

      const zVwapSigned =
        (b.close - pdeP.flowVwap) / Math.max(atr5m * 0.5, pdeP.sigma > 0 ? pdeP.sigma : atr5m);
      const vwapCrossFresh =
        lastVwapCrossSign !== 0 ? lastVwapCrossSign * Math.exp(-(i - lastVwapCrossBar) / 4) : 0;

      const curOrH = i >= 6 ? orHigh6 : orHigh;
      const curOrL = i >= 6 ? orLow6 : orLow;
      const orMid = 0.5 * (curOrH + curOrL);
      const orSpan = Math.max(atr5m, curOrH - curOrL);
      const orState =
        b.close > curOrH
          ? 1 + (b.close - curOrH) / atr5m
          : b.close < curOrL
            ? -1 + (b.close - curOrL) / atr5m
            : (b.close - orMid) / (0.5 * orSpan);

      const ret1 = i >= 1 ? (b.close - sessionBars[i - 1].close) / atr5m : 0;
      const ret3 = i >= 3 ? (b.close - sessionBars[i - 3].close) / atr5m : 0;
      const ret6 = i >= 6 ? (b.close - sessionBars[i - 6].close) / atr5m : 0;
      const retOpen = (b.close - sessionBars[0].open) / atr5m;
      const overnightGap = (sessionBars[0].open - daily.prevClose) / daily.atr20d;
      const htf5d = (daily.prevClose - daily.close5dAgo) / daily.atr20d;
      const htf10d = (daily.prevClose - daily.close10dAgo) / daily.atr20d;
      const htfSma10Pos = (b.close - daily.sma10d) / daily.atr20d;
      const prevRange = Math.max(0.1, daily.prevHigh - daily.prevLow);
      const posInPrevDay = (b.close - 0.5 * (daily.prevHigh + daily.prevLow)) / prevRange;
      const volExpRatio = atr5m / (daily.atr20d / Math.sqrt(78));
      const volSurgeSigned = Math.sign(b.close - b.open) * Math.log(Math.max(0.1, b.volume / volMa20Arr[gIdx]));

      // Proxy wall asymmetry vs spot (what production sees on 91% of days)
      const proxyWallSkew =
        ((proxyNodes.ceilingNode! - b.close) - (b.close - proxyNodes.floorNode!)) /
        Math.max(0.1, proxyNodes.ceilingNode! - proxyNodes.floorNode!);

      // Distance from intraday running high/low (causal channel position in [-1, +1])
      let runH = -Infinity, runL = Infinity;
      for (let k = 0; k <= i; k++) {
        if (sessionBars[k].high > runH) runH = sessionBars[k].high;
        if (sessionBars[k].low < runL) runL = sessionBars[k].low;
      }
      const rangePos = (b.close - 0.5 * (runH + runL)) / Math.max(atr5m, 0.5 * (runH - runL));

      rows.push({
        ticker,
        date,
        split,
        sessionIdx: evalIdx,
        barIdxInSession: i,
        ts: b.ts,
        etMins: b.totalMinutes,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
        atr5m,
        atr20d: daily.atr20d,
        atmIv,
        vixPrior,
        fwd5m,
        fwd15m,
        fwd30m,
        fwd60m,
        tbLongR,
        tbShortR,
        tbSignedEdge: tbLongR - tbShortR,
        f: {
          // PDE Proxy-Wall Features
          pde_chi_proxy: (pdeP.ceilingShareChi ?? 0.5) - 0.5,
          pde_impulseChi_proxy: (pdeP.impulseChi ?? 0.5) - 0.5,
          pde_peclet_proxy: pdeP.pecletNumber ?? 0,
          pde_impulsePe_proxy: pdeP.impulsePeclet ?? 0,
          pde_netFluxJ_proxy: pdeP.netFluxJ ?? 0,
          pde_deltaChi6_proxy: pdeP.deltaChi6Bar ?? 0,
          pde_deltaFlux6_proxy: pdeP.deltaNetFlux6Bar ?? 0,
          pde_zVwap_signed: zVwapSigned,
          pde_zVwap_abs: Math.abs(zVwapSigned),
          pde_driftDiffRatio: Math.abs(pdeP.pecletNumber ?? 0),
          proxy_wall_skew: proxyWallSkew,
          // Pure Wall-Free PDE Features
          wf_chi: (pdeWF.ceilingShareChi ?? 0.5) - 0.5,
          wf_netFluxJ: pdeWF.netFluxJ ?? 0,
          // Microstructure & Price-Action Features
          close_vs_vwap_atr: (b.close - vwap) / atr5m,
          close_vs_sma34_atr: (b.close - sma34) / atr5m,
          sma34_slope_atr: (sma34 - sma34Prev6) / atr5m,
          vwap_slope_atr: (vwap - vwapPrev4) / atr5m,
          vwap_cross_recency: vwapCrossFresh,
          or30_state: orState,
          intraday_range_pos: rangePos,
          div5m_signed: div5mArr[gIdx],
          div30m_signed: div30mArr[gIdx],
          rsi14_centered: (enriched5m[gIdx].rsi14 - 50) / 50,
          macdHist_atr: enriched5m[gIdx].macdHist / atr5m,
          bar_body_asym: bodyAsym,
          bar_wick_asym: wickAsym,
          ret_1bar_atr: ret1,
          ret_3bar_atr: ret3,
          ret_6bar_atr: ret6,
          ret_session_open_atr: retOpen,
          ret_overnight_gap_atr: overnightGap,
          htf_5d_trend: htf5d,
          htf_10d_trend: htf10d,
          htf_sma10_pos: htfSma10Pos,
          pos_in_prev_day: posInPrevDay,
          vol_expansion_ratio: volExpRatio,
          vix_prior_level: vixPrior,
          vol_surge_signed: volSurgeSigned,
          or30_width_ratio: (curOrH - curOrL) / daily.atr20d,
        },
      });
    }
  }

  return { rows, sessionsByDate: barsByDate, evalDates, dailyByDate };
}

// ---------------------------------------------------------------------------
// Step 2: Feature IC & Half-Life Engine
// ---------------------------------------------------------------------------

interface FeatureIcSummary {
  feature: string;
  bestHorizon: "5m" | "15m" | "30m" | "60m" | "TB";
  isIcMean: number;
  isTMean: number;
  oosIcMean: number;
  oosTMean: number;
  isSpreadMean: number;
  oosSpreadMean: number;
  signConsistentIS: boolean;
  signConsistentOOS: boolean;
  signConsistentAll3: boolean;
  perTickerIS: Record<Ticker, { ic: number; t: number; spread: number }>;
  perTickerOOS: Record<Ticker, { ic: number; t: number; spread: number }>;
  horizonIcsIS: Record<"5m" | "15m" | "30m" | "60m" | "TB", number>;
  horizonIcsOOS: Record<"5m" | "15m" | "30m" | "60m" | "TB", number>;
}

function getTargetVal(row: BarFeatureRow, h: "5m" | "15m" | "30m" | "60m" | "TB"): number | null {
  if (h === "5m") return row.fwd5m;
  if (h === "15m") return row.fwd15m;
  if (h === "30m") return row.fwd30m;
  if (h === "60m") return row.fwd60m;
  return row.tbSignedEdge;
}

function getHacLag(h: "5m" | "15m" | "30m" | "60m" | "TB"): number {
  if (h === "5m") return 4;
  if (h === "15m") return 8;
  if (h === "30m") return 14;
  if (h === "60m") return 24;
  return 20;
}

function runFeatureIcStudy(allRowsByTicker: Record<Ticker, BarFeatureRow[]>): FeatureIcSummary[] {
  const featureNames = Object.keys(allRowsByTicker.SPY[0].f);
  const horizons: Array<"5m" | "15m" | "30m" | "60m" | "TB"> = ["5m", "15m", "30m", "60m", "TB"];
  const results: FeatureIcSummary[] = [];

  for (const feat of featureNames) {
    // Select best horizon STRICTLY on IS (never peeking at OOS!)
    const horizonIcsIS: Record<"5m" | "15m" | "30m" | "60m" | "TB", number> = {
      "5m": 0, "15m": 0, "30m": 0, "60m": 0, TB: 0,
    };
    const horizonIcsOOS: Record<"5m" | "15m" | "30m" | "60m" | "TB", number> = {
      "5m": 0, "15m": 0, "30m": 0, "60m": 0, TB: 0,
    };

    let bestH: "5m" | "15m" | "30m" | "60m" | "TB" = "30m";
    let bestAbsIsScore = -1;

    for (const h of horizons) {
      let sumIcIS = 0;
      let sumIcOOS = 0;
      for (const t of TICKERS) {
        const isRows = allRowsByTicker[t].filter((r) => r.split === "IS");
        const oosRows = allRowsByTicker[t].filter((r) => r.split === "OOS");

        const xsIS: number[] = [], ysIS: number[] = [];
        for (const r of isRows) {
          const y = getTargetVal(r, h);
          const x = r.f[feat];
          if (y !== null && Number.isFinite(x)) { xsIS.push(x); ysIS.push(y); }
        }
        const mIS = computeIcMetrics(xsIS, ysIS, getHacLag(h));
        sumIcIS += mIS.ic;

        const xsOOS: number[] = [], ysOOS: number[] = [];
        for (const r of oosRows) {
          const y = getTargetVal(r, h);
          const x = r.f[feat];
          if (y !== null && Number.isFinite(x)) { xsOOS.push(x); ysOOS.push(y); }
        }
        const mOOS = computeIcMetrics(xsOOS, ysOOS, getHacLag(h));
        sumIcOOS += mOOS.ic;
      }
      horizonIcsIS[h] = sumIcIS / TICKERS.length;
      horizonIcsOOS[h] = sumIcOOS / TICKERS.length;

      // Pick best horizon from return horizons 5m..60m on IS
      if (h !== "TB" && Math.abs(horizonIcsIS[h]) > bestAbsIsScore) {
        bestAbsIsScore = Math.abs(horizonIcsIS[h]);
        bestH = h;
      }
    }

    const perTickerIS = {} as Record<Ticker, { ic: number; t: number; spread: number }>;
    const perTickerOOS = {} as Record<Ticker, { ic: number; t: number; spread: number }>;

    for (const t of TICKERS) {
      for (const sp of ["IS", "OOS"] as const) {
        const subset = allRowsByTicker[t].filter((r) => r.split === sp);
        const xs: number[] = [], ys: number[] = [];
        for (const r of subset) {
          const y = getTargetVal(r, bestH);
          const x = r.f[feat];
          if (y !== null && Number.isFinite(x)) { xs.push(x); ys.push(y); }
        }
        const m = computeIcMetrics(xs, ys, getHacLag(bestH));
        if (sp === "IS") perTickerIS[t] = { ic: m.ic, t: m.tStat, spread: m.decileSpread };
        else perTickerOOS[t] = { ic: m.ic, t: m.tStat, spread: m.decileSpread };
      }
    }

    const isIcs = TICKERS.map((t) => perTickerIS[t].ic);
    const oosIcs = TICKERS.map((t) => perTickerOOS[t].ic);
    const isIcMean = isIcs.reduce((a, b) => a + b, 0) / TICKERS.length;
    const oosIcMean = oosIcs.reduce((a, b) => a + b, 0) / TICKERS.length;
    const isTMean = TICKERS.reduce((a, t) => a + perTickerIS[t].t, 0) / TICKERS.length;
    const oosTMean = TICKERS.reduce((a, t) => a + perTickerOOS[t].t, 0) / TICKERS.length;
    const isSpreadMean = TICKERS.reduce((a, t) => a + perTickerIS[t].spread, 0) / TICKERS.length;
    const oosSpreadMean = TICKERS.reduce((a, t) => a + perTickerOOS[t].spread, 0) / TICKERS.length;

    const signIS = Math.sign(isIcMean);
    const signConsistentIS = signIS !== 0 && isIcs.every((v) => Math.sign(v) === signIS);
    const signConsistentOOS = signIS !== 0 && oosIcs.every((v) => Math.sign(v) === signIS);

    results.push({
      feature: feat,
      bestHorizon: bestH,
      isIcMean,
      isTMean,
      oosIcMean,
      oosTMean,
      isSpreadMean,
      oosSpreadMean,
      signConsistentIS,
      signConsistentOOS,
      signConsistentAll3: signConsistentIS && signConsistentOOS,
      perTickerIS,
      perTickerOOS,
      horizonIcsIS,
      horizonIcsOOS,
    });
  }

  results.sort((a, b) => Math.abs(b.isIcMean) - Math.abs(a.isIcMean));
  return results;
}

// ---------------------------------------------------------------------------
// Dual-Track Live-CBOE GEX Sub-Study (9 Cached Live Sessions)
// ---------------------------------------------------------------------------

function runLiveCboeSubStudy(
  spyDataset: ReturnType<typeof buildFeatureDataset>,
  qqqDataset: ReturnType<typeof buildFeatureDataset>
) {
  console.log("\n================================================================================");
  console.log("DUAL-TRACK SUB-STUDY: LIVE CBOE GEX WALLS vs. SYNTHETIC PROXY vs. WALL-FREE");
  console.log("================================================================================");

  for (const [ticker, ds] of [
    ["SPY", spyDataset],
    ["QQQ", qqqDataset],
  ] as const) {
    const liveMap = loadLiveCboeWalls(ticker);
    const liveFeatures: Record<string, number[]> = {
      live_pde_chi: [],
      proxy_pde_chi: [],
      wallfree_pde_chi: [],
      live_dist_zg_atr: [],
      live_above_zg: [],
      live_wall_skew: [],
      proxy_wall_skew: [],
    };
    const targets15m: number[] = [];
    const targets30m: number[] = [];
    const targets60m: number[] = [];
    let matchedSessions = 0;

    for (const [dateIso, snaps] of Array.from(liveMap.entries())) {
      const sessionBars = ds.sessionsByDate.get(dateIso);
      if (!sessionBars || sessionBars.length < 20) continue;
      matchedSessions++;
      const bounds = getSessionBoundsEt(dateIso);
      const pdeCandles = sessionBars.map((b) => ({
        timestamp: b.ts,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
        etMins: b.totalMinutes,
      }));

      // Proxy walls
      const initialEmHalf = Math.max(sessionBars[0].open * 0.0065, sessionBars[0].open * 0.01);
      const proxyNodes: StructuralFlowNodes = {
        floorNode: Math.floor(sessionBars[0].open - initialEmHalf),
        ceilingNode: Math.ceil(sessionBars[0].open + initialEmHalf),
      };
      const proxySeries = computeBarFlowGammaVwapSeries(pdeCandles, undefined, proxyNodes);
      const wfSeries = computeBarFlowGammaVwapSeries(pdeCandles, undefined, undefined);

      // Opening live wall snapshot (causal: first snapshot <= open + 5m)
      const firstLive = snaps[0];
      const liveNodes: StructuralFlowNodes = {
        floorNode: firstLive.putWall,
        ceilingNode: firstLive.callWall,
        zeroGamma: firstLive.zeroGamma > 0 ? firstLive.zeroGamma : undefined,
      };
      const liveSeries = computeBarFlowGammaVwapSeries(pdeCandles, undefined, liveNodes);

      let sPtr = 0;
      for (let i = 0; i < sessionBars.length; i++) {
        const b = sessionBars[i];
        if (b.totalMinutes < bounds.entryStartMins || b.totalMinutes > bounds.entryCutoffMins) continue;
        while (sPtr + 1 < snaps.length && snaps[sPtr + 1].ts <= b.ts) sPtr++;
        const snap = snaps[sPtr];
        if (!snap || snap.ts > b.ts) continue; // strictly causal!
        if (i + 12 >= sessionBars.length) continue;

        const atr5m = Math.max(b.close * 0.0005, proxySeries[i].atr5m ?? (b.high - b.low));
        targets15m.push((sessionBars[i + 3].close - b.close) / atr5m);
        targets30m.push((sessionBars[i + 6].close - b.close) / atr5m);
        targets60m.push((sessionBars[i + 12].close - b.close) / atr5m);

        liveFeatures.live_pde_chi.push((liveSeries[i].ceilingShareChi ?? 0.5) - 0.5);
        liveFeatures.proxy_pde_chi.push((proxySeries[i].ceilingShareChi ?? 0.5) - 0.5);
        liveFeatures.wallfree_pde_chi.push((wfSeries[i].ceilingShareChi ?? 0.5) - 0.5);
        liveFeatures.live_dist_zg_atr.push(snap.zeroGamma > 0 ? (b.close - snap.zeroGamma) / atr5m : 0);
        liveFeatures.live_above_zg.push(snap.zeroGamma > 0 ? (b.close > snap.zeroGamma ? 1 : -1) : 0);
        const liveSpan = Math.max(0.5, snap.callWall - snap.putWall);
        liveFeatures.live_wall_skew.push(((snap.callWall - b.close) - (b.close - snap.putWall)) / liveSpan);
        const pSpan = Math.max(0.5, proxyNodes.ceilingNode! - proxyNodes.floorNode!);
        liveFeatures.proxy_wall_skew.push(((proxyNodes.ceilingNode! - b.close) - (b.close - proxyNodes.floorNode!)) / pSpan);
      }
    }

    console.log(`\n[${ticker}] Matched Live-CBOE Sessions: ${matchedSessions}, Causal RTH Bars N=${targets30m.length}`);
    if (targets30m.length < 30) {
      console.log("  Insufficient matched causal bars for statistical evaluation.");
      continue;
    }
    console.log("  Feature              |  15m IC (t)   |  30m IC (t)   |  60m IC (t)   | 30m Corr w/ Proxy");
    console.log("  ---------------------+---------------+---------------+---------------+------------------");
    for (const [fname, vals] of Object.entries(liveFeatures)) {
      const m15 = computeIcMetrics(vals, targets15m, 8);
      const m30 = computeIcMetrics(vals, targets30m, 14);
      const m60 = computeIcMetrics(vals, targets60m, 24);
      const corrProxy = pearsonCorr(vals, liveFeatures.proxy_pde_chi);
      console.log(
        `  ${fname.padEnd(20)} | ${fmtIcT(m15.ic, m15.tStat)} | ${fmtIcT(m30.ic, m30.tStat)} | ${fmtIcT(m60.ic, m60.tStat)} | ${corrProxy.toFixed(3).padStart(7)}`
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Step 3: Clean Low-Parameter Composite & Single-Leg Payoff Structure Comparison
// ---------------------------------------------------------------------------

interface SelectedSignalSpec {
  feature: string;
  sign: 1 | -1; // +1 means higher feature -> LONG, -1 means higher feature -> SHORT (fade!)
  weight: number;
  meanIS: number;
  stdIS: number;
}

interface FrozenEntry {
  ticker: Ticker;
  date: string;
  split: "IS" | "OOS";
  sessionIdx: number;
  barIdxInSession: number;
  ts: number;
  etMins: number;
  direction: "CALL" | "PUT";
  score: number;
  entrySpot: number;
  atr5m: number;
  atmIv: number;
}

interface SimTradeResult {
  ticker: Ticker;
  date: string;
  split: "IS" | "OOS";
  direction: "CALL" | "PUT";
  entrySpot: number;
  entryAsk: number;
  exitBid: number;
  dte: number;
  absDelta: number;
  spreadPct: number;
  heldMins: number;
  exitReason: string;
  pnlDollars: number;
  rMultiple: number; // pnlDollars / riskDollars (for options: risk = entryAsk * 100 or stop risk; normalized cleanly!)
  pnlPct: number;
}

interface PortfolioStats {
  n: number;
  skipped: number;
  feasibilityPct: number;
  wrPct: number;
  expR: number;
  pf: number;
  netDollars: number;
  maxDdDollars: number;
  avgDelta: number;
  avgAsk: number;
  avgSpreadPct: number;
  avgWinR: number;
  avgLossR: number;
  bootPVal: number;
  captureEff: number | null;
}

function selectOrthogonalIsSignals(
  icSummary: FeatureIcSummary[],
  allRowsByTicker: Record<Ticker, BarFeatureRow[]>
): SelectedSignalSpec[] {
  // Pool all IS rows across SPY, QQQ, IWM (identical cross-asset model, zero ticker hacks!)
  const pooledIS: BarFeatureRow[] = [];
  for (const t of TICKERS) {
    for (const r of allRowsByTicker[t]) {
      if (r.split === "IS") pooledIS.push(r);
    }
  }

  // First-principles option tradeability filter (strictly on IS 60d — ZERO OOS peeking!):
  // 1. Exclude non-directional scalar regime variables (vol/VIX/width/abs magnitudes).
  // 2. Rank strictly by IS Triple-Barrier (+1.5x/-1.0x ATR) & 60m IC (alpha half-life >= 30m,
  //    excluding 5m bid-ask bounce like ret_1bar_atr / bar_body_asym that decays before options clear spread).
  // 3. Require cross-asset sign consistency across ALL 3 tickers on IS for the 60m/TB horizon.
  const nonDirectional = new Set([
    "vix_prior_level",
    "vol_expansion_ratio",
    "pde_zVwap_abs",
    "pde_driftDiffRatio",
    "or30_width_ratio",
    "ret_1bar_atr",
    "bar_body_asym",
    "bar_wick_asym",
  ]);

  // Compute strict IS Triple-Barrier IC & cross-asset sign consistency per candidate
  const scoredCandidates: Array<{
    feature: string;
    isTbIcMean: number;
    isTbTMean: number;
    isTbSignAll3: boolean;
  }> = [];

  for (const s of icSummary) {
    if (nonDirectional.has(s.feature)) continue;
    const perT = TICKERS.map((t) => {
      const sub = allRowsByTicker[t].filter((r) => r.split === "IS");
      return computeIcMetrics(
        sub.map((r) => r.f[s.feature]),
        sub.map((r) => r.tbSignedEdge),
        20
      );
    });
    const meanIc = perT.reduce((a, b) => a + b.ic, 0) / TICKERS.length;
    const meanT = perT.reduce((a, b) => a + b.tStat, 0) / TICKERS.length;
    const sgn = Math.sign(meanIc);
    const all3 = sgn !== 0 && perT.every((m) => Math.sign(m.ic) === sgn);
    if (all3 && Math.abs(meanIc) >= 0.025) {
      scoredCandidates.push({
        feature: s.feature,
        isTbIcMean: meanIc,
        isTbTMean: meanT,
        isTbSignAll3: all3,
      });
    }
  }

  scoredCandidates.sort((a, b) => Math.abs(b.isTbIcMean) - Math.abs(a.isTbIcMean));

  const selected: SelectedSignalSpec[] = [];
  const selectedSeries: number[][] = [];

  for (const cand of scoredCandidates) {
    if (selected.length >= 4) break;
    const rawVals = pooledIS.map((r) => r.f[cand.feature]);
    // Enforce orthogonality: pairwise |corr| < 0.45 on IS
    let redundant = false;
    for (const prev of selectedSeries) {
      if (Math.abs(pearsonCorr(rawVals, prev)) >= 0.45) {
        redundant = true;
        break;
      }
    }
    if (redundant) continue;

    const meanIS = rawVals.reduce((a, b) => a + b, 0) / rawVals.length;
    const varIS = rawVals.reduce((a, b) => a + (b - meanIS) ** 2, 0) / rawVals.length;
    const stdIS = Math.sqrt(Math.max(1e-12, varIS));

    selected.push({
      feature: cand.feature,
      sign: cand.isTbIcMean >= 0 ? 1 : -1,
      weight: 1.0, // Equal-weighted z-score composite (zero weight overfitting!)
      meanIS,
      stdIS,
    });
    selectedSeries.push(rawVals);
  }

  return selected;
}

function scoreRowComposite(row: BarFeatureRow, specs: SelectedSignalSpec[]): number {
  if (specs.length === 0) return 0;
  let sum = 0;
  for (const s of specs) {
    const z = Math.max(-3.0, Math.min(3.0, (row.f[s.feature] - s.meanIS) / s.stdIS));
    sum += s.sign * s.weight * z;
  }
  return sum / Math.sqrt(specs.length);
}

/**
 * Generates non-overlapping frozen entries across all 100 sessions per ticker using a single
 * fixed IS-calibrated composite z-threshold (max 1 open position at a time, 30m min cooldown).
 */
function generateFrozenEntries(
  ticker: Ticker,
  rows: BarFeatureRow[],
  specs: SelectedSignalSpec[],
  zThreshold: number
): FrozenEntry[] {
  const entries: FrozenEntry[] = [];
  let lastSession = "";
  let nextAllowedBarIdx = -1;
  let tradesToday = 0;

  for (const r of rows) {
    if (r.date !== lastSession) {
      lastSession = r.date;
      nextAllowedBarIdx = -1;
      tradesToday = 0;
    }
    if (tradesToday >= 2) continue; // disciplined max 2 entries/session
    if (r.barIdxInSession < nextAllowedBarIdx) continue;
    // Require at least 15m of opening structure (09:45 ET = 585) so intraday indicators are warm
    if (r.etMins < 585) continue;

    const score = scoreRowComposite(r, specs);
    if (Math.abs(score) >= zThreshold) {
      entries.push({
        ticker,
        date: r.date,
        split: r.split,
        sessionIdx: r.sessionIdx,
        barIdxInSession: r.barIdxInSession,
        ts: r.ts,
        etMins: r.etMins,
        direction: score > 0 ? "CALL" : "PUT",
        score,
        entrySpot: r.close,
        atr5m: r.atr5m,
        atmIv: r.atmIv,
      });
      tradesToday++;
      // Minimum 6-bar (30m) separation before next frozen entry
      nextAllowedBarIdx = r.barIdxInSession + 6;
    }
  }
  return entries;
}

type StructureSpec = {
  id: string;
  label: string;
  dteMode: "0DTE" | "1_2DTE";
  outlayCap: number;
  minDelta: number;
  maxDelta: number;
};

type ExitPolicyId = "BARRIER_15_10" | "PROD_STOP45_TP50" | "CONVEX_ATR_TIME60";

interface SelectedSimOption {
  strike: number;
  expIso: string;
  dte: number;
  ask: number;
  bid: number;
  mid: number;
  absDelta: number;
  gamma: number;
  thetaPerDay: number;
  spreadPct: number;
}

function selectSingleLegOption(
  entry: FrozenEntry,
  spec: StructureSpec
): SelectedSimOption | null {
  const isCall = entry.direction === "CALL";
  const strikeStep = entry.entrySpot < 250 ? 0.5 : 1;
  const maxAsk = Number((spec.outlayCap / 100).toFixed(2));
  const dteCandidates = spec.dteMode === "0DTE" ? [0] : [1, 2];
  const expectedMove = 1.5 * entry.atr5m;

  const baseStrike = isCall
    ? Math.ceil(entry.entrySpot / strikeStep) * strikeStep
    : Math.floor(entry.entrySpot / strikeStep) * strikeStep;

  let best: SelectedSimOption | null = null;
  let bestScore = -Infinity;

  for (const dte of dteCandidates) {
    const expIso = addNyseTradingDaysIso(entry.date, dte);
    const remYears = computeRemainingYearsForExpirationIso(entry.ts * 1000, expIso);

    for (let step = -2; step <= 25; step++) {
      const strike = Number((isCall ? baseStrike + step * strikeStep : baseStrike - step * strikeStep).toFixed(2));
      if (strike <= 0) continue;

      const q = priceOptionWithSkew({
        spot: entry.entrySpot,
        strike,
        direction: isCall ? "LONG" : "SHORT",
        remainingYears: remYears,
        atmIv: entry.atmIv,
      });

      if (q.ask < 0.15 || q.ask > maxAsk || q.bid <= 0 || q.bid > q.ask) continue;
      const spreadPct = (q.ask - q.bid) / q.ask;
      if (spreadPct > 0.25) continue;

      const absDelta = Math.abs(q.delta);
      if (absDelta < spec.minDelta || absDelta > spec.maxDelta) continue;

      // Second-Order Taylor Net Payoff (production formula from lib/positionSizer.ts)
      const taylor = computeTaylorNetPayoff({
        absDelta,
        gamma: q.gamma,
        dailyTheta: q.thetaPerDay,
        bid: q.bid,
        ask: q.ask,
        expectedUnderlyingMove: expectedMove,
        holdMinutes: 30,
        minDelta: spec.minDelta,
      });

      // Prefer highest Taylor NetEV/Ask (with slight preference for higher delta & 1DTE over 2DTE)
      const rankScore =
        taylor.netEvPerDollarAsk + absDelta * 0.35 - spreadPct * 1.5 + (dte === 1 ? 0.03 : 0);
      if (Number.isFinite(rankScore) && rankScore > bestScore) {
        bestScore = rankScore;
        best = {
          strike,
          expIso,
          dte,
          ask: q.ask,
          bid: q.bid,
          mid: q.mid,
          absDelta,
          gamma: q.gamma,
          thetaPerDay: q.thetaPerDay,
          spreadPct,
        };
      }
    }
  }

  return best;
}

function priceOptionAtSpotAndTs(
  entry: FrozenEntry,
  opt: SelectedSimOption,
  spot: number,
  tsSec: number
): { bid: number; ask: number; mid: number } {
  const remYears = computeRemainingYearsForExpirationIso(tsSec * 1000, opt.expIso);
  const isCall = entry.direction === "CALL";
  // Apply realistic call-rally skew compression matching bracketStateMachine.ts
  const callRallyPct = isCall ? Math.max(0, (spot - entry.entrySpot) / entry.entrySpot) : 0;
  const effIv = Math.max(0.065, entry.atmIv * Math.max(0.88, 1 - callRallyPct * 18));
  const q = priceOptionWithSkew({
    spot,
    strike: opt.strike,
    direction: isCall ? "LONG" : "SHORT",
    remainingYears: remYears,
    atmIv: effIv,
  });
  return { bid: q.bid, ask: q.ask, mid: q.mid };
}

function simulateOptionTrade(
  entry: FrozenEntry,
  opt: SelectedSimOption,
  sessionBars: RawBar5m[],
  exitPolicy: ExitPolicyId
): SimTradeResult {
  const isCall = entry.direction === "CALL";
  const dir = isCall ? 1 : -1;
  const bounds = getSessionBoundsEt(entry.date);
  const entryAsk = opt.ask;
  const outlay = entryAsk * 100;

  const tpSpot15 = entry.entrySpot + dir * 1.5 * entry.atr5m;
  const tpSpot20 = entry.entrySpot + dir * 2.0 * entry.atr5m;
  const slSpot10 = entry.entrySpot - dir * 1.0 * entry.atr5m;

  let prevPeakPnlPct = 0;
  let exitBid = opt.bid;
  let exitReason = "MOC_1555";
  let exitTs = entry.ts;

  for (let k = entry.barIdxInSession + 1; k < sessionBars.length; k++) {
    const nb = sessionBars[k];
    const heldMins = Math.round((nb.ts - entry.ts) / 60);
    const adverseSpot = isCall ? nb.low : nb.high;
    const favSpot = isCall ? nb.high : nb.low;

    const qOpen = priceOptionAtSpotAndTs(entry, opt, nb.open, nb.ts);
    const qAdv = priceOptionAtSpotAndTs(entry, opt, adverseSpot, nb.ts);
    const qFav = priceOptionAtSpotAndTs(entry, opt, favSpot, nb.ts);
    const qClose = priceOptionAtSpotAndTs(entry, opt, nb.close, nb.ts);

    const openPnlPct = ((qOpen.bid - entryAsk) / entryAsk) * 100;
    const advPnlPct = ((qAdv.bid - entryAsk) / entryAsk) * 100;
    const favPnlPct = ((qFav.bid - entryAsk) / entryAsk) * 100;
    const closePnlPct = ((qClose.bid - entryAsk) / entryAsk) * 100;

    if (exitPolicy === "BARRIER_15_10") {
      // Standardized underlying +1.5x ATR / -1.0x ATR + 15:55 ET MOC (pessimistic stop-first)
      const hitSl = isCall ? nb.low <= slSpot10 : nb.high >= slSpot10;
      const hitTp = isCall ? nb.high >= tpSpot15 : nb.low <= tpSpot15;
      if (hitSl) {
        exitBid = priceOptionAtSpotAndTs(entry, opt, slSpot10, nb.ts).bid;
        exitReason = "SL_1.0ATR";
        exitTs = nb.ts;
        break;
      }
      if (hitTp) {
        exitBid = priceOptionAtSpotAndTs(entry, opt, tpSpot15, nb.ts).bid;
        exitReason = "TP_1.5ATR";
        exitTs = nb.ts;
        break;
      }
      if (nb.totalMinutes >= bounds.eodFlatMins || k === sessionBars.length - 1) {
        exitBid = qClose.bid;
        exitReason = "MOC_1555";
        exitTs = nb.ts;
        break;
      }
    } else if (exitPolicy === "PROD_STOP45_TP50") {
      // Production option-native exits: -45% hard option stop + profitRatchet (+28->+12 lock, +50% HARD TP CAP) + 30m stall + MOC
      if (advPnlPct <= -45) {
        const fillPct = Math.min(-45, openPnlPct);
        exitBid = Math.max(0.01, Number((entryAsk * (1 + fillPct / 100)).toFixed(2)));
        exitReason = "HARD_STOP_45";
        exitTs = nb.ts;
        break;
      }
      const rat = evaluateOptionProfitRatchet({
        isCall,
        prevPeakOptionPnlPct: prevPeakPnlPct,
        adverseOptionPnlPct: advPnlPct,
        closeOptionPnlPct: closePnlPct,
        favorableOptionPnlPct: favPnlPct,
        openOptionPnlPct: openPnlPct,
        chi: isCall ? 0.65 : 0.35,
        netFluxJ: isCall ? 1 : -1,
        hasPostEntryBarElapsed: true,
        fluxFlippedAgainst: false,
        fixedTpHarvestPct: 50,
      });
      if (rat.triggered && rat.fillPnlPct !== null) {
        exitBid = Math.max(0.01, Number((entryAsk * (1 + rat.fillPnlPct / 100)).toFixed(2)));
        exitReason = rat.reason ?? "RATCHET";
        exitTs = nb.ts;
        break;
      }
      prevPeakPnlPct = rat.nextPeakOptionPnlPct;

      // 30m stall stop (if held >= 30m and option still losing <= -5%)
      if (heldMins >= 30 && closePnlPct <= -5) {
        exitBid = qClose.bid;
        exitReason = "STALL_30M";
        exitTs = nb.ts;
        break;
      }
      if (nb.totalMinutes >= bounds.eodFlatMins || k === sessionBars.length - 1) {
        exitBid = qClose.bid;
        exitReason = "MOC_1555";
        exitTs = nb.ts;
        break;
      }
    } else {
      // CONVEX_ATR_TIME60: Uncapped convexity exit — underlying -1.0x ATR invalidation (w/ -55% catastrophe floor),
      // NO +50% cap, trail only after peak >= +60% (30% giveback floor), TP at +2.0x ATR or 60m alpha-horizon exit + MOC
      const hitSlSpot = isCall ? nb.low <= slSpot10 : nb.high >= slSpot10;
      const hitCatastrophe = advPnlPct <= -55;
      if (hitSlSpot || hitCatastrophe) {
        const stopSpotBid = priceOptionAtSpotAndTs(entry, opt, slSpot10, nb.ts).bid;
        const catBid = Math.max(0.01, Number((entryAsk * 0.45).toFixed(2)));
        exitBid = hitCatastrophe && !hitSlSpot ? catBid : hitSlSpot && !hitCatastrophe ? stopSpotBid : Math.min(stopSpotBid, catBid);
        exitReason = hitSlSpot ? "SL_1.0ATR" : "CATASTROPHE_55";
        exitTs = nb.ts;
        break;
      }
      // Trailing floor ONLY if previous bar peak >= +60% (preserves convexity!)
      if (prevPeakPnlPct >= 60) {
        const trailFloor = Math.max(25, prevPeakPnlPct - 30);
        if (advPnlPct <= trailFloor) {
          const fillPct = Math.min(trailFloor, openPnlPct);
          exitBid = Math.max(0.01, Number((entryAsk * (1 + fillPct / 100)).toFixed(2)));
          exitReason = "CONVEX_TRAIL";
          exitTs = nb.ts;
          break;
        }
      }
      prevPeakPnlPct = Math.max(prevPeakPnlPct, favPnlPct);

      const hitTp20 = isCall ? nb.high >= tpSpot20 : nb.low <= tpSpot20;
      if (hitTp20) {
        exitBid = priceOptionAtSpotAndTs(entry, opt, tpSpot20, nb.ts).bid;
        exitReason = "TP_2.0ATR";
        exitTs = nb.ts;
        break;
      }
      if (heldMins >= 60 || nb.totalMinutes >= bounds.eodFlatMins || k === sessionBars.length - 1) {
        exitBid = qClose.bid;
        exitReason = heldMins >= 60 ? "HORIZON_60M" : "MOC_1555";
        exitTs = nb.ts;
        break;
      }
    }
  }

  const pnlDollars = Number(((exitBid - entryAsk) * 100).toFixed(2));
  const pnlPct = ((exitBid - entryAsk) / entryAsk) * 100;
  // Standardize R-multiple: for options, 1R = expected stop loss risk = 0.45 * outlay (consistent with Hyperion pnlAccounting)
  const riskDollars = Math.max(10, outlay * 0.45);
  const rMultiple = pnlDollars / riskDollars;

  return {
    ticker: entry.ticker,
    date: entry.date,
    split: entry.split,
    direction: entry.direction,
    entrySpot: entry.entrySpot,
    entryAsk,
    exitBid,
    dte: opt.dte,
    absDelta: opt.absDelta,
    spreadPct: opt.spreadPct,
    heldMins: Math.max(5, Math.round((exitTs - entry.ts) / 60)),
    exitReason,
    pnlDollars,
    rMultiple,
    pnlPct,
  };
}

function simulateSpotBenchmark(
  entries: FrozenEntry[],
  sessionsByDate: Map<string, RawBar5m[]>
): SimTradeResult[] {
  const results: SimTradeResult[] = [];
  for (const e of entries) {
    const sb = sessionsByDate.get(e.date)!;
    const isCall = e.direction === "CALL";
    const dir = isCall ? 1 : -1;
    const bounds = getSessionBoundsEt(e.date);
    const tpSpot = e.entrySpot + dir * 1.5 * e.atr5m;
    const slSpot = e.entrySpot - dir * 1.0 * e.atr5m;
    let rMult = 0;
    let exitReason = "MOC_1555";
    let exitTs = e.ts;

    for (let k = e.barIdxInSession + 1; k < sb.length; k++) {
      const nb = sb[k];
      const hitSl = isCall ? nb.low <= slSpot : nb.high >= slSpot;
      const hitTp = isCall ? nb.high >= tpSpot : nb.low <= tpSpot;
      if (hitSl) { rMult = -1.0; exitReason = "SL_1.0ATR"; exitTs = nb.ts; break; }
      if (hitTp) { rMult = 1.5; exitReason = "TP_1.5ATR"; exitTs = nb.ts; break; }
      if (nb.totalMinutes >= bounds.eodFlatMins || k === sb.length - 1) {
        rMult = Math.max(-1.0, Math.min(1.5, ((nb.close - e.entrySpot) * dir) / e.atr5m));
        exitReason = "MOC_1555";
        exitTs = nb.ts;
        break;
      }
    }
    // Scale 1R = $45 for direct dollar comparison with $100 option (45% stop risk)
    results.push({
      ticker: e.ticker,
      date: e.date,
      split: e.split,
      direction: e.direction,
      entrySpot: e.entrySpot,
      entryAsk: 1.0,
      exitBid: 1.0 + rMult * 0.45,
      dte: 0,
      absDelta: 1.0,
      spreadPct: 0.0002,
      heldMins: Math.max(5, Math.round((exitTs - e.ts) / 60)),
      exitReason,
      pnlDollars: Number((rMult * 45).toFixed(2)),
      rMultiple: rMult,
      pnlPct: rMult * 45,
    });
  }
  return results;
}

function summarizeTrades(
  trades: SimTradeResult[],
  totalFrozenEntries: number,
  spotExpR: number | null
): PortfolioStats {
  const n = trades.length;
  const skipped = Math.max(0, totalFrozenEntries - n);
  const feasibilityPct = totalFrozenEntries > 0 ? (n / totalFrozenEntries) * 100 : 0;
  if (n === 0) {
    return {
      n: 0, skipped, feasibilityPct, wrPct: 0, expR: 0, pf: 0, netDollars: 0, maxDdDollars: 0,
      avgDelta: 0, avgAsk: 0, avgSpreadPct: 0, avgWinR: 0, avgLossR: 0, bootPVal: 1.0, captureEff: null,
    };
  }

  let wins = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let sumR = 0;
  let sumWinR = 0;
  let sumLossR = 0;
  let lossCount = 0;
  let netDollars = 0;
  let equity = 0;
  let peakEq = 0;
  let maxDd = 0;
  let sumDelta = 0;
  let sumAsk = 0;
  let sumSpread = 0;

  // Group R by trading date for session-block bootstrap
  const byDate = new Map<string, number[]>();

  for (const t of trades) {
    sumR += t.rMultiple;
    netDollars += t.pnlDollars;
    equity += t.pnlDollars;
    if (equity > peakEq) peakEq = equity;
    if (peakEq - equity > maxDd) maxDd = peakEq - equity;

    if (t.pnlDollars > 0) {
      wins++;
      grossWin += t.pnlDollars;
      sumWinR += t.rMultiple;
    } else if (t.pnlDollars < 0) {
      lossCount++;
      grossLoss += Math.abs(t.pnlDollars);
      sumLossR += t.rMultiple;
    }
    sumDelta += t.absDelta;
    sumAsk += t.entryAsk;
    sumSpread += t.spreadPct * 100;

    let arr = byDate.get(t.date);
    if (!arr) { arr = []; byDate.set(t.date, arr); }
    arr.push(t.rMultiple);
  }

  const expR = sumR / n;
  const pf = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0;

  // Session-block bootstrap (2,000 draws) for one-sided H0: E[R] <= 0
  const dateBlocks = Array.from(byDate.values());
  const rng = createRng(1337 + n * 17);
  const B = 2000;
  let nonPosCount = 0;
  for (let b = 0; b < B; b++) {
    let bSum = 0;
    let bN = 0;
    for (let j = 0; j < dateBlocks.length; j++) {
      const blk = dateBlocks[Math.floor(rng() * dateBlocks.length)];
      for (const r of blk) { bSum += r; bN++; }
    }
    if (bN === 0 || bSum / bN <= 0) nonPosCount++;
  }
  const bootPVal = nonPosCount / B;

  const captureEff =
    spotExpR !== null && Math.abs(spotExpR) > 0.01 ? expR / spotExpR : null;

  return {
    n,
    skipped,
    feasibilityPct,
    wrPct: (wins / n) * 100,
    expR,
    pf,
    netDollars,
    maxDdDollars: maxDd,
    avgDelta: sumDelta / n,
    avgAsk: sumAsk / n,
    avgSpreadPct: sumSpread / n,
    avgWinR: wins > 0 ? sumWinR / wins : 0,
    avgLossR: lossCount > 0 ? sumLossR / lossCount : 0,
    bootPVal,
    captureEff,
  };
}

// ---------------------------------------------------------------------------
// Formatting Helpers
// ---------------------------------------------------------------------------

function fmtIcT(ic: number, t: number): string {
  const s = (ic >= 0 ? "+" : "") + ic.toFixed(4);
  const ts = (t >= 0 ? "+" : "") + t.toFixed(2);
  return `${s} (${ts})`.padStart(14);
}

function fmtNum(v: number, dec = 2, plus = false): string {
  return (plus && v >= 0 ? "+" : "") + v.toFixed(dec);
}

// ---------------------------------------------------------------------------
// Main Execution
// ---------------------------------------------------------------------------

function main() {
  console.log("================================================================================");
  console.log("HYPERION PHASE 1 QUANT ALPHA RESEARCH — STRICT IS (60d) vs. OOS (40d) AUDIT");
  console.log("================================================================================");

  const datasets = {} as Record<Ticker, ReturnType<typeof buildFeatureDataset>>;
  const allRowsByTicker = {} as Record<Ticker, BarFeatureRow[]>;

  for (const t of TICKERS) {
    datasets[t] = buildFeatureDataset(t);
    allRowsByTicker[t] = datasets[t].rows;
    const isDates = datasets[t].evalDates.slice(0, 60);
    const oosDates = datasets[t].evalDates.slice(60);
    const isN = datasets[t].rows.filter((r) => r.split === "IS").length;
    const oosN = datasets[t].rows.filter((r) => r.split === "OOS").length;
    console.log(
      `Loaded ${t}: 100 eval sessions | IS=${isDates[0]}..${isDates[59]} (${isN} RTH bars) | OOS=${oosDates[0]}..${oosDates[39]} (${oosN} RTH bars)`
    );
  }

  // -------------------------------------------------------------------------
  // STEP 2A: Ranked Feature Alpha Table (IS vs OOS across SPY, QQQ, IWM)
  // -------------------------------------------------------------------------
  const icSummary = runFeatureIcStudy(allRowsByTicker);

  console.log("\n================================================================================");
  console.log("STEP 2A: RANKED CAUSAL FEATURE ALPHA TABLE (MEAN ACROSS SPY, QQQ, IWM)");
  console.log("Note: Best Horizon chosen STRICTLY on IS (60d). t-stats are Newey-West HAC.");
  console.log("================================================================================");
  console.log(
    "Feature                | BestH | IS IC (HAC t)  | OOS IC (HAC t) | IS D10-D1 | OOS D10-D1 | All3(IS/OOS) | SPY/QQQ/IWM OOS IC"
  );
  console.log(
    "-----------------------+-------+----------------+----------------+-----------+------------+--------------+-------------------------"
  );

  for (const s of icSummary) {
    const flag = `${s.signConsistentIS ? "Y" : "N"}/${s.signConsistentOOS ? "Y" : "N"} (${s.signConsistentAll3 ? "PASS" : "FAIL"})`;
    const perT = `${fmtNum(s.perTickerOOS.SPY.ic, 3, true)}/${fmtNum(s.perTickerOOS.QQQ.ic, 3, true)}/${fmtNum(s.perTickerOOS.IWM.ic, 3, true)}`;
    console.log(
      `${s.feature.padEnd(22)} | ${s.bestHorizon.padEnd(5)} | ${fmtIcT(s.isIcMean, s.isTMean)} | ${fmtIcT(s.oosIcMean, s.oosTMean)} | ${fmtNum(s.isSpreadMean, 3, true).padStart(9)} | ${fmtNum(s.oosSpreadMean, 3, true).padStart(10)} | ${flag.padEnd(12)} | ${perT}`
    );
  }

  // -------------------------------------------------------------------------
  // STEP 2B: Signal Half-Life Matrix (5m, 15m, 30m, 60m, Triple-Barrier)
  // -------------------------------------------------------------------------
  console.log("\n================================================================================");
  console.log("STEP 2B: FEATURE HALF-LIFE DECAY MATRIX (TOP 16 FEATURES BY |IS IC|)");
  console.log("================================================================================");
  console.log(
    "Feature                |  5m IS/OOS    |  15m IS/OOS   |  30m IS/OOS   |  60m IS/OOS   |  TB IS/OOS"
  );
  console.log(
    "-----------------------+---------------+---------------+---------------+---------------+--------------"
  );
  for (const s of icSummary.slice(0, 18)) {
    const cell = (h: "5m" | "15m" | "30m" | "60m" | "TB") =>
      `${fmtNum(s.horizonIcsIS[h], 3, true)}/${fmtNum(s.horizonIcsOOS[h], 3, true)}`.padStart(13);
    console.log(
      `${s.feature.padEnd(22)} | ${cell("5m")} | ${cell("15m")} | ${cell("30m")} | ${cell("60m")} | ${cell("TB")}`
    );
  }

  // -------------------------------------------------------------------------
  // STEP 2C: Negative-IC / Anti-Predictive Audit of Current Production Gates
  // -------------------------------------------------------------------------
  console.log("\n================================================================================");
  console.log("STEP 2C: PRODUCTION POSITIVE-GATE AUDIT (FLAGS ANTI-PREDICTIVE / CONTRARIAN SIGNALS)");
  console.log("================================================================================");
  const prodPositiveGates = [
    "pde_chi_proxy",
    "pde_impulseChi_proxy",
    "pde_peclet_proxy",
    "pde_impulsePe_proxy",
    "pde_netFluxJ_proxy",
    "pde_deltaChi6_proxy",
    "pde_deltaFlux6_proxy",
    "pde_zVwap_signed",
    "close_vs_vwap_atr",
    "close_vs_sma34_atr",
    "sma34_slope_atr",
    "vwap_slope_atr",
    "vwap_cross_recency",
    "or30_state",
    "div5m_signed",
    "div30m_signed",
    "ret_1bar_atr",
    "ret_6bar_atr",
    "ret_session_open_atr",
    "htf_5d_trend",
    "htf_10d_trend",
  ];
  for (const feat of prodPositiveGates) {
    const s = icSummary.find((x) => x.feature === feat);
    if (!s) continue;
    const verdict =
      s.isIcMean < -0.01 && s.oosIcMean < -0.01
        ? "ANTI-PREDICTIVE (CONTRARIAN / MEAN-REVERTING!)"
        : s.isIcMean > 0.01 && s.oosIcMean > 0.01
          ? "GENUINE MOMENTUM (+IC)"
          : Math.sign(s.isIcMean) !== Math.sign(s.oosIcMean)
            ? "UNSTABLE / SIGN-FLIPS OOS"
            : "WEAK / NOISE";
    console.log(
      `  ${feat.padEnd(22)} | BestH=${s.bestHorizon.padEnd(3)} | IS=${fmtNum(s.isIcMean, 4, true)} (t=${fmtNum(s.isTMean, 2, true)}) | OOS=${fmtNum(s.oosIcMean, 4, true)} (t=${fmtNum(s.oosTMean, 2, true)}) => ${verdict}`
    );
  }

  // -------------------------------------------------------------------------
  // STEP 2D: Time-of-Day Microstructure Regime Study
  // -------------------------------------------------------------------------
  console.log("\n================================================================================");
  console.log("STEP 2D: TIME-OF-DAY MICROSTRUCTURE REGIME (30m IC OF KEY SIGNALS POOLED SPY+QQQ+IWM)");
  console.log("================================================================================");
  const todBuckets = [
    { label: "09:35-10:15", min: 575, max: 615 },
    { label: "10:15-11:30", min: 615, max: 690 },
    { label: "11:30-13:30", min: 690, max: 810 },
    { label: "13:30-14:30", min: 810, max: 870 },
  ];
  const probeFeats = ["pde_chi_proxy", "close_vs_vwap_atr", "ret_6bar_atr", "bar_body_asym", "div5m_signed", "ret_overnight_gap_atr"];
  const allPooled = [...allRowsByTicker.SPY, ...allRowsByTicker.QQQ, ...allRowsByTicker.IWM];
  console.log("TOD Bucket  | Split |   N   | " + probeFeats.map((f) => f.slice(0, 12).padStart(12)).join(" | "));
  for (const tb of todBuckets) {
    for (const sp of ["IS", "OOS"] as const) {
      const sub = allPooled.filter((r) => r.split === sp && r.etMins >= tb.min && r.etMins < tb.max && r.fwd30m !== null);
      const cells = probeFeats.map((f) => {
        const xs = sub.map((r) => r.f[f]);
        const ys = sub.map((r) => r.fwd30m!);
        return fmtNum(computeIcMetrics(xs, ys, 12).ic, 4, true).padStart(12);
      });
      console.log(`${tb.label.padEnd(11)} | ${sp.padEnd(5)} | ${String(sub.length).padStart(5)} | ${cells.join(" | ")}`);
    }
  }

  // -------------------------------------------------------------------------
  // Dual-Track Live-CBOE Sub-Study
  // -------------------------------------------------------------------------
  runLiveCboeSubStudy(datasets.SPY, datasets.QQQ);

  // -------------------------------------------------------------------------
  // STEP 3: Orthogonal Composite & Single-Leg Payoff Structure Comparison
  // -------------------------------------------------------------------------
  console.log("\n================================================================================");
  console.log("STEP 3: LOW-PARAMETER ORTHOGONAL COMPOSITE & SINGLE-LEG PAYOFF COMPARISON");
  console.log("================================================================================");

  const selectedSpecs = selectOrthogonalIsSignals(icSummary, allRowsByTicker);
  console.log("\nSelected Orthogonal Cross-Asset Signals (Discovered STRICTLY on IS 60d, Equal-Weighted):");
  for (const s of selectedSpecs) {
    const icRow = icSummary.find((x) => x.feature === s.feature)!;
    console.log(
      `  • ${s.feature.padEnd(22)} | Direction=${s.sign > 0 ? "+1 (Pro-Signal)" : "-1 (Fade/Mean-Revert)"} | IS IC=${fmtNum(icRow.isIcMean, 4, true)} (t=${fmtNum(icRow.isTMean, 2, true)}) | OOS IC=${fmtNum(icRow.oosIcMean, 4, true)} (t=${fmtNum(icRow.oosTMean, 2, true)}) | meanIS=${s.meanIS.toFixed(4)}, stdIS=${s.stdIS.toFixed(4)}`
    );
  }

  // Evaluate composite score IC across horizons (IS vs OOS)
  console.log("\nComposite Linear Score IC (IS vs OOS, Identical Formula Across All 3 Tickers):");
  for (const t of TICKERS) {
    const lineParts: string[] = [];
    for (const sp of ["IS", "OOS"] as const) {
      const sub = allRowsByTicker[t].filter((r) => r.split === sp && r.fwd30m !== null && r.fwd60m !== null);
      const scores = sub.map((r) => scoreRowComposite(r, selectedSpecs));
      const m30 = computeIcMetrics(scores, sub.map((r) => r.fwd30m!), 14);
      const m60 = computeIcMetrics(scores, sub.map((r) => r.fwd60m!), 24);
      const mTB = computeIcMetrics(scores, sub.map((r) => r.tbSignedEdge), 20);
      lineParts.push(`${sp}: 30m=${fmtNum(m30.ic, 4, true)}(t=${fmtNum(m30.tStat, 2, true)}) 60m=${fmtNum(m60.ic, 4, true)}(t=${fmtNum(m60.tStat, 2, true)}) TB=${fmtNum(mTB.ic, 4, true)}(t=${fmtNum(mTB.tStat, 2, true)})`);
    }
    console.log(`  ${t}: ${lineParts.join("  ||  ")}`);
  }

  // Choose ONE universal entry threshold strictly on IS (targeting clean sniper selectivity ~0.8-1.3 trades/day)
  // Test zThreshold grid [1.0, 1.25, 1.5, 1.75] on IS Spot Benchmark ONLY to pick the single frozen zThreshold
  console.log("\nIS-Only Threshold Calibration (Underlying Spot +1.5x/-1.0x ATR Benchmark, Pooled SPY+QQQ+IWM):");
  let chosenZ = 1.5;
  let bestIsScore = -Infinity;
  for (const zCand of [1.0, 1.25, 1.5, 1.75, 2.0]) {
    const pooledSpotIS: SimTradeResult[] = [];
    for (const t of TICKERS) {
      const entries = generateFrozenEntries(t, allRowsByTicker[t], selectedSpecs, zCand).filter((e) => e.split === "IS");
      pooledSpotIS.push(...simulateSpotBenchmark(entries, datasets[t].sessionsByDate));
    }
    const st = summarizeTrades(pooledSpotIS, pooledSpotIS.length, null);
    // Require reasonable sample size (>= 90 pooled IS trades = >= 0.5/day/ticker)
    const obj = st.n >= 90 ? st.expR * Math.sqrt(st.n) : -999;
    console.log(
      `  z >= ${zCand.toFixed(2)} | IS Pooled N=${String(st.n).padStart(3)} | WR=${st.wrPct.toFixed(1)}% | E[R]=${fmtNum(st.expR, 3, true)} | PF=${st.pf.toFixed(2)} | p=${st.bootPVal.toFixed(4)}`
    );
    if (obj > bestIsScore) {
      bestIsScore = obj;
      chosenZ = zCand;
    }
  }
  console.log(`=> Frozen Universal Composite Threshold (selected strictly on IS): |z| >= ${chosenZ.toFixed(2)}`);

  // Freeze entries for all 3 tickers
  const frozenByTicker = {} as Record<Ticker, FrozenEntry[]>;
  for (const t of TICKERS) {
    frozenByTicker[t] = generateFrozenEntries(t, allRowsByTicker[t], selectedSpecs, chosenZ);
  }

  // Define the exact Single-Leg Structures requested by user
  const structures: StructureSpec[] = [
    { id: "0DTE_100", label: "0DTE <= $100", dteMode: "0DTE", outlayCap: 100, minDelta: 0.15, maxDelta: 0.65 },
    { id: "1_2DTE_100", label: "1-2DTE <= $100", dteMode: "1_2DTE", outlayCap: 100, minDelta: 0.15, maxDelta: 0.65 },
    { id: "1_2DTE_150", label: "1-2DTE <= $150", dteMode: "1_2DTE", outlayCap: 150, minDelta: 0.20, maxDelta: 0.65 },
    { id: "1_2DTE_200", label: "1-2DTE <= $200", dteMode: "1_2DTE", outlayCap: 200, minDelta: 0.25, maxDelta: 0.65 },
    { id: "1_2DTE_250", label: "1-2DTE <= $250", dteMode: "1_2DTE", outlayCap: 250, minDelta: 0.28, maxDelta: 0.65 },
  ];

  const exitPolicies: Array<{ id: ExitPolicyId; label: string }> = [
    { id: "BARRIER_15_10", label: "TRACK A: Clean Underlying Barrier (+1.5x/-1.0x ATR + 15:55 MOC)" },
    { id: "PROD_STOP45_TP50", label: "TRACK B1: Production Option Exits (-45% Stop + Ratchet +50% Cap + 30m Stall)" },
    { id: "CONVEX_ATR_TIME60", label: "TRACK B2: Uncapped Convexity Exits (-1.0x ATR / -55% Floor + Trail@60% + 2.0x ATR / 60m)" },
  ];

  // Precompute Spot Benchmark per ticker and split
  const spotStatsByTickerSplit: Record<string, PortfolioStats> = {};
  console.log("\n--- UNDERLYING SPOT BENCHMARK (+1.5x ATR / -1.0x ATR + 15:55 MOC, 1R = $45) ---");
  console.log("Ticker | Split |   N |   WR% |   E[R] |   PF |   Net $ |  MaxDD | AvgWinR | AvgLossR | Boot p");
  console.log("-------+-------+-----+-------+--------+------+---------+--------+---------+----------+-------");
  for (const t of TICKERS) {
    for (const sp of ["IS", "OOS"] as const) {
      const subEntries = frozenByTicker[t].filter((e) => e.split === sp);
      const spotTrades = simulateSpotBenchmark(subEntries, datasets[t].sessionsByDate);
      const st = summarizeTrades(spotTrades, subEntries.length, null);
      spotStatsByTickerSplit[`${t}:${sp}`] = st;
      console.log(
        `${t.padEnd(6)} | ${sp.padEnd(5)} | ${String(st.n).padStart(3)} | ${st.wrPct.toFixed(1).padStart(5)}% | ${fmtNum(st.expR, 3, true).padStart(6)} | ${st.pf.toFixed(2).padStart(4)} | ${fmtNum(st.netDollars, 0, true).padStart(7)} | ${fmtNum(st.maxDdDollars, 0).padStart(6)} | ${fmtNum(st.avgWinR, 2, true).padStart(7)} | ${fmtNum(st.avgLossR, 2, true).padStart(8)} | ${st.bootPVal.toFixed(4)}`
      );
    }
  }

  // Run Paired Exit Ablation across all 5 single-leg structures x 3 tickers x IS/OOS
  for (const ep of exitPolicies) {
    console.log(`\n================================================================================`);
    console.log(`${ep.label}`);
    console.log(`================================================================================`);
    console.log(
      "Ticker | Structure      | Split |   N (Feas%)  |  AvgΔ | AvgAsk | Sprd% |   WR% |   E[R] |   PF |   Net $ |  MaxDD | CapEff | Boot p"
    );
    console.log(
      "-------+----------------+-------+--------------+-------+--------+-------+-------+--------+------+---------+--------+--------+-------"
    );

    for (const t of TICKERS) {
      for (const spec of structures) {
        // For IWM, cap > $100 isn't needed except as reference — still run $100 and $150 to show saturation
        if (t === "IWM" && spec.outlayCap > 150) continue;

        for (const sp of ["IS", "OOS"] as const) {
          const subEntries = frozenByTicker[t].filter((e) => e.split === sp);
          const trades: SimTradeResult[] = [];
          for (const e of subEntries) {
            const opt = selectSingleLegOption(e, spec);
            if (!opt) continue;
            trades.push(simulateOptionTrade(e, opt, datasets[t].sessionsByDate.get(e.date)!, ep.id));
          }
          const spotExpR = spotStatsByTickerSplit[`${t}:${sp}`].expR;
          const st = summarizeTrades(trades, subEntries.length, spotExpR);
          const feasStr = `${String(st.n).padStart(3)} (${st.feasibilityPct.toFixed(0).padStart(3)}%)`;
          const capEffStr = st.captureEff !== null ? `${(st.captureEff * 100).toFixed(0).padStart(5)}%` : "   N/A";
          console.log(
            `${t.padEnd(6)} | ${spec.label.padEnd(14)} | ${sp.padEnd(5)} | ${feasStr.padEnd(12)} | ${st.avgDelta.toFixed(2).padStart(5)} | $${st.avgAsk.toFixed(2).padStart(5)} | ${st.avgSpreadPct.toFixed(1).padStart(4)}% | ${st.wrPct.toFixed(1).padStart(5)}% | ${fmtNum(st.expR, 3, true).padStart(6)} | ${st.pf.toFixed(2).padStart(4)} | ${fmtNum(st.netDollars, 0, true).padStart(7)} | ${fmtNum(st.maxDdDollars, 0).padStart(6)} | ${capEffStr} | ${st.bootPVal.toFixed(4)}`
          );
        }
      }
      console.log(
        "-------+----------------+-------+--------------+-------+--------+-------+-------+--------+------+---------+--------+--------+-------"
      );
    }
  }

  // Diagnostic: Also evaluate a PURE HIGH-CONVICTION MOMENTUM vs MEAN-REVERSION comparison on IS/OOS
  // so we can see whether the real underlying edge is Mean-Reversion (Fade) or Momentum (Trend)
  console.log("\n================================================================================");
  console.log("DIAGNOSTIC: MEAN-REVERSION vs. MOMENTUM DECOMPOSITION (SPOT +1.5x/-1.0x ATR)");
  console.log("================================================================================");
  const diagModels: Array<{ name: string; scoreFn: (r: BarFeatureRow) => number; thresh: number }> = [
    { name: "Production-Style PDE Momentum (chi - 0.5)", scoreFn: (r) => r.f.pde_chi_proxy / 0.15, thresh: 1.0 },
    { name: "Contrarian PDE Fade (-(chi - 0.5))", scoreFn: (r) => -r.f.pde_chi_proxy / 0.15, thresh: 1.0 },
    { name: "Intraday VWAP Mean-Reversion (-zVwap)", scoreFn: (r) => -r.f.close_vs_vwap_atr / 1.5, thresh: 1.2 },
    { name: "Intraday VWAP Momentum (+zVwap)", scoreFn: (r) => r.f.close_vs_vwap_atr / 1.5, thresh: 1.2 },
    { name: "Overnight Gap Fade (-overnightGap)", scoreFn: (r) => -r.f.ret_overnight_gap_atr / 0.5, thresh: 1.0 },
    { name: "HTF 5d+10d Trend Pullback (Trend - Intraday)", scoreFn: (r) => (0.5 * r.f.htf_10d_trend - 0.5 * r.f.ret_session_open_atr / 3), thresh: 0.8 },
  ];
  console.log("Model                                        | Split | Pooled N |   WR% |   E[R] |   PF | Boot p");
  console.log("---------------------------------------------+-------+----------+-------+--------+------+-------");
  for (const dm of diagModels) {
    for (const sp of ["IS", "OOS"] as const) {
      const trades: SimTradeResult[] = [];
      for (const t of TICKERS) {
        const subRows = allRowsByTicker[t].filter((r) => r.split === sp);
        const entries: FrozenEntry[] = [];
        let lastDate = "";
        let nextIdx = -1;
        let cnt = 0;
        for (const r of subRows) {
          if (r.date !== lastDate) { lastDate = r.date; nextIdx = -1; cnt = 0; }
          if (cnt >= 2 || r.barIdxInSession < nextIdx || r.etMins < 585) continue;
          const sc = dm.scoreFn(r);
          if (Math.abs(sc) >= dm.thresh) {
            entries.push({
              ticker: t, date: r.date, split: sp, sessionIdx: r.sessionIdx, barIdxInSession: r.barIdxInSession,
              ts: r.ts, etMins: r.etMins, direction: sc > 0 ? "CALL" : "PUT", score: sc,
              entrySpot: r.close, atr5m: r.atr5m, atmIv: r.atmIv,
            });
            cnt++;
            nextIdx = r.barIdxInSession + 6;
          }
        }
        trades.push(...simulateSpotBenchmark(entries, datasets[t].sessionsByDate));
      }
      const st = summarizeTrades(trades, trades.length, null);
      console.log(
        `${dm.name.padEnd(44)} | ${sp.padEnd(5)} | ${String(st.n).padStart(8)} | ${st.wrPct.toFixed(1).padStart(5)}% | ${fmtNum(st.expR, 3, true).padStart(6)} | ${st.pf.toFixed(2).padStart(4)} | ${st.bootPVal.toFixed(4)}`
      );
    }
  }
  // -------------------------------------------------------------------------
  // DIAGNOSTIC 2: IS vs OOS MARKET REGIME & OPTION CARRY PHYSICS
  // -------------------------------------------------------------------------
  console.log("\n================================================================================");
  console.log("DIAGNOSTIC 2: IS (60d) vs. OOS (40d) REGIME PHYSICS & OPTION CARRY BREAKEVEN");
  console.log("================================================================================");
  console.log("Ticker | Split | MeanVIX | AvgSpot | ATR5m ($) | ATR5m(%) | 1.5xATR(%) | DailyEM(%) | VR(60m/5m) | 0DTE BE(ATR) | 1DTE BE(ATR)");
  console.log("-------+-------+---------+---------+-----------+----------+------------+------------+------------+--------------+-------------");
  for (const t of TICKERS) {
    for (const sp of ["IS", "OOS"] as const) {
      const sub = allRowsByTicker[t].filter((r) => r.split === sp);
      const meanVix = sub.reduce((a, r) => a + r.vixPrior, 0) / sub.length;
      const meanSpot = sub.reduce((a, r) => a + r.close, 0) / sub.length;
      const meanAtr = sub.reduce((a, r) => a + r.atr5m, 0) / sub.length;
      const atrPct = (meanAtr / meanSpot) * 100;
      const meanIv = sub.reduce((a, r) => a + r.atmIv, 0) / sub.length;
      const dailyEmPct = (meanIv / Math.sqrt(252)) * 100;

      // Variance Ratio: Var(60m return) / (12 * Var(5m return)) -> >1 trending, <1 mean-reverting
      const r5 = sub.filter((r) => r.fwd5m !== null).map((r) => r.fwd5m!);
      const r60 = sub.filter((r) => r.fwd60m !== null).map((r) => r.fwd60m!);
      const v5 = r5.reduce((a, x) => a + x * x, 0) / Math.max(1, r5.length);
      const v60 = r60.reduce((a, x) => a + x * x, 0) / Math.max(1, r60.length);
      const vr = v60 / Math.max(1e-9, 12 * v5);

      // Compute exact 60m option carry breakeven in ATR5m units for a typical 10:30 AM entry
      const sampleEntry = sub.find((r) => r.etMins === 630) ?? sub[Math.floor(sub.length / 2)];
      const calcBeAtr = (dteMode: "0DTE" | "1_2DTE", cap: number): number => {
        const fakeE: FrozenEntry = {
          ticker: t, date: sampleEntry.date, split: sp, sessionIdx: sampleEntry.sessionIdx,
          barIdxInSession: sampleEntry.barIdxInSession, ts: sampleEntry.ts, etMins: sampleEntry.etMins,
          direction: "CALL", score: 1.5, entrySpot: sampleEntry.close, atr5m: sampleEntry.atr5m, atmIv: sampleEntry.atmIv,
        };
        const opt = selectSingleLegOption(fakeE, {
          id: "BE", label: "BE", dteMode, outlayCap: cap, minDelta: 0.15, maxDelta: 0.65,
        });
        if (!opt) return NaN;
        // Find spot move dS (in ATR5m units) after 60m where Bid(S + dS, t + 60m) == Ask(S, t)
        for (let m = 0.1; m <= 12.0; m += 0.1) {
          const q60 = priceOptionAtSpotAndTs(fakeE, opt, sampleEntry.close + m * sampleEntry.atr5m, sampleEntry.ts + 3600);
          if (q60.bid >= opt.ask) return m;
        }
        return 12.0;
      };
      const be0 = calcBeAtr("0DTE", 100);
      const be1 = calcBeAtr("1_2DTE", t === "IWM" ? 100 : 200);
      console.log(
        `${t.padEnd(6)} | ${sp.padEnd(5)} | ${meanVix.toFixed(1).padStart(7)} | $${meanSpot.toFixed(1).padStart(6)} | $${meanAtr.toFixed(2).padStart(8)} | ${atrPct.toFixed(3).padStart(7)}% | ${(1.5 * atrPct).toFixed(3).padStart(9)}% | ${dailyEmPct.toFixed(2).padStart(9)}% | ${vr.toFixed(3).padStart(10)} | ${Number.isFinite(be0) ? (be0.toFixed(1) + "x").padStart(12) : "  INFEASIBLE"} | ${Number.isFinite(be1) ? (be1.toFixed(1) + "x").padStart(11) : " INFEASIBLE"}`
      );
    }
  }

  // -------------------------------------------------------------------------
  // DIAGNOSTIC 3: STRUCTURAL DRIFT (3 CROSS-ASSET PERSISTENT SIGNALS) x HORIZON SCALING
  // Strictly labeled as Post-Step-2 Structural Hypothesis: compares +1.5x/-1.0x ATR scalp
  // vs Swing-Horizon (+4.0x/-1.5x ATR + MOC) to prove whether target scale fixes Option Capture!
  // -------------------------------------------------------------------------
  console.log("\n================================================================================");
  console.log("DIAGNOSTIC 3: MULTI-HOUR STRUCTURAL DRIFT (Gap + PrevDayPos + SMA34Slope)");
  console.log("  Comparing Scalp (+1.5x/-1.0x ATR) vs. Swing (+4.0x/-1.5x ATR) & Uncapped Runner");
  console.log("  [Transparently flagged: 3 features chosen from Step 2A cross-asset consistency]");
  console.log("================================================================================");

  // Standardize strictly using IS mean/std (zero OOS standardization leakage)
  const driftFeatNames = ["ret_overnight_gap_atr", "pos_in_prev_day", "sma34_slope_atr"] as const;
  const pooledISAll = [...allRowsByTicker.SPY, ...allRowsByTicker.QQQ, ...allRowsByTicker.IWM].filter((r) => r.split === "IS");
  const driftSpecs: SelectedSignalSpec[] = driftFeatNames.map((fn) => {
    const vals = pooledISAll.map((r) => r.f[fn]);
    const meanIS = vals.reduce((a, b) => a + b, 0) / vals.length;
    const stdIS = Math.sqrt(Math.max(1e-12, vals.reduce((a, b) => a + (b - meanIS) ** 2, 0) / vals.length));
    return { feature: fn, sign: 1, weight: 1.0, meanIS, stdIS };
  });

  // Freeze entries for Structural Drift at universal |z| >= 1.25 (max 1 trade/session, 09:35-11:30 morning drift window)
  const driftEntriesByTicker = {} as Record<Ticker, FrozenEntry[]>;
  for (const t of TICKERS) {
    const entries: FrozenEntry[] = [];
    const seenDates = new Set<string>();
    for (const r of allRowsByTicker[t]) {
      if (seenDates.has(r.date)) continue;
      if (r.etMins < 575 || r.etMins > 690) continue; // 09:35-11:30 ET morning institutional drift
      const sc = scoreRowComposite(r, driftSpecs);
      if (Math.abs(sc) >= 1.25) {
        seenDates.add(r.date);
        entries.push({
          ticker: t, date: r.date, split: r.split, sessionIdx: r.sessionIdx, barIdxInSession: r.barIdxInSession,
          ts: r.ts, etMins: r.etMins, direction: sc > 0 ? "CALL" : "PUT", score: sc,
          entrySpot: r.close, atr5m: r.atr5m, atmIv: r.atmIv,
        });
      }
    }
    driftEntriesByTicker[t] = entries;
  }

  // Helper for swing-horizon simulation (Spot & Options: -1.5x ATR stop / +4.0x ATR target or 15:55 MOC, optional -50% option catastrophe)
  const runSwingOptionSim = (
    entry: FrozenEntry,
    opt: SelectedSimOption,
    sessionBars: RawBar5m[],
    tpMult: number,
    slMult: number
  ): SimTradeResult => {
    const isCall = entry.direction === "CALL";
    const dir = isCall ? 1 : -1;
    const bounds = getSessionBoundsEt(entry.date);
    const entryAsk = opt.ask;
    const outlay = entryAsk * 100;
    const tpSpot = entry.entrySpot + dir * tpMult * entry.atr5m;
    const slSpot = entry.entrySpot - dir * slMult * entry.atr5m;
    let exitBid = opt.bid;
    let exitReason = "MOC_1555";
    let exitTs = entry.ts;

    for (let k = entry.barIdxInSession + 1; k < sessionBars.length; k++) {
      const nb = sessionBars[k];
      const advSpot = isCall ? nb.low : nb.high;
      const qAdv = priceOptionAtSpotAndTs(entry, opt, advSpot, nb.ts);
      const advPct = ((qAdv.bid - entryAsk) / entryAsk) * 100;
      const hitSl = isCall ? nb.low <= slSpot : nb.high >= slSpot;
      const hitCat = advPct <= -55;
      if (hitSl || hitCat) {
        const slBid = priceOptionAtSpotAndTs(entry, opt, slSpot, nb.ts).bid;
        const catBid = Math.max(0.01, Number((entryAsk * 0.45).toFixed(2)));
        exitBid = hitCat && !hitSl ? catBid : hitSl && !hitCat ? slBid : Math.min(slBid, catBid);
        exitReason = hitSl ? `SL_${slMult}ATR` : "CAT_55";
        exitTs = nb.ts;
        break;
      }
      const hitTp = isCall ? nb.high >= tpSpot : nb.low <= tpSpot;
      if (hitTp) {
        exitBid = priceOptionAtSpotAndTs(entry, opt, tpSpot, nb.ts).bid;
        exitReason = `TP_${tpMult}ATR`;
        exitTs = nb.ts;
        break;
      }
      if (nb.totalMinutes >= bounds.eodFlatMins || k === sessionBars.length - 1) {
        exitBid = priceOptionAtSpotAndTs(entry, opt, nb.close, nb.ts).bid;
        exitReason = "MOC_1555";
        exitTs = nb.ts;
        break;
      }
    }
    const pnlDollars = Number(((exitBid - entryAsk) * 100).toFixed(2));
    const pnlPct = ((exitBid - entryAsk) / entryAsk) * 100;
    const riskDollars = Math.max(10, outlay * 0.55);
    return {
      ticker: entry.ticker, date: entry.date, split: entry.split, direction: entry.direction,
      entrySpot: entry.entrySpot, entryAsk, exitBid, dte: opt.dte, absDelta: opt.absDelta,
      spreadPct: opt.spreadPct, heldMins: Math.max(5, Math.round((exitTs - entry.ts) / 60)),
      exitReason, pnlDollars, rMultiple: pnlDollars / riskDollars, pnlPct,
    };
  };

  const runSwingSpotSim = (entries: FrozenEntry[], sessionsByDate: Map<string, RawBar5m[]>, tpMult: number, slMult: number): SimTradeResult[] => {
    const out: SimTradeResult[] = [];
    for (const e of entries) {
      const sb = sessionsByDate.get(e.date)!;
      const isCall = e.direction === "CALL";
      const dir = isCall ? 1 : -1;
      const bounds = getSessionBoundsEt(e.date);
      const tpSpot = e.entrySpot + dir * tpMult * e.atr5m;
      const slSpot = e.entrySpot - dir * slMult * e.atr5m;
      let rMult = 0;
      let exitReason = "MOC_1555";
      let exitTs = e.ts;
      for (let k = e.barIdxInSession + 1; k < sb.length; k++) {
        const nb = sb[k];
        const hitSl = isCall ? nb.low <= slSpot : nb.high >= slSpot;
        const hitTp = isCall ? nb.high >= tpSpot : nb.low <= tpSpot;
        if (hitSl) { rMult = -1.0; exitReason = `SL_${slMult}ATR`; exitTs = nb.ts; break; }
        if (hitTp) { rMult = tpMult / slMult; exitReason = `TP_${tpMult}ATR`; exitTs = nb.ts; break; }
        if (nb.totalMinutes >= bounds.eodFlatMins || k === sb.length - 1) {
          rMult = Math.max(-1.0, Math.min(tpMult / slMult, (((nb.close - e.entrySpot) * dir) / e.atr5m) / slMult));
          exitReason = "MOC_1555";
          exitTs = nb.ts;
          break;
        }
      }
      out.push({
        ticker: e.ticker, date: e.date, split: e.split, direction: e.direction,
        entrySpot: e.entrySpot, entryAsk: 1.0, exitBid: 1.0 + rMult * 0.55,
        dte: 0, absDelta: 1.0, spreadPct: 0.0002, heldMins: Math.max(5, Math.round((exitTs - e.ts) / 60)),
        exitReason, pnlDollars: Number((rMult * 55).toFixed(2)), rMultiple: rMult, pnlPct: rMult * 55,
      });
    }
    return out;
  };

  console.log("\nA) Structural Drift — Underlying Spot Swing (+4.0x ATR / -1.5x ATR + 15:55 MOC):");
  console.log("Ticker | Split |   N |   WR% |   E[R] |   PF |   Net $ |  MaxDD | Boot p");
  console.log("-------+-------+-----+-------+--------+------+---------+--------+-------");
  const driftSpotMap: Record<string, PortfolioStats> = {};
  for (const t of TICKERS) {
    for (const sp of ["IS", "OOS"] as const) {
      const subE = driftEntriesByTicker[t].filter((e) => e.split === sp);
      const st = summarizeTrades(runSwingSpotSim(subE, datasets[t].sessionsByDate, 4.0, 1.5), subE.length, null);
      driftSpotMap[`${t}:${sp}`] = st;
      console.log(
        `${t.padEnd(6)} | ${sp.padEnd(5)} | ${String(st.n).padStart(3)} | ${st.wrPct.toFixed(1).padStart(5)}% | ${fmtNum(st.expR, 3, true).padStart(6)} | ${st.pf.toFixed(2).padStart(4)} | ${fmtNum(st.netDollars, 0, true).padStart(7)} | ${fmtNum(st.maxDdDollars, 0).padStart(6)} | ${st.bootPVal.toFixed(4)}`
      );
    }
  }
  // Also pooled across all 3 tickers
  for (const sp of ["IS", "OOS"] as const) {
    const pooledTrades: SimTradeResult[] = [];
    let totalE = 0;
    for (const t of TICKERS) {
      const subE = driftEntriesByTicker[t].filter((e) => e.split === sp);
      totalE += subE.length;
      pooledTrades.push(...runSwingSpotSim(subE, datasets[t].sessionsByDate, 4.0, 1.5));
    }
    const st = summarizeTrades(pooledTrades, totalE, null);
    console.log(
      `POOLED | ${sp.padEnd(5)} | ${String(st.n).padStart(3)} | ${st.wrPct.toFixed(1).padStart(5)}% | ${fmtNum(st.expR, 3, true).padStart(6)} | ${st.pf.toFixed(2).padStart(4)} | ${fmtNum(st.netDollars, 0, true).padStart(7)} | ${fmtNum(st.maxDdDollars, 0).padStart(6)} | ${st.bootPVal.toFixed(4)}`
    );
  }

  console.log("\nB) Structural Drift — Single-Leg Options on Swing Barrier (+4.0x ATR / -1.5x ATR + -55% Cat + MOC):");
  console.log("Ticker | Structure      | Split |   N (Feas%)  |  AvgΔ | AvgAsk |   WR% |   E[R] |   PF |   Net $ |  MaxDD | CapEff | Boot p");
  console.log("-------+----------------+-------+--------------+-------+--------+-------+--------+------+---------+--------+--------+-------");
  for (const t of TICKERS) {
    const specsForT = t === "IWM"
      ? structures.filter((s) => s.outlayCap <= 150)
      : structures.filter((s) => s.id === "0DTE_100" || s.id === "1_2DTE_100" || s.id === "1_2DTE_200" || s.id === "1_2DTE_250");
    for (const spec of specsForT) {
      for (const sp of ["IS", "OOS"] as const) {
        const subE = driftEntriesByTicker[t].filter((e) => e.split === sp);
        const trades: SimTradeResult[] = [];
        for (const e of subE) {
          const opt = selectSingleLegOption(e, spec);
          if (!opt) continue;
          trades.push(runSwingOptionSim(e, opt, datasets[t].sessionsByDate.get(e.date)!, 4.0, 1.5));
        }
        const st = summarizeTrades(trades, subE.length, driftSpotMap[`${t}:${sp}`].expR);
        const feasStr = `${String(st.n).padStart(3)} (${st.feasibilityPct.toFixed(0).padStart(3)}%)`;
        const capEffStr = st.captureEff !== null ? `${(st.captureEff * 100).toFixed(0).padStart(5)}%` : "   N/A";
        console.log(
          `${t.padEnd(6)} | ${spec.label.padEnd(14)} | ${sp.padEnd(5)} | ${feasStr.padEnd(12)} | ${st.avgDelta.toFixed(2).padStart(5)} | $${st.avgAsk.toFixed(2).padStart(5)} | ${st.wrPct.toFixed(1).padStart(5)}% | ${fmtNum(st.expR, 3, true).padStart(6)} | ${st.pf.toFixed(2).padStart(4)} | ${fmtNum(st.netDollars, 0, true).padStart(7)} | ${fmtNum(st.maxDdDollars, 0).padStart(6)} | ${capEffStr} | ${st.bootPVal.toFixed(4)}`
        );
      }
    }
    console.log("-------+----------------+-------+--------------+-------+--------+-------+--------+------+---------+--------+--------+-------");
  }
}

// ---------------------------------------------------------------------------
// PHASE 1B: 500-TRADING-DAY (~2-YEAR) CROSS-REGIME VALIDATION (7 ETFs)
// Strictly Causal IS = First 300 Eval Days | OOS = Last 200 Eval Days
// 9-Parameter Continuous Scorer (Zero Per-Ticker Magic Numbers)
// ---------------------------------------------------------------------------

const P1B_TICKERS = ["SPY", "QQQ", "IWM", "XLF", "TLT", "SLV", "XLE"] as const;
type P1bTicker = (typeof P1B_TICKERS)[number];
const DAILY_EXP_TICKERS = new Set<string>(["SPY", "QQQ", "IWM"]);

interface P1bBarRow {
  ticker: P1bTicker;
  date: string;
  split: "IS" | "OOS";
  sessionIdx: number;
  barIdx: number;
  ts: number;
  etMins: number;
  open: number;
  high: number;
  low: number;
  close: number;
  atr5m: number;
  atr20d: number;
  atmIv: number;
  vixPrior: number;
  // 4 orthogonal structural factors + vol expansion gate
  fGap: number;       // ret_overnight_gap_atr
  fPrevPos: number;   // pos_in_prev_day
  fSmaSlope: number;  // sma34_slope_atr
  fVwap: number;      // close_vs_vwap_atr
  volExp: number;     // atr5m / (atr20d / sqrt(78))
  fwd60m: number | null;
}

interface P1bStats {
  n: number;
  totalEntries: number;
  feasPct: number;
  avgDelta: number;
  avgAsk: number;
  wrPct: number;
  avgWinPct: number;
  avgLossPct: number;
  expR: number;
  pf: number;
  netDollars: number;
  maxDdDollars: number;
  bootPVal: number;
}

interface P1bTrade {
  ticker: P1bTicker;
  date: string;
  split: "IS" | "OOS";
  vixPrior: number;
  direction: "CALL" | "PUT";
  entryAsk: number;
  exitBid: number;
  absDelta: number;
  dte: number;
  heldMins: number;
  exitReason: string;
  pnlDollars: number;
  pnlPct: number;
  rMultiple: number;
}

function getAvailableExpirations(
  ticker: P1bTicker,
  sessionDate: string,
  dteMin: number,
  dteMax: number
): Array<{ expIso: string; dteSessions: number }> {
  const out: Array<{ expIso: string; dteSessions: number }> = [];
  const isDaily = DAILY_EXP_TICKERS.has(ticker);
  const [y, m, d] = sessionDate.split("-").map(Number);
  const cur = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));

  // Scan up to 14 calendar days forward to find valid NYSE trading expirations
  let tradingDaysAhead = 0;
  for (let cal = 0; cal <= 14; cal++) {
    const iso = cur.toISOString().slice(0, 10);
    const bounds = getSessionBoundsEt(iso);
    if (cal > 0 && bounds.isTradingDay) tradingDaysAhead++;
    const dow = cur.getUTCDay(); // 5 = Friday
    // For weekly ETFs, Friday expirations (or Thursday if Friday is a holiday)
    let isWeeklyExp = false;
    if (!isDaily && bounds.isTradingDay) {
      if (dow === 5) {
        isWeeklyExp = true;
      } else if (dow === 4) {
        const nextDay = new Date(cur.getTime() + 86_400_000).toISOString().slice(0, 10);
        if (!getSessionBoundsEt(nextDay).isTradingDay) isWeeklyExp = true;
      }
    }
    const validExp = isDaily ? bounds.isTradingDay : isWeeklyExp;
    if (validExp && tradingDaysAhead >= dteMin && tradingDaysAhead <= dteMax) {
      out.push({ expIso: iso, dteSessions: tradingDaysAhead });
    }
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

function loadP1bTickerDataset(ticker: P1bTicker): {
  rows: P1bBarRow[];
  sessionsByDate: Map<string, RawBar5m[]>;
  evalDates: string[];
  meanIv: number;
  meanSpot: number;
} {
  const filePath = path.join(process.cwd(), ".cache", `backtest-5m-${ticker}-500d.json`);
  if (!fs.existsSync(filePath)) throw new Error(`Missing 500d cache: ${filePath}`);
  const ds = JSON.parse(fs.readFileSync(filePath, "utf8")) as CachedDataset;

  const barsByDate = new Map<string, RawBar5m[]>();
  for (const b of ds.bars) {
    let arr = barsByDate.get(b.date);
    if (!arr) { arr = []; barsByDate.set(b.date, arr); }
    arr.push(b);
  }
  const allDates = Array.from(barsByDate.keys()).sort();
  const evalDates = allDates.slice(-500);

  // Daily OHLC & strictly causal 20-day ATR + 20-day realized vol
  const dailyArr: Array<{ date: string; open: number; high: number; low: number; close: number; tr: number; logRet: number }> = [];
  for (let i = 0; i < allDates.length; i++) {
    const sb = barsByDate.get(allDates[i])!;
    let h = -Infinity, l = Infinity;
    for (const b of sb) { if (b.high > h) h = b.high; if (b.low < l) l = b.low; }
    const c = sb[sb.length - 1].close;
    const prevC = i > 0 ? dailyArr[i - 1].close : sb[0].open;
    const tr = Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
    const logRet = prevC > 0 ? Math.log(c / prevC) : 0;
    dailyArr.push({ date: allDates[i], open: sb[0].open, high: h, low: l, close: c, tr, logRet });
  }

  const dailyMeta = new Map<string, { atr20d: number; rv20d: number; prevHigh: number; prevLow: number; prevClose: number }>();
  for (let i = 1; i < dailyArr.length; i++) {
    const win20 = dailyArr.slice(Math.max(0, i - 20), i);
    const atr20d = Math.max(0.05, win20.reduce((s, x) => s + x.tr, 0) / win20.length);
    const rv20d = Math.sqrt((win20.reduce((s, x) => s + x.logRet * x.logRet, 0) / win20.length) * 252);
    const prev = dailyArr[i - 1];
    dailyMeta.set(dailyArr[i].date, {
      atr20d,
      rv20d: Math.max(0.08, Math.min(0.85, rv20d)),
      prevHigh: prev.high,
      prevLow: prev.low,
      prevClose: prev.close,
    });
  }

  // Causal SMA34 and Wilder ATR14 across full 5m history (zero session cold-start distortion!)
  const sma34Arr = new Array<number>(ds.bars.length);
  const atr5mArr = new Array<number>(ds.bars.length);
  let sum34 = 0;
  let wilderAtr = 0;
  const alpha14 = 1 / 14;
  const tsToIdx = new Map<number, number>();

  for (let i = 0; i < ds.bars.length; i++) {
    const b = ds.bars[i];
    tsToIdx.set(b.ts, i);
    sum34 += b.close;
    if (i >= 34) sum34 -= ds.bars[i - 34].close;
    sma34Arr[i] = sum34 / Math.min(34, i + 1);

    const barRng = Math.max(0, b.high - b.low);
    const prevC = i > 0 ? ds.bars[i - 1].close : b.open;
    const isSameDay = i > 0 && ds.bars[i - 1].date === b.date;
    // Use intra-session true range (avoid overnight gap spike polluting 5m ATR!)
    const tr = isSameDay
      ? Math.max(barRng, Math.abs(b.high - prevC), Math.abs(b.low - prevC))
      : Math.max(barRng, b.close * 0.001);
    wilderAtr = i === 0 ? tr : alpha14 * tr + (1 - alpha14) * wilderAtr;
    atr5mArr[i] = Math.max(b.close * 0.0004, wilderAtr);
  }

  const rows: P1bBarRow[] = [];
  let sumIv = 0;
  let sumSpot = 0;

  for (let ei = 0; ei < evalDates.length; ei++) {
    const date = evalDates[ei];
    const split: "IS" | "OOS" = ei < 300 ? "IS" : "OOS";
    const sb = barsByDate.get(date)!;
    const dm = dailyMeta.get(date)!;
    const bounds = getSessionBoundsEt(date);
    const vixPrior = resolveCausalPriorVix(ds.vixDaily, date);
    // Universal ticker-agnostic causal ATM IV: own 20d RV * 1.10 VRP (blended with intraday RV)
    const causalRefIv = Math.max(0.085, Math.min(0.85, dm.rv20d * 1.10));

    const unified = sb.map((b) => ({
      timestampMs: b.ts * 1000,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume,
    }));

    let cumPV = 0;
    let cumV = 0;
    const prevRange = Math.max(0.05, dm.prevHigh - dm.prevLow);
    const prevMid = 0.5 * (dm.prevHigh + dm.prevLow);
    const fGap = (sb[0].open - dm.prevClose) / dm.atr20d;

    for (let i = 0; i < sb.length; i++) {
      const b = sb[i];
      const tp = (b.high + b.low + b.close) / 3;
      cumPV += tp * b.volume;
      cumV += b.volume;
      const vwap = cumPV / Math.max(1, cumV);

      if (b.totalMinutes < bounds.entryStartMins || b.totalMinutes > bounds.entryCutoffMins) continue;

      const gIdx = tsToIdx.get(b.ts)!;
      const atr5m = atr5mArr[gIdx];
      const sma34 = sma34Arr[gIdx];
      const sma34Prev6 = sma34Arr[Math.max(0, gIdx - 6)];
      const atmIv = estimateDynamicAtmIv(unified, i, 0.085, causalRefIv);

      sumIv += atmIv;
      sumSpot += b.close;

      const fwd60m = i + 12 < sb.length ? (sb[i + 12].close - b.close) / atr5m : null;

      rows.push({
        ticker,
        date,
        split,
        sessionIdx: ei,
        barIdx: i,
        ts: b.ts,
        etMins: b.totalMinutes,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        atr5m,
        atr20d: dm.atr20d,
        atmIv,
        vixPrior,
        fGap,
        fPrevPos: (b.close - prevMid) / prevRange,
        fSmaSlope: (sma34 - sma34Prev6) / atr5m,
        fVwap: (b.close - vwap) / atr5m,
        volExp: atr5m / (dm.atr20d / Math.sqrt(78)),
        fwd60m,
      });
    }
  }

  return {
    rows,
    sessionsByDate: barsByDate,
    evalDates,
    meanIv: sumIv / Math.max(1, rows.length),
    meanSpot: sumSpot / Math.max(1, rows.length),
  };
}

interface P1bNormStats {
  gap: { mean: number; std: number };
  prevPos: { mean: number; std: number };
  smaSlope: { mean: number; std: number };
  vwap: { mean: number; std: number };
}

function scoreP1bRow(r: P1bBarRow, norm: P1bNormStats): number {
  const clampZ = (x: number, m: number, s: number) => Math.max(-3.0, Math.min(3.0, (x - m) / s));
  const z1 = clampZ(r.fGap, norm.gap.mean, norm.gap.std);
  const z2 = clampZ(r.fPrevPos, norm.prevPos.mean, norm.prevPos.std);
  const z3 = clampZ(r.fSmaSlope, norm.smaSlope.mean, norm.smaSlope.std);
  // Gate f4 (close_vs_vwap_atr) strictly to 09:35-10:30 ET OR expanding intraday vol (volExp >= 1.15)
  const f4Active = r.etMins <= 630 || r.volExp >= 1.15;
  const z4 = f4Active ? clampZ(r.fVwap, norm.vwap.mean, norm.vwap.std) : 0;
  return (z1 + z2 + z3 + z4) / Math.sqrt(f4Active ? 4 : 3);
}

interface P1bModeSpec {
  id: "M1_OPEN_BURST" | "M2_HIGH_DELTA" | "M3_GROWTH_250";
  label: string;
  windowStartMins: number;
  windowEndMins: number;
  dteMin: number;
  dteMax: number;
  outlayCap: number;
  minDelta: number;
  maxDelta: number;
  tickers: ReadonlyArray<P1bTicker>;
}

function selectP1bOption(
  entry: P1bBarRow,
  direction: "CALL" | "PUT",
  mode: P1bModeSpec
): SelectedSimOption | null {
  const isCall = direction === "CALL";
  const strikeStep = entry.close < 150 ? 0.5 : 1.0;
  const maxAsk = Number((mode.outlayCap / 100).toFixed(2));
  // For weekly ETFs in Mode 2 (2-5 DTE), allow up to 6 trading sessions on Thu so Thu rolls cleanly to next Fri
  const effDteMax = !DAILY_EXP_TICKERS.has(entry.ticker) && mode.id === "M2_HIGH_DELTA" ? 6 : mode.dteMax;
  const exps = getAvailableExpirations(entry.ticker, entry.date, mode.dteMin, effDteMax);
  if (exps.length === 0) return null;

  const baseStrike = isCall
    ? Math.ceil(entry.close / strikeStep) * strikeStep
    : Math.floor(entry.close / strikeStep) * strikeStep;
  const targetDelta = 0.5 * (mode.minDelta + mode.maxDelta);

  let best: SelectedSimOption | null = null;
  let bestRank = -Infinity;

  for (const { expIso, dteSessions } of exps) {
    const remYears = computeRemainingYearsForExpirationIso(entry.ts * 1000, expIso);
    for (let step = -3; step <= 25; step++) {
      const strike = Number((isCall ? baseStrike + step * strikeStep : baseStrike - step * strikeStep).toFixed(2));
      if (strike <= 0) continue;
      const q = priceOptionWithSkew({
        spot: entry.close,
        strike,
        direction: isCall ? "LONG" : "SHORT",
        remainingYears: remYears,
        atmIv: entry.atmIv,
      });
      if (q.ask < 0.15 || q.ask > maxAsk || q.bid <= 0 || q.bid > q.ask) continue;
      const spreadPct = (q.ask - q.bid) / q.ask;
      if (spreadPct > 0.25) continue;
      const absDelta = Math.abs(q.delta);
      if (absDelta < mode.minDelta || absDelta > mode.maxDelta) continue;

      const taylor = computeTaylorNetPayoff({
        absDelta,
        gamma: q.gamma,
        dailyTheta: q.thetaPerDay,
        bid: q.bid,
        ask: q.ask,
        expectedUnderlyingMove: 2.0 * entry.atr5m,
        holdMinutes: 45,
        minDelta: mode.minDelta,
      });

      // Rank by highest delta fit + Taylor NetEV - spread drag (favoring cleaner near-ATM gamma/theta)
      const deltaFit = 1 - Math.abs(absDelta - targetDelta) / Math.max(0.05, mode.maxDelta - mode.minDelta);
      const rank = deltaFit * 0.6 + Math.max(-1, Math.min(2, taylor.netEvPerDollarAsk)) * 0.4 - spreadPct * 2.0;
      if (Number.isFinite(rank) && rank > bestRank) {
        bestRank = rank;
        best = {
          strike,
          expIso,
          dte: dteSessions,
          ask: q.ask,
          bid: q.bid,
          mid: q.mid,
          absDelta,
          gamma: q.gamma,
          thetaPerDay: q.thetaPerDay,
          spreadPct,
        };
      }
    }
  }
  return best;
}

/**
 * Uncapped Convexity Exit Engine (4 universal parameters, identical across all 7 tickers & 3 modes):
 * 1. Underlying -1.25x ATR5m invalidation on 5m bar CLOSE
 * 2. -50% intrabar catastrophe option floor
 * 3. 60m alpha half-life time stop if option PnL < +25%
 * 4. Uncapped trail once prior-bar peak >= +60%: trail 30% below peak (min +25% lock), hold to trail or 15:55 ET MOC
 */
function simulateP1bUncappedOptionTrade(
  entry: P1bBarRow,
  direction: "CALL" | "PUT",
  opt: SelectedSimOption,
  sessionBars: RawBar5m[]
): P1bTrade {
  const isCall = direction === "CALL";
  const dir = isCall ? 1 : -1;
  const bounds = getSessionBoundsEt(entry.date);
  const entryAsk = opt.ask;
  const outlay = entryAsk * 100;
  const slCloseSpot = entry.close - dir * 1.25 * entry.atr5m;

  const priceAt = (spot: number, tsSec: number) => {
    const remYears = computeRemainingYearsForExpirationIso(tsSec * 1000, opt.expIso);
    const callRallyPct = isCall ? Math.max(0, (spot - entry.close) / entry.close) : 0;
    const effIv = Math.max(0.065, entry.atmIv * Math.max(0.88, 1 - callRallyPct * 18));
    return priceOptionWithSkew({
      spot,
      strike: opt.strike,
      direction: isCall ? "LONG" : "SHORT",
      remainingYears: remYears,
      atmIv: effIv,
    });
  };

  let prevPeakPct = 0;
  let exitBid = opt.bid;
  let exitReason = "MOC_1555";
  let exitTs = entry.ts;

  for (let k = entry.barIdx + 1; k < sessionBars.length; k++) {
    const nb = sessionBars[k];
    const heldMins = Math.round((nb.ts - entry.ts) / 60);
    const advSpot = isCall ? nb.low : nb.high;
    const favSpot = isCall ? nb.high : nb.low;

    const qOpen = priceAt(nb.open, nb.ts);
    const qAdv = priceAt(advSpot, nb.ts);
    const qFav = priceAt(favSpot, nb.ts);
    const qClose = priceAt(nb.close, nb.ts);

    const openPct = ((qOpen.bid - entryAsk) / entryAsk) * 100;
    const advPct = ((qAdv.bid - entryAsk) / entryAsk) * 100;
    const favPct = ((qFav.bid - entryAsk) / entryAsk) * 100;
    const closePct = ((qClose.bid - entryAsk) / entryAsk) * 100;

    // 1. Pessimistic intrabar catastrophe floor (-50%) FIRST
    if (advPct <= -50) {
      const fillPct = Math.min(-50, openPct);
      exitBid = Math.max(0.01, Number((entryAsk * (1 + fillPct / 100)).toFixed(2)));
      exitReason = "CAT_STOP_50";
      exitTs = nb.ts;
      break;
    }

    // 2. Standing uncapped convexity trail (armed strictly from bars < t once prevPeak >= +60%)
    if (prevPeakPct >= 60) {
      const floorPct = Math.max(25, prevPeakPct - 30);
      if (advPct <= floorPct) {
        const fillPct = Math.min(floorPct, openPct);
        exitBid = Math.max(0.01, Number((entryAsk * (1 + fillPct / 100)).toFixed(2)));
        exitReason = "CONVEX_TRAIL";
        exitTs = nb.ts;
        break;
      }
    }

    // Update running peak strictly AFTER surviving standing adverse checks
    prevPeakPct = Math.max(prevPeakPct, favPct);

    // 3. Underlying -1.25x ATR5m invalidation strictly on 5m bar CLOSE
    const hitCloseInvalidation = isCall ? nb.close <= slCloseSpot : nb.close >= slCloseSpot;
    if (hitCloseInvalidation) {
      exitBid = qClose.bid;
      exitReason = "CLOSE_INV_125ATR";
      exitTs = nb.ts;
      break;
    }

    // 4. 60-minute alpha half-life time stop if option PnL < +25%
    if (heldMins >= 60 && closePct < 25) {
      exitBid = qClose.bid;
      exitReason = "TIME_60M_STALE";
      exitTs = nb.ts;
      break;
    }

    // 5. Mandatory 15:55 ET MOC flat
    if (nb.totalMinutes >= bounds.eodFlatMins || k === sessionBars.length - 1) {
      exitBid = qClose.bid;
      exitReason = "MOC_1555";
      exitTs = nb.ts;
      break;
    }
  }

  const pnlDollars = Number(((exitBid - entryAsk) * 100).toFixed(2));
  const pnlPct = ((exitBid - entryAsk) / entryAsk) * 100;
  // Standardize 1R = 50% catastrophic risk budget of entry outlay
  const riskDollars = Math.max(10, outlay * 0.50);

  return {
    ticker: entry.ticker,
    date: entry.date,
    split: entry.split,
    vixPrior: entry.vixPrior,
    direction,
    entryAsk,
    exitBid,
    absDelta: opt.absDelta,
    dte: opt.dte,
    heldMins: Math.max(5, Math.round((exitTs - entry.ts) / 60)),
    exitReason,
    pnlDollars,
    pnlPct,
    rMultiple: pnlDollars / riskDollars,
  };
}

function simulateP1bSpotTrade(
  entry: P1bBarRow,
  direction: "CALL" | "PUT",
  sessionBars: RawBar5m[]
): P1bTrade {
  const isCall = direction === "CALL";
  const dir = isCall ? 1 : -1;
  const bounds = getSessionBoundsEt(entry.date);
  const slCloseSpot = entry.close - dir * 1.25 * entry.atr5m;
  let exitPrice = entry.close;
  let exitReason = "MOC_1555";
  let exitTs = entry.ts;
  let prevPeakAtr = 0;

  for (let k = entry.barIdx + 1; k < sessionBars.length; k++) {
    const nb = sessionBars[k];
    const heldMins = Math.round((nb.ts - entry.ts) / 60);
    const favAtr = (((isCall ? nb.high : nb.low) - entry.close) * dir) / entry.atr5m;
    const closeAtr = ((nb.close - entry.close) * dir) / entry.atr5m;
    const advAtr = (((isCall ? nb.low : nb.high) - entry.close) * dir) / entry.atr5m;

    // Mirror convexity trail on spot: arm once peak >= +3.0 ATR, trail 1.5 ATR
    if (prevPeakAtr >= 3.0) {
      const floorAtr = Math.max(1.25, prevPeakAtr - 1.5);
      if (advAtr <= floorAtr) {
        exitPrice = entry.close + dir * floorAtr * entry.atr5m;
        exitReason = "SPOT_TRAIL";
        exitTs = nb.ts;
        break;
      }
    }
    prevPeakAtr = Math.max(prevPeakAtr, favAtr);

    if (isCall ? nb.close <= slCloseSpot : nb.close >= slCloseSpot) {
      exitPrice = nb.close;
      exitReason = "CLOSE_INV_125ATR";
      exitTs = nb.ts;
      break;
    }
    if (heldMins >= 60 && closeAtr < 1.25) {
      exitPrice = nb.close;
      exitReason = "TIME_60M_STALE";
      exitTs = nb.ts;
      break;
    }
    if (nb.totalMinutes >= bounds.eodFlatMins || k === sessionBars.length - 1) {
      exitPrice = nb.close;
      exitReason = "MOC_1555";
      exitTs = nb.ts;
      break;
    }
  }

  const rMult = (((exitPrice - entry.close) * dir) / entry.atr5m) / 1.25;
  const pnlDollars = Number((rMult * 50).toFixed(2)); // 1R = $50 matching 50% of $100 option
  return {
    ticker: entry.ticker,
    date: entry.date,
    split: entry.split,
    vixPrior: entry.vixPrior,
    direction,
    entryAsk: 1.0,
    exitBid: 1.0 + rMult * 0.5,
    absDelta: 1.0,
    dte: 0,
    heldMins: Math.max(5, Math.round((exitTs - entry.ts) / 60)),
    exitReason,
    pnlDollars,
    pnlPct: rMult * 50,
    rMultiple: rMult,
  };
}

function summarizeP1b(trades: P1bTrade[], totalEntries: number): P1bStats {
  const n = trades.length;
  const feasPct = totalEntries > 0 ? (n / totalEntries) * 100 : 0;
  if (n === 0) {
    return {
      n: 0, totalEntries, feasPct, avgDelta: 0, avgAsk: 0, wrPct: 0,
      avgWinPct: 0, avgLossPct: 0, expR: 0, pf: 0, netDollars: 0, maxDdDollars: 0, bootPVal: 1.0,
    };
  }
  let wins = 0, losses = 0, sumWinPct = 0, sumLossPct = 0;
  let grossWin = 0, grossLoss = 0, sumR = 0, net = 0, eq = 0, peakEq = 0, maxDd = 0;
  let sumDelta = 0, sumAsk = 0;
  const byDate = new Map<string, number[]>();

  for (const t of trades) {
    sumR += t.rMultiple;
    net += t.pnlDollars;
    eq += t.pnlDollars;
    if (eq > peakEq) peakEq = eq;
    if (peakEq - eq > maxDd) maxDd = peakEq - eq;
    sumDelta += t.absDelta;
    sumAsk += t.entryAsk;
    if (t.pnlDollars > 0) {
      wins++;
      grossWin += t.pnlDollars;
      sumWinPct += t.pnlPct;
    } else if (t.pnlDollars < 0) {
      losses++;
      grossLoss += Math.abs(t.pnlDollars);
      sumLossPct += t.pnlPct;
    }
    let arr = byDate.get(t.date);
    if (!arr) { arr = []; byDate.set(t.date, arr); }
    arr.push(t.rMultiple);
  }

  // Session-block bootstrap (2,000 draws) for one-sided H0: E[R] <= 0
  const blocks = Array.from(byDate.values());
  const rng = createRng(9001 + n * 31);
  const B = 2000;
  let nonPos = 0;
  for (let b = 0; b < B; b++) {
    let s = 0, c = 0;
    for (let j = 0; j < blocks.length; j++) {
      const blk = blocks[Math.floor(rng() * blocks.length)];
      for (const r of blk) { s += r; c++; }
    }
    if (c === 0 || s / c <= 0) nonPos++;
  }

  return {
    n,
    totalEntries,
    feasPct,
    avgDelta: sumDelta / n,
    avgAsk: sumAsk / n,
    wrPct: (wins / n) * 100,
    avgWinPct: wins > 0 ? sumWinPct / wins : 0,
    avgLossPct: losses > 0 ? sumLossPct / losses : 0,
    expR: sumR / n,
    pf: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0,
    netDollars: net,
    maxDdDollars: maxDd,
    bootPVal: nonPos / B,
  };
}

function runPhase1b500DayValidation() {
  console.log("========================================================================================================");
  console.log("PHASE 1B: 500-TRADING-DAY (~2-YEAR) CROSS-REGIME VALIDATION OF THE 9-PARAMETER CONTINUOUS ARCHITECTURE");
  console.log("Strictly Causal Split: IS = First 300 Eval Days | OOS = Last 200 Eval Days | Zero Per-Ticker Tuning");
  console.log("========================================================================================================");

  const dsByTicker = {} as Record<P1bTicker, ReturnType<typeof loadP1bTickerDataset>>;
  for (const t of P1B_TICKERS) {
    dsByTicker[t] = loadP1bTickerDataset(t);
    const ed = dsByTicker[t].evalDates;
    console.log(
      `Loaded ${t.padEnd(3)}: 500 eval sessions | IS=${ed[0]}..${ed[299]} | OOS=${ed[300]}..${ed[499]} | AvgSpot=$${dsByTicker[t].meanSpot.toFixed(2)} | AvgCausalIV=${(dsByTicker[t].meanIv * 100).toFixed(1)}%`
    );
  }

  // 1. 500-Day Cross-Asset 60m IC Verification of the 4 Factors (IS 300d vs OOS 200d)
  console.log("\n========================================================================================================");
  console.log("1. 500-DAY FACTOR IC VERIFICATION (60m Forward ATR Return, Newey-West HAC t-stat)");
  console.log("========================================================================================================");
  console.log("Ticker | Gap (IS / OOS)         | PrevDayPos (IS / OOS)  | SMA34Slope (IS / OOS)  | VWAP Gated (IS / OOS)");
  console.log("-------+------------------------+------------------------+------------------------+-----------------------");
  for (const t of P1B_TICKERS) {
    const getIc = (sp: "IS" | "OOS", fn: (r: P1bBarRow) => number, filterFn?: (r: P1bBarRow) => boolean) => {
      const sub = dsByTicker[t].rows.filter((r) => r.split === sp && r.fwd60m !== null && (!filterFn || filterFn(r)));
      return computeIcMetrics(sub.map(fn), sub.map((r) => r.fwd60m!), 24);
    };
    const pair = (fn: (r: P1bBarRow) => number, filterFn?: (r: P1bBarRow) => boolean) => {
      const a = getIc("IS", fn, filterFn);
      const b = getIc("OOS", fn, filterFn);
      return `${fmtNum(a.ic, 3, true)}(${fmtNum(a.tStat, 1, true)}) / ${fmtNum(b.ic, 3, true)}(${fmtNum(b.tStat, 1, true)})`.padEnd(22);
    };
    console.log(
      `${t.padEnd(6)} | ${pair((r) => r.fGap)} | ${pair((r) => r.fPrevPos)} | ${pair((r) => r.fSmaSlope)} | ${pair((r) => r.fVwap, (r) => r.etMins <= 630 || r.volExp >= 1.15)}`
    );
  }

  // 2. Compute Pooled IS Standardization Stats STRICTLY from the 300-day IS Split (Zero OOS Peeking!)
  const pooledISRows: P1bBarRow[] = [];
  for (const t of P1B_TICKERS) {
    for (const r of dsByTicker[t].rows) {
      if (r.split === "IS") pooledISRows.push(r);
    }
  }
  const calcNorm = (vals: number[]) => {
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const std = Math.sqrt(Math.max(1e-12, vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length));
    return { mean, std };
  };
  const normStats: P1bNormStats = {
    gap: calcNorm(pooledISRows.map((r) => r.fGap)),
    prevPos: calcNorm(pooledISRows.map((r) => r.fPrevPos)),
    smaSlope: calcNorm(pooledISRows.map((r) => r.fSmaSlope)),
    vwap: calcNorm(pooledISRows.filter((r) => r.etMins <= 630 || r.volExp >= 1.15).map((r) => r.fVwap)),
  };

  // 3. Freeze Universal Score Threshold STRICTLY on 300-day IS Pooled Spot Benchmark
  console.log("\n========================================================================================================");
  console.log("2. STRICT IS-ONLY (300d) UNIVERSAL THRESHOLD CALIBRATION (POOLED ALL 7 TICKERS, 09:35-12:00 SPOT)");
  console.log("========================================================================================================");

  const generateWindowEntries = (
    ticker: P1bTicker,
    splitFilter: "IS" | "OOS" | "ALL",
    startMins: number,
    endMins: number,
    zThresh: number
  ): Array<{ row: P1bBarRow; dir: "CALL" | "PUT"; score: number }> => {
    const out: Array<{ row: P1bBarRow; dir: "CALL" | "PUT"; score: number }> = [];
    const seenDate = new Set<string>();
    for (const r of dsByTicker[ticker].rows) {
      if (splitFilter !== "ALL" && r.split !== splitFilter) continue;
      if (seenDate.has(r.date)) continue;
      if (r.etMins < startMins || r.etMins > endMins) continue;
      const sc = scoreP1bRow(r, normStats);
      if (Math.abs(sc) >= zThresh) {
        seenDate.add(r.date);
        out.push({ row: r, dir: sc > 0 ? "CALL" : "PUT", score: sc });
      }
    }
    return out;
  };

  let frozenZ = 1.25;
  let bestObj = -Infinity;
  for (const zCand of [0.75, 1.0, 1.25, 1.5, 1.75, 2.0]) {
    const spotTrades: P1bTrade[] = [];
    for (const t of P1B_TICKERS) {
      const ents = generateWindowEntries(t, "IS", 575, 720, zCand);
      for (const e of ents) {
        spotTrades.push(simulateP1bSpotTrade(e.row, e.dir, dsByTicker[t].sessionsByDate.get(e.row.date)!));
      }
    }
    const st = summarizeP1b(spotTrades, spotTrades.length);
    const obj = st.n >= 350 ? st.expR * Math.sqrt(st.n) : -999;
    console.log(
      `  |S| >= ${zCand.toFixed(2)} | IS Pooled N=${String(st.n).padStart(4)} | WR=${st.wrPct.toFixed(1)}% | E[R]=${fmtNum(st.expR, 3, true)} | PF=${st.pf.toFixed(2)} | Net=$${fmtNum(st.netDollars, 0, true)} | Boot p=${st.bootPVal.toFixed(4)}`
    );
    if (obj > bestObj) {
      bestObj = obj;
      frozenZ = zCand;
    }
  }
  console.log(`=> FROZEN UNIVERSAL SCORE THRESHOLD (LOCKED ON 300d IS): |S| >= ${frozenZ.toFixed(2)}`);

  // 4. Evaluate Underlying Spot Benchmark + All 3 Long-Only Single-Leg Modes (IS 300d vs OOS 200d)
  const modes: P1bModeSpec[] = [
    {
      id: "M1_OPEN_BURST",
      label: "M1: OpenBurst 0-1DTE",
      windowStartMins: 575,
      windowEndMins: 630,
      dteMin: 0,
      dteMax: 1,
      outlayCap: 100,
      minDelta: 0.20,
      maxDelta: 0.65,
      tickers: P1B_TICKERS,
    },
    {
      id: "M2_HIGH_DELTA",
      label: "M2: HiDelta 2-5DTE",
      windowStartMins: 575,
      windowEndMins: 720,
      dteMin: 2,
      dteMax: 5,
      outlayCap: 100,
      minDelta: 0.40,
      maxDelta: 0.55,
      tickers: P1B_TICKERS,
    },
    {
      id: "M3_GROWTH_250",
      label: "M3: Growth 1-2DTE",
      windowStartMins: 575,
      windowEndMins: 720,
      dteMin: 1,
      dteMax: 2,
      outlayCap: 250,
      minDelta: 0.35,
      maxDelta: 0.45,
      tickers: ["SPY", "QQQ"],
    },
  ];

  // Store OOS trades by Mode for Regime Robustness Table
  const oosTradesByMode: Record<string, P1bTrade[]> = {
    M1_OPEN_BURST: [],
    M2_HIGH_DELTA: [],
    M2_SUB150: [],
    M3_GROWTH_250: [],
    SPOT_M2: [],
  };

  console.log("\n=========================================================================================================================================");
  console.log("3. 500-DAY SIDE-BY-SIDE SCORECARD: IS (300d) vs. OOS (200d) — ALL 7 TICKERS x 3 MODES (+ SPOT BENCHMARK)");
  console.log("=========================================================================================================================================");
  console.log(
    "Ticker | Mode                 | Cap  | Feas%(I/O) | AvgΔ | IS: N, WR%, AvgW/L%, E[R], PF, Net$         | OOS: N, WR%, AvgW/L%, E[R], PF, Net$, MaxDD, Boot p"
  );
  console.log(
    "-------+----------------------+------+------------+------+----------------------------------------------+-------------------------------------------------------"
  );

  const fmtIS = (s: P1bStats) =>
    `${String(s.n).padStart(3)}, ${s.wrPct.toFixed(1).padStart(4)}%, +${s.avgWinPct.toFixed(0).padStart(2)}/${s.avgLossPct.toFixed(0).padStart(3)}%, ${fmtNum(s.expR, 3, true)}, ${s.pf.toFixed(2)}, ${fmtNum(s.netDollars, 0, true).padStart(6)}`;
  const fmtOOS = (s: P1bStats) =>
    `${String(s.n).padStart(3)}, ${s.wrPct.toFixed(1).padStart(4)}%, +${s.avgWinPct.toFixed(0).padStart(2)}/${s.avgLossPct.toFixed(0).padStart(3)}%, ${fmtNum(s.expR, 3, true)}, ${s.pf.toFixed(2)}, ${fmtNum(s.netDollars, 0, true).padStart(6)}, ${fmtNum(s.maxDdDollars, 0).padStart(4)}, p=${s.bootPVal.toFixed(3)}`;

  // Spot benchmark first (09:35-12:00 window matching Mode 2 & 3)
  const spotAllIS: P1bTrade[] = [];
  const spotAllOOS: P1bTrade[] = [];
  let spotTotIS = 0, spotTotOOS = 0;
  for (const t of P1B_TICKERS) {
    const entsIS = generateWindowEntries(t, "IS", 575, 720, frozenZ);
    const entsOOS = generateWindowEntries(t, "OOS", 575, 720, frozenZ);
    spotTotIS += entsIS.length;
    spotTotOOS += entsOOS.length;
    const trIS = entsIS.map((e) => simulateP1bSpotTrade(e.row, e.dir, dsByTicker[t].sessionsByDate.get(e.row.date)!));
    const trOOS = entsOOS.map((e) => simulateP1bSpotTrade(e.row, e.dir, dsByTicker[t].sessionsByDate.get(e.row.date)!));
    spotAllIS.push(...trIS);
    spotAllOOS.push(...trOOS);
    oosTradesByMode.SPOT_M2.push(...trOOS);
    const sIS = summarizeP1b(trIS, entsIS.length);
    const sOOS = summarizeP1b(trOOS, entsOOS.length);
    console.log(
      `${t.padEnd(6)} | ${"SPOT (09:35-12:00)".padEnd(20)} | Spot | 100%/100%  | 1.00 | ${fmtIS(sIS).padEnd(44)} | ${fmtOOS(sOOS)}`
    );
  }
  console.log(
    `${"ALL-7".padEnd(6)} | ${"SPOT POOLED".padEnd(20)} | Spot | 100%/100%  | 1.00 | ${fmtIS(summarizeP1b(spotAllIS, spotTotIS)).padEnd(44)} | ${fmtOOS(summarizeP1b(spotAllOOS, spotTotOOS))}`
  );
  console.log(
    "-------+----------------------+------+------------+------+----------------------------------------------+-------------------------------------------------------"
  );

  // Now run each of the 3 Option Modes
  for (const mode of modes) {
    const modeISAll: P1bTrade[] = [];
    const modeOOSAll: P1bTrade[] = [];
    const sub150IS: P1bTrade[] = [];
    const sub150OOS: P1bTrade[] = [];
    let totIS = 0, totOOS = 0, subTotIS = 0, subTotOOS = 0;

    for (const t of mode.tickers) {
      const entsIS = generateWindowEntries(t, "IS", mode.windowStartMins, mode.windowEndMins, frozenZ);
      const entsOOS = generateWindowEntries(t, "OOS", mode.windowStartMins, mode.windowEndMins, frozenZ);
      totIS += entsIS.length;
      totOOS += entsOOS.length;
      const isSub150 = !DAILY_EXP_TICKERS.has(t);
      if (isSub150) { subTotIS += entsIS.length; subTotOOS += entsOOS.length; }

      const trIS: P1bTrade[] = [];
      for (const e of entsIS) {
        const opt = selectP1bOption(e.row, e.dir, mode);
        if (!opt) continue;
        trIS.push(simulateP1bUncappedOptionTrade(e.row, e.dir, opt, dsByTicker[t].sessionsByDate.get(e.row.date)!));
      }
      const trOOS: P1bTrade[] = [];
      for (const e of entsOOS) {
        const opt = selectP1bOption(e.row, e.dir, mode);
        if (!opt) continue;
        trOOS.push(simulateP1bUncappedOptionTrade(e.row, e.dir, opt, dsByTicker[t].sessionsByDate.get(e.row.date)!));
      }

      modeISAll.push(...trIS);
      modeOOSAll.push(...trOOS);
      oosTradesByMode[mode.id].push(...trOOS);
      if (isSub150) {
        sub150IS.push(...trIS);
        sub150OOS.push(...trOOS);
        if (mode.id === "M2_HIGH_DELTA") oosTradesByMode.M2_SUB150.push(...trOOS);
      }

      const sIS = summarizeP1b(trIS, entsIS.length);
      const sOOS = summarizeP1b(trOOS, entsOOS.length);
      const feasStr = `${sIS.feasPct.toFixed(0).padStart(3)}%/${sOOS.feasPct.toFixed(0).padStart(3)}%`;
      const avgD = (sIS.n + sOOS.n) > 0 ? ((sIS.avgDelta * sIS.n + sOOS.avgDelta * sOOS.n) / (sIS.n + sOOS.n)) : 0;
      console.log(
        `${t.padEnd(6)} | ${mode.label.padEnd(20)} | $${String(mode.outlayCap).padEnd(3)} | ${feasStr.padEnd(10)} | ${avgD.toFixed(2).padStart(4)} | ${fmtIS(sIS).padEnd(44)} | ${fmtOOS(sOOS)}`
      );
    }

    const pIS = summarizeP1b(modeISAll, totIS);
    const pOOS = summarizeP1b(modeOOSAll, totOOS);
    const pFeas = `${pIS.feasPct.toFixed(0).padStart(3)}%/${pOOS.feasPct.toFixed(0).padStart(3)}%`;
    const pD = (pIS.n + pOOS.n) > 0 ? ((pIS.avgDelta * pIS.n + pOOS.avgDelta * pOOS.n) / (pIS.n + pOOS.n)) : 0;
    console.log(
      `${"POOLED".padEnd(6)} | ${mode.label.padEnd(20)} | $${String(mode.outlayCap).padEnd(3)} | ${pFeas.padEnd(10)} | ${pD.toFixed(2).padStart(4)} | ${fmtIS(pIS).padEnd(44)} | ${fmtOOS(pOOS)}`
    );
    if (mode.id === "M2_HIGH_DELTA") {
      const subIS = summarizeP1b(sub150IS, subTotIS);
      const subOOS = summarizeP1b(sub150OOS, subTotOOS);
      const sFeas = `${subIS.feasPct.toFixed(0).padStart(3)}%/${subOOS.feasPct.toFixed(0).padStart(3)}%`;
      const sD = (subIS.n + subOOS.n) > 0 ? ((subIS.avgDelta * subIS.n + subOOS.avgDelta * subOOS.n) / (subIS.n + subOOS.n)) : 0;
      console.log(
        `${"SUB150".padEnd(6)} | ${"M2: XLF+TLT+SLV+XLE".padEnd(20)} | $100 | ${sFeas.padEnd(10)} | ${sD.toFixed(2).padStart(4)} | ${fmtIS(subIS).padEnd(44)} | ${fmtOOS(subOOS)}`
      );
    }
    console.log(
      "-------+----------------------+------+------------+------+----------------------------------------------+-------------------------------------------------------"
    );
  }

  // 5. Regime Robustness Table (200-Day OOS split into Low-VIX <16, Mid-VIX 16-20, High-VIX >20)
  console.log("\n========================================================================================================");
  console.log("4. 200-DAY OOS VIX REGIME ROBUSTNESS TABLE (Low <16 | Mid 16-20 | High >20)");
  console.log("========================================================================================================");
  const vixBuckets = [
    { label: "Low-VIX (< 16)", fn: (v: number) => v < 16 },
    { label: "Mid-VIX (16-20)", fn: (v: number) => v >= 16 && v <= 20 },
    { label: "High-VIX (> 20)", fn: (v: number) => v > 20 },
  ];
  const regimeRows: Array<{ label: string; trades: P1bTrade[] }> = [
    { label: "SPOT Pooled (All 7)", trades: oosTradesByMode.SPOT_M2 },
    { label: "M1: OpenBurst 0-1DTE ($100)", trades: oosTradesByMode.M1_OPEN_BURST },
    { label: "M2: HiDelta 2-5DTE (All 7)", trades: oosTradesByMode.M2_HIGH_DELTA },
    { label: "M2: Sub-$150 ETFs ($100)", trades: oosTradesByMode.M2_SUB150 },
    { label: "M3: SPY/QQQ Growth ($250)", trades: oosTradesByMode.M3_GROWTH_250 },
  ];
  console.log("Strategy / Mode             | Low-VIX (<16): N, WR%, E[R], PF, Net$ | Mid-VIX (16-20): N, WR%, E[R], PF, Net$ | High-VIX (>20): N, WR%, E[R], PF, Net$");
  console.log("----------------------------+---------------------------------------+-----------------------------------------+---------------------------------------");
  for (const rr of regimeRows) {
    const cells = vixBuckets.map((vb) => {
      const sub = rr.trades.filter((t) => vb.fn(t.vixPrior));
      const s = summarizeP1b(sub, sub.length);
      return `${String(s.n).padStart(3)}, ${s.wrPct.toFixed(1).padStart(4)}%, ${fmtNum(s.expR, 3, true)}, ${s.pf.toFixed(2)}, ${fmtNum(s.netDollars, 0, true).padStart(6)}`.padEnd(37);
    });
    console.log(`${rr.label.padEnd(27)} | ${cells.join(" | ")}`);
  }

  // 6. Diagnostic: Also check Mode 1 & Mode 2 Exit Reason Breakdown on OOS
  console.log("\n========================================================================================================");
  console.log("5. OOS EXIT REASON ATTRIBUTION (M1 OpenBurst vs M2 Sub-$150 vs M3 Growth $250)");
  console.log("========================================================================================================");
  for (const [lbl, arr] of [
    ["M1 OpenBurst ($100)", oosTradesByMode.M1_OPEN_BURST],
    ["M2 Sub-$150 ($100)", oosTradesByMode.M2_SUB150],
    ["M3 Growth ($250)", oosTradesByMode.M3_GROWTH_250],
  ] as const) {
    const byReason = new Map<string, { n: number; sumPnl: number; sumR: number }>();
    for (const t of arr) {
      const cur = byReason.get(t.exitReason) ?? { n: 0, sumPnl: 0, sumR: 0 };
      cur.n++;
      cur.sumPnl += t.pnlDollars;
      cur.sumR += t.rMultiple;
      byReason.set(t.exitReason, cur);
    }
    const parts = Array.from(byReason.entries())
      .sort((a, b) => b[1].n - a[1].n)
      .map(([k, v]) => `${k}: N=${v.n} (avgR=${fmtNum(v.sumR / v.n, 2, true)}, $${fmtNum(v.sumPnl, 0, true)})`);
    console.log(`  ${lbl.padEnd(21)} => ${parts.join(" | ")}`);
  }
}

// ---------------------------------------------------------------------------
// PHASE 1C: 500-DAY SIDE-BY-SIDE VALIDATION OF TWO REMAINING SINGLE-LEG PATHS
//   Path 1C-A: Ultra-Selective Same-Day "Cheap Gamma" / Vol-Expansion (0-1 DTE <= $100, 15:55 MOC)
//   Path 1C-B: Multi-Day Swing (2-5 Trading Days, 14-30 DTE, 0.45-0.55Δ, <= $100 Sub-$150 / $250 Core)
// Strictly Causal IS (300d) Calibration | Held-Out OOS (200d) Validation | Zero Network Calls
// ---------------------------------------------------------------------------

interface DailySwingRow {
  ticker: P1bTicker;
  date: string;
  split: "IS" | "OOS";
  evalIdx: number;
  entryTs: number;
  entrySpot: number; // 10:00 ET price (bar index 6)
  dayOpen: number;
  dayHigh: number;
  dayLow: number;
  dayClose: number;
  atr20d: number;
  rv20d: number;
  vixPrior: number;
  vixCurr: number;
  atmIv: number;
  // Strictly causal daily/opening swing features
  fMom10d: number;      // (prevClose - close10dAgo) / atr20d
  fSma20Dist: number;   // (prevClose - sma20d) / atr20d
  fDonchian20: number;  // position in prior 20d H-L range [-1, +1]
  fRsi5d: number;       // (daily RSI5 - 50) / 50
  fOpenConfirm: number; // (entrySpot - prevClose) / atr20d
  fwd5dAtr: number | null; // (close[d+5] - entrySpot) / atr20d
}

function getMonthlyOrWeeklyExpInRange(
  sessionDate: string,
  minCalDays: number,
  maxCalDays: number
): { expIso: string; calDays: number; tradingDays: number } | null {
  const [y, m, d] = sessionDate.split("-").map(Number);
  const cur = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  let tradingDays = 0;
  let best: { expIso: string; calDays: number; tradingDays: number } | null = null;
  const targetCal = 0.5 * (minCalDays + maxCalDays);

  for (let cal = 1; cal <= maxCalDays + 7; cal++) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    const iso = cur.toISOString().slice(0, 10);
    const b = getSessionBoundsEt(iso);
    if (b.isTradingDay) tradingDays++;
    const dow = cur.getUTCDay();
    const isFridayExp =
      b.isTradingDay &&
      (dow === 5 ||
        (dow === 4 &&
          !getSessionBoundsEt(new Date(cur.getTime() + 86_400_000).toISOString().slice(0, 10)).isTradingDay));
    if (isFridayExp && cal >= minCalDays && cal <= maxCalDays) {
      if (!best || Math.abs(cal - targetCal) < Math.abs(best.calDays - targetCal)) {
        best = { expIso: iso, calDays: cal, tradingDays };
      }
    }
  }
  return best;
}

function buildDailySwingDataset(ticker: P1bTicker): {
  rows: DailySwingRow[];
  allDaily: Array<{
    date: string;
    open: number;
    high: number;
    low: number;
    close: number;
    entryTs: number;
    entrySpot: number;
    rv20d: number;
    vixCurr: number;
  }>;
  dateToAllIdx: Map<string, number>;
} {
  const filePath = path.join(process.cwd(), ".cache", `backtest-5m-${ticker}-500d.json`);
  const ds = JSON.parse(fs.readFileSync(filePath, "utf8")) as CachedDataset;
  const byDate = new Map<string, RawBar5m[]>();
  for (const b of ds.bars) {
    let arr = byDate.get(b.date);
    if (!arr) { arr = []; byDate.set(b.date, arr); }
    arr.push(b);
  }
  const allDates = Array.from(byDate.keys()).sort();
  const evalStart = allDates.length - 500;

  const rawDaily: Array<{
    date: string;
    open: number;
    high: number;
    low: number;
    close: number;
    tr: number;
    logRet: number;
    entryTs: number;
    entrySpot: number;
    vixPrior: number;
    vixCurr: number;
  }> = [];

  for (let i = 0; i < allDates.length; i++) {
    const d = allDates[i];
    const sb = byDate.get(d)!;
    let h = -Infinity, l = Infinity;
    for (const b of sb) { if (b.high > h) h = b.high; if (b.low < l) l = b.low; }
    const o = sb[0].open;
    const c = sb[sb.length - 1].close;
    const prevC = i > 0 ? rawDaily[i - 1].close : o;
    const tr = Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
    const logRet = prevC > 0 ? Math.log(c / prevC) : 0;
    // 10:00 ET entry bar (index 6, or nearest <= 10:05 ET)
    const entryBar = sb.find((b) => b.totalMinutes >= 600) ?? sb[Math.min(6, sb.length - 1)];
    const vixPrior = resolveCausalPriorVix(ds.vixDaily, d);
    const vixCurr = ds.vixDaily[d] && Number.isFinite(ds.vixDaily[d]) ? ds.vixDaily[d] : vixPrior;

    rawDaily.push({
      date: d,
      open: o,
      high: h,
      low: l,
      close: c,
      tr,
      logRet,
      entryTs: entryBar.ts,
      entrySpot: entryBar.close,
      vixPrior,
      vixCurr,
    });
  }

  const allDaily: Array<{
    date: string;
    open: number;
    high: number;
    low: number;
    close: number;
    entryTs: number;
    entrySpot: number;
    rv20d: number;
    vixCurr: number;
  }> = [];
  const dateToAllIdx = new Map<string, number>();
  const rows: DailySwingRow[] = [];

  for (let i = 0; i < rawDaily.length; i++) {
    const win20 = rawDaily.slice(Math.max(0, i - 20), Math.max(1, i));
    const rv20d = Math.max(
      0.08,
      Math.min(0.85, Math.sqrt((win20.reduce((s, x) => s + x.logRet * x.logRet, 0) / win20.length) * 252))
    );
    dateToAllIdx.set(rawDaily[i].date, i);
    allDaily.push({
      date: rawDaily[i].date,
      open: rawDaily[i].open,
      high: rawDaily[i].high,
      low: rawDaily[i].low,
      close: rawDaily[i].close,
      entryTs: rawDaily[i].entryTs,
      entrySpot: rawDaily[i].entrySpot,
      rv20d,
      vixCurr: rawDaily[i].vixCurr,
    });

    if (i < evalStart || i < 21) continue;
    const evalIdx = i - evalStart;
    const split: "IS" | "OOS" = evalIdx < 300 ? "IS" : "OOS";
    const cur = rawDaily[i];
    const prev = rawDaily[i - 1];
    const atr20d = Math.max(0.05, win20.reduce((s, x) => s + x.tr, 0) / win20.length);
    const sma20d = win20.reduce((s, x) => s + x.close, 0) / win20.length;
    const close10dAgo = rawDaily[i - 11].close;
    let hi20 = -Infinity, lo20 = Infinity;
    for (const x of win20) { if (x.high > hi20) hi20 = x.high; if (x.low < lo20) lo20 = x.low; }
    const donchPos = (prev.close - 0.5 * (hi20 + lo20)) / Math.max(0.05, 0.5 * (hi20 - lo20));

    // Strictly causal 5-day RSI on prior closes [i-5 .. i-1]
    let g5 = 0, l5 = 0;
    for (let k = i - 5; k < i; k++) {
      const diff = rawDaily[k].close - rawDaily[k - 1].close;
      if (diff > 0) g5 += diff;
      else l5 -= diff;
    }
    const rsi5 = l5 === 0 ? 100 : 100 - 100 / (1 + g5 / l5);

    const fwd5dAtr = i + 5 < rawDaily.length ? (rawDaily[i + 5].close - cur.entrySpot) / atr20d : null;
    const atmIv = Math.max(0.085, Math.min(0.85, rv20d * 1.10));

    rows.push({
      ticker,
      date: cur.date,
      split,
      evalIdx,
      entryTs: cur.entryTs,
      entrySpot: cur.entrySpot,
      dayOpen: cur.open,
      dayHigh: cur.high,
      dayLow: cur.low,
      dayClose: cur.close,
      atr20d,
      rv20d,
      vixPrior: cur.vixPrior,
      vixCurr: cur.vixCurr,
      atmIv,
      fMom10d: (prev.close - close10dAgo) / atr20d,
      fSma20Dist: (prev.close - sma20d) / atr20d,
      fDonchian20: donchPos,
      fRsi5d: (rsi5 - 50) / 50,
      fOpenConfirm: (cur.entrySpot - prev.close) / atr20d,
      fwd5dAtr,
    });
  }

  return { rows, allDaily, dateToAllIdx };
}

function runPhase1cStudy() {
  console.log("=========================================================================================================================================");
  console.log("PHASE 1C: 500-DAY READ-ONLY VALIDATION — PATH 1C-A (CHEAP-GAMMA INTRADAY) vs. PATH 1C-B (14-30 DTE MULTI-DAY SWING)");
  console.log("Zero Network Calls | Strict IS (300d) Calibration | Held-Out OOS (200d) Validation | Ask-in / Bid-out | Hard Gate: p < 0.05 OOS");
  console.log("=========================================================================================================================================");

  // -------------------------------------------------------------------------
  // PATH 1C-A: ULTRA-SELECTIVE SAME-DAY "CHEAP GAMMA" / VOL-EXPANSION
  // -------------------------------------------------------------------------
  const dsByTicker = {} as Record<P1bTicker, ReturnType<typeof loadP1bTickerDataset>>;
  // Precompute cheap-gamma metrics per bar (or30Ratio and rvIvRatio strictly causal!)
  const cheapGammaByBar = new Map<string, { or30Ratio: number; rvIvRatio: number }>();

  for (const t of P1B_TICKERS) {
    dsByTicker[t] = loadP1bTickerDataset(t);
    for (const [date, sb] of Array.from(dsByTicker[t].sessionsByDate.entries())) {
      let runH = -Infinity, runL = Infinity;
      let or30H = -Infinity, or30L = Infinity;
      for (let i = 0; i < sb.length; i++) {
        const b = sb[i];
        if (b.high > runH) runH = b.high;
        if (b.low < runL) runL = b.low;
        if (i < 6) {
          if (b.high > or30H) or30H = b.high;
          if (b.low < or30L) or30L = b.low;
        }
        // Causal trailing 6-bar intraday 5m realized annual vol
        const sq: number[] = [];
        for (let k = Math.max(1, i - 5); k <= i; k++) {
          const r = Math.log(sb[k].close / sb[k - 1].close);
          sq.push(r * r);
        }
        const rv5m = sq.length >= 2 ? Math.sqrt((sq.reduce((a, x) => a + x, 0) / sq.length) * 78 * 252) : 0;
        const elapsedOrMins = Math.min(30, (i + 1) * 5);
        const orSpan = i < 6 ? runH - runL : or30H - or30L;
        cheapGammaByBar.set(`${t}:${b.ts}`, {
          or30Ratio: orSpan / Math.max(1e-6, b.close * Math.sqrt(elapsedOrMins / (252 * 390))), // divide by atmIv below
          rvIvRatio: rv5m, // divide by atmIv below
        });
      }
    }
  }

  // Compute pooled IS standardization for the 4 structural factors (identical to Phase 1B)
  const pooledIS: P1bBarRow[] = [];
  for (const t of P1B_TICKERS) {
    for (const r of dsByTicker[t].rows) if (r.split === "IS") pooledIS.push(r);
  }
  const calcNorm = (vals: number[]) => {
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const std = Math.sqrt(Math.max(1e-12, vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length));
    return { mean, std };
  };
  const norm1b: P1bNormStats = {
    gap: calcNorm(pooledIS.map((r) => r.fGap)),
    prevPos: calcNorm(pooledIS.map((r) => r.fPrevPos)),
    smaSlope: calcNorm(pooledIS.map((r) => r.fSmaSlope)),
    vwap: calcNorm(pooledIS.filter((r) => r.etMins <= 630 || r.volExp >= 1.15).map((r) => r.fVwap)),
  };

  const genCheapGammaEntries = (
    ticker: P1bTicker,
    split: "IS" | "OOS",
    gRatioMin: number,
    zMin: number
  ): Array<{ row: P1bBarRow; dir: "CALL" | "PUT"; score: number }> => {
    const out: Array<{ row: P1bBarRow; dir: "CALL" | "PUT"; score: number }> = [];
    const seen = new Set<string>();
    for (const r of dsByTicker[ticker].rows) {
      if (r.split !== split || seen.has(r.date)) continue;
      // Enter strictly 10:00-12:00 ET once full OR30 has formed & cheap-gamma expansion triggers
      if (r.etMins < 600 || r.etMins > 720) continue;
      const cg = cheapGammaByBar.get(`${ticker}:${r.ts}`);
      if (!cg) continue;
      const orRatio = cg.or30Ratio / Math.max(0.08, r.atmIv);
      const rvIv = cg.rvIvRatio / Math.max(0.08, r.atmIv);
      // Require BOTH genuine OR30 expansion AND live realized 5m vol beating implied vol!
      if (orRatio < gRatioMin || rvIv < gRatioMin * 0.85) continue;
      const sc = scoreP1bRow(r, norm1b);
      if (Math.abs(sc) >= zMin) {
        seen.add(r.date);
        out.push({ row: r, dir: sc > 0 ? "CALL" : "PUT", score: sc });
      }
    }
    return out;
  };

  console.log("\n[PATH 1C-A] STRICT IS-ONLY (300d) CHEAP-GAMMA CALIBRATION (POOLED ALL 7 TICKERS SPOT, TARGET 15-45 OOS/TICKER):");
  let bestG = 1.60;
  let bestZ1a = 1.50;
  let bestObj1a = -Infinity;
  for (const gCand of [1.40, 1.70, 2.00, 2.30, 2.60]) {
    for (const zCand of [1.0, 1.25, 1.5, 1.75]) {
      const tr: P1bTrade[] = [];
      for (const t of P1B_TICKERS) {
        for (const e of genCheapGammaEntries(t, "IS", gCand, zCand)) {
          tr.push(simulateP1bSpotTrade(e.row, e.dir, dsByTicker[t].sessionsByDate.get(e.row.date)!));
        }
      }
      const st = summarizeP1b(tr, tr.length);
      // Target ~15-45 OOS/ticker -> ~22-68 IS/ticker -> ~150-480 pooled IS trades
      const inBand = st.n >= 140 && st.n <= 520;
      const obj = inBand ? st.expR * Math.sqrt(st.n) : -999;
      if (inBand) {
        console.log(
          `  or30/IV>=${gCand.toFixed(2)}, |S|>=${zCand.toFixed(2)} | IS Pooled N=${String(st.n).padStart(3)} (~${(st.n / 7 * 200 / 300).toFixed(0)} OOS/tkr) | WR=${st.wrPct.toFixed(1)}% | E[R]=${fmtNum(st.expR, 3, true)} | PF=${st.pf.toFixed(2)} | Boot p=${st.bootPVal.toFixed(4)}`
        );
      }
      if (obj > bestObj1a) {
        bestObj1a = obj;
        bestG = gCand;
        bestZ1a = zCand;
      }
    }
  }
  console.log(`=> FROZEN PATH 1C-A GATE (LOCKED ON 300d IS): (or30/IV >= ${bestG.toFixed(2)} AND rv5m/IV >= ${(bestG * 0.85).toFixed(2)}) AND |S| >= ${bestZ1a.toFixed(2)}`);

  const mode1cA: P1bModeSpec = {
    id: "M1_OPEN_BURST",
    label: "1C-A: CheapGamma 0-1D",
    windowStartMins: 585,
    windowEndMins: 720,
    dteMin: 0,
    dteMax: 1,
    outlayCap: 100,
    minDelta: 0.20,
    maxDelta: 0.65,
    tickers: P1B_TICKERS,
  };

  // -------------------------------------------------------------------------
  // PATH 1C-B: MULTI-DAY SWING (2-5 TRADING DAYS, 14-30 DTE, 0.45-0.55Δ)
  // -------------------------------------------------------------------------
  const swingDsByTicker = {} as Record<P1bTicker, ReturnType<typeof buildDailySwingDataset>>;
  for (const t of P1B_TICKERS) {
    swingDsByTicker[t] = buildDailySwingDataset(t);
  }

  console.log("\n[PATH 1C-B] STRICT IS-ONLY (300d) 5-DAY SWING FACTOR IC DISCOVERY (POOLED ALL 7 TICKERS, HAC L=6):");
  const swingFactorDefs: Array<{ name: string; fn: (r: DailySwingRow) => number }> = [
    { name: "fMom10d", fn: (r) => r.fMom10d },
    { name: "fSma20Dist", fn: (r) => r.fSma20Dist },
    { name: "fDonchian20", fn: (r) => r.fDonchian20 },
    { name: "fRsi5d", fn: (r) => r.fRsi5d },
    { name: "fOpenConfirm", fn: (r) => r.fOpenConfirm },
  ];

  const swingPooledIS: DailySwingRow[] = [];
  for (const t of P1B_TICKERS) {
    for (const r of swingDsByTicker[t].rows) if (r.split === "IS" && r.fwd5dAtr !== null) swingPooledIS.push(r);
  }

  const chosenSwingFactors: Array<{ name: string; fn: (r: DailySwingRow) => number; sign: 1 | -1; mean: number; std: number }> = [];
  const chosenSwingSeries: number[][] = [];
  const factorRanks: Array<{ def: (typeof swingFactorDefs)[0]; isIc: number; isT: number; oosIc: number; oosT: number }> = [];

  for (const def of swingFactorDefs) {
    const xsIS = swingPooledIS.map(def.fn);
    const ysIS = swingPooledIS.map((r) => r.fwd5dAtr!);
    const mIS = computeIcMetrics(xsIS, ysIS, 6);

    const swingPooledOOS: DailySwingRow[] = [];
    for (const t of P1B_TICKERS) {
      for (const r of swingDsByTicker[t].rows) if (r.split === "OOS" && r.fwd5dAtr !== null) swingPooledOOS.push(r);
    }
    const mOOS = computeIcMetrics(swingPooledOOS.map(def.fn), swingPooledOOS.map((r) => r.fwd5dAtr!), 6);
    console.log(
      `  ${def.name.padEnd(14)} | IS 5d IC=${fmtNum(mIS.ic, 4, true)} (t=${fmtNum(mIS.tStat, 2, true)}) | OOS 5d IC=${fmtNum(mOOS.ic, 4, true)} (t=${fmtNum(mOOS.tStat, 2, true)})`
    );
    factorRanks.push({ def, isIc: mIS.ic, isT: mIS.tStat, oosIc: mOOS.ic, oosT: mOOS.tStat });
  }

  // Select top 3 orthogonal swing factors STRICTLY by IS |t-stat| (ZERO OOS peeking!)
  factorRanks.sort((a, b) => Math.abs(b.isT) - Math.abs(a.isT));
  for (const fr of factorRanks) {
    if (chosenSwingFactors.length >= 3) break;
    const vals = swingPooledIS.map(fr.def.fn);
    if (chosenSwingSeries.some((prev) => Math.abs(pearsonCorr(vals, prev)) >= 0.55)) continue;
    const nrm = calcNorm(vals);
    chosenSwingFactors.push({
      name: fr.def.name,
      fn: fr.def.fn,
      sign: fr.isIc >= 0 ? 1 : -1,
      mean: nrm.mean,
      std: nrm.std,
    });
    chosenSwingSeries.push(vals);
  }
  console.log(
    "=> FROZEN SWING FACTORS (LOCKED STRICTLY ON 300d IS): " +
      chosenSwingFactors.map((f) => `${f.sign > 0 ? "+" : "-"}${f.name}`).join(" , ")
  );

  const scoreSwingRow = (r: DailySwingRow) => {
    let s = 0;
    for (const f of chosenSwingFactors) {
      s += f.sign * Math.max(-3, Math.min(3, (f.fn(r) - f.mean) / f.std));
    }
    return s / Math.sqrt(Math.max(1, chosenSwingFactors.length));
  };

  // Simulate multi-day swing trades (zero overlapping positions per ticker, 2-5 trading days)
  const simulateSwingSeries = (
    ticker: P1bTicker,
    split: "IS" | "OOS",
    zThresh: number,
    outlayCap: number,
    isSpot: boolean
  ): { trades: P1bTrade[]; totalEntries: number } => {
    const { rows, allDaily, dateToAllIdx } = swingDsByTicker[ticker];
    const subRows = rows.filter((r) => r.split === split);
    const trades: P1bTrade[] = [];
    let totalEntries = 0;
    let nextFreeAllIdx = -1;

    for (const r of subRows) {
      const startAllIdx = dateToAllIdx.get(r.date)!;
      if (startAllIdx < nextFreeAllIdx) continue; // strict 0 overlapping positions!
      const sc = scoreSwingRow(r);
      if (Math.abs(sc) < zThresh) continue;

      totalEntries++;
      const dir: 1 | -1 = sc > 0 ? 1 : -1;
      const direction: "CALL" | "PUT" = dir === 1 ? "CALL" : "PUT";

      if (isSpot) {
        const slClose = r.entrySpot - dir * 1.0 * r.atr20d;
        let exitSpot = r.dayClose;
        let exitIdx = startAllIdx;
        let exitReason = "DAY5_HOLD";
        let prevPeakAtr = 0;

        for (let step = 0; step <= 4 && startAllIdx + step < allDaily.length; step++) {
          const dBar = allDaily[startAllIdx + step];
          exitIdx = startAllIdx + step;
          const advAtr = (((dir === 1 ? dBar.low : dBar.high) - r.entrySpot) * dir) / r.atr20d;
          const favAtr = (((dir === 1 ? dBar.high : dBar.low) - r.entrySpot) * dir) / r.atr20d;

          if (step > 0 && prevPeakAtr >= 1.5) {
            const trailAtr = Math.max(0.5, prevPeakAtr - 0.75);
            if (advAtr <= trailAtr) {
              exitSpot = r.entrySpot + dir * trailAtr * r.atr20d;
              exitReason = "SWING_TRAIL";
              break;
            }
          }
          prevPeakAtr = Math.max(prevPeakAtr, favAtr);

          if (dir === 1 ? dBar.close <= slClose : dBar.close >= slClose) {
            exitSpot = dBar.close;
            exitReason = "DAILY_SL_1ATR";
            break;
          }
          if (step === 4 || startAllIdx + step === allDaily.length - 1) {
            exitSpot = dBar.close;
            exitReason = "DAY5_HOLD";
            break;
          }
        }
        nextFreeAllIdx = exitIdx + 1;
        const rMult = (((exitSpot - r.entrySpot) * dir) / r.atr20d);
        trades.push({
          ticker,
          date: r.date,
          split,
          vixPrior: r.vixPrior,
          direction,
          entryAsk: 1.0,
          exitBid: 1.0 + rMult * 0.45,
          absDelta: 1.0,
          dte: 21,
          heldMins: (exitIdx - startAllIdx + 1) * 390,
          exitReason,
          pnlDollars: Number((rMult * 45).toFixed(2)),
          pnlPct: rMult * 45,
          rMultiple: rMult,
        });
        continue;
      }

      // Select realistic 14-30 DTE 0.45-0.55Δ single-leg option under outlayCap
      const exp = getMonthlyOrWeeklyExpInRange(r.date, 14, 30);
      if (!exp) continue;
      const strikeStep = r.entrySpot < 150 ? 0.5 : 1.0;
      const maxAsk = Number((outlayCap / 100).toFixed(2));
      const baseK = dir === 1 ? Math.ceil(r.entrySpot / strikeStep) * strikeStep : Math.floor(r.entrySpot / strikeStep) * strikeStep;
      const t0 = computeRemainingYearsForExpirationIso(r.entryTs * 1000, exp.expIso);

      let opt: { strike: number; ask: number; bid: number; absDelta: number } | null = null;
      let bestDeltaErr = Infinity;

      for (let s = -4; s <= 10; s++) {
        const K = Number((dir === 1 ? baseK + s * strikeStep : baseK - s * strikeStep).toFixed(2));
        if (K <= 0) continue;
        const q = priceOptionWithSkew({
          spot: r.entrySpot,
          strike: K,
          direction: dir === 1 ? "LONG" : "SHORT",
          remainingYears: t0,
          atmIv: r.atmIv,
          halfSpreadPct: 0.018, // realistic $0.02-$0.05 spread on 14-30 DTE options
        });
        if (q.ask < 0.20 || q.ask > maxAsk || q.bid <= 0 || q.bid > q.ask) continue;
        const absD = Math.abs(q.delta);
        if (absD < 0.45 || absD > 0.55) continue;
        const err = Math.abs(absD - 0.50);
        if (err < bestDeltaErr) {
          bestDeltaErr = err;
          opt = { strike: K, ask: q.ask, bid: q.bid, absDelta: absD };
        }
      }
      if (!opt) continue;

      // Simulate multi-day hold (1-5 trading days) with daily IV evolution (own RV + VIX move) & overnight theta!
      const slClose = r.entrySpot - dir * 1.0 * r.atr20d;
      let prevPeakPct = 0;
      let exitBid = opt.bid;
      let exitIdx = startAllIdx;
      let exitReason = "DAY5_HOLD";

      const priceSwingAt = (spot: number, tsSec: number, dayBar: (typeof allDaily)[0]) => {
        const tRem = computeRemainingYearsForExpirationIso(tsSec * 1000, exp.expIso);
        // Causal daily IV evolution: blend own RV change + VIX change
        const rvRatio = dayBar.rv20d / Math.max(0.08, r.rv20d);
        const vixRatio = dayBar.vixCurr / Math.max(10, r.vixCurr);
        const ivMult = Math.max(0.75, Math.min(1.40, 0.65 * rvRatio + 0.35 * vixRatio));
        const dynIv = Math.max(0.08, Math.min(0.95, r.atmIv * ivMult));
        return priceOptionWithSkew({
          spot,
          strike: opt!.strike,
          direction: dir === 1 ? "LONG" : "SHORT",
          remainingYears: tRem,
          atmIv: dynIv,
          halfSpreadPct: 0.018,
        });
      };

      for (let step = 0; step <= 4 && startAllIdx + step < allDaily.length; step++) {
        const dBar = allDaily[startAllIdx + step];
        exitIdx = startAllIdx + step;
        // Close timestamp ~15:45 ET = entryTs + 345m
        const closeTs = dBar.entryTs + 345 * 60;
        const advSpot = dir === 1 ? dBar.low : dBar.high;
        const favSpot = dir === 1 ? dBar.high : dBar.low;

        const qOpen = priceSwingAt(step === 0 ? r.entrySpot : dBar.open, dBar.entryTs, dBar);
        const qAdv = priceSwingAt(advSpot, closeTs, dBar);
        const qFav = priceSwingAt(favSpot, closeTs, dBar);
        const qClose = priceSwingAt(dBar.close, closeTs, dBar);

        const openPct = ((qOpen.bid - opt.ask) / opt.ask) * 100;
        const advPct = ((qAdv.bid - opt.ask) / opt.ask) * 100;
        const favPct = ((qFav.bid - opt.ask) / opt.ask) * 100;

        // 1. Catastrophic -45% stop floor
        if (advPct <= -45) {
          const fillPct = Math.min(-45, openPct);
          exitBid = Math.max(0.01, Number((opt.ask * (1 + fillPct / 100)).toFixed(2)));
          exitReason = "CAT_STOP_45";
          break;
        }
        // 2. Uncapped profit trail once prior-day peak >= +50% (trail 25% below peak, min +20%)
        if (step > 0 && prevPeakPct >= 50) {
          const floorPct = Math.max(20, prevPeakPct - 25);
          if (advPct <= floorPct) {
            const fillPct = Math.min(floorPct, openPct);
            exitBid = Math.max(0.01, Number((opt.ask * (1 + fillPct / 100)).toFixed(2)));
            exitReason = "SWING_TRAIL";
            break;
          }
        }
        prevPeakPct = Math.max(prevPeakPct, favPct);

        // 3. Daily underlying -1.0x ATR20d close invalidation
        if (dir === 1 ? dBar.close <= slClose : dBar.close >= slClose) {
          exitBid = qClose.bid;
          exitReason = "DAILY_SL_1ATR";
          break;
        }
        // 4. Day 5 close exit (2-5 trading days hold)
        if (step === 4 || startAllIdx + step === allDaily.length - 1) {
          exitBid = qClose.bid;
          exitReason = "DAY5_HOLD";
          break;
        }
      }

      nextFreeAllIdx = exitIdx + 1;
      const pnlDollars = Number(((exitBid - opt.ask) * 100).toFixed(2));
      const pnlPct = ((exitBid - opt.ask) / opt.ask) * 100;
      const riskDollars = Math.max(10, opt.ask * 100 * 0.45);
      trades.push({
        ticker,
        date: r.date,
        split,
        vixPrior: r.vixPrior,
        direction,
        entryAsk: opt.ask,
        exitBid,
        absDelta: opt.absDelta,
        dte: exp.calDays,
        heldMins: (exitIdx - startAllIdx + 1) * 390,
        exitReason,
        pnlDollars,
        pnlPct,
        rMultiple: pnlDollars / riskDollars,
      });
    }

    return { trades, totalEntries };
  };

  console.log("\n[PATH 1C-B] STRICT IS-ONLY (300d) SWING THRESHOLD CALIBRATION (POOLED ALL 7 TICKERS SPOT):");
  let bestZ1b = 1.0;
  let bestObj1b = -Infinity;
  for (const zCand of [0.5, 0.75, 1.0, 1.25, 1.5]) {
    const allTr: P1bTrade[] = [];
    for (const t of P1B_TICKERS) {
      allTr.push(...simulateSwingSeries(t, "IS", zCand, 100, true).trades);
    }
    const st = summarizeP1b(allTr, allTr.length);
    const obj = st.n >= 120 ? st.expR * Math.sqrt(st.n) : -999;
    console.log(
      `  |S_swing| >= ${zCand.toFixed(2)} | IS Pooled N=${String(st.n).padStart(3)} | WR=${st.wrPct.toFixed(1)}% | E[R]=${fmtNum(st.expR, 3, true)} | PF=${st.pf.toFixed(2)} | Net=$${fmtNum(st.netDollars, 0, true)} | Boot p=${st.bootPVal.toFixed(4)}`
    );
    if (obj > bestObj1b) {
      bestObj1b = obj;
      bestZ1b = zCand;
    }
  }
  console.log(`=> FROZEN SWING THRESHOLD (LOCKED ON 300d IS): |S_swing| >= ${bestZ1b.toFixed(2)}`);

  // -------------------------------------------------------------------------
  // UNIFIED COMPARISON SCORECARD: PATH 1C-A vs. PATH 1C-B (IS 300d vs OOS 200d)
  // -------------------------------------------------------------------------
  const fmtIS = (s: P1bStats) =>
    `${String(s.n).padStart(3)}, ${s.wrPct.toFixed(1).padStart(4)}%, +${s.avgWinPct.toFixed(0).padStart(2)}/${s.avgLossPct.toFixed(0).padStart(3)}%, ${fmtNum(s.expR, 3, true)}, ${s.pf.toFixed(2)}, ${fmtNum(s.netDollars, 0, true).padStart(6)}`;
  const fmtOOS = (s: P1bStats) =>
    `${String(s.n).padStart(3)}, ${s.wrPct.toFixed(1).padStart(4)}%, +${s.avgWinPct.toFixed(0).padStart(2)}/${s.avgLossPct.toFixed(0).padStart(3)}%, ${fmtNum(s.expR, 3, true)}, ${s.pf.toFixed(2)}, ${fmtNum(s.netDollars, 0, true).padStart(6)}, ${fmtNum(s.maxDdDollars, 0).padStart(4)}, p=${s.bootPVal.toFixed(3)}`;

  console.log("\n=========================================================================================================================================");
  console.log("PHASE 1C SCORECARD: IS (300d) vs. OOS (200d) — PATH 1C-A (CHEAP-GAMMA INTRADAY) & PATH 1C-B (14-30 DTE MULTI-DAY SWING)");
  console.log("=========================================================================================================================================");
  console.log(
    "Ticker | Path                  | Cap  | Feas%(I/O) | AvgΔ | IS: N, WR%, AvgW/L%, E[R], PF, Net$         | OOS: N, WR%, AvgW/L%, E[R], PF, Net$, MaxDD, Boot p"
  );
  console.log(
    "-------+-----------------------+------+------------+------+----------------------------------------------+-------------------------------------------------------"
  );

  const oos1aSpotAll: P1bTrade[] = [], is1aSpotAll: P1bTrade[] = [];
  const oos1aOptAll: P1bTrade[] = [], is1aOptAll: P1bTrade[] = [];
  let tot1aIS = 0, tot1aOOS = 0;

  for (const t of P1B_TICKERS) {
    const eIS = genCheapGammaEntries(t, "IS", bestG, bestZ1a);
    const eOOS = genCheapGammaEntries(t, "OOS", bestG, bestZ1a);
    tot1aIS += eIS.length;
    tot1aOOS += eOOS.length;

    const spIS = eIS.map((e) => simulateP1bSpotTrade(e.row, e.dir, dsByTicker[t].sessionsByDate.get(e.row.date)!));
    const spOOS = eOOS.map((e) => simulateP1bSpotTrade(e.row, e.dir, dsByTicker[t].sessionsByDate.get(e.row.date)!));
    is1aSpotAll.push(...spIS);
    oos1aSpotAll.push(...spOOS);

    const opIS: P1bTrade[] = [];
    for (const e of eIS) {
      const opt = selectP1bOption(e.row, e.dir, mode1cA);
      if (opt) opIS.push(simulateP1bUncappedOptionTrade(e.row, e.dir, opt, dsByTicker[t].sessionsByDate.get(e.row.date)!));
    }
    const opOOS: P1bTrade[] = [];
    for (const e of eOOS) {
      const opt = selectP1bOption(e.row, e.dir, mode1cA);
      if (opt) opOOS.push(simulateP1bUncappedOptionTrade(e.row, e.dir, opt, dsByTicker[t].sessionsByDate.get(e.row.date)!));
    }
    is1aOptAll.push(...opIS);
    oos1aOptAll.push(...opOOS);

    const sSpIS = summarizeP1b(spIS, eIS.length), sSpOOS = summarizeP1b(spOOS, eOOS.length);
    const sOpIS = summarizeP1b(opIS, eIS.length), sOpOOS = summarizeP1b(opOOS, eOOS.length);
    const avgD = sOpIS.n + sOpOOS.n > 0 ? (sOpIS.avgDelta * sOpIS.n + sOpOOS.avgDelta * sOpOOS.n) / (sOpIS.n + sOpOOS.n) : 0;
    console.log(
      `${t.padEnd(6)} | ${"1C-A: Spot Benchmark".padEnd(21)} | Spot | 100%/100%  | 1.00 | ${fmtIS(sSpIS).padEnd(44)} | ${fmtOOS(sSpOOS)}`
    );
    console.log(
      `${t.padEnd(6)} | ${"1C-A: CheapGamma 0-1D".padEnd(21)} | $100 | ${sOpIS.feasPct.toFixed(0).padStart(3)}%/${sOpOOS.feasPct.toFixed(0).padStart(3)}%   | ${avgD.toFixed(2).padStart(4)} | ${fmtIS(sOpIS).padEnd(44)} | ${fmtOOS(sOpOOS)}`
    );
  }
  const p1aSpIS = summarizeP1b(is1aSpotAll, tot1aIS), p1aSpOOS = summarizeP1b(oos1aSpotAll, tot1aOOS);
  const p1aOpIS = summarizeP1b(is1aOptAll, tot1aIS), p1aOpOOS = summarizeP1b(oos1aOptAll, tot1aOOS);
  const p1aD = p1aOpIS.n + p1aOpOOS.n > 0 ? (p1aOpIS.avgDelta * p1aOpIS.n + p1aOpOOS.avgDelta * p1aOpOOS.n) / (p1aOpIS.n + p1aOpOOS.n) : 0;
  console.log(
    `${"ALL-7".padEnd(6)} | ${"1C-A: SPOT POOLED".padEnd(21)} | Spot | 100%/100%  | 1.00 | ${fmtIS(p1aSpIS).padEnd(44)} | ${fmtOOS(p1aSpOOS)}`
  );
  console.log(
    `${"ALL-7".padEnd(6)} | ${"1C-A: OPT POOLED".padEnd(21)} | $100 | ${p1aOpIS.feasPct.toFixed(0).padStart(3)}%/${p1aOpOOS.feasPct.toFixed(0).padStart(3)}%   | ${p1aD.toFixed(2).padStart(4)} | ${fmtIS(p1aOpIS).padEnd(44)} | ${fmtOOS(p1aOpOOS)}`
  );
  console.log(
    "-------+-----------------------+------+------------+------+----------------------------------------------+-------------------------------------------------------"
  );

  // Path 1C-B rows
  const is1bSpotAll: P1bTrade[] = [], oos1bSpotAll: P1bTrade[] = [];
  const is1bSubOpt: P1bTrade[] = [], oos1bSubOpt: P1bTrade[] = [];
  const is1bCoreOpt: P1bTrade[] = [], oos1bCoreOpt: P1bTrade[] = [];
  let tot1bSubIS = 0, tot1bSubOOS = 0, tot1bCoreIS = 0, tot1bCoreOOS = 0;

  for (const t of P1B_TICKERS) {
    const isSub = !DAILY_EXP_TICKERS.has(t);
    const cap = isSub ? 100 : 250;
    const spIS = simulateSwingSeries(t, "IS", bestZ1b, cap, true);
    const spOOS = simulateSwingSeries(t, "OOS", bestZ1b, cap, true);
    const opIS = simulateSwingSeries(t, "IS", bestZ1b, cap, false);
    const opOOS = simulateSwingSeries(t, "OOS", bestZ1b, cap, false);

    is1bSpotAll.push(...spIS.trades);
    oos1bSpotAll.push(...spOOS.trades);
    if (isSub) {
      tot1bSubIS += opIS.totalEntries;
      tot1bSubOOS += opOOS.totalEntries;
      is1bSubOpt.push(...opIS.trades);
      oos1bSubOpt.push(...opOOS.trades);
    } else {
      tot1bCoreIS += opIS.totalEntries;
      tot1bCoreOOS += opOOS.totalEntries;
      is1bCoreOpt.push(...opIS.trades);
      oos1bCoreOpt.push(...opOOS.trades);
    }

    const sSpIS = summarizeP1b(spIS.trades, spIS.totalEntries), sSpOOS = summarizeP1b(spOOS.trades, spOOS.totalEntries);
    const sOpIS = summarizeP1b(opIS.trades, opIS.totalEntries), sOpOOS = summarizeP1b(opOOS.trades, opOOS.totalEntries);
    const avgD = sOpIS.n + sOpOOS.n > 0 ? (sOpIS.avgDelta * sOpIS.n + sOpOOS.avgDelta * sOpOOS.n) / (sOpIS.n + sOpOOS.n) : 0;
    console.log(
      `${t.padEnd(6)} | ${"1C-B: Swing Spot 2-5d".padEnd(21)} | Spot | 100%/100%  | 1.00 | ${fmtIS(sSpIS).padEnd(44)} | ${fmtOOS(sSpOOS)}`
    );
    console.log(
      `${t.padEnd(6)} | ${"1C-B: Swing 14-30DTE".padEnd(21)} | $${String(cap).padEnd(3)} | ${sOpIS.feasPct.toFixed(0).padStart(3)}%/${sOpOOS.feasPct.toFixed(0).padStart(3)}%   | ${avgD.toFixed(2).padStart(4)} | ${fmtIS(sOpIS).padEnd(44)} | ${fmtOOS(sOpOOS)}`
    );
  }
  const p1bSpIS = summarizeP1b(is1bSpotAll, is1bSpotAll.length), p1bSpOOS = summarizeP1b(oos1bSpotAll, oos1bSpotAll.length);
  const p1bSubIS = summarizeP1b(is1bSubOpt, tot1bSubIS), p1bSubOOS = summarizeP1b(oos1bSubOpt, tot1bSubOOS);
  const p1bCoreIS = summarizeP1b(is1bCoreOpt, tot1bCoreIS), p1bCoreOOS = summarizeP1b(oos1bCoreOpt, tot1bCoreOOS);
  const dSub = p1bSubIS.n + p1bSubOOS.n > 0 ? (p1bSubIS.avgDelta * p1bSubIS.n + p1bSubOOS.avgDelta * p1bSubOOS.n) / (p1bSubIS.n + p1bSubOOS.n) : 0;
  const dCore = p1bCoreIS.n + p1bCoreOOS.n > 0 ? (p1bCoreIS.avgDelta * p1bCoreIS.n + p1bCoreOOS.avgDelta * p1bCoreOOS.n) / (p1bCoreIS.n + p1bCoreOOS.n) : 0;

  console.log(
    `${"ALL-7".padEnd(6)} | ${"1C-B: SWING SPOT POOL".padEnd(21)} | Spot | 100%/100%  | 1.00 | ${fmtIS(p1bSpIS).padEnd(44)} | ${fmtOOS(p1bSpOOS)}`
  );
  console.log(
    `${"SUB150".padEnd(6)} | ${"1C-B: XLF+TLT+SLV+XLE".padEnd(21)} | $100 | ${p1bSubIS.feasPct.toFixed(0).padStart(3)}%/${p1bSubOOS.feasPct.toFixed(0).padStart(3)}%   | ${dSub.toFixed(2).padStart(4)} | ${fmtIS(p1bSubIS).padEnd(44)} | ${fmtOOS(p1bSubOOS)}`
  );
  console.log(
    `${"CORE-3".padEnd(6)} | ${"1C-B: SPY+QQQ+IWM".padEnd(21)} | $250 | ${p1bCoreIS.feasPct.toFixed(0).padStart(3)}%/${p1bCoreOOS.feasPct.toFixed(0).padStart(3)}%   | ${dCore.toFixed(2).padStart(4)} | ${fmtIS(p1bCoreIS).padEnd(44)} | ${fmtOOS(p1bCoreOOS)}`
  );

  // Also check 1C-B with unconstrained cap ($1,500) on SPY/QQQ/IWM purely to see ATM 14-30 DTE Option Capture Efficiency
  const is1bCoreUn: P1bTrade[] = [], oos1bCoreUn: P1bTrade[] = [];
  for (const t of ["SPY", "QQQ", "IWM"] as const) {
    is1bCoreUn.push(...simulateSwingSeries(t, "IS", bestZ1b, 2000, false).trades);
    oos1bCoreUn.push(...simulateSwingSeries(t, "OOS", bestZ1b, 2000, false).trades);
  }
  const sUnIS = summarizeP1b(is1bCoreUn, is1bCoreUn.length), sUnOOS = summarizeP1b(oos1bCoreUn, oos1bCoreUn.length);
  console.log(
    `${"CORE-3".padEnd(6)} | ${"1C-B: ATM Uncap Ref".padEnd(21)} | Uncp | 100%/100%  | 0.50 | ${fmtIS(sUnIS).padEnd(44)} | ${fmtOOS(sUnOOS)}`
  );

  // -------------------------------------------------------------------------
  // OOS VIX REGIME ROBUSTNESS TABLE (1C-A & 1C-B)
  // -------------------------------------------------------------------------
  console.log("\n========================================================================================================");
  console.log("PHASE 1C — 200-DAY OOS VIX REGIME ROBUSTNESS TABLE (Low <16 | Mid 16-20 | High >20)");
  console.log("========================================================================================================");
  const vixBuckets = [
    { label: "Low-VIX (< 16)", fn: (v: number) => v < 16 },
    { label: "Mid-VIX (16-20)", fn: (v: number) => v >= 16 && v <= 20 },
    { label: "High-VIX (> 20)", fn: (v: number) => v > 20 },
  ];
  const regRows = [
    { label: "1C-A: Spot Pooled (All 7)", trades: oos1aSpotAll },
    { label: "1C-A: CheapGamma 0-1D ($100)", trades: oos1aOptAll },
    { label: "1C-B: Swing Spot Pooled", trades: oos1bSpotAll },
    { label: "1C-B: Sub-$150 14-30D ($100)", trades: oos1bSubOpt },
    { label: "1C-B: Core-3 14-30D ($250)", trades: oos1bCoreOpt },
    { label: "1C-B: Core-3 ATM Uncapped", trades: oos1bCoreUn },
  ];
  console.log("Path / Strategy             | Low-VIX (<16): N, WR%, E[R], PF, Net$ | Mid-VIX (16-20): N, WR%, E[R], PF, Net$ | High-VIX (>20): N, WR%, E[R], PF, Net$");
  console.log("----------------------------+---------------------------------------+-----------------------------------------+---------------------------------------");
  for (const rr of regRows) {
    const cells = vixBuckets.map((vb) => {
      const sub = rr.trades.filter((t) => vb.fn(t.vixPrior));
      const s = summarizeP1b(sub, sub.length);
      return `${String(s.n).padStart(3)}, ${s.wrPct.toFixed(1).padStart(4)}%, ${fmtNum(s.expR, 3, true)}, ${s.pf.toFixed(2)}, ${fmtNum(s.netDollars, 0, true).padStart(6)}`.padEnd(37);
    });
    console.log(`${rr.label.padEnd(27)} | ${cells.join(" | ")}`);
  }
}

if (process.argv.includes("--phase1c")) {
  runPhase1cStudy();
} else if (process.argv.includes("--phase1b")) {
  runPhase1b500DayValidation();
} else {
  main();
}
