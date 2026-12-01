/**
 * Live Dealer-Flow Tape Coverage, Quote-Lag Quality & Causal Feature-IC Readiness Audit
 *
 * Scans `${HYPERION_CACHE_DIR || ".cache"}/dealer-flow-tape/*.jsonl` for SPY, QQQ, and IWM.
 * - Always reports per-ticker session counts, completeness %, quote-lag quality, data source,
 *   and readiness status toward the 10-session IC milestone (and 60-session promotion milestone).
 * - Once >= 10 sessions exist, computes strictly causal intra-session 15m / 30m / 60m
 *   Spearman Rank IC (with Newey-West HAC t-stats) for every dealer-flow feature
 *   (`netVex`, `netCharm`, `hedgingFlowPerPtM`, `dNetCallPutVol0Dte`, `dSkew25d`,
 *   `liveWallSkew`, `opraFlow`) against both underlying spot returns AND real recorded
 *   `quotedContracts` Ask-in -> Bid-out executable option returns.
 *
 * Usage:
 *   npx tsx scripts/auditDealerFlowTape.ts
 */

import fs from "fs";
import path from "path";
import {
  DEALER_FLOW_TAPE_TICKERS,
  resolveDealerFlowTapeDir,
  type DealerFlowTapeRecord,
} from "../lib/dealerFlowRecorder";

const MIN_SESSIONS_FOR_IC = 10;
const TARGET_PROMOTION_SESSIONS = 60;
const EXPECTED_SNAPSHOTS_PER_FULL_RTH = 390; // 1 snapshot/min across 09:30-16:00 ET

function rankArray(vals: number[]): number[] {
  const n = vals.length;
  const idx = Array.from({ length: n }, (_, i) => i);
  idx.sort((a, b) => vals[a] - vals[b]);
  const ranks = new Array<number>(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && vals[idx[j + 1]] === vals[idx[i]]) j++;
    const avg = 0.5 * (i + j) + 1;
    for (let k = i; k <= j; k++) ranks[idx[k]] = avg;
    i = j + 1;
  }
  return ranks;
}

function computeSpearmanHac(
  xs: number[],
  ys: number[],
  hacLag: number
): { ic: number; tStat: number; n: number } {
  const n = xs.length;
  if (n < 30) return { ic: 0, tStat: 0, n };
  const rx = rankArray(xs);
  const ry = rankArray(ys);
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) { mx += rx[i]; my += ry[i]; }
  mx /= n; my /= n;
  let vx = 0, vy = 0;
  for (let i = 0; i < n; i++) { vx += (rx[i] - mx) ** 2; vy += (ry[i] - my) ** 2; }
  if (vx <= 1e-12 || vy <= 1e-12) return { ic: 0, tStat: 0, n };
  const sx = Math.sqrt(vx / n);
  const sy = Math.sqrt(vy / n);

  const z = new Array<number>(n);
  let ic = 0;
  for (let i = 0; i < n; i++) {
    const zi = ((rx[i] - mx) / sx) * ((ry[i] - my) / sy);
    z[i] = zi;
    ic += zi;
  }
  ic /= n;

  const L = Math.min(hacLag, Math.floor(n / 4));
  let g0 = 0;
  for (let i = 0; i < n; i++) g0 += (z[i] - ic) ** 2;
  g0 /= n;
  let lrv = g0;
  for (let lag = 1; lag <= L; lag++) {
    const w = 1 - lag / (L + 1);
    let g = 0;
    for (let i = lag; i < n; i++) g += (z[i] - ic) * (z[i - lag] - ic);
    lrv += 2 * w * (g / n);
  }
  const se = Math.sqrt(Math.max(1e-12, lrv) / n);
  return { ic, tStat: ic / se, n };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)));
  return sorted[idx];
}

function loadTapeRecords(tapeDir: string): Map<string, Map<string, DealerFlowTapeRecord[]>> {
  // ticker -> sessionDateEt -> sorted records
  const byTicker = new Map<string, Map<string, DealerFlowTapeRecord[]>>();
  if (!fs.existsSync(tapeDir)) return byTicker;

  const files = fs.readdirSync(tapeDir).filter((f) => f.endsWith(".jsonl")).sort();
  for (const file of files) {
    const m = file.match(/^(\d{4}-\d{2}-\d{2})-([A-Z0-9._-]+)\.jsonl$/);
    if (!m) continue;
    const [, fileDate, fileTicker] = m;
    const fullPath = path.join(tapeDir, file);
    let raw = "";
    try {
      raw = fs.readFileSync(fullPath, "utf8");
    } catch {
      continue;
    }
    const records: DealerFlowTapeRecord[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as DealerFlowTapeRecord;
        if (typeof parsed.ts === "number" && parsed.spotPrice > 0) {
          records.push(parsed);
        }
      } catch {
        // Ignore corrupt line
      }
    }
    if (records.length === 0) continue;
    records.sort((a, b) => a.ts - b.ts);

    let tickerMap = byTicker.get(fileTicker);
    if (!tickerMap) {
      tickerMap = new Map();
      byTicker.set(fileTicker, tickerMap);
    }
    tickerMap.set(fileDate, records);
  }
  return byTicker;
}

function findForwardRecord(
  session: DealerFlowTapeRecord[],
  startIdx: number,
  horizonMin: number
): DealerFlowTapeRecord | null {
  const targetTs = session[startIdx].ts + horizonMin * 60;
  const maxAllowedTs = targetTs + 180; // within +3 min tolerance
  for (let j = startIdx + 1; j < session.length; j++) {
    if (session[j].ts >= targetTs) {
      return session[j].ts <= maxAllowedTs ? session[j] : null;
    }
  }
  return null;
}

/**
 * Computes signed Ask-in -> Bid-out forward option return spread (Call return minus Put return)
 * on the exact recorded `occ` contracts at `t` vs `t + h`, measuring real tradable option alpha.
 */
function computeExecutableOptionReturnSpread(
  curr: DealerFlowTapeRecord,
  fwd: DealerFlowTapeRecord
): number | null {
  const pickTierRet = (optType: "C" | "P"): number | null => {
    // Prefer SMALL_ACCOUNT 0DTE, fallback to NEAR_ATM 0DTE or 1_2DTE
    const entry =
      curr.quotedContracts.find((q) => q.type === optType && q.dteBucket === "0DTE" && q.tier === "SMALL_ACCOUNT") ??
      curr.quotedContracts.find((q) => q.type === optType && q.dteBucket === "0DTE" && q.tier === "NEAR_ATM") ??
      curr.quotedContracts.find((q) => q.type === optType && q.tier === "NEAR_ATM");
    if (!entry || !(entry.ask > 0)) return null;
    const exit = fwd.quotedContracts.find((q) => q.occ === entry.occ);
    if (!exit || !(exit.bid > 0)) return null;
    return (exit.bid - entry.ask) / entry.ask;
  };

  const callRet = pickTierRet("C");
  const putRet = pickTierRet("P");
  if (callRet !== null && putRet !== null) {
    return callRet - putRet; // > 0 favors LONG CALL, < 0 favors LONG PUT after real Bid-Ask friction!
  }
  return null;
}

function extractDealerFeatures(r: DealerFlowTapeRecord): Record<string, number | null> {
  const wallSpan = r.callWall > r.putWall && r.putWall > 0 ? r.callWall - r.putWall : 0;
  const liveWallSkew =
    wallSpan > 0 ? ((r.callWall - r.spotPrice) - (r.spotPrice - r.putWall)) / wallSpan : null;
  const opraImbalance =
    r.opraFlow && r.opraFlow.callAskPremiumDollars + r.opraFlow.putAskPremiumDollars > 0
      ? (r.opraFlow.callAskPremiumDollars - r.opraFlow.putAskPremiumDollars) /
        (r.opraFlow.callAskPremiumDollars + r.opraFlow.putAskPremiumDollars)
      : null;

  return {
    netVex: Number.isFinite(r.netVex) ? r.netVex : null,
    netCharm: Number.isFinite(r.netCharm) ? r.netCharm : null,
    hedgingFlowPerPtM: Number.isFinite(r.hedgingFlowPerPtM) ? r.hedgingFlowPerPtM : null,
    dNetCallPutVol0Dte: r.deltas?.hasPrior ? r.deltas.dNetCallPutVol0Dte : null,
    dSkew25d: r.deltas?.hasPrior ? r.deltas.dSkew25d : null,
    liveWallSkew,
    opraFlow: opraImbalance,
  };
}

function main() {
  const tapeDir = resolveDealerFlowTapeDir();
  console.log("=====================================================================================================");
  console.log("HYPERION LIVE DEALER-FLOW TAPE AUDIT & FEATURE-IC READINESS REPORT");
  console.log(`Tape Directory: ${tapeDir}`);
  console.log("=====================================================================================================");

  const byTicker = loadTapeRecords(tapeDir);
  const allTickers = Array.from(
    new Set([...DEALER_FLOW_TAPE_TICKERS, ...Array.from(byTicker.keys())])
  );

  let totalSessionsUnion = new Set<string>();
  let totalSnapshots = 0;

  console.log("\n1. RECORDING COVERAGE & QUOTE-LAG QUALITY BY TICKER:");
  console.log(
    "Ticker | Sessions | Snapshots | Avg/Sess (Compl%) | Stale% | MedLag% | P95Lag% | OPRA% | Source            | Date Range"
  );
  console.log(
    "-------+----------+-----------+-------------------+--------+---------+---------+-------+-------------------+----------------------"
  );

  for (const ticker of allTickers) {
    const sessMap = byTicker.get(ticker);
    if (!sessMap || sessMap.size === 0) {
      console.log(
        `${ticker.padEnd(6)} |        0 |         0 |     0.0 (  0.0%)  |   0.0% |  0.000% |  0.000% |  0.0% | NONE              | (awaiting 09:30 ET)`
      );
      continue;
    }

    const dates = Array.from(sessMap.keys()).sort();
    dates.forEach((d) => totalSessionsUnion.add(d));
    let snaps = 0;
    let staleCnt = 0;
    let opraCnt = 0;
    const lags: number[] = [];
    const sources = new Set<string>();

    for (const arr of Array.from(sessMap.values())) {
      for (const r of arr) {
        snaps++;
        if (r.isStale) staleCnt++;
        if (r.opraFlow !== null) opraCnt++;
        if (Number.isFinite(r.quoteLagPct)) lags.push(r.quoteLagPct);
        sources.add(r.dataSource);
      }
    }
    totalSnapshots += snaps;
    lags.sort((a, b) => a - b);
    const avgPerSess = snaps / dates.length;
    const complPct = Math.min(100, (avgPerSess / EXPECTED_SNAPSHOTS_PER_FULL_RTH) * 100);
    const stalePct = (staleCnt / Math.max(1, snaps)) * 100;
    const opraPct = (opraCnt / Math.max(1, snaps)) * 100;
    const medLag = percentile(lags, 0.5);
    const p95Lag = percentile(lags, 0.95);
    const srcStr = Array.from(sources).join("/").slice(0, 17);
    const dateRange = `${dates[0]}..${dates[dates.length - 1]}`;

    console.log(
      `${ticker.padEnd(6)} | ${String(dates.length).padStart(8)} | ${String(snaps).padStart(9)} | ${avgPerSess.toFixed(1).padStart(7)} (${complPct.toFixed(1).padStart(5)}%)  | ${stalePct.toFixed(1).padStart(5)}% | ${medLag.toFixed(3).padStart(6)}% | ${p95Lag.toFixed(3).padStart(6)}% | ${opraPct.toFixed(1).padStart(4)}% | ${srcStr.padEnd(17)} | ${dateRange}`
    );
  }

  const sessCount = totalSessionsUnion.size;
  console.log("\n2. RESEARCH READINESS STATUS:");
  console.log(
    `  • Recorded RTH Sessions: ${sessCount} / ${MIN_SESSIONS_FOR_IC} (IC Discovery Gate) | ${sessCount} / ${TARGET_PROMOTION_SESSIONS} (Production Promotion Gate)`
  );
  console.log(`  • Total Recorded Snapshots: ${totalSnapshots}`);

  if (sessCount < MIN_SESSIONS_FOR_IC) {
    console.log(
      `  • Status: ACCUMULATING (${MIN_SESSIONS_FOR_IC - sessCount} more RTH sessions needed before causal Dealer-Flow IC study unlocks).`
    );
    console.log("  • Verification: Tape directory schema, JSONL reader, and IC harness are armed and ready.");
    return;
  }

  // -------------------------------------------------------------------------
  // CAUSAL FORWARD 15m / 30m / 60m SPEARMAN RANK IC (ONCE >= 10 SESSIONS EXIST)
  // -------------------------------------------------------------------------
  console.log("\n=====================================================================================================");
  console.log("3. CAUSAL DEALER-FLOW FEATURE IC (15m / 30m / 60m, POOLED ACROSS RECORDED TICKERS, NEWEY-WEST HAC)");
  console.log("   Target A: Forward Spot Return | Target B: Executable Option Bid/Ask Return Spread (Call - Put)");
  console.log("=====================================================================================================");

  const featNames = [
    "netVex",
    "netCharm",
    "hedgingFlowPerPtM",
    "dNetCallPutVol0Dte",
    "dSkew25d",
    "liveWallSkew",
    "opraFlow",
  ] as const;
  const horizons = [
    { min: 15, lag: 18 },
    { min: 30, lag: 34 },
    { min: 60, lag: 64 },
  ] as const;

  const fmtCell = (ic: number, t: number, n: number) =>
    n < 30 ? "   N/A (<30)   " : `${ic >= 0 ? "+" : ""}${ic.toFixed(3)} (${t >= 0 ? "+" : ""}${t.toFixed(2)})`.padStart(15);

  for (const targetKind of ["SPOT", "OPTION_NBBO"] as const) {
    console.log(`\n--- TARGET: ${targetKind === "SPOT" ? "Forward Underlying Spot Return" : "Live Recorded quotedContracts Ask-in -> Bid-out Spread (Call - Put)"} ---`);
    console.log("Feature            |   15m IC (HAC t) |   30m IC (HAC t) |   60m IC (HAC t) |  30m N");
    console.log("-------------------+------------------+------------------+------------------+-------");

    for (const fname of featNames) {
      const cells: string[] = [];
      let n30 = 0;
      for (const h of horizons) {
        const xs: number[] = [];
        const ys: number[] = [];
        for (const sessMap of Array.from(byTicker.values())) {
          for (const sess of Array.from(sessMap.values())) {
            for (let i = 0; i < sess.length; i++) {
              const r = sess[i];
              const fv = extractDealerFeatures(r)[fname];
              if (fv === null || !Number.isFinite(fv)) continue;
              const fwd = findForwardRecord(sess, i, h.min);
              if (!fwd) continue;
              const y =
                targetKind === "SPOT"
                  ? (fwd.spotPrice - r.spotPrice) / r.spotPrice
                  : computeExecutableOptionReturnSpread(r, fwd);
              if (y === null || !Number.isFinite(y)) continue;
              xs.push(fv);
              ys.push(y);
            }
          }
        }
        const m = computeSpearmanHac(xs, ys, h.lag);
        if (h.min === 30) n30 = m.n;
        cells.push(fmtCell(m.ic, m.tStat, m.n));
      }
      console.log(`${fname.padEnd(18)} | ${cells.join(" | ")} | ${String(n30).padStart(6)}`);
    }
  }
}

main();
