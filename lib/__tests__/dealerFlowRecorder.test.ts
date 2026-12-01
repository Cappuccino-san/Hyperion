import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  computeNearSpot0DteAggregates,
  computeSkew25Delta,
  getDealerFlowTapeStats,
  recordDealerFlowTapeSnapshot,
  resetDealerFlowRecorderMemoryForTests,
  resolveDealerFlowTapeDir,
  selectQuotedContractSnapshots,
  type DealerFlowTapeRecord,
} from "../dealerFlowRecorder";
import {
  createEmptySessionLedger,
  resetPersistenceMemCachesForTests,
  writeSessionLedgerSync,
} from "../persistenceStore";
import type { NormalizedOptionContract } from "../optionsExposure";
import type { OpraPrintAdapter } from "../zeroFlowFilter";

const tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hyperion-tape-test-"));
const prevCacheEnv = process.env.HYPERION_CACHE_DIR;
process.env.HYPERION_CACHE_DIR = tempCacheDir;

function cleanTapeDir() {
  const tapeDir = resolveDealerFlowTapeDir(tempCacheDir);
  if (fs.existsSync(tapeDir)) {
    fs.rmSync(tapeDir, { recursive: true, force: true });
  }
}

beforeEach(() => {
  resetDealerFlowRecorderMemoryForTests();
  resetPersistenceMemCachesForTests();
  cleanTapeDir();
});

after(() => {
  resetDealerFlowRecorderMemoryForTests();
  resetPersistenceMemCachesForTests();
  if (prevCacheEnv === undefined) delete process.env.HYPERION_CACHE_DIR;
  else process.env.HYPERION_CACHE_DIR = prevCacheEnv;
  try {
    fs.rmSync(tempCacheDir, { recursive: true, force: true });
  } catch {}
});

function buildSampleChain(params: {
  sessionDate: string;
  nextExpDate: string;
  spot: number;
  callVol0: number;
  putVol0: number;
  callOi0: number;
  putOi0: number;
  atmIv: number;
  put25Iv: number;
  call25Iv: number;
}): NormalizedOptionContract[] {
  const {
    sessionDate,
    nextExpDate,
    spot,
    callVol0,
    putVol0,
    callOi0,
    putOi0,
    atmIv,
    put25Iv,
    call25Iv,
  } = params;

  return [
    // 0DTE ATM Call (within ±2%)
    {
      symbol: `SPY${sessionDate.replace(/-/g, "").slice(2)}C00600000`,
      expiration: sessionDate,
      optionType: "C",
      strike: spot,
      openInterest: callOi0,
      volume: callVol0,
      iv: atmIv,
      delta: 0.48,
      gamma: 0.05,
      vega: 0.12,
      theta: -1.1,
      percentChange: 0,
      bid: 2.4,
      ask: 2.5,
      last: 2.45,
      quoteSource: "TRADIER_LIVE",
    },
    // 0DTE 25Δ Call (within ±2%, also qualifies as SMALL_ACCOUNT ask <= $1.00)
    {
      symbol: `SPY${sessionDate.replace(/-/g, "").slice(2)}C00605000`,
      expiration: sessionDate,
      optionType: "C",
      strike: spot + 5,
      openInterest: Math.round(callOi0 * 0.5),
      volume: 1000,
      iv: call25Iv,
      delta: 0.25,
      gamma: 0.03,
      vega: 0.08,
      theta: -0.7,
      percentChange: 0,
      bid: 0.72,
      ask: 0.78,
      last: 0.75,
      quoteSource: "TRADIER_LIVE",
    },
    // 0DTE ATM Put (within ±2%)
    {
      symbol: `SPY${sessionDate.replace(/-/g, "").slice(2)}P00600000`,
      expiration: sessionDate,
      optionType: "P",
      strike: spot,
      openInterest: putOi0,
      volume: putVol0,
      iv: atmIv,
      delta: -0.49,
      gamma: 0.05,
      vega: 0.12,
      theta: -1.1,
      percentChange: 0,
      bid: 2.35,
      ask: 2.45,
      last: 2.4,
      quoteSource: "TRADIER_LIVE",
    },
    // 0DTE 25Δ Put (within ±2%, SMALL_ACCOUNT ask <= $1.00)
    {
      symbol: `SPY${sessionDate.replace(/-/g, "").slice(2)}P00595000`,
      expiration: sessionDate,
      optionType: "P",
      strike: spot - 5,
      openInterest: Math.round(putOi0 * 0.5),
      volume: 800,
      iv: put25Iv,
      delta: -0.25,
      gamma: 0.03,
      vega: 0.08,
      theta: -0.75,
      percentChange: 0,
      bid: 0.8,
      ask: 0.86,
      last: 0.83,
      quoteSource: "TRADIER_LIVE",
    },
    // Far-OTM 0DTE Call (> 2% away from spot: must be EXCLUDED from ±2% near-spot aggregates!)
    {
      symbol: `SPY${sessionDate.replace(/-/g, "").slice(2)}C00630000`,
      expiration: sessionDate,
      optionType: "C",
      strike: spot + 30, // +5% away
      openInterest: 50_000,
      volume: 99_000,
      iv: 0.35,
      delta: 0.02,
      gamma: 0.005,
      vega: 0.01,
      theta: -0.05,
      percentChange: 0,
      bid: 0.02,
      ask: 0.04,
      last: 0.03,
      quoteSource: "TRADIER_LIVE",
    },
    // 1DTE Near-ATM Call + Put (for atmIv1Dte and 1_2DTE quotedContracts)
    {
      symbol: `SPY${nextExpDate.replace(/-/g, "").slice(2)}C00600000`,
      expiration: nextExpDate,
      optionType: "C",
      strike: spot,
      openInterest: 15_000,
      volume: 4_000,
      iv: atmIv + 0.015,
      delta: 0.47,
      gamma: 0.035,
      vega: 0.18,
      theta: -0.8,
      percentChange: 0,
      bid: 3.4,
      ask: 3.5,
      last: 3.45,
      quoteSource: "TRADIER_LIVE",
    },
    {
      symbol: `SPY${nextExpDate.replace(/-/g, "").slice(2)}P00590000`,
      expiration: nextExpDate,
      optionType: "P",
      strike: spot - 10,
      openInterest: 12_000,
      volume: 3_000,
      iv: put25Iv + 0.01,
      delta: -0.22,
      gamma: 0.02,
      vega: 0.12,
      theta: -0.5,
      percentChange: 0,
      bid: 0.88,
      ask: 0.94,
      last: 0.91,
      quoteSource: "TRADIER_LIVE",
    },
  ];
}

test("1. Strict RTH gating (zero off-hours writes) & 60-second JSONL append dedup", () => {
  const sessionDate = "2026-11-24"; // Regular Tuesday (EST = UTC-5)
  const nextExpDate = "2026-11-25";
  const contracts = buildSampleChain({
    sessionDate,
    nextExpDate,
    spot: 600,
    callVol0: 5000,
    putVol0: 4000,
    callOi0: 10000,
    putOi0: 8000,
    atmIv: 0.18,
    put25Iv: 0.22,
    call25Iv: 0.16,
  });

  // 09:15 ET (pre-market) -> rejected
  const preMktMs = Date.parse("2026-11-24T14:15:00Z");
  const rPre = recordDealerFlowTapeSnapshot({ ticker: "SPY", spotPrice: 600, contracts, nowMs: preMktMs });
  assert.equal(rPre.written, false);
  assert.equal(rPre.skippedReason, "OUTSIDE_RTH");

  // 16:00 ET (post-close) -> rejected
  const postMktMs = Date.parse("2026-11-24T21:00:00Z");
  const rPost = recordDealerFlowTapeSnapshot({ ticker: "SPY", spotPrice: 600, contracts, nowMs: postMktMs });
  assert.equal(rPost.written, false);
  assert.equal(rPost.skippedReason, "OUTSIDE_RTH");

  // 10:00:00 ET -> written
  const t1Ms = Date.parse("2026-11-24T15:00:00Z");
  const r1 = recordDealerFlowTapeSnapshot({ ticker: "SPY", spotPrice: 600, contracts, nowMs: t1Ms });
  assert.equal(r1.written, true);
  assert.equal(r1.record?.deltas.hasPrior, false);
  assert.equal(r1.record?.opraFlow, null);

  // 10:00:45 ET (only 45s later) -> deduped!
  const rDup = recordDealerFlowTapeSnapshot({ ticker: "SPY", spotPrice: 600.5, contracts, nowMs: t1Ms + 45_000 });
  assert.equal(rDup.written, false);
  assert.equal(rDup.skippedReason, "DEDUP_INTERVAL");

  // 10:01:00 ET (60s later) -> appended cleanly as line 2!
  const r2 = recordDealerFlowTapeSnapshot({ ticker: "SPY", spotPrice: 601, contracts, nowMs: t1Ms + 60_000 });
  assert.equal(r2.written, true);
  assert.equal(r2.record?.deltas.hasPrior, true);
  assert.equal(r2.record?.deltas.dtSec, 60);

  const lines = fs.readFileSync(r1.filePath!, "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
});

test("2. Exact ±2% near-spot aggregation, 25Δ skew math, quotedContracts tiers & snapshot-delta math (including restart recovery)", () => {
  const sessionDate = "2026-11-24";
  const nextExpDate = "2026-11-25";
  const chain1 = buildSampleChain({
    sessionDate,
    nextExpDate,
    spot: 600,
    callVol0: 5000,
    putVol0: 4000,
    callOi0: 10000,
    putOi0: 8000,
    atmIv: 0.18,
    put25Iv: 0.22,
    call25Iv: 0.16,
  });

  // Verify ±2% excludes far-OTM strike 630 (+5% away, volume 99,000!)
  const agg1 = computeNearSpot0DteAggregates(chain1, 600, sessionDate);
  assert.equal(agg1.callVol0Dte, 6000); // 5000 (600C) + 1000 (605C); 630C (99000) excluded!
  assert.equal(agg1.putVol0Dte, 4800); // 4000 (600P) + 800 (595P)
  assert.ok(agg1.callGex0Dte > 0);
  assert.ok(agg1.putGex0Dte < 0);

  // Verify 25Δ skew = 0.22 - 0.16 = +0.06
  const skew1 = computeSkew25Delta(chain1, sessionDate);
  assert.equal(skew1, 0.06);

  // Verify quotedContracts captures NEAR_ATM and SMALL_ACCOUNT across 0DTE and 1_2DTE
  const quoted = selectQuotedContractSnapshots(chain1, sessionDate);
  assert.ok(quoted.some((q) => q.dteBucket === "0DTE" && q.tier === "NEAR_ATM" && q.type === "C" && q.strike === 600));
  assert.ok(quoted.some((q) => q.dteBucket === "0DTE" && q.tier === "SMALL_ACCOUNT" && q.type === "C" && q.ask <= 1.0));
  assert.ok(quoted.some((q) => q.dteBucket === "0DTE" && q.tier === "SMALL_ACCOUNT" && q.type === "P" && q.ask <= 1.0));
  assert.ok(quoted.some((q) => q.dteBucket === "1_2DTE" && q.tier === "NEAR_ATM" && q.type === "C"));
  assert.ok(quoted.some((q) => q.dteBucket === "1_2DTE" && q.tier === "SMALL_ACCOUNT" && q.type === "P" && q.ask <= 1.0));

  // Record snapshot 1 at 10:00 ET
  const t1Ms = Date.parse("2026-11-24T15:00:00Z");
  const r1 = recordDealerFlowTapeSnapshot({ ticker: "SPY", spotPrice: 600, contracts: chain1, nowMs: t1Ms });
  assert.equal(r1.written, true);

  // Simulate process restart by wiping in-memory prior cache -> recorder must recover prior line from disk!
  resetDealerFlowRecorderMemoryForTests();

  const chain2 = buildSampleChain({
    sessionDate,
    nextExpDate,
    spot: 600,
    callVol0: 7500, // +2500 call vol
    putVol0: 4500,  // +500 put vol -> dNetCallPutVol0Dte = +2000
    callOi0: 12000, // +2000 OI -> higher callGex0Dte
    putOi0: 8000,
    atmIv: 0.20,    // +0.02 atmIv0Dte
    put25Iv: 0.25,  // skew2 = 0.25 - 0.16 = +0.09 -> dSkew25d = +0.03
    call25Iv: 0.16,
  });

  const mockOpra: OpraPrintAdapter = {
    providerName: "TestOpra",
    getWindowSummary: ({ startTsSec, endTsSec }) => ({
      windowStartTs: startTsSec,
      windowEndTs: endTsSec,
      totalContracts: 500,
      askSideContracts: 350,
      bidSideContracts: 100,
      midOrCrossContracts: 50,
      sweepContracts: 120,
      callAskPremiumDollars: 250_000,
      putAskPremiumDollars: 50_000,
      callBidPremiumDollars: 30_000,
      putBidPremiumDollars: 40_000,
    }),
  };

  const r2 = recordDealerFlowTapeSnapshot({
    ticker: "SPY",
    spotPrice: 600,
    contracts: chain2,
    nowMs: t1Ms + 90_000,
    opraAdapter: mockOpra,
  });
  assert.equal(r2.written, true);
  const rec2 = r2.record as DealerFlowTapeRecord;
  assert.equal(rec2.deltas.hasPrior, true);
  assert.equal(rec2.deltas.dtSec, 90);
  assert.equal(rec2.deltas.dCallVol0Dte, 2500);
  assert.equal(rec2.deltas.dPutVol0Dte, 500);
  assert.equal(rec2.deltas.dNetCallPutVol0Dte, 2000);
  assert.ok(rec2.deltas.dCallGex0Dte > 0);
  assert.equal(rec2.deltas.dPutGex0Dte, 0);
  assert.ok(Math.abs((rec2.deltas.dAtmIv0Dte ?? 0) - 0.02) < 1e-4);
  assert.ok(Math.abs((rec2.deltas.dSkew25d ?? 0) - 0.03) < 1e-4);
  assert.equal(rec2.opraFlow?.sweepContracts, 120);
  assert.equal(rec2.dataSource, "TRADIER_LIVE");
});

test("3. Non-pruning isolation (persistenceStore never removes dealer-flow-tape/) & health stats reporting", () => {
  const oldTapeDir = resolveDealerFlowTapeDir(tempCacheDir);
  fs.mkdirSync(oldTapeDir, { recursive: true });
  const oldFile = path.join(oldTapeDir, "2025-01-15-IWM.jsonl");
  fs.writeFileSync(
    oldFile,
    JSON.stringify({ ts: 1736953200, sessionDateEt: "2025-01-15", ticker: "IWM", dataSource: "CBOE_MARKET_DATA", spotPrice: 220 }) + "\n",
    "utf8"
  );

  // Trigger persistenceStore ledger write (which invokes reapStaleFiles across tempCacheDir)
  const ledger = createEmptySessionLedger("2026-11-24");
  writeSessionLedgerSync(ledger);

  // Verify old tape file survived untouched!
  assert.equal(fs.existsSync(oldFile), true, "dealer-flow-tape archive must NEVER be pruned");

  // Record a today snapshot and verify getDealerFlowTapeStats
  const tMs = Date.parse("2026-11-24T15:30:00Z");
  const contracts = buildSampleChain({
    sessionDate: "2026-11-24",
    nextExpDate: "2026-11-25",
    spot: 600,
    callVol0: 1000,
    putVol0: 1000,
    callOi0: 2000,
    putOi0: 2000,
    atmIv: 0.17,
    put25Iv: 0.21,
    call25Iv: 0.16,
  });
  recordDealerFlowTapeSnapshot({ ticker: "QQQ", spotPrice: 600, contracts, nowMs: tMs });

  const stats = getDealerFlowTapeStats({ todayDateEt: "2026-11-24" });
  assert.equal(stats.sessionsRecorded, 2); // 2025-01-15 + 2026-11-24
  assert.equal(stats.snapshotsToday, 1);
  assert.deepEqual(stats.tickersCovered, ["IWM", "QQQ"]);
  assert.equal(stats.dataSource, "TRADIER_LIVE");
  assert.ok(stats.lastRecordedAt !== null);
});

test("4. Fail-safe isolation: zero errors on malformed chains, NaN fields, or empty arrays", () => {
  const tMs = Date.parse("2026-11-24T16:00:00Z");
  const malformed = [
    null,
    undefined,
    { strike: NaN, optionType: "C", expiration: "2026-11-24" },
    { strike: -50, optionType: "P", expiration: "bad-date" },
    { strike: 600, optionType: "X", expiration: "2026-11-24" },
    { strike: 600, optionType: "C", expiration: "2026-11-24", iv: NaN, delta: Infinity, gamma: -1, volume: NaN, openInterest: NaN },
  ] as unknown as NormalizedOptionContract[];

  const res = recordDealerFlowTapeSnapshot({
    ticker: "IWM",
    spotPrice: 250,
    contracts: malformed,
    nowMs: tMs,
  });
  assert.equal(res.written, true);
  assert.equal(res.record?.ticker, "IWM");
  assert.equal(Number.isFinite(res.record?.netGex), true);
  assert.equal(Number.isFinite(res.record?.netVex), true);
  assert.equal(Number.isFinite(res.record?.netCharm), true);

  // Invalid spot returns cleanly without throwing
  const badSpot = recordDealerFlowTapeSnapshot({
    ticker: "SPY",
    spotPrice: NaN,
    contracts: [],
    nowMs: tMs,
  });
  assert.equal(badSpot.written, false);
  assert.equal(badSpot.skippedReason, "INVALID_INPUT");
});
