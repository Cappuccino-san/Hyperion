import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import {
  countNyseTradingDaysBetween,
  ENTRY_CUTOFF_MINS,
  getSessionBoundsEt,
  isNyseHoliday,
  isValid1To2TradingDayExpiration,
  isWithinEntryWindow,
} from "../gaiaSessionGuards";
import {
  formatExpirationHuman,
  selectSmallAccountContract,
} from "../execution/contractRouter";
import { isVerticalSpreadsAllowed } from "../positionSizer";
import {
  DEFAULT_WATCH_TICKERS,
  getRuntimeExecutionMode,
  isAllowedAutonomousTicker,
  rankCrossTickerCandidatesByNetEv,
  resetRuntimeExecutionModeOverride,
  runPostMarketGovernanceChecks,
} from "../liveBotDaemon";
import {
  DISCORD_ALLOWED_TICKERS,
  isDiscordTickerAllowed,
} from "../execution/discordGateway";
import { POST as postDiscordRoute } from "../../app/api/discord/route";
import { evaluatePortfolioGovernor } from "../execution/portfolioGovernor";
import {
  evaluateBtoCandidateSetup,
  MAX_BTO_ENTRY_LAG_MINS,
  updateFlowTriggerTracker,
} from "../execution/signalScoring";
import { getFlowVwapCrossLagMins } from "../execution/scoring/flowTriggerTracker";
import {
  evaluateBtoCandidatePreview,
  loadTradeStore,
  saveTradeStore,
} from "../tradeSignalEngine";
import {
  classifyMarketRegime,
  DEFAULT_PRIOR_STRENGTH_M,
  getNeutralDefaultAlphaPriors,
  MIN_BUCKET_SAMPLES,
  scoreSetupExpectancy,
} from "../alphaScorer";
import {
  cloneDefaultAlphaPriors,
  evaluateDealerFlowTapeGraduation,
  evaluateLiveCircuitBreaker,
  evaluatePromotionReadiness,
  runPostMarketAttribution,
  type AttributionBar,
} from "../agenticSupervisor";
import { resetPersistenceMemCachesForTests } from "../persistenceStore";
import type { NormalizedOptionContract } from "../optionsExposure";
import type { DailyTradeStore, OptionTradePosition } from "../execution/types";
import type { FlowGammaVwapSnapshot } from "../flowGammaVwap";

function withTempCacheDir<T>(fn: (tmpDir: string) => Promise<T> | T): Promise<T> {
  const prev = process.env.HYPERION_CACHE_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hyperion-stage4-test-"));
  process.env.HYPERION_CACHE_DIR = tmpDir;
  resetPersistenceMemCachesForTests();
  return Promise.resolve()
    .then(() => fn(tmpDir))
    .finally(() => {
      resetPersistenceMemCachesForTests();
      resetRuntimeExecutionModeOverride();
      if (prev === undefined) delete process.env.HYPERION_CACHE_DIR;
      else process.env.HYPERION_CACHE_DIR = prev;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
}

function makeContract(
  overrides: Partial<NormalizedOptionContract> & {
    ticker?: string;
    strike: number;
    expiration: string;
    optionType: "C" | "P";
  }
): NormalizedOptionContract {
  const { ticker = "SPY", strike, expiration, optionType, ...rest } = overrides;
  const expCompact = expiration.replace(/-/g, "").slice(2);
  const strikeCode = String(Math.round(strike * 1000)).padStart(8, "0");
  return {
    symbol: `${ticker}${expCompact}${optionType}${strikeCode}`,
    strike,
    expiration,
    optionType,
    bid: 0.68,
    ask: 0.70,
    last: 0.69,
    volume: 12_000,
    openInterest: 10_000,
    iv: 0.16,
    delta: optionType === "C" ? 0.36 : -0.36,
    gamma: 0.045,
    vega: 0.08,
    theta: -0.14,
    percentChange: 0,
    quoteSource: "TRADIER_LIVE",
    ...rest,
  };
}

function makeFlowSnap(overrides: Partial<FlowGammaVwapSnapshot> = {}): FlowGammaVwapSnapshot {
  const spot = overrides.spot ?? 656.0;
  const vwap = overrides.flowVwap ?? 655.3;
  return {
    timestamp: overrides.timestamp ?? 1795445100,
    spot,
    flowVwap: vwap,
    upper1s: vwap + 1.5,
    lower1s: vwap - 1.5,
    upper2s: vwap + 3.0,
    lower2s: vwap - 3.0,
    upper1Sigma: vwap + 1.5,
    lower1Sigma: vwap - 1.5,
    upper2Sigma: vwap + 3.0,
    lower2Sigma: vwap - 3.0,
    sigma: 1.5,
    variance: 2.25,
    cumGammaWeight: 100,
    totalWeight: 100,
    signedGammaAcceleration: 0,
    count: 10,
    ceilingShareChi: 0.72,
    impulseChi: 0.72,
    pecletNumber: 2.2,
    impulsePeclet: 2.2,
    netFluxJ: 1.4,
    deltaChi6Bar: 0.08,
    deltaImpulseChi6Bar: 0.08,
    deltaNetFlux6Bar: 0.25,
    gammaRegime: "NEGATIVE_GAMMA",
    bandSignal: null,
    atr5m: 1.2,
    ...overrides,
  };
}

function makeClosedTrade(overrides: Partial<OptionTradePosition> = {}): OptionTradePosition {
  const outlay = overrides.totalOutlay ?? 70;
  const pnlPct = overrides.pnlOptionPct ?? 30;
  const entryAsk = Number((outlay / 100).toFixed(2));
  const exitBid = Number(Math.max(0.01, entryAsk * (1 + pnlPct / 100)).toFixed(2));
  return {
    id: overrides.id ?? `pos-${Math.random().toString(36).slice(2, 8)}`,
    ticker: overrides.ticker ?? "SPY",
    contractType: overrides.contractType ?? "CALL",
    contractLabel: overrides.contractLabel ?? "SPY 261124 657C",
    strike: overrides.strike ?? 657,
    expiration: overrides.expiration ?? "2026-11-24",
    setupName: overrides.setupName ?? "Gaia Advection Breakout",
    status: "CLOSED",
    btoSpotPrice: overrides.btoSpotPrice ?? 655.5,
    btoOptionMid: entryAsk,
    btoOptionAsk: entryAsk,
    optionAsk: entryAsk,
    modeledEntryAsk: overrides.modeledEntryAsk ?? entryAsk,
    contractsQty: 1,
    remainingQty: 0,
    totalOutlay: outlay,
    target1Spot: 658.5,
    target2Spot: 661.0,
    stopLossSpot: 654.0,
    openedAt: "09:45 AM",
    openedTs: overrides.openedTs ?? 1795445100,
    closedAt: "10:15 AM",
    closedTs: overrides.closedTs ?? 1795446900,
    closedSpotPrice: 658.0,
    closedOptionMid: exitBid,
    closedOptionBid: exitBid,
    pnlOptionPct: pnlPct,
    exitReason: overrides.exitReason ?? "PROFIT_LOCK",
    ...overrides,
  };
}

// ============================================================================
// 1A. FRIDAY / HOLIDAY TRADING-DAY 1–2DTE SELECTION & VERTICAL DISABLE
// ============================================================================

test("Stage 4 (1A): Friday -> Monday (3 cal = 1 td) & Thu-before-Good-Friday -> Monday (4 cal = 1 td), 0DTE/expired rejected, verticals disabled", async () => {
  // 1. Friday 2026-11-13 -> Monday 2026-11-16 (3 calendar days = 1 trading day)
  assert.equal(countNyseTradingDaysBetween("2026-11-13", "2026-11-16"), 1);
  assert.equal(isValid1To2TradingDayExpiration("2026-11-13", "2026-11-16"), true);
  assert.equal(isValid1To2TradingDayExpiration("2026-11-13", "2026-11-17"), true); // 2 trading days
  assert.equal(isValid1To2TradingDayExpiration("2026-11-13", "2026-11-18"), false); // 3 trading days (> 2)
  assert.equal(isValid1To2TradingDayExpiration("2026-11-13", "2026-11-13"), false); // 0DTE rejected
  assert.equal(isValid1To2TradingDayExpiration("2026-11-13", "2026-11-12"), false); // expired rejected

  const friFmt = formatExpirationHuman("2026-11-16", "2026-11-13");
  assert.equal(friFmt.tradingDte, 1);
  assert.equal(friFmt.calendarDte, 3);
  assert.equal(friFmt.dte, 1);

  const fridayPicked = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "CALL",
    spotPrice: 655,
    target1Spot: 658,
    target2Spot: 660,
    stopLossSpot: 653.5,
    nowEt: new Date("2026-11-13T15:15:00Z"), // Fri 10:15 AM EST
    contractsAlreadyAnchored: true,
    dataSource: "TRADIER_LIVE",
    contracts: [
      makeContract({ strike: 656, expiration: "2026-11-12", optionType: "C", bid: 0.50, ask: 0.52 }), // expired
      makeContract({ strike: 656, expiration: "2026-11-13", optionType: "C", bid: 0.55, ask: 0.57 }), // 0DTE
      makeContract({ strike: 656, expiration: "2026-11-16", optionType: "C", bid: 0.72, ask: 0.75 }), // Mon = 1 td
    ],
  });
  assert.ok(fridayPicked, "Friday must select Monday (3 cal days = 1 trading day)");
  assert.equal(fridayPicked.expiration, "2026-11-16");
  assert.equal(fridayPicked.tradingDte, 1);
  assert.equal(fridayPicked.calendarDte, 3);
  assert.ok(Number.isFinite(fridayPicked.taylorNetEv), "taylorNetEv must be returned for 4B ranking");

  // 2. Thursday 2026-04-02 before Good Friday 2026-04-03 -> Monday 2026-04-06 (4 calendar days = 1 trading day)
  assert.equal(isNyseHoliday("2026-04-03"), true, "2026-04-03 Good Friday must be NYSE holiday");
  assert.equal(countNyseTradingDaysBetween("2026-04-02", "2026-04-06"), 1);
  assert.equal(isValid1To2TradingDayExpiration("2026-04-02", "2026-04-06"), true);

  const preGoodFridayPicked = await selectSmallAccountContract({
    ticker: "QQQ",
    contractType: "CALL",
    spotPrice: 540,
    target1Spot: 543,
    target2Spot: 545,
    stopLossSpot: 538.5,
    nowEt: new Date("2026-04-02T14:15:00Z"), // Thu 10:15 AM EDT
    contractsAlreadyAnchored: true,
    dataSource: "TRADIER_LIVE",
    contracts: [
      makeContract({ ticker: "QQQ", strike: 541, expiration: "2026-04-02", optionType: "C", bid: 0.60, ask: 0.62 }), // 0DTE
      makeContract({ ticker: "QQQ", strike: 541, expiration: "2026-04-03", optionType: "C", bid: 0.62, ask: 0.64 }), // Good Friday (holiday)
      makeContract({ ticker: "QQQ", strike: 541, expiration: "2026-04-06", optionType: "C", bid: 0.74, ask: 0.76 }), // Mon = 1 td
    ],
  });
  assert.ok(preGoodFridayPicked, "Thursday before Good Friday must select Monday (4 cal days = 1 trading day)");
  assert.equal(preGoodFridayPicked.expiration, "2026-04-06");
  assert.equal(preGoodFridayPicked.tradingDte, 1);
  assert.equal(preGoodFridayPicked.calendarDte, 4);

  // 3. Same-day 0DTE & expired strictly rejected even when sub-$1.00 and liquid
  const rejectedZeroAndExpired = await selectSmallAccountContract({
    ticker: "IWM",
    contractType: "CALL",
    spotPrice: 230,
    target1Spot: 231.5,
    target2Spot: 232.5,
    stopLossSpot: 229.2,
    nowEt: new Date("2026-11-13T15:15:00Z"),
    contractsAlreadyAnchored: true,
    dataSource: "TRADIER_LIVE",
    contracts: [
      makeContract({ ticker: "IWM", strike: 230.5, expiration: "2026-11-12", optionType: "C", bid: 0.45, ask: 0.48 }),
      makeContract({ ticker: "IWM", strike: 230.5, expiration: "2026-11-13", optionType: "C", bid: 0.50, ask: 0.52 }),
    ],
  });
  assert.equal(rejectedZeroAndExpired, null, "0DTE and expired contracts must strictly return null");

  // 4. $2 Vertical debit spreads disabled by default & never emitted by live routing
  assert.equal(isVerticalSpreadsAllowed({}), false);
  assert.equal(isVerticalSpreadsAllowed({ HYPERION_EXECUTION_MODE: "PAPER_SHADOW" }), false);
  const noVerticalFallback = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "CALL",
    spotPrice: 655,
    target1Spot: 658,
    target2Spot: 660,
    stopLossSpot: 653.5,
    nowEt: new Date("2026-11-13T15:15:00Z"),
    contractsAlreadyAnchored: true,
    dataSource: "TRADIER_LIVE",
    contracts: [
      makeContract({ strike: 655, expiration: "2026-11-16", optionType: "C", bid: 1.48, ask: 1.52, delta: 0.50 }),
      makeContract({ strike: 657, expiration: "2026-11-16", optionType: "C", bid: 1.02, ask: 1.05, delta: 0.34 }),
    ],
  });
  assert.equal(noVerticalFallback, null, "Live router must NOT fall back to $2 vertical debit spreads when single-legs > $0.99");
});

// ============================================================================
// 2A. ALLOWLIST (SPY, QQQ, IWM ALLOWED; NVDA/TSLA/AAPL/META BLOCKED)
// ============================================================================

test("Stage 4 (2A): Allowlist admits SPY/QQQ/IWM and strictly rejects NVDA/TSLA/AAPL/META across daemon, gateway, and /api/discord", async () => {
  assert.deepEqual(Array.from(DEFAULT_WATCH_TICKERS), ["SPY", "QQQ", "IWM"]);
  assert.deepEqual(Array.from(DISCORD_ALLOWED_TICKERS), ["SPY", "QQQ", "IWM"]);

  for (const okTicker of ["SPY", "QQQ", "IWM"]) {
    assert.equal(isAllowedAutonomousTicker(okTicker), true);
    assert.equal(isDiscordTickerAllowed(okTicker), true);
  }
  for (const badTicker of ["NVDA", "TSLA", "AAPL", "META"]) {
    assert.equal(isAllowedAutonomousTicker(badTicker), false);
    assert.equal(isDiscordTickerAllowed(badTicker), false);
  }

  const prevAdminToken = process.env.HYPERION_ADMIN_TOKEN;
  process.env.HYPERION_ADMIN_TOKEN = "stage4-allowlist-token";
  try {
    for (const sym of ["SPY", "QQQ", "IWM"]) {
      const res = await postDiscordRoute(
        new NextRequest("http://localhost:3000/api/discord", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-hyperion-admin-token": "stage4-allowlist-token",
          },
          body: JSON.stringify({ dryRun: true, ticker: sym, action: "BUY_TO_OPEN", spotPrice: 500 }),
        })
      );
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.success, true);
      assert.equal(body.validated, true);
    }

    for (const sym of ["NVDA", "TSLA"]) {
      const res = await postDiscordRoute(
        new NextRequest("http://localhost:3000/api/discord", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-hyperion-admin-token": "stage4-allowlist-token",
          },
          body: JSON.stringify({ dryRun: true, ticker: sym, action: "BUY_TO_OPEN", spotPrice: 200 }),
        })
      );
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.ignored, true);
    }
  } finally {
    if (prevAdminToken === undefined) delete process.env.HYPERION_ADMIN_TOKEN;
    else process.env.HYPERION_ADMIN_TOKEN = prevAdminToken;
  }
});

// ============================================================================
// 3A. MORNING-SESSION ENTRY WINDOW (< 12:00 ET) & STRICT FLOW VWAP CROSS LAG <= 15m
// ============================================================================

test("Stage 4 (3A): Entry window admits 09:35–11:59 ET & blocks >= 12:00 ET (11:30 ET half-day); strict VWAP cross <= 15m admitted & > 15m blocked", () => {
  const regDate = "2026-11-23";
  assert.equal(ENTRY_CUTOFF_MINS, 720);
  const bounds = getSessionBoundsEt(regDate);
  assert.equal(bounds.entryStartMins, 575);
  assert.equal(bounds.entryCutoffMins, 720);

  // Morning window (09:35-11:59 ET) admitted; 12:00 ET+ strictly blocked
  assert.equal(isWithinEntryWindow(575, regDate), true); // 09:35 ET
  assert.equal(isWithinEntryWindow(605, regDate), true); // 10:05 ET
  assert.equal(isWithinEntryWindow(719, regDate), true); // 11:59 ET
  assert.equal(isWithinEntryWindow(720, regDate), false); // 12:00 ET blocked

  // Early-close half-day (Black Friday) caps at 11:30 ET (690)
  const bfBounds = getSessionBoundsEt("2026-11-27");
  assert.equal(bfBounds.entryCutoffMins, 690);
  assert.equal(isWithinEntryWindow(689, "2026-11-27"), true);
  assert.equal(isWithinEntryWindow(690, "2026-11-27"), false);

  // Portfolio governor enforces exact same < 12:00 ET cutoff across SPY/QQQ/IWM
  const emptyStore: DailyTradeStore = {
    date: regDate,
    activePositions: {},
    closedPositions: [],
    alerts: [],
    prevSpotPrices: {},
  };
  const morningGov = evaluatePortfolioGovernor({
    store: emptyStore,
    nowTs: Math.floor(Date.parse("2026-11-23T15:35:00Z") / 1000), // 10:35 EST
    etTotalMinutes: 635,
    sessionDate: regDate,
    candidateDirection: "CALL",
  });
  assert.equal(morningGov.canOpenNewPosition, true, "10:35 ET morning session must be admitted");

  const cutoffGov = evaluatePortfolioGovernor({
    store: emptyStore,
    nowTs: Math.floor(Date.parse("2026-11-23T17:00:00Z") / 1000), // 12:00 EST
    etTotalMinutes: 720,
    sessionDate: regDate,
    candidateDirection: "CALL",
  });
  assert.equal(cutoffGov.canOpenNewPosition, false, "12:00 ET must be strictly blocked");

  // Strict Flow VWAP cross lag <= 15m vs stale > 15m (immune to noisy green/red bar turns)
  assert.equal(MAX_BTO_ENTRY_LAG_MINS, 15);
  const trackerStore: DailyTradeStore = {
    date: regDate,
    activePositions: {},
    closedPositions: [],
    alerts: [],
    prevSpotPrices: {},
  };
  const t0935 = Math.floor(Date.parse("2026-11-23T14:35:00Z") / 1000); // 09:35 EST
  // Bar 0 (09:35): initializes vwapCrossBullTs = t0935 (opening drive lag = 0m <= 15m)
  updateFlowTriggerTracker(
    trackerStore,
    "SPY",
    {
      open: 654.8,
      high: 656.0,
      low: 654.6,
      close: 655.8,
      sma34: 655.0,
      timestamp: t0935,
      flowSnapshot: makeFlowSnap({ timestamp: t0935, spot: 655.8, flowVwap: 655.2 }),
    },
    t0935
  );
  assert.equal(getFlowVwapCrossLagMins(trackerStore, "SPY", "CALL", t0935), 0);

  // Advance 4 bars (20 mins -> 09:55 ET) STAYING strictly above Flow VWAP with a noisy red->green bar turn!
  // bullTs will reset on the green turn, but vwapCrossBullTs MUST NOT reset because close never crossed VWAP.
  const barSequence = [
    { offsetSec: 300, open: 655.8, high: 656.3, low: 655.7, close: 656.2, vwap: 655.3 },
    { offsetSec: 600, open: 656.2, high: 656.3, low: 655.6, close: 655.7, vwap: 655.4 }, // red pullback STILL > VWAP
    { offsetSec: 900, open: 655.7, high: 656.4, low: 655.5, close: 656.3, vwap: 655.4 }, // noisy green turn STILL > VWAP
    { offsetSec: 1200, open: 656.3, high: 656.6, low: 656.1, close: 656.5, vwap: 655.5 }, // +20m since cross!
  ];
  for (const b of barSequence) {
    const ts = t0935 + b.offsetSec;
    updateFlowTriggerTracker(
      trackerStore,
      "SPY",
      {
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        sma34: 655.3,
        timestamp: ts,
        flowSnapshot: makeFlowSnap({ timestamp: ts, spot: b.close, flowVwap: b.vwap }),
      },
      ts
    );
  }
  const t0955 = t0935 + 1200;
  const staleLag = getFlowVwapCrossLagMins(trackerStore, "SPY", "CALL", t0955);
  assert.equal(staleLag, 20, "Noisy green/red turns above VWAP must NOT reset strict vwapCrossBullTs");

  // Evaluate BTO setup at 09:55 ET with stale 20m VWAP cross lag -> MUST BE BLOCKED
  const staleBlocked = evaluateBtoCandidateSetup({
    normalizedTicker: "SPY",
    spotPrice: 656.5,
    prevSpotPrice: 656.3,
    params: {
      ticker: "SPY",
      spotPrice: 656.5,
      callWall: 662,
      putWall: 650,
      zeroGamma: 655,
      hasLiveStructuralWalls: true,
      priorClose: 654.5,
      netGex: -100,
    },
    store: trackerStore,
    latest5mCandle: {
      open: 656.3,
      high: 656.6,
      low: 656.1,
      close: 656.5,
      sma34: 655.3,
      timestamp: t0955,
      flowSnapshot: makeFlowSnap({ timestamp: t0955, spot: 656.5, flowVwap: 655.5 }),
    },
    divergence5m: "BULL",
    divergence30m: "NO",
    etTotalMinutes: 595,
    nowTs: t0955,
    sessionDate: regDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  assert.equal(staleBlocked.candidateBto, null, "Stale > 15m Flow VWAP cross lag must block BTO even after noisy bar turns");

  // Fresh dip below VWAP then genuine upward polarity cross -> lag = 0m <= 15m -> ADMITTED
  const t1000 = t0955 + 300;
  const t1005 = t1000 + 300;
  updateFlowTriggerTracker(
    trackerStore,
    "SPY",
    {
      open: 656.5,
      high: 656.5,
      low: 655.1,
      close: 655.3, // <= VWAP 655.5
      sma34: 655.3,
      timestamp: t1000,
      flowSnapshot: makeFlowSnap({ timestamp: t1000, spot: 655.3, flowVwap: 655.5 }),
    },
    t1000
  );
  updateFlowTriggerTracker(
    trackerStore,
    "SPY",
    {
      open: 655.3,
      high: 656.4,
      low: 655.2,
      close: 656.2, // > VWAP 655.6 -> fresh bullish VWAP polarity cross!
      sma34: 655.4,
      timestamp: t1005,
      flowSnapshot: makeFlowSnap({ timestamp: t1005, spot: 656.2, flowVwap: 655.6 }),
    },
    t1005
  );
  assert.equal(getFlowVwapCrossLagMins(trackerStore, "SPY", "CALL", t1005), 0);

  const freshAdmitted = evaluateBtoCandidateSetup({
    normalizedTicker: "SPY",
    spotPrice: 656.2,
    prevSpotPrice: 655.3,
    params: {
      ticker: "SPY",
      spotPrice: 656.2,
      callWall: 662,
      putWall: 650,
      zeroGamma: 655,
      hasLiveStructuralWalls: true,
      priorClose: 654.5,
      netGex: -100,
    },
    store: trackerStore,
    latest5mCandle: {
      open: 655.3,
      high: 656.4,
      low: 655.2,
      close: 656.2,
      sma34: 655.4,
      timestamp: t1005,
      flowSnapshot: makeFlowSnap({ timestamp: t1005, spot: 656.2, flowVwap: 655.6 }),
    },
    divergence5m: "BULL",
    divergence30m: "NO",
    etTotalMinutes: 605,
    nowTs: t1005,
    sessionDate: regDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  assert.equal(freshAdmitted.candidateBto?.contractType, "CALL", "Fresh <= 15m Flow VWAP polarity cross at 10:05 ET must admit BTO");

  // Same fresh setup at >= 12:00 ET (etTotalMinutes = 720) -> MUST BE BLOCKED
  const noonBlocked = evaluateBtoCandidateSetup({
    normalizedTicker: "SPY",
    spotPrice: 656.2,
    prevSpotPrice: 655.3,
    params: {
      ticker: "SPY",
      spotPrice: 656.2,
      callWall: 662,
      putWall: 650,
      zeroGamma: 655,
      hasLiveStructuralWalls: true,
      priorClose: 654.5,
      netGex: -100,
      entryLagMins: 0,
    },
    store: trackerStore,
    latest5mCandle: {
      open: 655.3,
      high: 656.4,
      low: 655.2,
      close: 656.2,
      sma34: 655.4,
      timestamp: t1005,
      flowSnapshot: makeFlowSnap({ timestamp: t1005, spot: 656.2, flowVwap: 655.6 }),
    },
    divergence5m: "BULL",
    divergence30m: "NO",
    etTotalMinutes: 720,
    nowTs: t1005,
    sessionDate: regDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  assert.equal(noonBlocked.candidateBto, null, "BTO at >= 12:00 ET must be strictly blocked");
});

// ============================================================================
// 4B. CROSS-TICKER NetEV(K,T) PRIORITY TIE-BREAKER
// ============================================================================

test("Stage 4 (4B): Cross-ticker NetEV(K,T) tie-breaker picks highest NetEV across SPY/QQQ/IWM (eliminating SPY-first monopoly) with non-mutating preview", async () => {
  // 1. Pure ranking tie-breaker check: IWM > QQQ > SPY -> IWM must win #1 slot
  const ranked = rankCrossTickerCandidatesByNetEv([
    { ticker: "SPY", eligible: true, netEv: 0.42 },
    { ticker: "QQQ", eligible: true, netEv: 0.68 },
    { ticker: "IWM", eligible: true, netEv: 0.91 },
  ]);
  assert.deepEqual(
    ranked.map((r) => r.ticker),
    ["IWM", "QQQ", "SPY"],
    "Highest NetEV(K,T) must win global single slot regardless of SPY-first polling order"
  );

  // Ineligible or NaN candidates are excluded cleanly
  const filtered = rankCrossTickerCandidatesByNetEv([
    { ticker: "SPY", eligible: false, netEv: 5.0 },
    { ticker: "QQQ", eligible: true, netEv: Number.NaN },
    { ticker: "IWM", eligible: true, netEv: 0.55 },
  ]);
  assert.deepEqual(filtered.map((r) => r.ticker), ["IWM"]);

  // 2. End-to-end non-mutating evaluateBtoCandidatePreview across SPY, QQQ, IWM on the same 5m bar
  await withTempCacheDir(async () => {
    const date = "2026-11-23";
    const nextExp = "2026-11-24";
    const barTs = Math.floor(Date.parse("2026-11-23T14:55:00Z") / 1000); // 09:55 EST (inside < 12:00 ET morning window)
    saveTradeStore({
      date,
      activePositions: {},
      closedPositions: [],
      alerts: [],
      prevSpotPrices: { SPY: 655.2, QQQ: 540.2, IWM: 230.1 },
    });

    const previews = await Promise.all([
      // SPY: modest room / wider spread -> lower NetEV
      evaluateBtoCandidatePreview({
        ticker: "SPY",
        spotPrice: 656.0,
        prevSpotPrice: 655.2,
        callWall: 659.5,
        putWall: 650.0,
        zeroGamma: 655.0,
        hasLiveStructuralWalls: true,
        priorClose: 654.5,
        netGex: -100,
        nowEt: new Date(barTs * 1000),
        contractsAlreadyAnchored: true,
        dataSource: "TRADIER_LIVE",
        contracts: [
          makeContract({
            ticker: "SPY",
            strike: 657,
            expiration: nextExp,
            optionType: "C",
            bid: 0.78,
            ask: 0.88,
            delta: 0.30,
            gamma: 0.03,
            theta: -0.18,
          }),
        ],
        latest5mCandle: {
          open: 655.3,
          high: 656.1,
          low: 655.2,
          close: 656.0,
          sma34: 655.4,
          timestamp: barTs,
          flowSnapshot: makeFlowSnap({ timestamp: barTs, spot: 656.0, flowVwap: 655.5, atr5m: 1.0 }),
        },
      }),
      // QQQ: tight spread + large wall room + strong delta/gamma -> highest NetEV!
      evaluateBtoCandidatePreview({
        ticker: "QQQ",
        spotPrice: 541.0,
        prevSpotPrice: 540.2,
        callWall: 549.0,
        putWall: 535.0,
        zeroGamma: 540.0,
        hasLiveStructuralWalls: true,
        priorClose: 539.5,
        netGex: -120,
        nowEt: new Date(barTs * 1000),
        contractsAlreadyAnchored: true,
        dataSource: "TRADIER_LIVE",
        contracts: [
          makeContract({
            ticker: "QQQ",
            strike: 542,
            expiration: nextExp,
            optionType: "C",
            bid: 0.64,
            ask: 0.65,
            delta: 0.42,
            gamma: 0.06,
            theta: -0.10,
          }),
        ],
        latest5mCandle: {
          open: 540.3,
          high: 541.1,
          low: 540.2,
          close: 541.0,
          sma34: 540.4,
          timestamp: barTs,
          flowSnapshot: makeFlowSnap({ timestamp: barTs, spot: 541.0, flowVwap: 540.5, atr5m: 1.1 }),
        },
      }),
      // IWM: intermediate NetEV
      evaluateBtoCandidatePreview({
        ticker: "IWM",
        spotPrice: 230.5,
        prevSpotPrice: 230.0,
        callWall: 233.5,
        putWall: 228.0,
        zeroGamma: 230.0,
        hasLiveStructuralWalls: true,
        priorClose: 229.8,
        netGex: -80,
        nowEt: new Date(barTs * 1000),
        contractsAlreadyAnchored: true,
        dataSource: "TRADIER_LIVE",
        contracts: [
          makeContract({
            ticker: "IWM",
            strike: 231,
            expiration: nextExp,
            optionType: "C",
            bid: 0.62,
            ask: 0.65,
            delta: 0.36,
            gamma: 0.05,
            theta: -0.12,
          }),
        ],
        latest5mCandle: {
          open: 230.1,
          high: 230.6,
          low: 230.0,
          close: 230.5,
          sma34: 230.2,
          timestamp: barTs,
          flowSnapshot: makeFlowSnap({ timestamp: barTs, spot: 230.5, flowVwap: 230.25, atr5m: 0.55 }),
        },
      }),
    ]);

    const eligible = previews.filter((p) => p.eligible);
    assert.equal(eligible.length, 3, "All 3 tickers should be eligible in preview mode");

    const winner = rankCrossTickerCandidatesByNetEv(previews)[0];
    assert.equal(winner.ticker, "QQQ", "QQQ with highest NetEV(K,T) must beat static SPY-first order");

    // Preview mode must NEVER mutate trade store
    const afterStore = loadTradeStore(date);
    assert.equal(Object.keys(afterStore.activePositions).length, 0, "Preview mode must not open positions");
    assert.equal(afterStore.alerts.length, 0, "Preview mode must not emit alerts");
  });
});

// ============================================================================
// 5A. SAFE DAILY LEARNING, TAPE GRADUATION & AUTO-DEMOTE CIRCUIT BREAKER
// ============================================================================

test("Stage 4 (5A): priorStrengthM=15, neutral bucket lock until N>=15, <=±0.02/day drift in [0.25,1.50], zero blind loss-boost, tape graduation, and LIVE->PAPER_SHADOW circuit breaker", async () => {
  await withTempCacheDir(async (tmpDir) => {
    // 1. priorStrengthM === 15 & MIN_BUCKET_SAMPLES === 15
    assert.equal(DEFAULT_PRIOR_STRENGTH_M, 15);
    assert.equal(MIN_BUCKET_SAMPLES, 15);
    const neutralPriors = getNeutralDefaultAlphaPriors();
    assert.equal(neutralPriors.priorStrengthM, 15);
    assert.equal(cloneDefaultAlphaPriors().priorStrengthM, 15);

    // 2. Bucket locked neutral (50% WR, 0.00R) until N >= 15 real non-backfill trades
    const strongFlow = makeFlowSnap({ spot: 680, flowVwap: 679.2, ceilingShareChi: 0.72, pecletNumber: 2.2, netFluxJ: 2.0 });
    const trendRegime = classifyMarketRegime({
      spotPrice: 680,
      callWall: 688,
      putWall: 672,
      zeroGamma: 679,
      netGex: 12,
      flowSnapshot: strongFlow,
      directionHint: "CALL",
    });

    const n0 = scoreSetupExpectancy({
      direction: "CALL",
      setupName: "Gaia Advection Breakout",
      spotPrice: 680,
      stopLossSpot: 678.5,
      target1Spot: 683.0,
      target2Spot: 686.0,
      callWall: 688,
      putWall: 672,
      zeroGamma: 679,
      flowSnapshot: strongFlow,
      regimeClassification: trendRegime,
      priors: neutralPriors,
      priorSamples: [],
    });

    const n14 = scoreSetupExpectancy({
      direction: "CALL",
      setupName: "Gaia Advection Breakout",
      spotPrice: 680,
      stopLossSpot: 678.5,
      target1Spot: 683.0,
      target2Spot: 686.0,
      callWall: 688,
      putWall: 672,
      zeroGamma: 679,
      flowSnapshot: strongFlow,
      regimeClassification: trendRegime,
      priors: neutralPriors,
      priorSamples: Array.from({ length: 14 }, () => ({ regime: "ZERO_GAMMA_FLIP" as const, won: true, rMultiple: 2.0 })),
    });
    assert.equal(n14.calibratedWinRate, n0.calibratedWinRate, "N=14 (< 15) must remain locked to identical neutral prior as N=0");
    assert.equal(n14.calibratedExpectancyR, n0.calibratedExpectancyR, "N=14 (< 15) expectancy must remain locked to neutral prior");

    const n15 = scoreSetupExpectancy({
      direction: "CALL",
      setupName: "Gaia Advection Breakout",
      spotPrice: 680,
      stopLossSpot: 678.5,
      target1Spot: 683.0,
      target2Spot: 686.0,
      callWall: 688,
      putWall: 672,
      zeroGamma: 679,
      flowSnapshot: strongFlow,
      regimeClassification: trendRegime,
      priors: neutralPriors,
      priorSamples: Array.from({ length: 15 }, () => ({ regime: "ZERO_GAMMA_FLIP" as const, won: true, rMultiple: 2.0 })),
    });
    assert.ok(n15.calibratedWinRate > n0.calibratedWinRate + 15, `N=15 must unlock from neutral prior (got ${n15.calibratedWinRate} vs neutral ${n0.calibratedWinRate})`);
    assert.ok(n15.calibratedExpectancyR > n0.calibratedExpectancyR + 0.5, `N=15 expectancy must unlock from neutral prior (got ${n15.calibratedExpectancyR})`);

    // 3. Per-session weight drift strictly bounded <= ±0.02/day inside [0.25, 1.50] & ZERO blind loss-boost on executedAvgR < 0
    const priorsForDrift = cloneDefaultAlphaPriors();
    const initialWeights = { ...priorsForDrift.featureWeights };
    const baseTs = Math.floor(Date.parse("2026-11-23T14:30:00Z") / 1000);
    const bars: AttributionBar[] = Array.from({ length: 15 }, (_, i) => ({
      ts: baseTs + i * 300,
      open: 655 + i * 0.1,
      high: 655.3 + i * 0.1,
      low: 654.8 + i * 0.1,
      close: 655.1 + i * 0.1,
    }));

    // Zero IC samples (all neutral) + losing executed trade (-1.0R) -> must NOT blindly boost flux/flowVwap weights!
    const neutralSamples = Array.from({ length: 5 }, () => ({
      features: { fluxAlignment: 0.5, flowVwapBand: 0.5, wallRoom: 0.5, kingMagnet: 0.5, mtfDivergence: 0, regimeFit: 0.5 },
      mfeR: 0.5,
      maeR: 0.5,
    }));
    const losingReport = await runPostMarketAttribution({
      sessionDate: "2026-11-23",
      ticker: "SPY",
      bars,
      flowSeries: [],
      executedTrades: [
        makeClosedTrade({ pnlOptionPct: -45, totalOutlay: 70 }),
        makeClosedTrade({ pnlOptionPct: -45, totalOutlay: 70, originBackfill: true }), // excluded!
      ],
      featureSamples: neutralSamples,
      persist: true,
      force: true,
      priorsOverride: priorsForDrift,
      tapeDir: path.join(tmpDir, "empty-tape"),
    });
    assert.equal(losingReport.executedCount, 1, "originBackfill trade must be strictly excluded from attribution");
    assert.ok(losingReport.executedAvgR < 0, "Executed avg R should be negative");
    assert.equal(
      priorsForDrift.featureWeights.fluxAlignment,
      initialWeights.fluxAlignment,
      "Zero blind loss-boost on fluxAlignment when executedAvgR < 0 and IC = 0"
    );
    assert.equal(
      priorsForDrift.featureWeights.flowVwapBand,
      initialWeights.flowVwapBand,
      "Zero blind loss-boost on flowVwapBand when executedAvgR < 0 and IC = 0"
    );

    // Strong IC samples -> drift must still be strictly bounded <= ±0.02/day inside [0.25, 1.50]
    const extremeIcSamples = [
      { features: { fluxAlignment: 0.95, flowVwapBand: 0.95, wallRoom: 0.95, kingMagnet: 0.05, mtfDivergence: 0, regimeFit: 0.95 }, mfeR: 3.0, maeR: 0.1 },
      { features: { fluxAlignment: 0.75, flowVwapBand: 0.75, wallRoom: 0.75, kingMagnet: 0.25, mtfDivergence: 0, regimeFit: 0.75 }, mfeR: 1.5, maeR: 0.2 },
      { features: { fluxAlignment: 0.35, flowVwapBand: 0.35, wallRoom: 0.35, kingMagnet: 0.75, mtfDivergence: 0, regimeFit: 0.35 }, mfeR: 0.3, maeR: 1.0 },
      { features: { fluxAlignment: 0.10, flowVwapBand: 0.10, wallRoom: 0.10, kingMagnet: 0.95, mtfDivergence: 0, regimeFit: 0.10 }, mfeR: 0.1, maeR: 2.0 },
    ];
    const beforeStrong = { ...priorsForDrift.featureWeights };
    await runPostMarketAttribution({
      sessionDate: "2026-11-24",
      ticker: "SPY",
      bars,
      flowSeries: [],
      featureSamples: extremeIcSamples,
      persist: true,
      force: true,
      priorsOverride: priorsForDrift,
      tapeDir: path.join(tmpDir, "empty-tape"),
    });
    for (const [k, nextW] of Object.entries(priorsForDrift.featureWeights) as [keyof typeof beforeStrong, number][]) {
      if (k === "mtfDivergence") continue;
      assert.ok(nextW >= 0.25 && nextW <= 1.50, `Weight ${k}=${nextW} must stay in [0.25, 1.50]`);
      assert.ok(
        Math.abs(nextW - beforeStrong[k]) <= 0.020001,
        `Weight ${k} daily drift |${nextW} - ${beforeStrong[k]}| must be <= 0.02`
      );
    }

    // 4. Tape Graduation Report computes sessions/40 and keeps GEX strictly REGIME-ONLY
    const tapeDir = path.join(tmpDir, "tape");
    fs.mkdirSync(tapeDir, { recursive: true });
    for (const d of ["2026-11-18", "2026-11-19", "2026-11-20"]) {
      const t0 = Math.floor(Date.parse(`${d}T14:35:00Z`) / 1000);
      const lines = Array.from({ length: 16 }, (_, idx) =>
        JSON.stringify({
          ts: t0 + idx * 300,
          ticker: "SPY",
          spotPrice: 650 + idx * 0.2,
          callWall: 658,
          putWall: 644,
          zeroGamma: 649,
          netGex: 100 + idx * 5,
          netVex: 20 + idx,
          netCharm: -5,
          cushionIndex: 0.4,
          hedgingFlowPerPtM: 1.2,
        })
      );
      fs.writeFileSync(path.join(tapeDir, `${d}-SPY.jsonl`), lines.join("\n") + "\n", "utf-8");
    }
    const tapeReport = evaluateDealerFlowTapeGraduation({ tapeDir, tickers: ["SPY"] });
    assert.equal(tapeReport.sessionsRecorded, 3);
    assert.equal(tapeReport.targetSessions, 40);
    assert.equal(tapeReport.featureMode, "REGIME-ONLY");
    assert.equal(tapeReport.readyForManualApproval, false);

    // 5. Circuit breaker auto-demotes LIVE -> PAPER_SHADOW on rolling 10-trade E[R] < -0.15 OR 5-session slippage > 10%
    const losing10 = Array.from({ length: 10 }, (_, i) =>
      makeClosedTrade({ id: `cb-loss-${i}`, pnlOptionPct: -20, closedTs: baseTs + i * 600 }) // -20/45 = -0.44R < -0.15R
    );
    const cbExpectancy = evaluateLiveCircuitBreaker({
      executionMode: "LIVE",
      closedTrades: losing10,
    });
    assert.equal(cbExpectancy.tripped, true);
    assert.equal(cbExpectancy.breachedExpectancy, true);
    assert.equal(cbExpectancy.shouldDemoteToPaperShadow, true);
    assert.equal(cbExpectancy.nextExecutionMode, "PAPER_SHADOW");

    // Backfill trades alone must NEVER trip circuit breaker
    const backfillOnly10 = losing10.map((t) => ({ ...t, originBackfill: true }));
    const cbBackfillIgnored = evaluateLiveCircuitBreaker({
      executionMode: "LIVE",
      closedTrades: backfillOnly10,
    });
    assert.equal(cbBackfillIgnored.tripped, false);
    assert.equal(cbBackfillIgnored.rollingTradeCount, 0);

    // 5-session slippage > 10% trips circuit breaker
    const cbSlippage = evaluateLiveCircuitBreaker({
      executionMode: "LIVE",
      closedTrades: [],
      sessionSlippages: [
        { sessionDate: "2026-11-16", meanSlippagePct: 12.0, sampleCount: 2 },
        { sessionDate: "2026-11-17", meanSlippagePct: 11.5, sampleCount: 2 },
        { sessionDate: "2026-11-18", meanSlippagePct: 10.5, sampleCount: 2 },
        { sessionDate: "2026-11-19", meanSlippagePct: 11.0, sampleCount: 2 },
        { sessionDate: "2026-11-20", meanSlippagePct: 13.0, sampleCount: 2 },
      ],
    });
    assert.equal(cbSlippage.tripped, true);
    assert.equal(cbSlippage.breachedSlippage, true);
    assert.equal(cbSlippage.nextExecutionMode, "PAPER_SHADOW");

    // End-to-end daemon auto-demote runtime executionMode LIVE -> PAPER_SHADOW
    resetRuntimeExecutionModeOverride();
    const losingSession: DailyTradeStore = {
      date: "2026-11-23",
      activePositions: {},
      closedPositions: losing10,
      alerts: [],
      prevSpotPrices: {},
    };
    const govSnap = await runPostMarketGovernanceChecks({
      sessionDate: "2026-11-23",
      executionMode: "LIVE",
      sessions: [losingSession],
      tapeDir,
    });
    assert.equal(govSnap.circuitBreaker.tripped, true);
    assert.equal(govSnap.circuitBreaker.demotedToPaperShadow, true);
    assert.equal(govSnap.executionMode, "PAPER_SHADOW");
    assert.equal(
      getRuntimeExecutionMode({
        HYPERION_EXECUTION_MODE: "LIVE",
        HYPERION_LIVE_ARM_TOKEN: "HYPERION-ARMED-TOKEN-2026-VERIFIED",
      }),
      "PAPER_SHADOW",
      "Runtime execution mode must remain auto-demoted to PAPER_SHADOW after circuit breaker trip"
    );
  });
});

// ============================================================================
// 6A. PROMOTION READINESS GATE
// ============================================================================

test("Stage 4 (6A): Promotion readiness validates 10 consecutive RTH sessions OR >= 15 real shadow trades with E[R] > 0, WR >= 45%, slippage < 10%", () => {
  const tenDates = [
    "2026-11-09",
    "2026-11-10",
    "2026-11-11",
    "2026-11-12",
    "2026-11-13",
    "2026-11-16",
    "2026-11-17",
    "2026-11-18",
    "2026-11-19",
    "2026-11-20",
  ];

  // 1. 10 consecutive RTH sessions with positive E[R], WR >= 45%, slippage < 10% -> READY
  const tenGoodSessions: DailyTradeStore[] = tenDates.map((d, i) => ({
    date: d,
    activePositions: {},
    closedPositions: [
      makeClosedTrade({
        id: `promo-10d-${i}`,
        ticker: i % 3 === 0 ? "SPY" : i % 3 === 1 ? "QQQ" : "IWM",
        pnlOptionPct: i % 2 === 0 ? 45 : -20, // 50% WR, avgR = (+1.0 - 0.44)/2 = +0.28R > 0
        totalOutlay: 70,
        optionAsk: 0.71,
        modeledEntryAsk: 0.70, // ~1.4% slippage < 10%
      }),
    ],
    alerts: [],
    prevSpotPrices: {},
  }));
  const readyBySessions = evaluatePromotionReadiness({
    sessions: tenGoodSessions,
    allowedTickers: ["SPY", "QQQ", "IWM"],
    asOfSessionDate: "2026-11-20",
  });
  assert.equal(readyBySessions.sampleGateMet, true);
  assert.equal(readyBySessions.consecutiveRthSessions, 10);
  assert.equal(readyBySessions.expectancyGateMet, true);
  assert.equal(readyBySessions.winRateGateMet, true);
  assert.equal(readyBySessions.slippageGateMet, true);
  assert.equal(readyBySessions.ready, true);

  // 2. >= 15 real shadow trades in fewer than 10 sessions with E[R] > 0, WR >= 45%, slippage < 10% -> READY
  const fifteenGoodTrades = Array.from({ length: 15 }, (_, i) =>
    makeClosedTrade({
      id: `promo-15t-${i}`,
      ticker: i % 2 === 0 ? "SPY" : "QQQ",
      pnlOptionPct: i < 8 ? 50 : -20, // 8/15 = 53.3% WR >= 45%, positive E[R]
      optionAsk: 0.72,
      modeledEntryAsk: 0.70, // 2.86% slippage < 10%
    })
  );
  const readyByTrades = evaluatePromotionReadiness({
    closedTrades: fifteenGoodTrades,
    allowedTickers: ["SPY", "QQQ", "IWM"],
  });
  assert.equal(readyByTrades.realShadowTrades, 15);
  assert.equal(readyByTrades.sampleGateMet, true);
  assert.equal(readyByTrades.ready, true);

  // 3. Fails cleanly when WR < 45%, OR E[R] <= 0, OR slippage >= 10%, OR < 10 sessions & < 15 trades
  const lowWr = evaluatePromotionReadiness({
    closedTrades: Array.from({ length: 15 }, (_, i) =>
      makeClosedTrade({
        id: `low-wr-${i}`,
        pnlOptionPct: i < 6 ? 120 : -20, // 40% WR (< 45%) despite positive E[R]
      })
    ),
  });
  assert.equal(lowWr.winRateGateMet, false);
  assert.equal(lowWr.ready, false);

  const highSlippage = evaluatePromotionReadiness({
    closedTrades: fifteenGoodTrades.map((t) => ({
      ...t,
      btoOptionAsk: 0.85,
      optionAsk: 0.85,
      modeledEntryAsk: 0.70, // 21.4% slippage >= 10%
    })),
  });
  assert.equal(highSlippage.slippageGateMet, false);
  assert.equal(highSlippage.ready, false);

  const backfillExcluded = evaluatePromotionReadiness({
    closedTrades: fifteenGoodTrades.map((t) => ({ ...t, originBackfill: true })),
  });
  assert.equal(backfillExcluded.realShadowTrades, 0);
  assert.equal(backfillExcluded.ready, false);
});

// ============================================================================
// P0 REGRESSION: NO_LIVE_CHAIN MUST NEVER STARVE CALL SETUPS ON FLAT-OI CHAINS
// ============================================================================

test("Stage 4 (P0 Fix): NO_LIVE_CHAIN with flat-OI chain never synthesizes ATM callWall and admits SPY/QQQ CALL setups inside 09:35-11:59 ET", async () => {
  await withTempCacheDir(async () => {
    const date = "2026-11-23";
    const nextExp = "2026-11-24";
    const barTs = Math.floor(Date.parse("2026-11-23T14:50:00Z") / 1000); // 09:50 EST
    saveTradeStore({
      date,
      activePositions: {},
      closedPositions: [],
      alerts: [],
      prevSpotPrices: { QQQ: 540.2 },
    });

    // Flat-OI chain where ATM call (541C) sits first in strike order — previously tricked
    // populateMissingWallsFromChainForParams into setting callWall=541 (0% room -> blocked 100% of CALLs).
    const flatOiChain: NormalizedOptionContract[] = [
      makeContract({
        ticker: "QQQ",
        strike: 541,
        expiration: nextExp,
        optionType: "C",
        bid: 1.85,
        ask: 1.90,
        delta: 0.50,
        openInterest: 15_000,
        volume: 20_000,
      }),
      makeContract({
        ticker: "QQQ",
        strike: 543,
        expiration: nextExp,
        optionType: "C",
        bid: 0.72,
        ask: 0.75,
        delta: 0.36,
        gamma: 0.05,
        theta: -0.12,
        openInterest: 15_000,
        volume: 20_000,
      }),
    ];

    const preview = await evaluateBtoCandidatePreview({
      ticker: "QQQ",
      spotPrice: 541.0,
      prevSpotPrice: 540.2,
      callWall: 0,
      putWall: 0,
      zeroGamma: 0,
      hasLiveStructuralWalls: false,
      chainMode: "NO_LIVE_CHAIN",
      priorClose: 539.5,
      nowEt: new Date(barTs * 1000),
      contractsAlreadyAnchored: true,
      dataSource: "TRADIER_LIVE",
      contracts: flatOiChain,
      latest5mCandle: {
        open: 540.3,
        high: 541.1,
        low: 540.2,
        close: 541.0,
        sma34: 540.4,
        timestamp: barTs,
        flowSnapshot: makeFlowSnap({ timestamp: barTs, spot: 541.0, flowVwap: 540.5, atr5m: 1.1 }),
      },
    });

    assert.equal(preview.eligible, true, "NO_LIVE_CHAIN QQQ CALL must be admitted without synthetic ATM callWall starvation");
    assert.equal(preview.contractType, "CALL");
    assert.ok(preview.netEv > 0);
  });
});
