/**
 * Live-Parity Walk-Forward Sniper Engine Audit (`scripts/audit10DayBacktest.ts`)
 *
 * Runs the real production `evaluateTradeSignals` engine bar-by-bar over historical
 * RTH 5-minute sessions with:
 * - Zero hardcoded synthetic bars (no `post959Trajectory` fabrication)
 * - Zero hardcoded ticker/date overrides (no `zeroDteKing = 767` hacks)
 * - Zero upward stop-loss clamping (honest exit fills at Bid with realistic slippage)
 * - Full production `selectSmallAccountContract` + `evaluateContractTollClearance`
 * - Isolated temp `HYPERION_CACHE_DIR` (never mutates live `.cache/`)
 *
 * Usage:
 *   npx tsx scripts/audit10DayBacktest.ts --ticker=SPY --days=10 --slippage=0.01
 *   npx tsx scripts/audit10DayBacktest.ts --ticker=QQQ --days=10 --exit-mode=hybrid_intrabar
 *   npx tsx scripts/audit10DayBacktest.ts --ticker=IWM --date=2026-11-05
 */

import fs from "fs";
import os from "os";
import path from "path";
import {
  computeRemainingYearsToExpiration,
  estimateDynamicAtmIv,
  evaluateTradeSignals,
  loadTradeStore,
  priceOptionWithSkew,
  saveTradeStore,
  type ChainMode,
  type ExitEvalMode,
} from "../lib/tradeSignalEngine";
import { computeBarFlowGammaVwapSeries } from "../lib/flowGammaVwap";
import { getSessionBoundsEt } from "../lib/gaiaSessionGuards";
import { resetPersistenceMemCachesForTests } from "../lib/persistenceStore";
import type { NormalizedOptionContract } from "../lib/optionsExposure";

interface ReplayBar {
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
  callWall?: number;
  putWall?: number;
  zeroGamma?: number;
}

interface BacktestTradeRow {
  date: string;
  ticker: string;
  setup: string;
  chainMode: string;
  contract: string;
  contractsQty: number;
  outlay: number;
  entryTimeEt: string;
  exitTimeEt: string;
  entrySpot: number;
  exitSpot: number;
  entryAsk: number;
  exitBid: number;
  effEntry: number;
  effExit: number;
  optionPnlPct: number;
  pnlDollars: number;
  rMultiple: number;
  exitReason: string;
}

function addTradingDaysIso(isoDate: string, tradingDays: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  let remaining = Math.max(0, Math.floor(tradingDays));
  while (remaining > 0) {
    dt.setUTCDate(dt.getUTCDate() + 1);
    const day = dt.getUTCDay();
    if (day !== 0 && day !== 6) remaining--;
  }
  return dt.toISOString().slice(0, 10);
}

function parseEtMinutes(tsSec: number): { date: string; timeEt: string; totalMinutes: number } {
  const d = new Date(tsSec * 1000);
  const date = d.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const timeEt = d.toLocaleTimeString("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
  });
  const [hh, mmRaw] = timeEt.split(":");
  const isPm = timeEt.toLowerCase().includes("pm");
  let hours = parseInt(hh, 10);
  const minutes = parseInt(mmRaw, 10);
  if (isPm && hours !== 12) hours += 12;
  if (!isPm && hours === 12) hours = 0;
  return { date, timeEt, totalMinutes: hours * 60 + minutes };
}

function buildBsOptionChain(params: {
  ticker: string;
  date: string;
  barTsSec: number;
  spot: number;
  atmIv: number;
}): NormalizedOptionContract[] {
  const { ticker, date, barTsSec, spot, atmIv } = params;
  const strikeStep = spot < 250 ? 0.5 : 1;
  const baseStrike = Math.round(spot / strikeStep) * strikeStep;
  const maxSteps = Math.min(25, Math.max(10, Math.ceil((spot * 0.03) / strikeStep)));
  const contracts: NormalizedOptionContract[] = [];

  for (const dteDays of [1, 2]) {
    const remYears = computeRemainingYearsToExpiration(barTsSec * 1000, dteDays);
    const expIso = addTradingDaysIso(date, dteDays);
    const expCompact = expIso.replace(/-/g, "").slice(2);
    for (let step = -maxSteps; step <= maxSteps; step++) {
      const strike = Number((baseStrike + step * strikeStep).toFixed(2));
      if (strike <= 0) continue;
      for (const optionType of ["C", "P"] as const) {
        const quote = priceOptionWithSkew({
          spot,
          strike,
          direction: optionType === "C" ? "LONG" : "SHORT",
          remainingYears: remYears,
          atmIv,
        });
        if (quote.bid <= 0 || quote.ask <= 0) continue;
        contracts.push({
          symbol: `${ticker}${expCompact}${optionType}${String(Math.round(strike * 1000)).padStart(8, "0")}`,
          strike,
          expiration: expIso,
          optionType,
          bid: quote.bid,
          ask: quote.ask,
          last: quote.mid,
          volume: 20_000,
          openInterest: 15_000,
          delta: quote.delta,
          gamma: quote.gamma,
          vega: 0.1,
          iv: quote.iv,
          percentChange: 0,
        });
      }
    }
  }
  return contracts;
}

async function loadBars(ticker: string, days: number, targetDateArg?: string): Promise<ReplayBar[]> {
  const bars: ReplayBar[] = [];

  // 1. If --date is explicitly given and local intraday cache exists, load real recorded ticks (no synthetic tail)
  if (targetDateArg) {
    const intradayPath = path.join(process.cwd(), ".cache", `intraday-${targetDateArg}.json`);
    if (fs.existsSync(intradayPath)) {
      const parsed = JSON.parse(fs.readFileSync(intradayPath, "utf8"));
      const historyTicks: Array<{
        ts: number;
        spot: number;
        callWall?: number;
        putWall?: number;
        zeroGamma?: number;
      }> = parsed?.tickers?.[ticker]?.history ?? [];

      const buckets = new Map<number, typeof historyTicks>();
      for (const tick of historyTicks) {
        if (!Number.isFinite(tick.ts) || !Number.isFinite(tick.spot) || tick.spot <= 0) continue;
        const bucket = Math.floor(tick.ts / 300) * 300;
        if (!buckets.has(bucket)) buckets.set(bucket, []);
        buckets.get(bucket)!.push(tick);
      }

      for (const [bucketTs, ticks] of Array.from(buckets.entries()).sort((a, b) => a[0] - b[0])) {
        const { date, timeEt, totalMinutes } = parseEtMinutes(bucketTs);
        const lastTick = ticks[ticks.length - 1];
        bars.push({
          ts: bucketTs,
          date,
          timeEt,
          totalMinutes,
          open: Number(ticks[0].spot.toFixed(2)),
          high: Number(Math.max(...ticks.map((t) => t.spot)).toFixed(2)),
          low: Number(Math.min(...ticks.map((t) => t.spot)).toFixed(2)),
          close: Number(lastTick.spot.toFixed(2)),
          volume: 10_000,
          sma34: Number(lastTick.spot.toFixed(2)),
          callWall: lastTick.callWall,
          putWall: lastTick.putWall,
          zeroGamma: lastTick.zeroGamma,
        });
      }
    }
  }

  // 2. Otherwise load from local 100d 5m backtest cache (read-only)
  if (bars.length === 0) {
    const cache100d = path.join(process.cwd(), ".cache", `backtest-5m-${ticker}-100d.json`);
    if (fs.existsSync(cache100d)) {
      const raw = JSON.parse(fs.readFileSync(cache100d, "utf8"));
      for (const b of raw.bars ?? []) {
        bars.push({
          ts: b.ts,
          date: b.date,
          timeEt: b.timeEt,
          totalMinutes: b.totalMinutes,
          open: Number(b.open.toFixed(2)),
          high: Number(b.high.toFixed(2)),
          low: Number(b.low.toFixed(2)),
          close: Number(b.close.toFixed(2)),
          volume: typeof b.volume === "number" ? b.volume : 10_000,
          sma34: Number(b.close.toFixed(2)),
        });
      }
    } else {
      // 3. Online Yahoo Finance 5m fallback if local cache absent
      const res = await fetch(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=5m&range=${Math.min(60, Math.max(10, days))}d&includePrePost=false`,
        {
          headers: {
            Accept: "application/json",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) HyperionTerminal/1.0",
          },
          cache: "no-store",
          signal: AbortSignal.timeout(8_000),
        }
      );
      if (!res.ok) throw new Error(`Failed to fetch Yahoo 5m chart: HTTP ${res.status}`);
      const json = await res.json();
      const result = json?.chart?.result?.[0];
      const timestamps: number[] = result?.timestamp ?? [];
      const quote = result?.indicators?.quote?.[0];
      if (!quote || timestamps.length === 0) throw new Error("No 5m bars available");
      for (let i = 0; i < timestamps.length; i++) {
        const o = quote.open?.[i];
        const h = quote.high?.[i];
        const l = quote.low?.[i];
        const c = quote.close?.[i];
        if (typeof o !== "number" || typeof h !== "number" || typeof l !== "number" || typeof c !== "number" || c <= 0) {
          continue;
        }
        const { date, timeEt, totalMinutes } = parseEtMinutes(timestamps[i]);
        bars.push({
          ts: timestamps[i],
          date,
          timeEt,
          totalMinutes,
          open: Number(o.toFixed(2)),
          high: Number(h.toFixed(2)),
          low: Number(l.toFixed(2)),
          close: Number(c.toFixed(2)),
          volume: typeof quote.volume?.[i] === "number" ? quote.volume[i] : 10_000,
          sma34: Number(c.toFixed(2)),
        });
      }
    }
  }

  bars.sort((a, b) => a.ts - b.ts);

  // Causal 34-bar SMA across ordered bars
  for (let i = 0; i < bars.length; i++) {
    const startIdx = Math.max(0, i - 33);
    let sum = 0;
    for (let k = startIdx; k <= i; k++) sum += bars[k].close;
    bars[i].sma34 = Number((sum / (i - startIdx + 1)).toFixed(2));
  }

  return bars;
}

async function runLiveParityAudit() {
  // Prevent any outbound Discord dispatch during backtest
  const prevWebhook = process.env.DISCORD_WEBHOOK_URL;
  const prevHyperionWebhook = process.env.HYPERION_DISCORD_WEBHOOK_URL;
  const prevCacheEnv = process.env.HYPERION_CACHE_DIR;
  const prevRole = process.env.HYPERION_EXECUTION_ROLE;

  delete process.env.DISCORD_WEBHOOK_URL;
  delete process.env.HYPERION_DISCORD_WEBHOOK_URL;
  process.env.HYPERION_EXECUTION_ROLE = "follower";

  const tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hyperion-live-parity-audit-"));
  process.env.HYPERION_CACHE_DIR = tempCacheDir;

  try {
    const args = process.argv.slice(2);
    const ticker = (args.find((a) => a.startsWith("--ticker="))?.split("=")[1] || "SPY")
      .trim()
      .toUpperCase();
    const days = Math.max(
      1,
      Number(args.find((a) => a.startsWith("--days="))?.split("=")[1] || "10")
    );
    const slippagePerSide = Math.max(
      0,
      Number(args.find((a) => a.startsWith("--slippage="))?.split("=")[1] || "0.01")
    );
    const exitEvalMode = (args.find((a) => a.startsWith("--exit-mode="))?.split("=")[1] ||
      "hybrid_intrabar") as ExitEvalMode;
    const targetDateArg =
      args.find((a) => a.startsWith("--date="))?.split("=")[1] ||
      args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));

    const allBars = await loadBars(ticker, days, targetDateArg);
    const byDay = new Map<string, ReplayBar[]>();
    for (const bar of allBars) {
      const bounds = getSessionBoundsEt(bar.date);
      if (bar.totalMinutes >= bounds.rthOpenMins && bar.totalMinutes <= bounds.eodFlatMins) {
        if (!byDay.has(bar.date)) byDay.set(bar.date, []);
        byDay.get(bar.date)!.push(bar);
      }
    }

    const sortedDates = Array.from(byDay.keys()).sort();
    const selectedDates = targetDateArg
      ? sortedDates.filter((d) => d === targetDateArg)
      : sortedDates.slice(-days);

    console.log("================================================================================");
    console.log(`  HYPERION LIVE-PARITY WALK-FORWARD AUDIT (${ticker} | ${selectedDates.length} RTH sessions)`);
    console.log(`  Exit Mode: ${exitEvalMode} | Slippage: +${(slippagePerSide * 100).toFixed(1)}%/side`);
    console.log("================================================================================\n");

    const rows: BacktestTradeRow[] = [];
    let outlayViolations = 0;
    let qtyViolations = 0;
    let prevDayClose: number | undefined;

    for (const date of selectedDates) {
      const sessionBars = byDay.get(date)!;
      if (sessionBars.length < 5) continue;

      resetPersistenceMemCachesForTests();
      saveTradeStore({
        date,
        activePositions: {},
        closedPositions: [],
        alerts: [],
        prevSpotPrices: prevDayClose ? { [ticker]: prevDayClose } : {},
      });

      const unifiedBars = sessionBars.map((b) => ({
        timestampMs: b.ts * 1000,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      }));
      const sessionFlow = computeBarFlowGammaVwapSeries(
        sessionBars.map((b) => ({
          timestamp: b.ts,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
        }))
      );

      for (let idx = 1; idx < sessionBars.length; idx++) {
        const bar = sessionBars[idx];
        const prevBar = sessionBars[idx - 1];
        const flowSnap = sessionFlow[idx];

        const hasRecordedWalls =
          typeof bar.callWall === "number" &&
          bar.callWall > 0 &&
          typeof bar.putWall === "number" &&
          bar.putWall > 0 &&
          typeof bar.zeroGamma === "number" &&
          bar.zeroGamma > 0;
        const chainMode: ChainMode = hasRecordedWalls ? "LIVE_GEX" : "NO_LIVE_CHAIN";

        const atmIv = estimateDynamicAtmIv(unifiedBars, idx);
        const contracts = buildBsOptionChain({
          ticker,
          date,
          barTsSec: bar.ts,
          spot: bar.close,
          atmIv,
        });

        await evaluateTradeSignals({
          ticker,
          spotPrice: bar.close,
          prevSpotPrice: prevBar.close,
          callWall: hasRecordedWalls ? bar.callWall! : 0,
          putWall: hasRecordedWalls ? bar.putWall! : 0,
          zeroGamma: hasRecordedWalls ? bar.zeroGamma! : 0,
          zeroDteCallWall: hasRecordedWalls ? bar.callWall! : undefined,
          zeroDtePutWall: hasRecordedWalls ? bar.putWall! : undefined,
          zeroDteZeroGamma: hasRecordedWalls ? bar.zeroGamma! : undefined,
          priorClose: prevDayClose ?? sessionBars[0].open,
          premarketFlowVwap: sessionBars[0].open,
          nowEt: new Date(bar.ts * 1000),
          isHistoricalBackfill: false,
          contracts,
          contractsAlreadyAnchored: true,
          hasLiveStructuralWalls: hasRecordedWalls,
          chainMode,
          exitEvalMode,
          executionMode: "PAPER_SHADOW",
          latest5mCandle: {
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
          },
        });
      }

      const endStore = loadTradeStore(date);
      for (const cp of endStore.closedPositions) {
        if (cp.ticker !== ticker) continue;
        const entryAsk = cp.optionAsk ?? cp.btoOptionMid ?? 0;
        const exitBid = cp.closedOptionBid ?? cp.closedOptionMid ?? 0;
        if (entryAsk <= 0 || exitBid <= 0) continue;

        const qty = cp.contractsQty || 1;
        const effEntry = Number((entryAsk * (1 + slippagePerSide)).toFixed(4));
        const effExit = Number(Math.max(0.01, exitBid * (1 - slippagePerSide)).toFixed(4));
        const outlay = Number((effEntry * 100 * qty).toFixed(2));
        const pnlDollars = Number(((effExit - effEntry) * 100 * qty).toFixed(2));
        const optionPnlPct = Number((((effExit - effEntry) / effEntry) * 100).toFixed(1));
        const rMultiple = Number((optionPnlPct / 45).toFixed(2));

        if (cp.totalOutlay > 100.01) outlayViolations++;
        if (qty > 2) qtyViolations++;

        rows.push({
          date,
          ticker,
          setup: cp.setupName,
          chainMode: cp.chainMode ?? "NO_LIVE_CHAIN",
          contract: cp.contractLabel,
          contractsQty: qty,
          outlay,
          entryTimeEt: cp.openedAt || "",
          exitTimeEt: cp.closedAt || "",
          entrySpot: cp.btoSpotPrice,
          exitSpot: cp.closedSpotPrice ?? cp.btoSpotPrice,
          entryAsk,
          exitBid,
          effEntry,
          effExit,
          optionPnlPct,
          pnlDollars,
          rMultiple,
          exitReason: cp.exitReason || "CLOSED",
        });
      }

      prevDayClose = sessionBars[sessionBars.length - 1].close;
    }

    let grossWin = 0;
    let grossLoss = 0;
    let equity = 0;
    let peak = 0;
    let maxDd = 0;
    let sumR = 0;
    let wins = 0;

    for (const r of rows) {
      if (r.pnlDollars > 0) {
        wins++;
        grossWin += r.pnlDollars;
      } else {
        grossLoss += Math.abs(r.pnlDollars);
      }
      sumR += r.rMultiple;
      equity += r.pnlDollars;
      if (equity > peak) peak = equity;
      maxDd = Math.max(maxDd, peak - equity);
    }

    const n = rows.length;
    const wr = n > 0 ? (wins / n) * 100 : 0;
    const expR = n > 0 ? sumR / n : 0;
    const pf = grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : grossWin > 0 ? "INF" : "0.00";

    if (rows.length > 0) {
      console.log("| Date       | BTO      | STC      | Chain         | Contract          | Entry  | Exit   | PnL %   | R-Mult | Exit Reason                        |");
      console.log("|------------|----------|----------|---------------|-------------------|--------|--------|---------|--------|------------------------------------|");
      for (const r of rows) {
        console.log(
          `| ${r.date} | ${r.entryTimeEt.padEnd(8)} | ${r.exitTimeEt.padEnd(8)} | ${r.chainMode.padEnd(13)} | ${r.contract.slice(0, 17).padEnd(17)} | $${r.effEntry.toFixed(2).padStart(5)} | $${r.effExit.toFixed(2).padStart(5)} | ${(r.optionPnlPct >= 0 ? "+" : "") + r.optionPnlPct.toFixed(1).padStart(5)}% | ${(r.rMultiple >= 0 ? "+" : "") + r.rMultiple.toFixed(2).padStart(5)}R | ${r.exitReason.slice(0, 34).padEnd(34)} |`
        );
      }
      console.log("");
    }

    console.log(`Trades: ${n} | WR: ${wr.toFixed(1)}% | E[R]: ${expR >= 0 ? "+" : ""}${expR.toFixed(3)}R | Net PnL: ${equity >= 0 ? "+" : ""}$${equity.toFixed(2)} | PF: ${pf} | MaxDD: $${maxDd.toFixed(2)}`);
    console.log(`Outlay Violations (> $100): ${outlayViolations} | Qty Violations: ${qtyViolations}`);

    if (outlayViolations > 0 || qtyViolations > 0) {
      process.exit(1);
    }
  } finally {
    if (prevCacheEnv === undefined) delete process.env.HYPERION_CACHE_DIR;
    else process.env.HYPERION_CACHE_DIR = prevCacheEnv;
    if (prevWebhook !== undefined) process.env.DISCORD_WEBHOOK_URL = prevWebhook;
    if (prevHyperionWebhook !== undefined) process.env.HYPERION_DISCORD_WEBHOOK_URL = prevHyperionWebhook;
    if (prevRole === undefined) delete process.env.HYPERION_EXECUTION_ROLE;
    else process.env.HYPERION_EXECUTION_ROLE = prevRole;
    try {
      fs.rmSync(tempCacheDir, { recursive: true, force: true });
    } catch {}
  }
}

runLiveParityAudit().catch((err) => {
  console.error("Live-parity audit failed:", err);
  process.exit(1);
});
