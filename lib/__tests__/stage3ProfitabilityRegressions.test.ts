import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  evaluatePortfolioGovernor,
  PORTFOLIO_MAX_DAILY_LOSSES,
  PORTFOLIO_MAX_DAILY_LOSS_DOLLARS,
  CONTINUATION_MIN_PROFIT_PCT,
} from "../execution/portfolioGovernor";
import { evaluateOptionProfitRatchet, PROFIT_LOCK_ARM_PCT, PROFIT_LOCK_FLOOR_PCT } from "../execution/profitRatchet";
import { evaluateOptionRiskStop, STALL_STOP_MINUTES } from "../bracketOrderEngine";
import { evaluateBtoCandidateSetup } from "../execution/signalScoring";
import { evaluateOpeningHorizonAlignment } from "../alphaScorer";
import {
  DELAYED_CBOE_OFFSET_MS,
  reanchorDelayedContractsToSpot,
  computeIntradayThetaPerMinute,
} from "../execution/optionPricing";
import {
  computeTaylorNetPayoff,
  buildNearAtmVerticalDebitSpread,
  isVerticalSpreadsAllowed,
} from "../positionSizer";
import { computeBarFlowGammaVwapSeries } from "../flowGammaVwap";
import { computeOptionsAnalytics, type NormalizedOptionContract } from "../optionsExposure";
import { runPostMarketAttribution, cloneDefaultAlphaPriors } from "../agenticSupervisor";
import { generateDailyPerformanceReport } from "../tradePerformanceEngine";
import { saveTradeStore } from "../execution/ledgerCommit";
import type { DailyTradeStore, OptionTradePosition } from "../execution/types";

function makeClosedPosition(overrides: Partial<OptionTradePosition>): OptionTradePosition {
  return {
    id: overrides.id ?? `pos-${Math.random().toString(36).slice(2, 8)}`,
    ticker: overrides.ticker ?? "SPY",
    contractType: overrides.contractType ?? "CALL",
    contractLabel: overrides.contractLabel ?? "SPY 655C",
    strike: overrides.strike ?? 655,
    expiration: overrides.expiration ?? "2026-11-23",
    setupName: overrides.setupName ?? "Gaia Advection Breakout",
    status: overrides.status ?? "CLOSED",
    btoSpotPrice: overrides.btoSpotPrice ?? 654,
    btoOptionMid: overrides.btoOptionMid ?? 0.6,
    btoOptionAsk: overrides.btoOptionAsk ?? 0.6,
    optionAsk: overrides.optionAsk ?? 0.6,
    contractsQty: 1,
    remainingQty: 0,
    totalOutlay: overrides.totalOutlay ?? 60,
    target1Spot: 657,
    target2Spot: 660,
    stopLossSpot: 652.5,
    openedAt: "09:35 AM",
    openedTs: overrides.openedTs ?? 1795444500,
    closedAt: "09:40 AM",
    closedTs: overrides.closedTs ?? 1795444800,
    closedSpotPrice: 656,
    closedOptionMid: 0.72,
    closedOptionBid: 0.72,
    pnlOptionPct: overrides.pnlOptionPct ?? 20,
    exitReason: overrides.exitReason ?? "PROFIT_LOCK",
    originBackfill: overrides.originBackfill,
  };
}

test("Stage 3 (2A): Portfolio Governor enforces single-slot mutex, 2-loss / -$75 kill-switch, profit-gated continuation (>=+10%), and zero opposite flips", () => {
  const closedTs = Math.floor(Date.parse("2026-11-23T14:40:00Z") / 1000); // 09:40 AM ET
  const baseStore: DailyTradeStore = {
    date: "2026-11-23",
    activePositions: {},
    closedPositions: [],
    alerts: [],
    prevSpotPrices: {},
  };

  // 1. Single-slot mutex across tickers
  const occupied = evaluatePortfolioGovernor({
    store: {
      ...baseStore,
      activePositions: { SPY: makeClosedPosition({ status: "OPEN", ticker: "SPY" }) },
    },
    nowTs: closedTs + 1200,
    etTotalMinutes: 600,
    sessionDate: "2026-11-23",
    candidateDirection: "CALL",
  });
  assert.equal(occupied.canOpenNewPosition, false);
  assert.equal(occupied.blockReason, "ACTIVE_SLOT_OCCUPIED");

  // 2. Kill-switch on >= 2 losses across SPY + QQQ
  assert.equal(PORTFOLIO_MAX_DAILY_LOSSES, 2);
  assert.equal(PORTFOLIO_MAX_DAILY_LOSS_DOLLARS, -75);
  const twoLosses = evaluatePortfolioGovernor({
    store: {
      ...baseStore,
      closedPositions: [
        makeClosedPosition({ ticker: "SPY", pnlOptionPct: -30, totalOutlay: 60 }),
        makeClosedPosition({ ticker: "QQQ", pnlOptionPct: -25, totalOutlay: 60 }),
      ],
    },
    nowTs: closedTs + 1200,
    etTotalMinutes: 600,
    sessionDate: "2026-11-23",
    candidateDirection: "CALL",
  });
  assert.equal(twoLosses.canOpenNewPosition, false);
  assert.equal(twoLosses.isKillSwitchHit, true);
  assert.equal(twoLosses.blockReason, "DAILY_LOSS_KILL_SWITCH");

  // 3. Kill-switch on <= -$75 realized PnL even on 1 loss
  const dollarKill = evaluatePortfolioGovernor({
    store: {
      ...baseStore,
      closedPositions: [
        makeClosedPosition({ ticker: "SPY", pnlOptionPct: -80, totalOutlay: 95 }),
      ],
    },
    nowTs: closedTs + 1200,
    etTotalMinutes: 600,
    sessionDate: "2026-11-23",
    candidateDirection: "CALL",
  });
  assert.equal(dollarKill.canOpenNewPosition, false);
  assert.equal(dollarKill.isKillSwitchHit, true);

  // 4. Profit-gated same-direction continuation: < +10% blocked, >= +10% allowed, opposite flip blocked
  assert.equal(CONTINUATION_MIN_PROFIT_PCT, 10);
  const sub10 = evaluatePortfolioGovernor({
    store: {
      ...baseStore,
      closedPositions: [makeClosedPosition({ contractType: "CALL", pnlOptionPct: 6.0, closedTs })],
    },
    nowTs: closedTs + 1200,
    etTotalMinutes: 600,
    sessionDate: "2026-11-23",
    candidateDirection: "CALL",
  });
  assert.equal(sub10.canOpenNewPosition, false);
  assert.equal(sub10.blockReason, "LEG1_NOT_PROFITABLE_FOR_CONTINUATION");

  const oppositeFlip = evaluatePortfolioGovernor({
    store: {
      ...baseStore,
      closedPositions: [makeClosedPosition({ contractType: "CALL", pnlOptionPct: 25.0, closedTs })],
    },
    nowTs: closedTs + 1200,
    etTotalMinutes: 600,
    sessionDate: "2026-11-23",
    candidateDirection: "PUT",
  });
  assert.equal(oppositeFlip.canOpenNewPosition, false);
  assert.equal(oppositeFlip.blockReason, "DIRECTION_LOCKED");

  const validContinuation = evaluatePortfolioGovernor({
    store: {
      ...baseStore,
      closedPositions: [makeClosedPosition({ contractType: "CALL", pnlOptionPct: 12.0, closedTs })],
    },
    nowTs: closedTs + 1200,
    etTotalMinutes: 600,
    sessionDate: "2026-11-23",
    candidateDirection: "CALL",
  });
  assert.equal(validContinuation.canOpenNewPosition, true);
  assert.equal(validContinuation.isContinuationWindow, true);
});

test("Stage 3 (4A): originBackfill trades excluded from portfolioGovernor, EOD recap, and post-market attribution priors", async () => {
  const backfillLoss1 = makeClosedPosition({ ticker: "SPY", pnlOptionPct: -45, totalOutlay: 88, originBackfill: true });
  const backfillLoss2 = makeClosedPosition({ ticker: "QQQ", pnlOptionPct: -45, totalOutlay: 88, originBackfill: true });
  const store: DailyTradeStore = {
    date: "2026-11-23",
    activePositions: {},
    closedPositions: [backfillLoss1, backfillLoss2],
    alerts: [],
    prevSpotPrices: {},
  };

  // Portfolio governor excludes originBackfill by default
  const gov = evaluatePortfolioGovernor({
    store,
    nowTs: 1795448400,
    etTotalMinutes: 640,
    sessionDate: "2026-11-23",
    candidateDirection: "CALL",
  });
  assert.equal(gov.closedRealCount, 0);
  assert.equal(gov.isKillSwitchHit, false);

  // EOD recap excludes originBackfill
  saveTradeStore(store);
  const recap = generateDailyPerformanceReport("2026-11-23");
  assert.equal(recap.totalTrades, 0, "EOD recap must exclude originBackfill trades");

  // Post-market attribution excludes originBackfill
  const priors = cloneDefaultAlphaPriors();
  const attr = await runPostMarketAttribution({
    sessionDate: "2026-11-23",
    ticker: "SPY",
    bars: [
      { ts: 1795444800, open: 654, high: 655, low: 653.5, close: 654.8, sma34: 654 },
      { ts: 1795445100, open: 654.8, high: 656, low: 654.5, close: 655.6, sma34: 654.2 },
    ],
    flowSeries: [],
    callWall: 660,
    putWall: 648,
    zeroGamma: 652,
    executedTrades: [backfillLoss1],
    candidateSetups: [],
    persist: false,
    priorsOverride: priors,
  });
  assert.equal(
    attr.records.filter((r) => r.wasExecuted).length,
    0,
    "runPostMarketAttribution must exclude originBackfill trades"
  );
});

test("Stage 3 (3A): Hybrid exit convexity disables +50% cap in aligned TREND, keeps +40%->+10% close-only lock, 30m spot stall, and intrabar -45%/+60% protection", () => {
  assert.equal(PROFIT_LOCK_ARM_PCT, 40);
  assert.equal(PROFIT_LOCK_FLOOR_PCT, 10);
  assert.equal(STALL_STOP_MINUTES, 30);

  // 1. No unconditional +50% cap in aligned TREND regime
  const trendRunner = evaluateOptionProfitRatchet({
    isCall: true,
    prevPeakOptionPnlPct: 35,
    adverseOptionPnlPct: 25,
    closeOptionPnlPct: 55,
    favorableOptionPnlPct: 58,
    openOptionPnlPct: 30,
    chi: 0.78,
    netFluxJ: 2.0,
    hasPostEntryBarElapsed: true,
    fluxFlippedAgainst: false,
    isAlignedTrendRegime: true,
    exitEvalMode: "hybrid_intrabar",
  });
  assert.equal(trendRunner.triggered, false, "Aligned TREND must NOT cap runner at +50%");

  // 2. +40% -> +10% lock is close-only (intrabar wick to +6% survives if 5m closes at +18%)
  const closeOnlySurvives = evaluateOptionProfitRatchet({
    isCall: true,
    prevPeakOptionPnlPct: 48,
    adverseOptionPnlPct: 6,
    closeOptionPnlPct: 18,
    favorableOptionPnlPct: 45,
    openOptionPnlPct: 30,
    chi: 0.7,
    netFluxJ: 1.0,
    hasPostEntryBarElapsed: true,
    fluxFlippedAgainst: false,
    isAlignedTrendRegime: true,
    exitEvalMode: "hybrid_intrabar",
  });
  assert.equal(closeOnlySurvives.triggered, false, "PROFIT_LOCK_40 must survive intrabar wick when 5m close > +10%");

  // 3. >= +60% -> +25% runner tier IS enforced intrabar in hybrid_intrabar, and close-only in pure_close_only
  const runnerIntrabar = evaluateOptionProfitRatchet({
    isCall: true,
    prevPeakOptionPnlPct: 68,
    adverseOptionPnlPct: 20,
    closeOptionPnlPct: 35,
    favorableOptionPnlPct: 60,
    openOptionPnlPct: 50,
    chi: 0.72,
    netFluxJ: 1.2,
    hasPostEntryBarElapsed: true,
    fluxFlippedAgainst: false,
    isAlignedTrendRegime: true,
    exitEvalMode: "hybrid_intrabar",
  });
  assert.equal(runnerIntrabar.triggered, true, "hybrid_intrabar must protect >= +60% runner intrabar");
  assert.equal(runnerIntrabar.armedTier, "PROFIT_LOCK_60");

  const runnerCloseOnly = evaluateOptionProfitRatchet({
    isCall: true,
    prevPeakOptionPnlPct: 68,
    adverseOptionPnlPct: 20,
    closeOptionPnlPct: 35,
    favorableOptionPnlPct: 60,
    openOptionPnlPct: 50,
    chi: 0.72,
    netFluxJ: 1.2,
    hasPostEntryBarElapsed: true,
    fluxFlippedAgainst: false,
    isAlignedTrendRegime: true,
    exitEvalMode: "pure_close_only",
  });
  assert.equal(runnerCloseOnly.triggered, false, "pure_close_only must defer +60% runner tier to 5m close");

  // 4. 30m spot-invalidation stall
  const stall = evaluateOptionRiskStop({
    entryPrice: 0.8,
    currentPrice: 0.72,
    heldMinutes: 30,
    peakPnlPct: 10,
    spotMfeAtr: 0.25,
    closedAcrossFlowVwap: true,
  });
  assert.equal(stall.triggered, true);
  assert.equal(stall.reason, "OPTION_STALL_STOP_30");
});

test("Stage 3 (5B + 8A): Zero-Proxy GEX honesty, NO_LIVE_CHAIN tagging, Counter-Trend CALL firewall, and Pre-10:00 admission", () => {
  // 1. computeBarFlowGammaVwapSeries returns UNKNOWN & zeroGamma=null when live GEX absent
  const series = computeBarFlowGammaVwapSeries([
    { timestamp: 1795444800, open: 655, high: 655.4, low: 654.8, close: 655.2 },
    { timestamp: 1795445100, open: 655.2, high: 655.6, low: 655.0, close: 655.4 },
  ]);
  const snap = series[series.length - 1];
  assert.equal(snap.hasLiveGex, false);
  assert.equal(snap.gammaRegime, "UNKNOWN");
  assert.equal(snap.zeroGamma, null);

  // 2. computeOptionsAnalytics returns hasLiveStructuralWalls=false on empty chain (zero ±0.8% fabricated walls)
  const emptyAnalytics = computeOptionsAnalytics({
    ticker: "SPY",
    dataSource: "CBOE_MARKET_DATA",
    spotPrice: 655,
    previousClose: 654,
    impliedVolatility: 0.16,
    contracts: [],
  });
  assert.equal(emptyAnalytics.hasLiveStructuralWalls, false);
  assert.equal(emptyAnalytics.gammaLevels.callWall, 0);
  assert.equal(emptyAnalytics.gammaLevels.putWall, 0);

  // 3. Pre-10:00 (09:35-09:44 ET) admission works without bookCenter slope veto
  const openAdmit = evaluateOpeningHorizonAlignment({
    etMins: 578, // 09:38 AM ET
    direction: "CALL",
    spotPrice: 656,
    bookCenterHistory: [656.5, 656.2, 656.0],
  });
  assert.equal(openAdmit.allowed, true, "09:35-09:44 ET must NOT be killed by falling bookCenter slope");

  // 4. Counter-trend CALL below Zero Gamma & SMA34 blocked (no bypass)
  const evalTs = Math.floor(Date.parse("2026-11-23T15:15:00Z") / 1000);
  const blockedCall = evaluateBtoCandidateSetup({
    normalizedTicker: "SPY",
    spotPrice: 650,
    prevSpotPrice: 649.5,
    params: {
      ticker: "SPY",
      spotPrice: 650,
      callWall: 660,
      putWall: 645,
      zeroGamma: 655,
      hasLiveStructuralWalls: true,
      priorClose: 654,
      netGex: -100,
    },
    store: { date: "2026-11-23", activePositions: {}, closedPositions: [], alerts: [], prevSpotPrices: {} },
    latest5mCandle: {
      open: 649.5,
      high: 650.2,
      low: 649.2,
      close: 650.0,
      sma34: 652.0,
      timestamp: evalTs,
      flowSnapshot: {
        timestamp: evalTs,
        spot: 650,
        flowVwap: 651.5,
        upper1s: 653,
        lower1s: 650,
        upper2s: 654.5,
        lower2s: 648.5,
        upper1Sigma: 653,
        lower1Sigma: 650,
        upper2Sigma: 654.5,
        lower2Sigma: 648.5,
        sigma: 1.5,
        variance: 2.25,
        cumGammaWeight: 100,
        totalWeight: 100,
        signedGammaAcceleration: 0,
        count: 10,
        ceilingShareChi: 0.72,
        netFluxJ: 1.5,
        pecletNumber: 2.2,
        gammaRegime: "NEGATIVE_GAMMA",
        bandSignal: "LOWER_2S_BOUNCE",
        atr5m: 1.2,
      },
    },
    divergence5m: "BULL",
    divergence30m: "NO",
    etTotalMinutes: 615,
    nowTs: evalTs,
    sessionDate: "2026-11-23",
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  assert.equal(blockedCall.candidateBto, null, "Counter-trend CALL firewall must block CALL below ZG/SMA34");
});

test("Stage 3 (1A): Delayed CBOE 15m theta decay, 1.0x Spread Taylor NetEV, and Vertical Debit Spread 2-leg spread charging", () => {
  assert.equal(DELAYED_CBOE_OFFSET_MS, 15 * 60_000);

  // 1. Delayed CBOE reanchoring applies 15m theta decay even when spot is unchanged
  const fetchedAtMs = Date.parse("2026-11-23T15:30:00Z"); // 10:30 AM ET
  const delayedChain: NormalizedOptionContract[] = [
    {
      symbol: "SPY261123C00656000",
      strike: 656,
      expiration: "2026-11-23",
      optionType: "C",
      bid: 0.76,
      ask: 0.80,
      last: 0.78,
      volume: 15000,
      openInterest: 10000,
      iv: 0.14,
      delta: 0.42,
      gamma: 0.08,
      vega: 0.05,
      percentChange: 0,
      quoteSource: "DELAYED_CBOE",
    },
  ];
  const reanchored = reanchorDelayedContractsToSpot({
    contracts: delayedChain,
    referenceSpot: 655.0,
    liveSpot: 655.0,
    nowMs: fetchedAtMs,
    fetchedAtMs,
  });
  assert.ok((reanchored[0].ask ?? 999) < 0.80, "15m delayed CBOE reanchoring must deduct 15m theta decay even at flat spot");

  // 2. computeTaylorNetPayoff charges 1.0 * Spread (not 0.5x)
  const thetaPerMin = computeIntradayThetaPerMinute(655, 656, 3 / 252, 0.14, true);
  assert.ok(thetaPerMin < 0, "Intraday theta per minute must be negative");
  const singleLeg = computeTaylorNetPayoff({
    absDelta: 0.40,
    gamma: 0.06,
    thetaPerMinute: thetaPerMin,
    bid: 0.70,
    ask: 0.80, // $0.10 spread
    expectedUnderlyingMove: 2.0,
    holdMinutes: 30,
  });
  assert.ok(Math.abs(singleLeg.roundTripSpreadDollars - 0.10) < 1e-6, "Must charge full 1.0x spread ($0.10)");

  // 3. 1A disables $2 vertical debit spreads by default in both PAPER_SHADOW & LIVE; explicit opt-in preserves spread math unit check
  assert.equal(isVerticalSpreadsAllowed({ ALLOW_VERTICAL_SPREADS: "false" }), false);
  assert.equal(isVerticalSpreadsAllowed({ HYPERION_EXECUTION_MODE: "PAPER_SHADOW" }), false);
  assert.equal(isVerticalSpreadsAllowed({ ALLOW_VERTICAL_SPREADS: "true" }), true);

  const spreadChain: NormalizedOptionContract[] = [
    {
      symbol: "SPY261123C00655000",
      strike: 655,
      expiration: "2026-11-23",
      optionType: "C",
      bid: 1.48,
      ask: 1.52, // $0.04 spread
      last: 1.50,
      volume: 20000,
      openInterest: 15000,
      iv: 0.18,
      delta: 0.52,
      gamma: 0.07,
      vega: 0.06,
      percentChange: 0,
    },
    {
      symbol: "SPY261123C00657000",
      strike: 657,
      expiration: "2026-11-23",
      optionType: "C",
      bid: 0.72,
      ask: 0.76, // $0.04 spread
      last: 0.74,
      volume: 18000,
      openInterest: 14000,
      iv: 0.18,
      delta: 0.30,
      gamma: 0.06,
      vega: 0.05,
      percentChange: 0,
    },
  ];
  const verticalDisabledByDefault = buildNearAtmVerticalDebitSpread({
    contracts: spreadChain,
    spot: 655,
    optionType: "C",
    expectedUnderlyingMove: 2.2,
    targetWidth: 2.0,
    maxRiskDollars: 100,
    env: { HYPERION_EXECUTION_MODE: "PAPER_SHADOW" },
  });
  assert.equal(verticalDisabledByDefault, null, "1A must disable vertical debit spreads by default in PAPER_SHADOW");

  const vertical = buildNearAtmVerticalDebitSpread({
    contracts: spreadChain,
    spot: 655,
    optionType: "C",
    expectedUnderlyingMove: 2.2,
    targetWidth: 2.0,
    maxRiskDollars: 100,
    env: { ALLOW_VERTICAL_SPREADS: "true" },
  });
  assert.ok(vertical !== null, "Near-ATM $2 vertical debit spread <= $100 max risk must build cleanly");
  assert.ok(vertical!.maxRiskDollars <= 100, "Vertical spread max risk must be <= $100");
  assert.ok(
    Math.abs(vertical!.roundTripSpread - 0.08) < 1e-6,
    `Vertical spread must charge full round-trip spread across BOTH legs ($0.04 + $0.04 = $0.08), got ${vertical!.roundTripSpread}`
  );
  // Keep fs/os/path imported cleanly if needed later
  assert.ok(typeof fs.existsSync === "function" && typeof os.tmpdir === "function" && typeof path.join === "function");
});
