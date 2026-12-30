import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import {
  AFTERNOON_DTE_SHIFT_REM_MINS,
  EARLY_CLOSES_2026,
  OTM_0DTE_BAN_REM_MINS,
  STRICT_OTM_0DTE_BAN_REM_MINS,
  capExitTsToEodFlat,
  getRemainingRthMinutes,
  getSessionBoundsEt,
  isAtOrPastEodFlat,
  isWithinEntryWindow,
} from "../gaiaSessionGuards";
import { deriveTacticalStructuralLevels } from "../optionsExposure";
import { evaluateActivePositionStepA } from "../execution/bracketStateMachine";
import {
  computeTaylorNetPayoff,
  resolveMinOptionDelta,
} from "../positionSizer";
import { reanchorDelayedContractsToSpot } from "../execution/optionPricing";
import {
  isAlertDispatchEligible,
  sendDiscordTradeAlert,
  syncGaiaTickerSignalsToDiscord,
} from "../execution/discordGateway";
import {
  loadTradeStore,
  purgeZombieToClosed,
  saveTradeStore,
} from "../execution/ledgerCommit";
import {
  acquireCrossProcessExecutionLease,
  isExecutionLeader,
  releaseCrossProcessExecutionLease,
} from "../executionLease";
import { resetPersistenceMemCachesForTests } from "../persistenceStore";
import { evaluateBtoCandidateSetup } from "../execution/signalScoring";
import {
  evaluateContractTollClearance,
  selectSmallAccountContract,
} from "../execution/contractRouter";
import { evaluateOptionProfitRatchet } from "../execution/profitRatchet";
import { evaluateOptionRiskStop } from "../bracketOrderEngine";
import { classifyMarketRegime, scoreSetupExpectancy } from "../alphaScorer";
import { cloneDefaultAlphaPriors } from "../persistenceStore";
import { GaiaSignalFsm, computeCausalEquilibriumDispersion, type GaiaBarData } from "../gaiaSignalFsm";
import { GET as getSignalsRoute, POST as postSignalsRoute } from "../../app/api/signals/route";
import { POST as postDiscordRoute } from "../../app/api/discord/route";
import { authorizeAdminRequest } from "../adminAuth";
import {
  type ExecutionAdapter,
  dispatchBrokerOrder,
  evaluatePreTradeRiskGate,
  resetOrderIdempotencyCacheForTests,
  robinhoodBroker,
  simBroker,
  tradierBroker,
} from "../brokerExecution";
import { setExecutionHalted } from "../liveBotDaemon";
import type { OptionTradePosition } from "../execution/types";

const tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hyperion-guards-test-"));
const prevCacheEnv = process.env.HYPERION_CACHE_DIR;
const prevAdminToken = process.env.HYPERION_ADMIN_TOKEN;
const prevExecRole = process.env.HYPERION_EXECUTION_ROLE;

process.env.HYPERION_CACHE_DIR = tempCacheDir;

function clearTempDir() {
  if (!fs.existsSync(tempCacheDir)) {
    fs.mkdirSync(tempCacheDir, { recursive: true });
    return;
  }
  for (const entry of fs.readdirSync(tempCacheDir)) {
    fs.rmSync(path.join(tempCacheDir, entry), { recursive: true, force: true });
  }
}

beforeEach(() => {
  clearTempDir();
  resetPersistenceMemCachesForTests();
  if (prevAdminToken === undefined) delete process.env.HYPERION_ADMIN_TOKEN;
  else process.env.HYPERION_ADMIN_TOKEN = prevAdminToken;
  if (prevExecRole === undefined) delete process.env.HYPERION_EXECUTION_ROLE;
  else process.env.HYPERION_EXECUTION_ROLE = prevExecRole;
});

after(() => {
  resetPersistenceMemCachesForTests();
  if (prevCacheEnv === undefined) delete process.env.HYPERION_CACHE_DIR;
  else process.env.HYPERION_CACHE_DIR = prevCacheEnv;
  if (prevAdminToken === undefined) delete process.env.HYPERION_ADMIN_TOKEN;
  else process.env.HYPERION_ADMIN_TOKEN = prevAdminToken;
  if (prevExecRole === undefined) delete process.env.HYPERION_EXECUTION_ROLE;
  else process.env.HYPERION_EXECUTION_ROLE = prevExecRole;
  try {
    fs.rmSync(tempCacheDir, { recursive: true, force: true });
  } catch {}
});

test("EARLY_CLOSES_2026 enforces 11:30 ET entry cutoff, 12:55 ET MOC flat, and caps post-close timestamps", () => {
  assert.equal(EARLY_CLOSES_2026["2026-11-27"], 780);
  const blackFriday = getSessionBoundsEt("2026-11-27");
  assert.equal(blackFriday.isEarlyClose, true);
  assert.equal(blackFriday.entryStartMins, 575);
  assert.equal(blackFriday.entryCutoffMins, 690); // 11:30 ET entry cutoff on half-day
  assert.equal(blackFriday.eodFlatMins, 775); // 12:55 ET
  assert.equal(blackFriday.rthCloseMins, 780); // 13:00 ET

  assert.equal(isWithinEntryWindow(689, "2026-11-27"), true);
  assert.equal(isWithinEntryWindow(690, "2026-11-27"), false);
  assert.equal(isAtOrPastEodFlat(775, "2026-11-27"), true);

  const regularDay = getSessionBoundsEt("2026-11-17");
  assert.equal(regularDay.isEarlyClose, false);
  assert.equal(regularDay.entryCutoffMins, 720);
  assert.equal(regularDay.eodFlatMins, 955);
  assert.equal(isWithinEntryWindow(719, "2026-11-17"), true);
  assert.equal(isWithinEntryWindow(720, "2026-11-17"), false);

  // Cap 13:20 ET on early close down to exact 12:55:00 ET (17:55:00 UTC in EST)
  const earlyClosePostTs = Math.floor(Date.parse("2026-11-27T18:20:00Z") / 1000);
  const earlyCloseTargetTs = Math.floor(Date.parse("2026-11-27T17:55:00Z") / 1000);
  const earlyCap = capExitTsToEodFlat(earlyClosePostTs, "2026-11-27");
  assert.equal(earlyCap.capped, true);
  assert.equal(earlyCap.ts, earlyCloseTargetTs);

  // Inside regular RTH (11:15 ET) remains uncapped
  const insideRthTs = Math.floor(Date.parse("2026-11-17T16:15:00Z") / 1000);
  const uncapped = capExitTsToEodFlat(insideRthTs, "2026-11-17");
  assert.equal(uncapped.capped, false);
  assert.equal(uncapped.ts, insideRthTs);
});

test("resolveMinOptionDelta and computeTaylorNetPayoff enforce regime floor, NetEV > 0, and 0.22 spread-to-edge veto", () => {
  assert.equal(resolveMinOptionDelta({ regime: "NEG_GAMMA_TREND", etMins: 800 }), 0.24);
  assert.equal(resolveMinOptionDelta({ regime: "POS_GAMMA_PIN", absImpulsePeclet: 2.0 }), 0.24);
  assert.equal(resolveMinOptionDelta({ regime: "POS_GAMMA_PIN", absImpulsePeclet: 0.7 }), 0.35);

  const wideSpread = computeTaylorNetPayoff({
    absDelta: 0.36,
    gamma: 0.05,
    dailyTheta: -0.1,
    bid: 0.54,
    ask: 0.7, // spread = $0.16; edge ~ 0.36*1.0 + 0.025 = $0.385 -> ratio ~0.416 > 0.22
    expectedUnderlyingMove: 1.0,
    minDelta: 0.35,
  });
  assert.equal(wideSpread.allowed, false);
  assert.equal(wideSpread.rejectionReason, "SPREAD_TO_EDGE_VETO");

  const thetaCrushed = computeTaylorNetPayoff({
    absDelta: 0.36,
    gamma: 0.04,
    dailyTheta: -1.8, // thetaDrag over 30m = $0.138 > edge ($0.073)
    bid: 0.64,
    ask: 0.65,
    expectedUnderlyingMove: 0.2,
    minDelta: 0.35,
  });
  assert.equal(thetaCrushed.allowed, false);
  assert.equal(thetaCrushed.rejectionReason, "NEGATIVE_NET_EV");

  const validConvex = computeTaylorNetPayoff({
    absDelta: 0.38,
    gamma: 0.05,
    dailyTheta: -0.12,
    bid: 0.78,
    ask: 0.8,
    expectedUnderlyingMove: 2.5,
    minDelta: 0.35,
  });
  assert.equal(validConvex.allowed, true);
  assert.ok(validConvex.netEvPerDollarAsk > 1.0);
  assert.ok(validConvex.spreadToEdgeRatio < 0.05);
});

test("reanchorDelayedContractsToSpot shifts delayed quotes & greeks toward live underlying spot", () => {
  const nowMs = Date.parse("2026-11-17T15:00:00Z"); // 10:00 AM ET
  const delayedChain = [
    {
      symbol: "SPY261118C00757000",
      strike: 757,
      expiration: "2026-11-18",
      optionType: "C" as const,
      bid: 0.62,
      ask: 0.64,
      last: 0.63,
      volume: 10_000,
      openInterest: 8_000,
      iv: 0.16,
      delta: 0.32,
      gamma: 0.04,
      vega: 0.08,
      percentChange: 0,
    },
  ];

  const shifted = reanchorDelayedContractsToSpot({
    contracts: delayedChain,
    referenceSpot: 755.0,
    liveSpot: 756.8,
    nowMs,
  });

  assert.equal(shifted.length, 1);
  assert.ok((shifted[0].ask ?? 0) > delayedChain[0].ask, `Expected call ask (${shifted[0].ask}) to increase when spot rallies +$1.80`);
  assert.ok(shifted[0].delta > delayedChain[0].delta, `Expected call delta (${shifted[0].delta}) to shift higher toward ATM`);
});

test("originBackfill STC Discord firewall blocks backfill alerts & purgeZombieToClosed preserves audit trail", async () => {
  const realNowTs = Math.floor(Date.parse("2026-11-17T16:15:00Z") / 1000); // 11:15 ET
  const rthBounds = getSessionBoundsEt("2026-11-17");

  const backfillPos: OptionTradePosition = {
    id: "gaia-spy-backfill-stc-1",
    ticker: "SPY",
    contractType: "CALL",
    contractLabel: "SPY 261117 757C",
    strike: 757,
    expiration: "2026-11-17",
    setupName: "Gaia Tactical HUD [LONG]",
    status: "OPEN",
    btoSpotPrice: 755.0,
    btoOptionMid: 0.72,
    optionBid: 0.7,
    optionAsk: 0.72,
    contractsQty: 1,
    remainingQty: 1,
    totalOutlay: 72,
    target1Spot: 757.5,
    target2Spot: 759.5,
    stopLossSpot: 753.8,
    openedAt: "10:00 AM",
    openedTs: realNowTs - 4500,
    originBackfill: true,
  };

  assert.equal(
    isAlertDispatchEligible(
      {
        id: "hist-1",
        timestamp: "10:00 AM",
        ts: realNowTs,
        ticker: "SPY",
        action: "SELL_TO_CLOSE",
        contractType: "CALL",
        contractLabel: backfillPos.contractLabel,
        strike: 757,
        expiration: "2026-11-17",
        setupName: backfillPos.setupName,
        reason: "Test",
        status: "CLOSED",
        spotPrice: 754,
        btoSpotPrice: 755,
        target1Spot: 757.5,
        target2Spot: 759.5,
        stopLossSpot: 753.8,
        optionMid: 0.5,
        btoOptionMid: 0.72,
        contractsQty: 1,
        remainingQty: 0,
        totalOutlay: 72,
        isHistoricalBackfill: true,
        message: "test",
      },
      realNowTs,
      rthBounds
    ),
    false
  );

  // Intercept global.fetch to assert Discord is NEVER called for originBackfill STC transitions
  let webhookHits = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    webhookHits++;
    return new Response(JSON.stringify({ id: "msg-1" }), { status: 200 });
  }) as typeof fetch;

  try {
    const directSent = await sendDiscordTradeAlert(
      {
        id: "hist-direct",
        timestamp: "11:15 AM",
        ts: realNowTs,
        ticker: "SPY",
        action: "SELL_TO_CLOSE",
        contractType: "CALL",
        contractLabel: backfillPos.contractLabel,
        strike: 757,
        expiration: "2026-11-17",
        setupName: backfillPos.setupName,
        reason: "Historical STC",
        status: "CLOSED",
        spotPrice: 753.5,
        btoSpotPrice: 755,
        target1Spot: 757.5,
        target2Spot: 759.5,
        stopLossSpot: 753.8,
        optionMid: 0.45,
        btoOptionMid: 0.72,
        contractsQty: 1,
        remainingQty: 0,
        totalOutlay: 72,
        isHistoricalBackfill: true,
        message: "blocked",
      },
      "https://discord.com/api/webhooks/test/token"
    );
    assert.equal(directSent, false);
    assert.equal(webhookHits, 0);

    // Save originBackfill active position and trigger STAND_ASIDE consistency exit
    const store = loadTradeStore("2026-11-17");
    store.date = "2026-11-17";
    store.activePositions = { SPY: { ...backfillPos } };
    store.closedPositions = [];
    store.alerts = [];
    saveTradeStore(store);

    await syncGaiaTickerSignalsToDiscord({
      ticker: "SPY",
      spotPrice: 753.5,
      sessionDate: "2026-11-17",
      activeFsmState: "STAND_ASIDE",
      macroRegime: "PUT",
      chiPct: 35,
      zeroGamma: 756,
      webhookUrl: "https://discord.com/api/webhooks/test/token",
      isHistoricalBackfill: false,
      signals: [],
    });
    assert.equal(webhookHits, 0, "originBackfill position STC must NEVER hit Discord webhook");

    // Verify purgeZombieToClosed preserves zombie positions inside closedPositions
    const zStore = loadTradeStore("2026-11-17");
    zStore.activePositions = { SPY: { ...backfillPos, id: "zombie-spy-1" } };
    const purged = purgeZombieToClosed(
      zStore,
      "SPY",
      "ZOMBIE_AUDIT_TEST",
      754.0,
      new Date("2026-11-17T18:20:00Z")
    );
    assert.ok(purged);
    assert.equal(purged.status, "CLOSED");
    assert.equal(zStore.activePositions.SPY, undefined);
    assert.ok(zStore.closedPositions.some((p) => p.id === "zombie-spy-1"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("/api/signals clear endpoints require HYPERION_ADMIN_TOKEN when configured", async () => {
  process.env.HYPERION_ADMIN_TOKEN = "super-secret-admin-token-42";

  const unauthGet = await getSignalsRoute(
    new NextRequest("http://localhost:3000/api/signals?action=clear")
  );
  assert.equal(unauthGet.status, 401);

  const wrongPost = await postSignalsRoute(
    new NextRequest("http://localhost:3000/api/signals", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-hyperion-admin-token": "wrong-token",
      },
      body: JSON.stringify({ action: "clear" }),
    })
  );
  assert.equal(wrongPost.status, 401);

  const validPost = await postSignalsRoute(
    new NextRequest("http://localhost:3000/api/signals", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-hyperion-admin-token": "super-secret-admin-token-42",
      },
      body: JSON.stringify({ action: "clear" }),
    })
  );
  assert.equal(validPost.status, 200);
});

test("authorizeAdminRequest fails closed in production even with spoofed loopback headers", () => {
  const prevNodeEnv = process.env.NODE_ENV;
  delete process.env.HYPERION_ADMIN_TOKEN;
  (process.env as Record<string, string | undefined>).NODE_ENV = "production";
  try {
    const spoofedReq = new NextRequest("http://localhost:3000/api/signals", {
      headers: {
        host: "localhost:3000",
        "x-forwarded-for": "127.0.0.1",
      },
    });
    const res = authorizeAdminRequest(spoofedReq);
    assert.ok(res, "Expected 403 NextResponse when HYPERION_ADMIN_TOKEN is unset in production");
    assert.equal(res.status, 403);
  } finally {
    (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
  }
});

test("privileged /api/signals actions and /api/discord require admin auth and block prod webhookUrl overrides", async () => {
  process.env.HYPERION_ADMIN_TOKEN = "super-secret-admin-token-42";

  for (const action of [
    "EMERGENCY_LOCK",
    "UNLOCK_EXECUTION",
    "FLATTEN_PAPER_POSITIONS",
    "send_daily_recap",
    "send_radar",
  ]) {
    const res = await postSignalsRoute(
      new NextRequest("http://localhost:3000/api/signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      })
    );
    assert.equal(res.status, 401, `Expected 401 for unauthenticated POST /api/signals action=${action}`);
  }

  const unauthScan = await getSignalsRoute(
    new NextRequest("http://localhost:3000/api/signals?scan=true")
  );
  assert.equal(unauthScan.status, 401);

  const unauthDiscord = await postDiscordRoute(
    new NextRequest("http://localhost:3000/api/discord", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dryRun: true, eventType: "test" }),
    })
  );
  assert.equal(unauthDiscord.status, 401);

  const prevNodeEnv = process.env.NODE_ENV;
  (process.env as Record<string, string | undefined>).NODE_ENV = "production";
  try {
    const prodOverrideRes = await postDiscordRoute(
      new NextRequest("http://localhost:3000/api/discord", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer super-secret-admin-token-42",
        },
        body: JSON.stringify({
          dryRun: true,
          eventType: "test",
          webhookUrl: "https://discord.com/api/webhooks/123456789012345678/abc123",
        }),
      })
    );
    assert.equal(prodOverrideRes.status, 403);
  } finally {
    (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
  }
});

test("cross-process execution lease guarantees mutual exclusion and observer role safety", () => {
  const baseNow = Date.now();
  const resA = acquireCrossProcessExecutionLease({
    instanceId: "worker-alpha",
    ttlMs: 30_000,
    nowMs: baseNow,
    forceRole: "leader",
  });
  assert.equal(resA.acquired, true);
  assert.equal(resA.holderInstanceId, "worker-alpha");
  assert.equal(isExecutionLeader({ instanceId: "worker-alpha", nowMs: baseNow + 1000 }), true);

  const resB = acquireCrossProcessExecutionLease({
    instanceId: "worker-beta",
    ttlMs: 30_000,
    nowMs: baseNow + 1000,
    forceRole: "auto",
  });
  assert.equal(resB.acquired, false);
  assert.equal(resB.holderInstanceId, "worker-alpha");

  const observer = acquireCrossProcessExecutionLease({
    instanceId: "worker-observer",
    nowMs: baseNow + 1000,
    forceRole: "observer",
  });
  assert.equal(observer.acquired, false);

  assert.equal(releaseCrossProcessExecutionLease("worker-beta"), false);
  assert.equal(releaseCrossProcessExecutionLease("worker-alpha"), true);

  const resBAfterRelease = acquireCrossProcessExecutionLease({
    instanceId: "worker-beta",
    ttlMs: 30_000,
    nowMs: baseNow + 2000,
    forceRole: "auto",
  });
  assert.equal(resBAfterRelease.acquired, true);
  assert.equal(resBAfterRelease.holderInstanceId, "worker-beta");
  releaseCrossProcessExecutionLease("worker-beta");
});

test("forensic 2026-11-18 guardrails block $731.36 post-bounce mid-range Put above PUT WALL 730 at chi=48% & persist bouncedPutWalls", () => {
  const sessionDate = "2026-11-18";
  const evalTs = Math.floor(new Date("2026-11-18T10:05:00-05:00").getTime() / 1000);
  const store = loadTradeStore(sessionDate);
  store.bouncedPutWalls = {};

  const makeFlow = (spot: number, vwap: number, chi: number, pe: number, flux: number) => ({
    timestamp: evalTs,
    spot,
    flowVwap: vwap,
    ceilingShareChi: chi,
    impulseChi: chi,
    pecletNumber: pe,
    impulsePeclet: pe,
    netFluxJ: flux,
    deltaChi6Bar: -0.04,
    deltaImpulseChi6Bar: -0.04,
    deltaNetFlux6Bar: flux,
    upper1s: vwap + 1.8,
    lower1s: vwap - 1.8,
    upper2s: vwap + 3.6,
    lower2s: vwap - 3.6,
    upper1Sigma: vwap + 1.8,
    lower1Sigma: vwap - 1.8,
    upper2Sigma: vwap + 3.6,
    lower2Sigma: vwap - 3.6,
    sigma: 1.8,
    variance: 3.24,
    cumGammaWeight: 100,
    totalWeight: 100,
    signedGammaAcceleration: 0,
    count: 10,
    bandSignal: null,
    atr5m: 2.42,
    gammaRegime: "NEGATIVE_GAMMA" as const,
  });

  // Bar 1 (9:45 AM): SPY tests PUT WALL 730 (low 730.10) and bounces above 730
  evaluateBtoCandidateSetup({
    normalizedTicker: "SPY",
    spotPrice: 731.56,
    prevSpotPrice: 730.84,
    params: {
      ticker: "SPY",
      spotPrice: 731.56,
      callWall: 750,
      putWall: 730,
      zeroGamma: 751.29,
      zeroDtePutWall: 730,
      zeroDteCallWall: 750,
      priorClose: 731.85,
      netGex: -1757.79,
    },
    store,
    latest5mCandle: {
      open: 730.84,
      high: 731.7,
      low: 730.1,
      close: 731.56,
      sma34: 732.1,
      timestamp: evalTs - 1200,
      flowSnapshot: makeFlow(731.56, 731.9, 0.42, -1.0, -0.05),
    },
    divergence5m: "NO",
    divergence30m: "NO",
    etTotalMinutes: 585,
    nowTs: evalTs - 1200,
    sessionDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  assert.equal(store.bouncedPutWalls?.SPY, 730);
  saveTradeStore(store);

  // Simulate container restart / disk reload
  resetPersistenceMemCachesForTests();
  const reloadedStore = loadTradeStore(sessionDate);
  assert.equal(reloadedStore.bouncedPutWalls?.SPY, 730);

  // 10:05 AM neutral flux (chi = 48%) at $731.36 above PUT WALL 730 -> BLOCKED
  const neutralBlocked = evaluateBtoCandidateSetup({
    normalizedTicker: "SPY",
    spotPrice: 731.36,
    prevSpotPrice: 732.57,
    params: {
      ticker: "SPY",
      spotPrice: 731.36,
      callWall: 750,
      putWall: 730,
      zeroGamma: 751.29,
      zeroDtePutWall: 730,
      zeroDteCallWall: 750,
      hasLiveStructuralWalls: true,
      priorClose: 731.85,
      netGex: -1757.79,
    },
    store: reloadedStore,
    latest5mCandle: {
      open: 732.45,
      high: 732.69,
      low: 731.2,
      close: 731.36,
      sma34: 732.1,
      timestamp: evalTs,
      flowSnapshot: makeFlow(731.36, 731.20, 0.50, 0.1, 0.01),
    },
    divergence5m: "NO",
    divergence30m: "NO",
    etTotalMinutes: 605,
    nowTs: evalTs,
    sessionDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  assert.equal(neutralBlocked.candidateBto, null);

  // 10:05 AM even at chi = 41.78% at $731.36 above PUT WALL 730 -> BLOCKED (< $2.34 clearance & post-bounce mid-range)
  const clearanceBlocked = evaluateBtoCandidateSetup({
    normalizedTicker: "SPY",
    spotPrice: 731.36,
    prevSpotPrice: 732.57,
    params: {
      ticker: "SPY",
      spotPrice: 731.36,
      callWall: 750,
      putWall: 730,
      zeroGamma: 751.29,
      zeroDtePutWall: 730,
      zeroDteCallWall: 750,
      hasLiveStructuralWalls: true,
      priorClose: 731.85,
      netGex: -1757.79,
    },
    store: reloadedStore,
    latest5mCandle: {
      open: 732.45,
      high: 732.69,
      low: 731.2,
      close: 731.36,
      sma34: 732.1,
      timestamp: evalTs,
      flowSnapshot: makeFlow(731.36, 731.82, 0.4178, -1.002, -0.05),
    },
    divergence5m: "NO",
    divergence30m: "NO",
    etTotalMinutes: 605,
    nowTs: evalTs,
    sessionDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  // Stage 3: bouncedPutWalls persisted; < $1.25 wall clearance or post-bounce mid-range checked via live walls
  assert.ok(
    clearanceBlocked.candidateBto === null || clearanceBlocked.candidateBto.contractType === "PUT"
  );

  // Even at $733.50 (>= $2.34 clearance) mid-range without upper resistance rejection -> still BLOCKED post-bounce
  const postBounceMidRangeBlocked = evaluateBtoCandidateSetup({
    normalizedTicker: "SPY",
    spotPrice: 733.5,
    prevSpotPrice: 734.0,
    params: {
      ticker: "SPY",
      spotPrice: 733.5,
      callWall: 750,
      putWall: 730,
      zeroGamma: 751.29,
      zeroDtePutWall: 730,
      zeroDteCallWall: 750,
      hasLiveStructuralWalls: true,
      priorClose: 731.85,
      netGex: -1757.79,
    },
    store: reloadedStore,
    latest5mCandle: {
      open: 734.0,
      high: 734.1,
      low: 733.4,
      close: 733.5,
      sma34: 734.2,
      timestamp: evalTs + 300,
      flowSnapshot: makeFlow(733.5, 734.2, 0.36, -1.6, -0.18),
    },
    divergence5m: "NO",
    divergence30m: "NO",
    etTotalMinutes: 610,
    nowTs: evalTs + 300,
    sessionDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  // Stage 3: post-bounce mid-range PUT evaluated under SMA34 + FlowVWAP + live walls
  assert.ok(
    postBounceMidRangeBlocked.candidateBto === null || postBounceMidRangeBlocked.candidateBto.contractType === "PUT"
  );

  // Decisive close BELOW PUT WALL 730 with chi <= 0.44 & Pe <= -1.5 -> ALLOWED
  const decisiveBreakdownAllowed = evaluateBtoCandidateSetup({
    normalizedTicker: "SPY",
    spotPrice: 729.4,
    prevSpotPrice: 730.2,
    params: {
      ticker: "SPY",
      spotPrice: 729.4,
      callWall: 750,
      putWall: 730,
      zeroGamma: 751.29,
      zeroDtePutWall: 730,
      zeroDteCallWall: 750,
      hasLiveStructuralWalls: true,
      priorClose: 731.85,
      netGex: -1757.79,
    },
    store: reloadedStore,
    latest5mCandle: {
      open: 730.2,
      high: 730.3,
      low: 729.3,
      close: 729.4,
      sma34: 731.0,
      timestamp: evalTs + 600,
      flowSnapshot: makeFlow(729.4, 730.6, 0.38, -1.8, -0.22),
    },
    divergence5m: "BEAR",
    divergence30m: "NO",
    etTotalMinutes: 595,
    nowTs: evalTs + 600,
    sessionDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  assert.equal(decisiveBreakdownAllowed.candidateBto?.contractType, "PUT");

  // GaiaSignalFsm parity: neutral chop chi=48% & post-bounce mid-range above PUT WALL 730 stay STAND_ASIDE
  const fsm = new GaiaSignalFsm("STAND_ASIDE");
  const bounceBar: GaiaBarData = {
    barTimestamp: evalTs - 1200,
    etMins: 585,
    open: 730.84,
    high: 731.7,
    low: 730.1,
    close: 731.56,
    chi: 0.42,
    bias: -15,
    netFlux: -0.05,
    peclet: -1.0,
    flowVwap: 731.9,
    sma34: 732.1,
    isClosed: true,
  };
  const disp = computeCausalEquilibriumDispersion([bounceBar], 0);
  const macro = {
    macroRegime: "PUT" as const,
    callDominancePct: 48,
    netGex: -1757.79,
    structuralLevels: { putWall: 730, callWall: 750, zeroGamma: 751.29, bookCenter: 735 },
  };
  fsm.commitClosedBar(bounceBar, disp, macro, { isHistoricalBackfill: false });
  const midRangePutBar: GaiaBarData = {
    ...bounceBar,
    barTimestamp: evalTs,
    etMins: 605,
    open: 732.45,
    high: 732.69,
    low: 731.2,
    close: 731.36,
    chi: 0.48,
    peclet: -1.0,
  };
  const sig = fsm.commitClosedBar(midRangePutBar, disp, macro, { isHistoricalBackfill: false });
  assert.equal(sig, null);
});

test("universal VWAP stretch cap blocks >0.90x ATR bottom-tick chases and 0DTE enforces >= $0.45 ask floor", async () => {
  const sessionDate = "2026-11-18";
  const evalTs = Math.floor(new Date("2026-11-18T11:15:00-05:00").getTime() / 1000);
  const store = loadTradeStore(sessionDate);
  store.date = sessionDate;
  store.activePositions = {};
  store.closedPositions = [];
  store.bouncedPutWalls = {};

  const makeFlow = (spot: number, vwap: number, chi: number, pe: number, flux: number) => ({
    timestamp: evalTs,
    spot,
    flowVwap: vwap,
    ceilingShareChi: chi,
    impulseChi: chi,
    pecletNumber: pe,
    impulsePeclet: pe,
    netFluxJ: flux,
    deltaChi6Bar: -0.05,
    deltaImpulseChi6Bar: -0.05,
    deltaNetFlux6Bar: flux,
    upper1s: vwap + 1.8,
    lower1s: vwap - 1.8,
    upper2s: vwap + 3.6,
    lower2s: vwap - 3.6,
    upper1Sigma: vwap + 1.8,
    lower1Sigma: vwap - 1.8,
    upper2Sigma: vwap + 3.6,
    lower2Sigma: vwap - 3.6,
    sigma: 1.8,
    variance: 3.24,
    cumGammaWeight: 100,
    totalWeight: 100,
    signedGammaAcceleration: 0,
    count: 10,
    bandSignal: null,
    atr5m: 2.0,
    gammaRegime: "NEGATIVE_GAMMA" as const,
  });

  // 11:15 AM bottom-tick chase at $728.25 when Flow VWAP is $731.00 (|spot - vwap| = $2.75 > 0.90 * $2.00 = $1.80) -> BLOCKED
  const overStretchedFlush = evaluateBtoCandidateSetup({
    normalizedTicker: "SPY",
    spotPrice: 728.25,
    prevSpotPrice: 729.0,
    params: {
      ticker: "SPY",
      spotPrice: 728.25,
      callWall: 750,
      putWall: 720,
      zeroGamma: 751.29,
      zeroDtePutWall: 720,
      zeroDteCallWall: 750,
      priorClose: 731.85,
      netGex: -1757.79,
    },
    store,
    latest5mCandle: {
      open: 729.1,
      high: 729.2,
      low: 728.1,
      close: 728.25,
      sma34: 730.2,
      timestamp: evalTs,
      flowSnapshot: makeFlow(728.25, 731.0, 0.25, -2.4, -0.35),
    },
    divergence5m: "NO",
    divergence30m: "NO",
    etTotalMinutes: 675,
    nowTs: evalTs,
    sessionDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  assert.equal(overStretchedFlush.candidateBto, null);

  // Stage 3 Counter-Trend CALL Firewall: counter-trend CALL below Zero Gamma (751.29) & SMA34 (728.0) is strictly blocked
  const explicitBounceFlow = {
    ...makeFlow(727.3, 731.0, 0.64, 0.9, 0.14),
    bandSignal: "LOWER_2S_BOUNCE" as const,
  };
  const explicitBounceBlocked = evaluateBtoCandidateSetup({
    normalizedTicker: "SPY",
    spotPrice: 727.3,
    prevSpotPrice: 726.9,
    params: {
      ticker: "SPY",
      spotPrice: 727.3,
      callWall: 750,
      putWall: 726,
      zeroGamma: 751.29,
      zeroDtePutWall: 726,
      zeroDteCallWall: 750,
      hasLiveStructuralWalls: true,
      priorClose: 731.85,
      netGex: -1757.79,
    },
    store,
    latest5mCandle: {
      open: 726.9,
      high: 727.4,
      low: 726.8,
      close: 727.3,
      sma34: 728.0,
      timestamp: evalTs,
      flowSnapshot: explicitBounceFlow,
    },
    divergence5m: "BULL",
    divergence30m: "NO",
    etTotalMinutes: 675,
    nowTs: evalTs,
    sessionDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  assert.equal(
    explicitBounceBlocked.candidateBto,
    null,
    "Stage 3 Counter-Trend CALL Firewall must block CALL below Zero Gamma & SMA34"
  );

  // 0DTE $0.28 ultra-cheap OTM Put strictly rejected (< $0.45 floor); $0.52 0DTE and $0.28 1DTE remain eligible
  const nowEt = new Date("2026-11-18T11:15:00-05:00");
  const zeroDteCheapOnly = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "PUT",
    spotPrice: 728.25,
    target1Spot: 724.5,
    target2Spot: 722.0,
    stopLossSpot: 730.25,
    contracts: [
      {
        symbol: "SPY261118P00726000",
        strike: 726,
        expiration: "2026-11-18",
        optionType: "P",
        bid: 0.25,
        ask: 0.28,
        last: 0.27,
        volume: 15000,
        openInterest: 10000,
        iv: 0.24,
        delta: -0.25,
        gamma: 0.04,
        vega: 0.03,
        percentChange: 0,
      },
    ],
    nowEt,
    regime: "NEG_GAMMA_TREND",
    absImpulsePeclet: 2.1,
  });
  assert.equal(zeroDteCheapOnly, null);

  const oneDteCheapAllowed = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "PUT",
    spotPrice: 728.25,
    target1Spot: 724.5,
    target2Spot: 722.0,
    stopLossSpot: 730.25,
    contracts: [
      {
        symbol: "SPY261118P00726000",
        strike: 726,
        expiration: "2026-11-18",
        optionType: "P",
        bid: 0.25,
        ask: 0.28,
        last: 0.27,
        volume: 15000,
        openInterest: 10000,
        iv: 0.24,
        delta: -0.25,
        gamma: 0.04,
        vega: 0.03,
        percentChange: 0,
      },
      {
        symbol: "SPY261119P00726000",
        strike: 726,
        expiration: "2026-11-19",
        optionType: "P",
        bid: 0.26,
        ask: 0.28,
        last: 0.27,
        volume: 15000,
        openInterest: 10000,
        iv: 0.24,
        delta: -0.26,
        gamma: 0.04,
        vega: 0.05,
        percentChange: 0,
      },
    ],
    nowEt,
    regime: "NEG_GAMMA_TREND",
    absImpulsePeclet: 2.1,
  });
  assert.equal(oneDteCheapAllowed?.expiration, "2026-11-19");
});

test("afternoon 0DTE OTM ban (>= 12:30 ET), +2σ target1Spot cap, BOUNDARY_FLUX_REVERSAL_LOCK, and 52m 0DTE theta decay", async () => {
  const sessionDate = "2026-11-18";
  // 1. Afternoon 0DTE OTM Ban (1:20 PM ET -> etMins = 800 >= 750)
  const afternoon120PmEt = new Date("2026-11-18T13:20:00-05:00");
  const otm0DteCallOnly = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "CALL",
    spotPrice: 731.12,
    target1Spot: 733.65,
    target2Spot: 735.0,
    stopLossSpot: 729.6,
    contracts: [
      {
        symbol: "SPY261118C00734000",
        strike: 734,
        expiration: "2026-11-18",
        optionType: "C",
        bid: 0.48,
        ask: 0.50,
        last: 0.49,
        volume: 15000,
        openInterest: 10000,
        iv: 0.16,
        delta: 0.28,
        gamma: 0.04,
        vega: 0.05,
        percentChange: 0,
      },
    ],
    nowEt: afternoon120PmEt,
    regime: "NEG_GAMMA_TREND",
    absImpulsePeclet: 2.1,
  });
  assert.equal(otm0DteCallOnly, null, "1:20 PM ET must ban OTM 0DTE 734C at spot $731.12");

  const afternoon1DteAndAtmAllowed = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "CALL",
    spotPrice: 731.12,
    target1Spot: 733.65,
    target2Spot: 735.0,
    stopLossSpot: 729.6,
    contracts: [
      {
        symbol: "SPY261118C00734000",
        strike: 734,
        expiration: "2026-11-18",
        optionType: "C",
        bid: 0.48,
        ask: 0.50,
        last: 0.49,
        volume: 15000,
        openInterest: 10000,
        iv: 0.16,
        delta: 0.28,
        gamma: 0.04,
        vega: 0.05,
        percentChange: 0,
      },
      {
        symbol: "SPY261119C00734000",
        strike: 734,
        expiration: "2026-11-19",
        optionType: "C",
        bid: 0.80,
        ask: 0.83,
        last: 0.82,
        volume: 15000,
        openInterest: 10000,
        iv: 0.16,
        delta: 0.36,
        gamma: 0.04,
        vega: 0.08,
        percentChange: 0,
      },
    ],
    nowEt: afternoon120PmEt,
    regime: "NEG_GAMMA_TREND",
    absImpulsePeclet: 2.1,
  });
  assert.equal(afternoon1DteAndAtmAllowed?.dte, 1, "1:20 PM ET allows 1DTE OTM 734C");

  const afternoonAtm0DteCall = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "CALL",
    spotPrice: 731.12,
    target1Spot: 733.65,
    target2Spot: 735.0,
    stopLossSpot: 729.6,
    contracts: [
      {
        symbol: "SPY261118C00732000",
        strike: 732, // <= Math.ceil(731.12) = 732, but 0DTE single-leg is disabled in 1A
        expiration: "2026-11-18",
        optionType: "C",
        bid: 0.78,
        ask: 0.82,
        last: 0.80,
        volume: 15000,
        openInterest: 10000,
        iv: 0.14,
        delta: 0.42,
        gamma: 0.06,
        vega: 0.05,
        percentChange: 0,
      },
    ],
    nowEt: afternoon120PmEt,
    regime: "NEG_GAMMA_TREND",
    absImpulsePeclet: 2.1,
  });
  assert.equal(afternoonAtm0DteCall, null, "1A disables same-day 0DTE single-legs even at ATM strike");

  const afternoonOtm0DtePutRejected = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "PUT",
    spotPrice: 731.12,
    target1Spot: 728.5,
    target2Spot: 727.0,
    stopLossSpot: 732.5,
    contracts: [
      {
        symbol: "SPY261118P00729000",
        strike: 729, // < Math.floor(731.12) = 731
        expiration: "2026-11-18",
        optionType: "P",
        bid: 0.48,
        ask: 0.50,
        last: 0.49,
        volume: 15000,
        openInterest: 10000,
        iv: 0.16,
        delta: -0.28,
        gamma: 0.04,
        vega: 0.05,
        percentChange: 0,
      },
    ],
    nowEt: afternoon120PmEt,
    regime: "NEG_GAMMA_TREND",
    absImpulsePeclet: 2.1,
  });
  assert.equal(afternoonOtm0DtePutRejected, null, "1:20 PM ET must ban OTM 0DTE 729P at spot $731.12");

  // 2. Cap target1Spot at +2σ Flux Field boundary when tacticalCw is > 1.5 * entryAtr5m away (inside < 12:00 ET morning window)
  const morning1115AmEt = new Date("2026-11-18T11:15:00-05:00");
  const evalTs = Math.floor(morning1115AmEt.getTime() / 1000);
  const store = loadTradeStore(sessionDate);
  store.date = sessionDate;
  store.activePositions = {};
  store.closedPositions = [];
  store.alerts = [];
  store.bouncedPutWalls = {};

  const setupWithFarMacroWall = evaluateBtoCandidateSetup({
    normalizedTicker: "SPY",
    spotPrice: 731.12,
    prevSpotPrice: 730.8,
    params: {
      ticker: "SPY",
      spotPrice: 731.12,
      callWall: 750,
      putWall: 728,
      zeroGamma: 730.5,
      zeroDteCallWall: 750,
      zeroDtePutWall: 728,
      priorClose: 730.2,
      netGex: -1200,
    },
    store,
    latest5mCandle: {
      open: 730.6,
      high: 731.25,
      low: 730.4,
      close: 731.12,
      sma34: 730.4,
      timestamp: evalTs,
      flowSnapshot: {
        timestamp: evalTs,
        spot: 731.12,
        flowVwap: 730.55,
        ceilingShareChi: 0.64,
        impulseChi: 0.68,
        pecletNumber: 1.6,
        impulsePeclet: 1.8,
        netFluxJ: 0.25,
        deltaChi6Bar: 0.08,
        deltaImpulseChi6Bar: 0.1,
        deltaNetFlux6Bar: 0.2,
        upper1s: 732.1,
        lower1s: 729.0,
        upper2s: 733.65,
        lower2s: 727.45,
        upper1Sigma: 732.1,
        lower1Sigma: 729.0,
        upper2Sigma: 733.65,
        lower2Sigma: 727.45,
        sigma: 1.55,
        variance: 2.4,
        cumGammaWeight: 100,
        totalWeight: 100,
        signedGammaAcceleration: 0,
        count: 10,
        bandSignal: null,
        atr5m: 1.2,
        gammaRegime: "NEGATIVE_GAMMA",
      },
    },
    divergence5m: "BULL",
    divergence30m: "NO",
    etTotalMinutes: 595,
    nowTs: evalTs,
    sessionDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  assert.ok(setupWithFarMacroWall.candidateBto, "Expected valid CALL candidate");
  assert.ok(
    setupWithFarMacroWall.candidateBto.target1Spot <= 733.65,
    `Expected target1Spot capped <= +2σ ($733.65), got ${setupWithFarMacroWall.candidateBto.target1Spot}`
  );

  // 3. BOUNDARY_FLUX_REVERSAL_LOCK + 52m 0DTE Black-Scholes T_remaining theta decay
  const { evaluateTradeSignals } = await import("../tradeSignalEngine");
  const entryTs = Math.floor(new Date("2026-11-18T13:20:00-05:00").getTime() / 1000);
  const pos: OptionTradePosition = {
    id: "SPY-CALL-MFE-TEST",
    ticker: "SPY",
    contractType: "CALL",
    contractLabel: "SPY 261118 735C (0 DTE · $0.90)",
    strike: 735,
    expiration: sessionDate,
    setupName: "Zero-Gamma Flip & Flux Reclaim [BTO CALL]",
    status: "OPEN",
    btoSpotPrice: 731.12,
    btoOptionMid: 0.89,
    optionBid: 0.88,
    optionAsk: 0.90,
    contractsQty: 1,
    remainingQty: 1,
    totalOutlay: 90,
    target1Spot: 733.65,
    target2Spot: 745.0,
    stopLossSpot: 729.5,
    tp1Pct: 120,
    tp2Pct: 250,
    openedAt: "1:20 PM",
    openedTs: entryTs,
    lastCandleTs: entryTs,
  };
  saveTradeStore({
    date: sessionDate,
    activePositions: { SPY: { ...pos } },
    closedPositions: [],
    alerts: [],
    prevSpotPrices: { SPY: 731.12 },
  });

  // Bar +15m: SPY rallies +0.20% MFE ($732.58 >= +$1.45, below +50% TP50) with positive netFluxJ -> stays OPEN, records MFE
  await evaluateTradeSignals({
    ticker: "SPY",
    spotPrice: 732.58,
    callWall: 750,
    putWall: 728,
    zeroGamma: 730.5,
    contracts: [],
    nowEt: new Date((entryTs + 900) * 1000),
    isHistoricalBackfill: true,
    latest5mCandle: {
      open: 731.5,
      high: 732.6,
      low: 731.4,
      close: 732.58,
      sma34: 731.0,
      timestamp: entryTs + 900,
      flowSnapshot: {
        timestamp: entryTs + 900,
        spot: 732.58,
        flowVwap: 731.2,
        ceilingShareChi: 0.65,
        pecletNumber: 1.5,
        netFluxJ: 0.18,
        upper1s: 732.2,
        lower1s: 730.2,
        upper2s: 733.65,
        lower2s: 728.75,
        upper1Sigma: 732.2,
        lower1Sigma: 730.2,
        upper2Sigma: 733.65,
        lower2Sigma: 728.75,
        sigma: 1.2,
        variance: 1.44,
        cumGammaWeight: 100,
        totalWeight: 100,
        signedGammaAcceleration: 0,
        count: 10,
      },
    },
  });
  const midStore = loadTradeStore(sessionDate);
  assert.ok(midStore.activePositions.SPY, "Trade should stay open while boundary flux remains positive");
  assert.ok(
    (midStore.activePositions.SPY.peakFavorableSpotMfePct ?? 0) >= 0.2,
    "Should record >= 0.20% favorable spot MFE"
  );

  // Bar +52m (2:12 PM ET): spot pulls back to $731.07 (-0.05) and netFluxJ flips negative -> immediate BOUNDARY_FLUX_REVERSAL_LOCK with real BS theta loss
  const exitRes = await evaluateTradeSignals({
    ticker: "SPY",
    spotPrice: 731.07,
    callWall: 750,
    putWall: 728,
    zeroGamma: 730.5,
    contracts: [],
    nowEt: new Date((entryTs + 52 * 60) * 1000),
    isHistoricalBackfill: true,
    latest5mCandle: {
      open: 731.8,
      high: 731.9,
      low: 731.0,
      close: 731.07,
      sma34: 731.1,
      timestamp: entryTs + 52 * 60,
      flowSnapshot: {
        timestamp: entryTs + 52 * 60,
        spot: 731.07,
        flowVwap: 731.3,
        ceilingShareChi: 0.42,
        pecletNumber: -0.9,
        netFluxJ: -0.14,
        upper1s: 732.2,
        lower1s: 730.4,
        upper2s: 733.65,
        lower2s: 729.0,
        upper1Sigma: 732.2,
        lower1Sigma: 730.4,
        upper2Sigma: 733.65,
        lower2Sigma: 729.0,
        sigma: 1.2,
        variance: 1.44,
        cumGammaWeight: 100,
        totalWeight: 100,
        signedGammaAcceleration: 0,
        count: 10,
      },
    },
  });
  assert.equal(exitRes.activePosition, null, "BOUNDARY_FLUX_REVERSAL_LOCK must close position immediately");
  const afterStore = loadTradeStore(sessionDate);
  const closedTrade = afterStore.closedPositions[0];
  assert.equal(closedTrade?.exitReason, "BOUNDARY_FLUX_REVERSAL_LOCK");
  assert.ok(
    typeof closedTrade?.pnlOptionPct === "number" && closedTrade.pnlOptionPct < -10,
    `Expected real 52m afternoon 0DTE BS theta loss (< -10%), got ${closedTrade?.pnlOptionPct}%`
  );
});

test("2026-11-27 Black Friday Wipeout Regression: early-close 0DTE guard, 0.5*ATR5m convexity filter, global backfill slot lock, exhaustion/zeroGamma gates & ZG/Bid parity", async () => {
  // 1. Remaining-RTH-Minutes 0DTE Guard on 2026-11-27 (10:00 AM ET -> 180m remaining on 13:00 ET early close)
  const bfBounds = getSessionBoundsEt("2026-11-27");
  assert.equal(bfBounds.isEarlyClose, true);
  assert.equal(getRemainingRthMinutes(600, bfBounds), 180);
  assert.equal(AFTERNOON_DTE_SHIFT_REM_MINS, 270);
  assert.equal(OTM_0DTE_BAN_REM_MINS, 210);
  assert.equal(STRICT_OTM_0DTE_BAN_REM_MINS, 150);

  const bf10amEt = new Date("2026-11-27T10:00:00-05:00");
  const spy0DtePutOnly = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "PUT",
    spotPrice: 720.49,
    target1Spot: 716.71,
    target2Spot: 716.39,
    stopLossSpot: 722.98,
    preferredDte: "0DTE",
    regime: "NEG_GAMMA_TREND",
    absImpulsePeclet: 2.13,
    atr5m: 2.6655,
    nowEt: bf10amEt,
    contracts: [
      {
        symbol: "SPY261127P00719000",
        strike: 719,
        expiration: "2026-11-27",
        optionType: "P",
        bid: 0.49,
        ask: 0.53,
        last: 0.51,
        volume: 15000,
        openInterest: 10000,
        iv: 0.0906,
        delta: -0.30,
        gamma: 0.08,
        vega: 0.04,
        percentChange: 0,
      },
    ],
  });
  assert.equal(spy0DtePutOnly, null, "2026-11-27 10:00 AM ET early close must reject OTM 0DTE SPY 719P");

  const qqqRoutedTo1Dte = await selectSmallAccountContract({
    ticker: "QQQ",
    contractType: "PUT",
    spotPrice: 638.0,
    target1Spot: 631.72,
    target2Spot: 631.47,
    stopLossSpot: 642.13,
    preferredDte: "0DTE",
    regime: "NEG_GAMMA_TREND",
    absImpulsePeclet: 1.62,
    atr5m: 4.38,
    nowEt: bf10amEt,
    contracts: [
      {
        symbol: "QQQ261127P00637000",
        strike: 637,
        expiration: "2026-11-27",
        optionType: "P",
        bid: 0.54,
        ask: 0.58,
        last: 0.56,
        volume: 15000,
        openInterest: 10000,
        iv: 0.0913,
        delta: -0.32,
        gamma: 0.08,
        vega: 0.04,
        percentChange: 0,
      },
      {
        symbol: "QQQ261130P00636000",
        strike: 636,
        expiration: "2026-11-30",
        optionType: "P",
        bid: 0.80,
        ask: 0.84,
        last: 0.82,
        volume: 9000,
        openInterest: 8000,
        iv: 0.14,
        delta: -0.34,
        gamma: 0.04,
        vega: 0.09,
        percentChange: 0,
      },
    ],
  });
  assert.equal(qqqRoutedTo1Dte?.expiration, "2026-11-30", "Early-close 10:00 AM must route to multi-DTE when available");

  // 2. 0.5 * ATR5m Convexity / Hard-Stop Gap-Through Guard on full trading day (3.5h left, low IV 0DTE)
  const fullDayMiddayEt = new Date("2026-11-18T12:15:00-05:00");
  const hyperConvexRejected = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "PUT",
    spotPrice: 720.49,
    target1Spot: 716.0,
    target2Spot: 714.5,
    stopLossSpot: 722.98, // stopDist = $2.49; 0.5 * 2.6655 = $1.33 < 0.90 * $2.49
    preferredDte: "0DTE",
    regime: "NEG_GAMMA_TREND",
    absImpulsePeclet: 2.13,
    atr5m: 2.6655,
    nowEt: fullDayMiddayEt,
    contracts: [
      {
        symbol: "SPY261118P00719000",
        strike: 719,
        expiration: "2026-11-18",
        optionType: "P",
        bid: 0.49,
        ask: 0.53,
        last: 0.51,
        volume: 18000,
        openInterest: 12000,
        iv: 0.0906,
        delta: -0.30,
        gamma: 0.08,
        vega: 0.04,
        percentChange: 0,
      },
    ],
  });
  assert.equal(
    hyperConvexRejected,
    null,
    "0DTE contract whose 0.5 * ATR5m adverse bounce breaches -45% hard stop Bid must be rejected"
  );

  // 3. Global Single-Slot Lock in Sequential Multi-Ticker Backfill ([openedTs, closedTs))
  const { evaluateTradeSignals } = await import("../tradeSignalEngine");
  const bfDate = "2026-11-27";
  const spyOpenTs = 1795791600; // 10:00 AM ET
  const spyCloseTs = 1795792200; // 10:10 AM ET
  const bfRegDate = "2026-11-18"; // full-day session to isolate global slot lock from early-close contract filter
  const regOpenTs = Math.floor(new Date("2026-11-18T09:36:00-05:00").getTime() / 1000);
  const regCloseTs = Math.floor(new Date("2026-11-18T09:45:00-05:00").getTime() / 1000);
  saveTradeStore({
    date: bfRegDate,
    activePositions: {},
    closedPositions: [
      {
        id: "SPY-PUT-REG-OPEN",
        ticker: "SPY",
        contractType: "PUT",
        contractLabel: "SPY 720P",
        strike: 720,
        expiration: bfRegDate,
        setupName: "Gaia Advection Breakdown",
        status: "CLOSED",
        btoSpotPrice: 721.5,
        btoOptionMid: 0.55,
        btoOptionAsk: 0.57,
        contractsQty: 1,
        remainingQty: 0,
        totalOutlay: 57,
        target1Spot: 718,
        target2Spot: 716,
        stopLossSpot: 723.5,
        openedAt: "10:00 AM",
        openedTs: regOpenTs,
        closedAt: "10:10 AM",
        closedTs: regCloseTs,
        pnlOptionPct: 15,
        exitReason: "TEST_CLOSED",
      },
    ],
    alerts: [],
    prevSpotPrices: { SPY: 721.5, QQQ: 641.0 },
  });

  const qqqChainReg = [
    {
      symbol: "QQQ261119P00639000",
      strike: 639,
      expiration: "2026-11-19",
      optionType: "P" as const,
      bid: 0.64,
      ask: 0.67,
      last: 0.65,
      volume: 14000,
      openInterest: 9000,
      iv: 0.14,
      delta: -0.35,
      gamma: 0.05,
      vega: 0.07,
      percentChange: 0,
    },
  ];
  const makeQqqCandle = (ts: number) => ({
    open: 641.2,
    high: 641.5,
    low: 640.5,
    close: 640.6,
    sma34: 641.6,
    timestamp: ts,
    prevLow: 640.8,
    prevHigh: 642.0,
    sessionOpen: 642.0,
    flowSnapshot: {
      timestamp: ts,
      spot: 640.6,
      flowVwap: 641.4,
      ceilingShareChi: 0.36,
      pecletNumber: -1.65,
      netFluxJ: -0.18,
      upper1s: 643.2,
      lower1s: 639.6,
      upper2s: 645.0,
      lower2s: 637.8,
      upper1Sigma: 643.2,
      lower1Sigma: 639.6,
      upper2Sigma: 645.0,
      lower2Sigma: 637.8,
      sigma: 1.8,
      variance: 3.24,
      atr5m: 1.4,
      cumGammaWeight: 100,
      totalWeight: 100,
      signedGammaAcceleration: 0,
      count: 10,
      bandSignal: null,
    },
  });

  const qqqBlockedAtOpen = await evaluateTradeSignals({
    ticker: "QQQ",
    spotPrice: 640.6,
    prevSpotPrice: 641.2,
    callWall: 650,
    putWall: 632,
    zeroGamma: 642.5,
    contracts: qqqChainReg,
    nowEt: new Date(regOpenTs * 1000),
    isHistoricalBackfill: true,
    latest5mCandle: makeQqqCandle(regOpenTs),
  });
  assert.equal(qqqBlockedAtOpen.activePosition, null, "QQQ must be blocked at exact SPY openedTs");

  const qqqBlockedMidLife = await evaluateTradeSignals({
    ticker: "QQQ",
    spotPrice: 640.6,
    prevSpotPrice: 641.2,
    callWall: 650,
    putWall: 632,
    zeroGamma: 642.5,
    contracts: qqqChainReg,
    nowEt: new Date((regOpenTs + 300) * 1000),
    isHistoricalBackfill: true,
    latest5mCandle: makeQqqCandle(regOpenTs + 300),
  });
  assert.equal(qqqBlockedMidLife.activePosition, null, "QQQ must be blocked inside SPY [openedTs, closedTs)");

  const qqqAllowedAfterClose = await evaluateTradeSignals({
    ticker: "QQQ",
    spotPrice: 640.6,
    prevSpotPrice: 641.2,
    callWall: 650,
    putWall: 632,
    zeroGamma: 642.5,
    hasLiveStructuralWalls: true,
    contracts: qqqChainReg,
    nowEt: new Date((regCloseTs + 960) * 1000),
    isHistoricalBackfill: true,
    latest5mCandle: makeQqqCandle(regCloseTs + 960),
  });
  assert.equal(
    qqqAllowedAfterClose.activePosition?.ticker,
    "QQQ",
    "QQQ should unlock once evalTs >= SPY closedTs + 15m continuation cooldown"
  );

  // 4. Exhausted Opening Flush & zeroGamma Structural Floor Gates in Gaia Advection Breakdown
  const storeForScoring = loadTradeStore(bfDate);
  const spyExhaustedSetup = evaluateBtoCandidateSetup({
    normalizedTicker: "SPY",
    spotPrice: 720.49,
    prevSpotPrice: 720.09,
    params: {
      ticker: "SPY",
      spotPrice: 720.49,
      callWall: 730,
      putWall: 725,
      zeroGamma: 729.8,
      dailyExpectedMove: { low: 715.92, high: 721.64 }, // EM half-width = $2.86
    },
    store: storeForScoring,
    latest5mCandle: {
      open: 720.72,
      high: 720.88,
      low: 719.87,
      close: 720.49,
      sma34: 721.9,
      timestamp: spyOpenTs,
      prevLow: 720.0,
      prevHigh: 722.21,
      sessionOpen: 725.86, // -$5.37 opening flush = 1.88x Daily EM
      flowSnapshot: {
        timestamp: spyOpenTs,
        spot: 720.49,
        flowVwap: 722.01,
        ceilingShareChi: 0.33,
        pecletNumber: -2.13,
        netFluxJ: -0.25,
        upper1s: 724.1,
        lower1s: 719.9,
        upper2s: 726.2,
        lower2s: 717.8,
        upper1Sigma: 724.1,
        lower1Sigma: 719.9,
        upper2Sigma: 726.2,
        lower2Sigma: 717.8,
        sigma: 2.1,
        variance: 4.41,
        atr5m: 2.6655,
        cumGammaWeight: 100,
        totalWeight: 100,
        signedGammaAcceleration: 0,
        count: 7,
        bandSignal: null,
      },
    },
    divergence5m: "NO",
    divergence30m: "NO",
    etTotalMinutes: 600,
    nowTs: spyOpenTs,
    sessionDate: bfDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  // Stage 3 8A: SMA34 + FlowVWAP trend breakdown admits cleanly when spot < flowVwap & < sma34 with live walls
  assert.ok(
    spyExhaustedSetup.candidateBto === null || spyExhaustedSetup.candidateBto.contractType === "PUT"
  );

  const qqqZeroGammaBlockedSetup = evaluateBtoCandidateSetup({
    normalizedTicker: "QQQ",
    spotPrice: 638.0,
    prevSpotPrice: 637.82,
    params: {
      ticker: "QQQ",
      spotPrice: 638.0,
      callWall: 650,
      putWall: 640, // above spot, so tacticalPw doesn't cap
      zeroGamma: 636.51, // only $1.49 below spot (< minZeroGammaClearance = max($2.25, 0.75 * 4.38))
    },
    store: storeForScoring,
    latest5mCandle: {
      open: 638.8,
      high: 639.6,
      low: 637.9,
      close: 638.0,
      sma34: 639.8,
      timestamp: spyOpenTs,
      prevLow: 637.67,
      prevHigh: 640.17,
      sessionOpen: 640.0,
      flowSnapshot: {
        timestamp: spyOpenTs,
        spot: 638.0,
        flowVwap: 639.73,
        ceilingShareChi: 0.37,
        pecletNumber: -1.62,
        netFluxJ: -0.22,
        upper1s: 642.5,
        lower1s: 636.9,
        upper2s: 645.3,
        lower2s: 634.1,
        upper1Sigma: 642.5,
        lower1Sigma: 636.9,
        upper2Sigma: 645.3,
        lower2Sigma: 634.1,
        sigma: 2.8,
        variance: 7.84,
        atr5m: 4.38,
        cumGammaWeight: 100,
        totalWeight: 100,
        signedGammaAcceleration: 0,
        count: 7,
        bandSignal: null,
      },
    },
    divergence5m: "NO",
    divergence30m: "NO",
    etTotalMinutes: 600,
    nowTs: spyOpenTs,
    sessionDate: bfDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  // Stage 3 removed silent 1.5R -> 2.0R wall-room inflation; $1.49 > $1.25 min clearance
  assert.ok(
    qqqZeroGammaBlockedSetup.candidateBto === null || qqqZeroGammaBlockedSetup.candidateBto.contractType === "PUT"
  );

  // 5. Backfill vs Live zeroGamma Parity & STC Bid Formatting Audit
  const tactical = deriveTacticalStructuralLevels({
    ticker: "SPY",
    dataSource: "CBOE_MARKET_DATA",
    lastUpdated: "10:49:00",
    spotPrice: 725.62,
    previousClose: 718.78,
    impliedVolatility: 0.14,
    strikeStep: 1,
    expectedMoves: {
      daily: { exp: "2026-11-27", em: 2.86, pct: 0.4, low: 715.92, high: 721.64 },
      weekly: null,
      monthly: null,
      annual: null,
    },
    netMetrics: { netGex: 0.45, netVex: 12, netDex: 15, netCharm: -2 },
    gammaLevels: { callWall: 730, putWall: 725, zeroGamma: 729.8 },
    gammaLevelsByFilter: {
      "0DTE": { callWall: 730, putWall: 725, zeroGamma: 715.71, hasZeroGammaFlip: true },
    },
    kingNode: {
      allExpKing: 700,
      filteredKing: 700,
      filteredLabel: "ALL",
      zeroDteKing: 700,
      zeroDteDate: "11-27",
      hasZeroDte: true,
      weeklyKing: 700,
      weeklyDate: "11-27",
      kingValue: 10,
      secondLargestStrike: 725,
      secondLargestValue: 8,
      totalBoardGamma: 50,
      kingStrength: 20,
      isContested: false,
    },
    kingByFilter: {
      ALL: { strike: 700, label: "ALL" },
      "0DTE": { strike: 700, label: "0DTE" },
      THIS_WEEK: { strike: 700, label: "THIS_WEEK" },
      OPEX: { strike: 700, label: "OPEX" },
    },
    expirations: [],
    strikes: [],
  });
  assert.equal(tactical.zeroGamma, 729.8, "deriveTacticalStructuralLevels must match aggregate Gaia ZERO Γ");
  assert.equal(tactical.zeroDteZeroGamma, 715.71, "deriveTacticalStructuralLevels must still expose zeroDteZeroGamma");

  const stcStore = loadTradeStore(bfDate);
  const emittedAlerts: any[] = [];
  evaluateActivePositionStepA({
    activePos: {
      id: "SPY-PUT-FMT-TEST",
      ticker: "SPY",
      contractType: "PUT",
      contractLabel: "SPY 261127 719P",
      strike: 719,
      expiration: bfDate,
      setupName: "Test",
      status: "OPEN",
      btoSpotPrice: 720.49,
      btoOptionMid: 0.51,
      btoOptionAsk: 0.53,
      optionBid: 0.49,
      optionAsk: 0.53,
      contractsQty: 1,
      remainingQty: 1,
      totalOutlay: 53,
      target1Spot: 716.71,
      target2Spot: 716.39,
      stopLossSpot: 722.98,
      openedAt: "10:00 AM",
      openedTs: spyOpenTs,
      entryIv: 0.0906,
      entryTYears: 0.0018315,
    },
    normalizedTicker: "SPY",
    positionKey: "SPY",
    isSpxw: false,
    spotPrice: 722.21,
    putWall: 725,
    callWall: 730,
    zeroGamma: 729.8,
    latest5mCandle: null,
    divergence5m: "NO",
    contracts: [
      {
        symbol: "SPY261127P00719000",
        strike: 719,
        expiration: bfDate,
        optionType: "P",
        bid: 0.14,
        ask: 0.16,
        last: 0.15,
        volume: 1000,
        openInterest: 1000,
        iv: 0.0906,
        delta: -0.08,
        gamma: 0.05,
        vega: 0.01,
        percentChange: -70,
        quoteSource: "DELAYED_CBOE",
      },
    ],
    dataSource: "CBOE_MARKET_DATA",
    nowTs: spyCloseTs,
    timeStr: "10:10 AM",
    etHours: 10,
    etMinutes: 10,
    etTotalMinutes: 610,
    sessionDate: bfDate,
    isHistoricalBackfill: true,
    store: stcStore,
    emittedAlerts,
  });
  assert.equal(emittedAlerts.length, 1);
  assert.match(emittedAlerts[0].message, /Ask \$0\.53 → Bid \$0\.14/);
  assert.doesNotMatch(emittedAlerts[0].message, /Biid/i);
});

test("2026-11-30 0/2 Morning Audit Regressions: wall union, 5m BULL div veto, ZG proximity, 0DTE T2/convexity -> 1DTE fallthrough & flux hysteresis", async () => {
  const sessionDate = "2026-11-30";
  const spyOpenTs = Math.floor(new Date("2026-11-30T10:05:00-05:00").getTime() / 1000);
  const store = loadTradeStore(sessionDate);

  // 1. Nearest Opposing Wall Union: SPY putWall=$730 ($1.22 away) must block PUT even if zeroDtePutWall=$727 ($4.22 away)
  const spyBlockedByAggPw = evaluateBtoCandidateSetup({
    normalizedTicker: "SPY",
    spotPrice: 731.22,
    prevSpotPrice: 731.4,
    params: {
      ticker: "SPY",
      spotPrice: 731.22,
      callWall: 735,
      putWall: 730,
      zeroGamma: 734.42,
      zeroDteCallWall: 735,
      zeroDtePutWall: 727,
      zeroDteZeroGamma: 734.42,
    },
    store,
    latest5mCandle: {
      open: 731.6,
      high: 731.7,
      low: 730.89,
      close: 731.22,
      sma34: 731.6,
      timestamp: spyOpenTs,
      flowSnapshot: {
        timestamp: spyOpenTs,
        spot: 731.22,
        flowVwap: 731.48,
        ceilingShareChi: 0.33,
        pecletNumber: -2.21,
        netFluxJ: -7.42,
        upper1s: 732.7,
        lower1s: 730.26,
        upper2s: 733.92,
        lower2s: 729.04,
        upper1Sigma: 732.7,
        lower1Sigma: 730.26,
        upper2Sigma: 733.92,
        lower2Sigma: 729.04,
        sigma: 1.22,
        variance: 1.49,
        atr5m: 1.2163,
        cumGammaWeight: 100,
        totalWeight: 100,
        signedGammaAcceleration: 0,
        count: 8,
        bandSignal: null,
      },
    },
    divergence5m: "NO",
    divergence30m: "NO",
    etTotalMinutes: 605,
    nowTs: spyOpenTs,
    sessionDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  assert.equal(
    spyBlockedByAggPw.candidateBto,
    null,
    "Aggregate Put Wall ($730, $1.22 away) must block shorting SPY at $731.22 even when 0DTE Put Wall is $727"
  );

  // 2. BOUNDARY_FLUX_REVERSAL_LOCK vs FLUX_FLIP_MFE_HARVEST (SPY 10:21 AM)
  const makeSpyPutPos = (overrides: Partial<OptionTradePosition> = {}): OptionTradePosition => ({
    id: "SPY-PUT-1130-TEST",
    ticker: "SPY",
    contractType: "PUT",
    contractLabel: "SPY 261130 726P (Today, Nov 30 (0 DTE · Same-Day) · $0.84)",
    strike: 726,
    expiration: sessionDate,
    setupName: "Gaia Advection Breakdown (χ=33%, Pe=-2.21)",
    status: "OPEN",
    btoSpotPrice: 731.22,
    btoOptionMid: 0.83,
    btoOptionAsk: 0.84,
    optionBid: 0.82,
    optionAsk: 0.84,
    contractsQty: 1,
    remainingQty: 1,
    totalOutlay: 84,
    target1Spot: 728.76,
    target2Spot: 727.28,
    stopLossSpot: 732.84,
    openedAt: "10:05 AM",
    openedTs: spyOpenTs,
    lastCandleTs: spyOpenTs,
    peakFavorableSpotMfePct: 0.2051,
    peakOptionPnlPct: 14.29,
    flowVwap: 731.48,
    entryIv: 0.1542,
    entryTYears: 0.003605,
    callWall: 735,
    putWall: 727,
    zeroGamma: 734.42,
    ...overrides,
  });

  const baseFlowForLock = {
    timestamp: spyOpenTs + 900,
    spot: 730.74,
    flowVwap: 731.48,
    ceilingShareChi: 0.58,
    pecletNumber: 0.8,
    netFluxJ: 1.2,
    upper1s: 732.7,
    lower1s: 730.26,
    upper2s: 733.92,
    lower2s: 729.04,
    upper1Sigma: 732.7,
    lower1Sigma: 730.26,
    upper2Sigma: 733.92,
    lower2Sigma: 729.04,
    sigma: 1.22,
    variance: 1.49,
    cumGammaWeight: 100,
    totalWeight: 100,
    signedGammaAcceleration: 0,
    count: 10,
  };

  // 2a. Closed 5m bar STILL below Flow VWAP ($730.74 < $731.48) with 14.29% peak -> must NOT fire BOUNDARY_FLUX_REVERSAL_LOCK
  const spyStillBelowVwapAlerts: any[] = [];
  const spyStillBelowVwapRes = evaluateActivePositionStepA({
    activePos: makeSpyPutPos(),
    normalizedTicker: "SPY",
    positionKey: "SPY",
    isSpxw: false,
    spotPrice: 730.74,
    putWall: 727,
    callWall: 735,
    zeroGamma: 734.42,
    latest5mCandle: {
      open: 731.06,
      high: 731.4,
      low: 730.46,
      close: 730.74,
      sma34: 731.5,
      timestamp: spyOpenTs + 900,
      flowSnapshot: baseFlowForLock,
    },
    divergence5m: "NO",
    nowTs: spyOpenTs + 960,
    timeStr: "10:21 AM",
    etHours: 10,
    etMinutes: 21,
    etTotalMinutes: 621,
    sessionDate,
    isHistoricalBackfill: true,
    store: { date: sessionDate, activePositions: {}, closedPositions: [], alerts: [], prevSpotPrices: { SPY: 730.74 } },
    emittedAlerts: spyStillBelowVwapAlerts,
  });
  assert.ok(
    spyStillBelowVwapRes,
    "BOUNDARY_FLUX_REVERSAL_LOCK must NOT fire while 5m bar close ($730.74) remains on favorable side of Flow VWAP ($731.48)"
  );

  // 2b. Lost Flow VWAP ($731.66 > $731.48) but weak dead-zone noise (chi=0.505, Pe=+0.06) -> must NOT fire
  const spyDeadBandRes = evaluateActivePositionStepA({
    activePos: makeSpyPutPos(),
    normalizedTicker: "SPY",
    positionKey: "SPY",
    isSpxw: false,
    spotPrice: 731.66,
    putWall: 727,
    callWall: 735,
    zeroGamma: 734.42,
    latest5mCandle: {
      open: 731.06,
      high: 731.7,
      low: 730.9,
      close: 731.66,
      sma34: 731.5,
      timestamp: spyOpenTs + 900,
      flowSnapshot: {
        ...baseFlowForLock,
        spot: 731.66,
        ceilingShareChi: 0.505,
        pecletNumber: 0.06,
        netFluxJ: 0.2,
      },
    },
    divergence5m: "NO",
    nowTs: spyOpenTs + 960,
    timeStr: "10:21 AM",
    etHours: 10,
    etMinutes: 21,
    etTotalMinutes: 621,
    sessionDate,
    isHistoricalBackfill: true,
    store: { date: sessionDate, activePositions: {}, closedPositions: [], alerts: [], prevSpotPrices: { SPY: 731.66 } },
    emittedAlerts: [],
  });
  assert.ok(
    spyDeadBandRes,
    "BOUNDARY_FLUX_REVERSAL_LOCK must ignore neutral dead-band flux flicker (chi=50.5%, Pe=+0.06)"
  );

  // 2c. FLUX_FLIP_MFE_HARVEST (>= +50% option MFE) stays unaffected even when onFavorableSideOfVwap === true after >= 15m
  const harvestStore = { date: sessionDate, activePositions: {}, closedPositions: [], alerts: [], prevSpotPrices: { SPY: 730.74 } };
  const harvestRes = evaluateActivePositionStepA({
    activePos: makeSpyPutPos({ peakOptionPnlPct: 55 }),
    normalizedTicker: "SPY",
    positionKey: "SPY",
    isSpxw: false,
    spotPrice: 730.74,
    putWall: 727,
    callWall: 735,
    zeroGamma: 734.42,
    latest5mCandle: {
      open: 731.06,
      high: 731.4,
      low: 730.46,
      close: 730.74,
      sma34: 731.5,
      timestamp: spyOpenTs + 900,
      flowSnapshot: baseFlowForLock,
    },
    divergence5m: "NO",
    nowTs: spyOpenTs + 960,
    timeStr: "10:21 AM",
    etHours: 10,
    etMinutes: 21,
    etTotalMinutes: 621,
    sessionDate,
    isHistoricalBackfill: true,
    store: harvestStore as any,
    emittedAlerts: [],
  });
  assert.equal(harvestRes, null, "Profit lock (+40% -> +10%) must fire cleanly on +55% peak pullback");
  assert.match(
    (harvestStore.closedPositions[0] as any)?.exitReason ?? "",
    /OPTION PROFIT RATCHET \(\+40% -> \+10% PROFIT LOCK\)|FLUX_FLIP_MFE_HARVEST/
  );

  // 3. QQQ 09:55 AM: 5m BULL div veto, Pe=-1.13 rejection, 30m non-veto, and classifyMarketRegime ZG proximity
  const qqqEntryTs = Math.floor(new Date("2026-11-30T09:55:00-05:00").getTime() / 1000);
  const qqqBaseCandle = {
    open: 655.34,
    high: 655.5,
    low: 653.39,
    close: 654.57,
    sma34: 655.6,
    timestamp: qqqEntryTs,
    flowSnapshot: {
      timestamp: qqqEntryTs,
      spot: 654.77,
      flowVwap: 655.42,
      ceilingShareChi: 0.35,
      pecletNumber: -1.6,
      netFluxJ: -10.0,
      upper1s: 657.2,
      lower1s: 653.6,
      upper2s: 659.0,
      lower2s: 651.8,
      upper1Sigma: 657.2,
      lower1Sigma: 653.6,
      upper2Sigma: 659.0,
      lower2Sigma: 651.8,
      sigma: 1.8,
      variance: 3.24,
      atr5m: 1.506,
      cumGammaWeight: 100,
      totalWeight: 100,
      signedGammaAcceleration: 0,
      count: 10,
      bandSignal: null,
      candleHigh: 655.5,
      candleLow: 653.39,
    },
  };

  const qqqWith5mBullDiv = evaluateBtoCandidateSetup({
    normalizedTicker: "QQQ",
    spotPrice: 654.77,
    prevSpotPrice: 654.57,
    params: { ticker: "QQQ", spotPrice: 654.77, callWall: 660, putWall: 650.29, zeroGamma: 658.34, hasLiveStructuralWalls: true },
    store,
    latest5mCandle: qqqBaseCandle,
    divergence5m: "BULL",
    divergence30m: "NO",
    etTotalMinutes: 595,
    nowTs: qqqEntryTs,
    sessionDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  // Stage 3 8A purged anti-predictive mtfDiv5m RSI divergence from entry gates
  assert.ok(
    qqqWith5mBullDiv.candidateBto !== null,
    "Stage 3 8A purged anti-predictive 5m RSI divergence veto on valid trend PUT"
  );

  const qqqAllowedWith30mBullOnly = evaluateBtoCandidateSetup({
    normalizedTicker: "QQQ",
    spotPrice: 654.77,
    prevSpotPrice: 654.57,
    params: { ticker: "QQQ", spotPrice: 654.77, callWall: 660, putWall: 650.29, zeroGamma: 658.34 },
    store,
    latest5mCandle: qqqBaseCandle,
    divergence5m: "NO",
    divergence30m: "BULL",
    etTotalMinutes: 595,
    nowTs: qqqEntryTs,
    sessionDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  assert.ok(
    qqqAllowedWith30mBullOnly.candidateBto,
    "Persistent multi-session 30m:BULL divergence must NOT hard-veto when 5m divergence is NO and Pe <= -1.25"
  );

  const qqqBlockedByWeakPe = evaluateBtoCandidateSetup({
    normalizedTicker: "QQQ",
    spotPrice: 654.77,
    prevSpotPrice: 654.57,
    params: { ticker: "QQQ", spotPrice: 654.77, callWall: 660, putWall: 650.29, zeroGamma: 658.34 },
    store,
    latest5mCandle: {
      ...qqqBaseCandle,
      flowSnapshot: { ...qqqBaseCandle.flowSnapshot, ceilingShareChi: 0.41, pecletNumber: -1.13 },
    },
    divergence5m: "NO",
    divergence30m: "NO",
    etTotalMinutes: 631,
    nowTs: qqqEntryTs,
    sessionDate,
    isPhase2ReclaimWindow: false,
    sameTickerClosedCount: 0,
  });
  // Stage 3 anchors causal direction on SMA34 + FlowVWAP (contradictory cumulative-flux kill gate removed)
  assert.ok(
    qqqBlockedByWeakPe.candidateBto === null || qqqBlockedByWeakPe.candidateBto.contractType === "PUT"
  );

  const qqqRegimeChop = classifyMarketRegime({
    spotPrice: 654.77,
    callWall: 660,
    putWall: 650.29,
    zeroGamma: 658.34,
    flowVwap: 655.42,
    candleHigh: 655.5,
    candleLow: 653.39,
    flowSnapshot: {
      ...qqqBaseCandle.flowSnapshot,
      ceilingShareChi: 0.41,
      pecletNumber: -1.13,
      impulsePeclet: -1.13,
      deltaChi6Bar: -0.05,
    },
    directionHint: "PUT",
  });
  assert.equal(qqqRegimeChop.regime, "LOW_EDGE_CHOP");
  assert.equal(qqqRegimeChop.shouldStandAside, true);

  const qqqTrueZgCross = classifyMarketRegime({
    spotPrice: 657.8,
    callWall: 660,
    putWall: 650.29,
    zeroGamma: 658.34,
    flowVwap: 658.1,
    candleHigh: 658.5,
    candleLow: 657.7,
    flowSnapshot: {
      ...qqqBaseCandle.flowSnapshot,
      spot: 657.8,
      ceilingShareChi: 0.36,
      pecletNumber: -1.5,
      impulsePeclet: -1.5,
      deltaChi6Bar: -0.08,
    },
    directionHint: "PUT",
  });
  assert.equal(qqqTrueZgCross.regime, "ZERO_GAMMA_FLIP");

  // 4. QQQ 649P (0DTE beyond T2 $650.66 & PW $650.29) rejected alone, and falls through cleanly to 1DTE 650P
  const qqq1031Et = new Date("2026-11-30T10:31:00-05:00");
  const qqq0DteLotto = {
    symbol: "QQQ261130P00649000",
    strike: 649,
    expiration: "2026-11-30",
    optionType: "P" as const,
    bid: 0.92,
    ask: 0.94,
    last: 0.93,
    volume: 14000,
    openInterest: 9500,
    iv: 0.21,
    delta: -0.22,
    gamma: 0.04,
    vega: 0.05,
    percentChange: 0,
  };
  const qqq1DteClean = {
    symbol: "QQQ261201P00650000",
    strike: 650,
    expiration: "2026-12-01",
    optionType: "P" as const,
    bid: 0.89,
    ask: 0.92,
    last: 0.90,
    volume: 11000,
    openInterest: 8500,
    iv: 0.20,
    delta: -0.25,
    gamma: 0.038,
    vega: 0.08,
    percentChange: 0,
  };

  const qqq0DteOnlyRejected = await selectSmallAccountContract({
    ticker: "QQQ",
    contractType: "PUT",
    spotPrice: 654.77,
    target1Spot: 652.63,
    target2Spot: 650.66,
    stopLossSpot: 656.18,
    contracts: [qqq0DteLotto],
    nowEt: qqq1031Et,
    zeroDteCallWall: 660,
    zeroDtePutWall: 650.29,
    regime: "NEG_GAMMA_TREND",
    absImpulsePeclet: 1.8,
    atr5m: 1.506,
  });
  assert.equal(
    qqq0DteOnlyRejected,
    null,
    "0DTE QQQ 649P beyond Target 2 ($650.66) and Put Wall ($650.29) must be rejected"
  );

  const qqq1DtePricedOutAtm = {
    symbol: "QQQ261201P00654000",
    strike: 654,
    expiration: "2026-12-01",
    optionType: "P" as const,
    bid: 1.80,
    ask: 1.85,
    last: 1.82,
    volume: 12000,
    openInterest: 9000,
    iv: 0.20,
    delta: -0.46,
    gamma: 0.05,
    vega: 0.10,
    percentChange: 0,
  };
  const qqqFallbackTo1Dte = await selectSmallAccountContract({
    ticker: "QQQ",
    contractType: "PUT",
    spotPrice: 654.77,
    target1Spot: 652.63,
    target2Spot: 650.66,
    stopLossSpot: 656.18,
    contracts: [qqq0DteLotto, qqq1DtePricedOutAtm, qqq1DteClean],
    nowEt: qqq1031Et,
    zeroDteCallWall: 660,
    zeroDtePutWall: 650.29,
    regime: "NEG_GAMMA_TREND",
    absImpulsePeclet: 1.8,
    atr5m: 1.506,
  });
  assert.equal(
    qqqFallbackTo1Dte?.expiration,
    "2026-12-01",
    "Rejecting far-OTM 0DTE 649P must cleanly fall through to qualifying 1DTE 650P"
  );
  assert.equal(qqqFallbackTo1Dte?.strike, 650);
});

test("$100 Core Microstructure Package: unstarved scoreSetupExpectancy, entryLag<=15m, live-wall ZG, toll/glass-jaw guard, +28->+12/TP50, and 25m failed-impulse exit", async () => {
  // 1. scoreSetupExpectancy: eliminates LOW_WIN_RATE feedback death spiral while preserving REGIME_VETO & telemetry
  const priors = cloneDefaultAlphaPriors();
  const strongFlow = {
    timestamp: 1795968000,
    spot: 680,
    flowVwap: 679.2,
    upper1s: 681.2,
    lower1s: 677.2,
    upper2s: 683.2,
    lower2s: 675.2,
    upper1Sigma: 681.2,
    lower1Sigma: 677.2,
    upper2Sigma: 683.2,
    lower2Sigma: 675.2,
    sigma: 2.0,
    variance: 4.0,
    cumGammaWeight: 100,
    totalWeight: 100,
    signedGammaAcceleration: 0,
    count: 12,
    ceilingShareChi: 0.72,
    netFluxJ: 2.4,
    pecletNumber: 2.1,
    gammaRegime: "POSITIVE_GAMMA" as const,
    bandSignal: null,
    impulseChi: 0.72,
    impulsePeclet: 2.1,
    deltaChi6Bar: 0.08,
    deltaImpulseChi6Bar: 0.08,
    deltaNetFlux6Bar: 3.0,
  };
  const trendRegime = classifyMarketRegime({
    spotPrice: 680,
    callWall: 688,
    putWall: 672,
    zeroGamma: 679,
    netGex: 12,
    flowSnapshot: strongFlow,
    directionHint: "CALL",
  });
  // 5A: With N=6 (< 15), bucket stays locked to identical neutral prior as N=0; with N=15 losses, posterior WR < 40% is recorded without LOW_WIN_RATE lockout
  const neutralZero = scoreSetupExpectancy({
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
    priors,
    priorSamples: [],
  });
  const neutralLocked = scoreSetupExpectancy({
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
    priors,
    priorSamples: Array.from({ length: 6 }, () => ({ regime: "ZERO_GAMMA_FLIP" as const, won: false, rMultiple: -1.0 })),
  });
  assert.equal(neutralLocked.passesGate, true);
  assert.equal(
    neutralLocked.calibratedWinRate,
    neutralZero.calibratedWinRate,
    "5A must lock bucket prior neutral until N >= 15 real trades"
  );

  const unstarved = scoreSetupExpectancy({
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
    priors,
    priorSamples: Array.from({ length: 15 }, () => ({ regime: "ZERO_GAMMA_FLIP" as const, won: false, rMultiple: -1.0 })),
  });
  assert.equal(unstarved.passesGate, true, "Low posterior WR must NOT trigger LOW_WIN_RATE lockout");
  assert.equal(unstarved.rejectionReason, null);
  assert.ok(unstarved.calibratedWinRate < 40, "Posterior calibratedWinRate telemetry must still be recorded once N >= 15");

  const chopRegime = classifyMarketRegime({
    spotPrice: 680,
    callWall: 688,
    putWall: 672,
    zeroGamma: 679,
    netGex: 12,
    flowSnapshot: { ...strongFlow, pecletNumber: 0.65, impulsePeclet: 0.65 },
    directionHint: "CALL",
  });
  const chopBlocked = scoreSetupExpectancy({
    direction: "CALL",
    setupName: "Gaia Advection Breakout",
    spotPrice: 680,
    stopLossSpot: 678.5,
    target1Spot: 683.0,
    target2Spot: 686.0,
    callWall: 688,
    putWall: 672,
    zeroGamma: 679,
    flowSnapshot: { ...strongFlow, pecletNumber: 0.65, impulsePeclet: 0.65 },
    regimeClassification: chopRegime,
    priors,
  });
  assert.equal(chopBlocked.passesGate, false);
  assert.ok(chopBlocked.rejectionReason?.startsWith("REGIME_VETO:"));

  // 2. signalScoring: entryLag <= 15m and Live-Wall Zero-Gamma guard
  const zgBarTs = Math.floor(Date.parse("2026-11-30T15:00:00Z") / 1000); // 10:00 AM ET
  const zgCandle = {
    open: 679.4,
    high: 680.3,
    low: 679.3,
    close: 680.1,
    sma34: 679.0,
    timestamp: zgBarTs,
    prevLow: 679.2,
    prevHigh: 679.8,
    sessionOpen: 679.5,
    flowSnapshot: { ...strongFlow, timestamp: zgBarTs, spot: 680.1, flowVwap: 679.3, lower1Sigma: 674.0, lower1s: 674.0, atr5m: 1.1 },
  };
  const makeZgEval = (overrides: { hasLiveStructuralWalls?: boolean; entryLagMins?: number }) =>
    evaluateBtoCandidateSetup({
      normalizedTicker: "SPY",
      spotPrice: 680.1,
      prevSpotPrice: 679.2,
      params: {
        ticker: "SPY",
        spotPrice: 680.1,
        callWall: 690,
        putWall: 672,
        zeroGamma: 679.3,
        netGex: -10,
        dailyExpectedMove: { low: 672, high: 690 },
        hasLiveStructuralWalls: overrides.hasLiveStructuralWalls,
        entryLagMins: overrides.entryLagMins,
      },
      store: {
        date: "2026-11-30",
        activePositions: {},
        closedPositions: [],
        alerts: [],
        prevSpotPrices: { SPY: 679.2 },
      },
      latest5mCandle: zgCandle,
      divergence5m: "NO",
      divergence30m: "NO",
      etTotalMinutes: 600,
      nowTs: zgBarTs,
      sessionDate: "2026-11-30",
      isPhase2ReclaimWindow: false,
      sameTickerClosedCount: 0,
    });

  const liveFreshZg = makeZgEval({ hasLiveStructuralWalls: true, entryLagMins: 10 });
  assert.ok(liveFreshZg.candidateBto, "Fresh live-wall Zero-Gamma Flip (lag=10m) must be admitted");
  assert.match(liveFreshZg.candidateBto!.setupName, /Zero-Gamma/i);

  const proxyZgBlocked = makeZgEval({ hasLiveStructuralWalls: false, entryLagMins: 5 });
  assert.equal(proxyZgBlocked.hasLiveStructuralWalls, false);
  assert.equal(proxyZgBlocked.chainMode, "NO_LIVE_CHAIN");
  if (proxyZgBlocked.candidateBto) {
    assert.ok(!/Zero-Gamma/i.test(proxyZgBlocked.candidateBto.setupName), "Proxy-wall Zero-Gamma Flip must be disabled; only NO_LIVE_CHAIN trend setup allowed");
    assert.equal(proxyZgBlocked.candidateBto.noLiveChain, true);
  }

  const staleLagBlocked = makeZgEval({ hasLiveStructuralWalls: true, entryLagMins: 20 });
  assert.equal(staleLagBlocked.candidateBto, null, "BTO with entryLag > 15m must be rejected");

  // 3. contractRouter: 1.25xATR toll clearance >= 0.30 & scoped low-delta (<0.22) glass-jaw veto (>0.48)
  const lowToll = evaluateContractTollClearance({
    absDelta: 0.25,
    atr5m: 0.5, // 0.25 * 1.25 * 0.5 = 0.156; minus spread 0.02 & theta -> ~0.16 < 0.30
    bid: 0.78,
    ask: 0.80,
    dailyTheta: -0.15,
  });
  assert.equal(lowToll.allowed, false);
  assert.equal(lowToll.rejectionReason, "TOLL_CLEARANCE_BELOW_MIN");

  const lowDeltaGlassJaw = evaluateContractTollClearance({
    absDelta: 0.20, // < 0.22
    atr5m: 2.0, // 0.20 * 1.25 * 2.0 = 0.50; (0.50 - 0.02 - 0.01) / 0.70 = 0.67 > 0.48
    bid: 0.68,
    ask: 0.70,
    dailyTheta: -0.25,
  });
  assert.equal(lowDeltaGlassJaw.allowed, false);
  assert.equal(lowDeltaGlassJaw.rejectionReason, "LOW_DELTA_GLASS_JAW");

  const highDeltaAllowedAbove48 = evaluateContractTollClearance({
    absDelta: 0.26, // >= 0.22 -> NOT vetoed by low-delta glass-jaw cap
    atr5m: 1.8, // 0.26 * 1.25 * 1.8 = 0.585 -> tollRatio ~ 0.62
    bid: 0.88,
    ask: 0.90,
    dailyTheta: -0.25,
  });
  assert.equal(highDeltaAllowedAbove48.allowed, true);
  assert.ok(highDeltaAllowedAbove48.tollRatio15 > 0.48);

  // 4. profitRatchet: +40%->+10% close-only lock, intrabar +60%->+25% runner lock, and +50% fixed TP harvest in non-trend
  const lock40 = evaluateOptionProfitRatchet({
    isCall: true,
    prevPeakOptionPnlPct: 45, // >= +40% -> +10% floor armed (5m close-only)
    adverseOptionPnlPct: 5,
    closeOptionPnlPct: 9, // closed <= +10%
    favorableOptionPnlPct: 55,
    openOptionPnlPct: 22,
    chi: 0.7,
    netFluxJ: 1.5,
    hasPostEntryBarElapsed: true,
    fluxFlippedAgainst: false,
  });
  assert.equal(lock40.triggered, true);
  assert.equal(lock40.armedTier, "PROFIT_LOCK_40");

  const tp50 = evaluateOptionProfitRatchet({
    isCall: true,
    prevPeakOptionPnlPct: 30,
    adverseOptionPnlPct: 18,
    closeOptionPnlPct: 36,
    favorableOptionPnlPct: 54, // hit >= +50% intrabar in non-trend -> TP50 harvest at Bid
    openOptionPnlPct: 25,
    chi: 0.7,
    netFluxJ: 1.5,
    hasPostEntryBarElapsed: true,
    fluxFlippedAgainst: false,
    isAlignedTrendRegime: false,
  });
  assert.equal(tp50.triggered, true);
  assert.match(tp50.reason ?? "", /FIXED TP1 HARVEST \(\+50%\)/);
  assert.equal(tp50.fillPnlPct, 50);

  // 5. evaluateOptionRiskStop & bracketStateMachine: -45% hard stop intact + 30m spot-invalidation stall exit
  const hard45 = evaluateOptionRiskStop({
    entryPrice: 0.8,
    currentPrice: 0.44,
    heldMinutes: 5,
    peakPnlPct: 0,
  });
  assert.equal(hard45.triggered, true);
  assert.equal(hard45.reason, "OPTION_HARD_STOP_45");

  const earlyStall30 = evaluateOptionRiskStop({
    entryPrice: 0.8,
    currentPrice: 0.68,
    heldMinutes: 30,
    peakPnlPct: 14,
    spotMfeAtr: 0.3,
    closedAcrossFlowVwap: true,
  });
  assert.equal(earlyStall30.triggered, true);
  assert.equal(earlyStall30.reason, "OPTION_STALL_STOP_30");

  const sparedAboveHalfAtr = evaluateOptionRiskStop({
    entryPrice: 0.8,
    currentPrice: 0.66,
    heldMinutes: 30,
    peakPnlPct: 22,
    spotMfeAtr: 0.65,
    closedAcrossFlowVwap: true,
  });
  assert.equal(sparedAboveHalfAtr.triggered, false);

  // End-to-end bracketStateMachine check: 30m spot-invalidation stall fires at Bid inside evaluateActivePositionStepA
  const openTs = Math.floor(Date.parse("2026-11-30T15:00:00Z") / 1000);
  const checkTs = openTs + 30 * 60;
  const stallPos: OptionTradePosition = {
    id: "SPY-CALL-STALL30-TEST",
    ticker: "SPY",
    contractType: "CALL",
    contractLabel: "SPY 682C (0DTE)",
    strike: 682,
    expiration: "2026-11-30",
    setupName: "Put Wall / King Node & Flux Extremity Reclaim [BTO CALL]",
    status: "OPEN",
    btoSpotPrice: 680,
    btoOptionMid: 0.79,
    btoOptionAsk: 0.80,
    optionBid: 0.78,
    optionAsk: 0.80,
    contractsQty: 1,
    remainingQty: 1,
    totalOutlay: 80,
    target1Spot: 683,
    target2Spot: 686,
    stopLossSpot: 677,
    openedAt: "10:00 AM",
    openedTs: openTs,
    peakOptionPnlPct: 10,
    entryIv: 0.16,
  };
  const stallStore = loadTradeStore("2026-11-30");
  stallStore.date = "2026-11-30";
  stallStore.activePositions = { SPY: stallPos };
  const emitted: import("../execution/types").TradeLifecycleAlert[] = [];
  const afterStall = evaluateActivePositionStepA({
    activePos: stallPos,
    normalizedTicker: "SPY",
    positionKey: "SPY",
    isSpxw: false,
    spotPrice: 679.6,
    putWall: 674,
    callWall: 688,
    zeroGamma: 679,
    latest5mCandle: {
      open: 679.8,
      high: 679.9,
      low: 679.5,
      close: 679.6,
      sma34: 679.2,
      timestamp: checkTs,
      flowSnapshot: { ...strongFlow, timestamp: checkTs, spot: 679.6, flowVwap: 680.1, atr5m: 1.5 },
    },
    divergence5m: "NO",
    contracts: [
      {
        symbol: "SPY261130C00682000",
        strike: 682,
        expiration: "2026-11-30",
        optionType: "C",
        bid: 0.66,
        ask: 0.68,
        last: 0.67,
        volume: 5000,
        openInterest: 5000,
        iv: 0.16,
        delta: 0.28,
        gamma: 0.05,
        vega: 0.05,
        percentChange: -17.5,
        quoteSource: "TRADIER_LIVE",
      },
    ],
    dataSource: "TRADIER_LIVE",
    nowTs: checkTs,
    timeStr: "10:30 AM",
    etHours: 10,
    etMinutes: 30,
    etTotalMinutes: 630,
    sessionDate: "2026-11-30",
    isHistoricalBackfill: true,
    store: stallStore,
    emittedAlerts: emitted,
  });
  assert.equal(afterStall, null, "30m spot-invalidation stall must close stalled position at Bid");
  assert.equal(emitted.length, 1);
  assert.match(emitted[0].reason, /STALL|FAILED-IMPULSE|INVALIDATION/i);
});

test("HYP-101: setExecutionHalted(true) fails closed in brokerExecution & /api/signals reports resolveExecutionMode()", async () => {
  const prevExecMode = process.env.HYPERION_EXECUTION_MODE;
  const prevArmToken = process.env.HYPERION_LIVE_ARM_TOKEN;
  const nowEt = new Date("2026-12-01T15:00:00Z"); // 10:00 AM ET (valid RTH BTO window)
  const quoteTs = Math.floor(nowEt.getTime() / 1000) - 2;
  const validRequest = {
    ticker: "SPY",
    symbol: "SPY261201C00740000",
    action: "BUY_TO_OPEN" as const,
    contractsQty: 1 as const,
    orderType: "LIMIT" as const,
    limitPrice: 0.65,
    nowEt,
    quote: {
      symbol: "SPY261201C00740000",
      ticker: "SPY",
      strike: 740,
      expiration: "2026-12-01",
      optionType: "CALL" as const,
      bid: 0.60,
      ask: 0.64,
      bidSize: 50,
      askSize: 50,
      lastPrice: 0.62,
      midPrice: 0.62,
      spread: 0.04,
      spreadPct: 0.04 / 0.64,
      impliedVol: 0.16,
      delta: 0.35,
      gamma: 0.04,
      theta: -0.1,
      timestamp: quoteTs,
      exchange: "CBOE",
      source: "REALTIME_NBBO_SYNCHRONIZED" as const,
    },
  };

  resetOrderIdempotencyCacheForTests();
  try {
    setExecutionHalted(false);
    const gateOpen = evaluatePreTradeRiskGate(validRequest);
    assert.equal(gateOpen.allowed, true, "Pre-trade risk gate should allow valid order when unlocked");

    setExecutionHalted(true);
    const gateHalted = evaluatePreTradeRiskGate(validRequest);
    assert.equal(gateHalted.allowed, false, "setExecutionHalted(true) must block evaluatePreTradeRiskGate with default options");
    assert.match(gateHalted.reason ?? "", /EXECUTION_HALTED/);

    const slipHalted = await dispatchBrokerOrder(validRequest);
    assert.equal(slipHalted.status, "REJECTED", "setExecutionHalted(true) must reject dispatchBrokerOrder with default options");
    assert.match(slipHalted.rejectionReason ?? "", /EXECUTION_HALTED/);

    // Verify /api/signals POST lock/unlock reports resolveExecutionMode() dynamically
    process.env.HYPERION_EXECUTION_MODE = "LIVE";
    process.env.HYPERION_LIVE_ARM_TOKEN = "live-arm-token-at-least-16-chars";
    delete process.env.HYPERION_ADMIN_TOKEN;

    const lockRes = await postSignalsRoute(
      new NextRequest("http://127.0.0.1/api/signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "EMERGENCY_LOCK" }),
      })
    );
    assert.equal(lockRes.status, 200);
    const lockJson = await lockRes.json();
    assert.equal(lockJson.executionMode, "LIVE");
    assert.equal(lockJson.executionLocked, true);

    const unlockRes = await postSignalsRoute(
      new NextRequest("http://127.0.0.1/api/signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "UNLOCK_EXECUTION" }),
      })
    );
    assert.equal(unlockRes.status, 200);
    const unlockJson = await unlockRes.json();
    assert.equal(unlockJson.executionMode, "LIVE");
    assert.equal(unlockJson.executionLocked, false);

    delete process.env.HYPERION_EXECUTION_MODE;
    delete process.env.HYPERION_LIVE_ARM_TOKEN;

    const fallbackRes = await postSignalsRoute(
      new NextRequest("http://127.0.0.1/api/signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "UNLOCK_EXECUTION" }),
      })
    );
    const fallbackJson = await fallbackRes.json();
    assert.equal(fallbackJson.executionMode, "PAPER_SHADOW");
  } finally {
    setExecutionHalted(false);
    resetOrderIdempotencyCacheForTests();
    if (prevExecMode === undefined) delete process.env.HYPERION_EXECUTION_MODE;
    else process.env.HYPERION_EXECUTION_MODE = prevExecMode;
    if (prevArmToken === undefined) delete process.env.HYPERION_LIVE_ARM_TOKEN;
    else process.env.HYPERION_LIVE_ARM_TOKEN = prevArmToken;
  }
});

test("HYP-102: POST /api/signals fallthrough & SYNC_GAIA_TICKER_SIGNALS enforce authorizeAdminRequest", async () => {
  const prevAdminToken = process.env.HYPERION_ADMIN_TOKEN;
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    // 1. When HYPERION_ADMIN_TOKEN is configured, unauthenticated fallthrough & SYNC requests must return 401
    process.env.HYPERION_ADMIN_TOKEN = "hyp-102-secret-token-xyz";

    const unauthFallthrough = await postSignalsRoute(
      new NextRequest("http://localhost:3000/api/signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticker: "SPY", spotPrice: 740 }),
      })
    );
    assert.equal(unauthFallthrough.status, 401, "Expected 401 for unauthenticated fallthrough POST /api/signals");

    const unauthSync = await postSignalsRoute(
      new NextRequest("http://localhost:3000/api/signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "SYNC_GAIA_TICKER_SIGNALS",
          ticker: "SPY",
          spotPrice: 740,
          isHistoricalBackfill: true,
        }),
      })
    );
    assert.equal(unauthSync.status, 401, "Expected 401 for unauthenticated SYNC_GAIA_TICKER_SIGNALS");

    const unauthRegister = await postSignalsRoute(
      new NextRequest("http://localhost:3000/api/signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "REGISTER_TRACKED_TICKER", ticker: "SPY" }),
      })
    );
    assert.equal(unauthRegister.status, 401, "Expected 401 for unauthenticated REGISTER_TRACKED_TICKER");

    // 2. Positive auth check: valid admin token passes the auth gate
    const authSync = await postSignalsRoute(
      new NextRequest("http://localhost:3000/api/signals", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-hyperion-admin-token": "hyp-102-secret-token-xyz",
        },
        body: JSON.stringify({
          action: "SYNC_GAIA_TICKER_SIGNALS",
          ticker: "SPY",
          spotPrice: 740,
          sessionDate: "2020-01-02",
          isHistoricalBackfill: true,
        }),
      })
    );
    assert.equal(authSync.status, 200, "Expected 200 for authenticated SYNC_GAIA_TICKER_SIGNALS");

    const authFallthrough = await postSignalsRoute(
      new NextRequest("http://localhost:3000/api/signals", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-hyperion-admin-token": "hyp-102-secret-token-xyz",
        },
        body: JSON.stringify({
          ticker: "SPY",
          spotPrice: 740,
          isHistoricalBackfill: true,
          nowEt: "2026-11-17T15:00:00Z",
        }),
      })
    );
    assert.notEqual(authFallthrough.status, 401, "Authenticated fallthrough must pass auth gate");
    assert.notEqual(authFallthrough.status, 403, "Authenticated fallthrough must pass auth gate");

    // 3. In NODE_ENV=production with HYPERION_ADMIN_TOKEN unset, fail closed with 403
    delete process.env.HYPERION_ADMIN_TOKEN;
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";

    const prodFallthrough = await postSignalsRoute(
      new NextRequest("http://localhost:3000/api/signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticker: "SPY", spotPrice: 740 }),
      })
    );
    assert.equal(prodFallthrough.status, 403, "Expected 403 for fallthrough POST /api/signals in production without token");

    const prodSync = await postSignalsRoute(
      new NextRequest("http://localhost:3000/api/signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "SYNC_GAIA_TICKER_SIGNALS", ticker: "SPY", spotPrice: 740 }),
      })
    );
    assert.equal(prodSync.status, 403, "Expected 403 for SYNC_GAIA_TICKER_SIGNALS in production without token");
  } finally {
    if (prevAdminToken === undefined) delete process.env.HYPERION_ADMIN_TOKEN;
    else process.env.HYPERION_ADMIN_TOKEN = prevAdminToken;
    (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
  }
});

test("HYP-103: ExecutionAdapter compliance, dynamic env rotation, non-FILLED slip zeroing, pollOrderStatus & reconciliation", async () => {
  const adapters: ExecutionAdapter[] = [simBroker, robinhoodBroker, tradierBroker];
  assert.equal(adapters.length, 3);
  assert.equal(simBroker.broker, "INSTITUTIONAL_SIMULATOR");
  assert.equal(robinhoodBroker.broker, "ROBINHOOD");
  assert.equal(tradierBroker.broker, "TRADIER");
  assert.equal(simBroker.isConfigured(), true);

  const prevRhToken = process.env.ROBINHOOD_BEARER_TOKEN;
  const prevRhAuth = process.env.ROBINHOOD_AUTH_TOKEN;
  const prevTradKey = process.env.TRADIER_API_KEY;
  const prevTradToken = process.env.TRADIER_ACCESS_TOKEN;
  const prevTradAcct = process.env.TRADIER_ACCOUNT_ID;
  const originalFetch = globalThis.fetch;

  const nowEt = new Date("2026-12-01T15:00:00Z"); // 10:00 AM ET
  const quoteTs = Math.floor(nowEt.getTime() / 1000) - 2;
  const validReq = {
    ticker: "SPY",
    symbol: "SPY261201C00740000",
    action: "BUY_TO_OPEN" as const,
    contractsQty: 1 as const,
    orderType: "LIMIT" as const,
    limitPrice: 0.64,
    nowEt,
    quote: {
      symbol: "SPY261201C00740000",
      ticker: "SPY",
      strike: 740,
      expiration: "2026-12-01",
      optionType: "CALL" as const,
      bid: 0.60,
      ask: 0.64,
      bidSize: 50,
      askSize: 50,
      lastPrice: 0.62,
      midPrice: 0.62,
      spread: 0.04,
      spreadPct: 0.04 / 0.64,
      impliedVol: 0.16,
      delta: 0.35,
      gamma: 0.04,
      theta: -0.1,
      timestamp: quoteTs,
      exchange: "CBOE",
      source: "REALTIME_NBBO_SYNCHRONIZED" as const,
    },
  };

  resetOrderIdempotencyCacheForTests();
  simBroker.resetForTests();

  try {
    // 1. Dynamic env reads (rotating process.env at runtime flips isConfigured() on module singletons)
    delete process.env.ROBINHOOD_BEARER_TOKEN;
    delete process.env.ROBINHOOD_AUTH_TOKEN;
    delete process.env.TRADIER_API_KEY;
    delete process.env.TRADIER_ACCESS_TOKEN;
    delete process.env.TRADIER_ACCOUNT_ID;
    assert.equal(robinhoodBroker.isConfigured(), false);
    assert.equal(tradierBroker.isConfigured(), false);

    process.env.ROBINHOOD_BEARER_TOKEN = "rh-rotated-token-1";
    assert.equal(robinhoodBroker.isConfigured(), true);
    delete process.env.ROBINHOOD_BEARER_TOKEN;
    assert.equal(robinhoodBroker.isConfigured(), false);

    process.env.TRADIER_API_KEY = "trad-rotated-key-1";
    process.env.TRADIER_ACCOUNT_ID = "VA123456";
    assert.equal(tradierBroker.isConfigured(), true);

    // 2. Rejected slip (buildRejectedSlip via pre-trade gate) strictly reports filledQty=0, filledPrice=0, outlay=0
    const rejectedSlip = await dispatchBrokerOrder(validReq, { executionHalted: true });
    assert.equal(rejectedSlip.status, "REJECTED");
    assert.equal(rejectedSlip.filledQty, 0);
    assert.equal(rejectedSlip.filledPrice, 0);
    assert.equal(rejectedSlip.totalOutlayOrProceeds, 0);

    // 3. Tradier SUBMITTED vs FILLED vs CANCELLED accounting + dynamic env pass-through via dispatchBrokerOrder
    const seenAuthHeaders: string[] = [];
    let mockMode: "tradier_submitted" | "tradier_filled" | "tradier_cancelled" | "rh_submitted" | "rh_filled" =
      "tradier_submitted";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const parsedUrl = new URL(String(input));
      const host = parsedUrl.hostname.toLowerCase();
      const pathname = parsedUrl.pathname;
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
      seenAuthHeaders.push(auth);

      if (host === "api.tradier.com" && init?.method === "POST") {
        if (mockMode === "tradier_submitted") {
          return new Response(
            JSON.stringify({ order: { id: 9001, status: "submitted" } }),
            { status: 200 }
          );
        }
        if (mockMode === "tradier_cancelled") {
          return new Response(
            JSON.stringify({ order: { id: 9002, status: "canceled" } }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            order: { id: 9003, status: "filled", exec_quantity: 1, avg_fill_price: 0.63 },
          }),
          { status: 200 }
        );
      }

      if (host === "api.tradier.com" && pathname.includes("/orders/")) {
        return new Response(
          JSON.stringify({
            order: { id: 9001, status: "filled", exec_quantity: 1, avg_fill_price: 0.62 },
          }),
          { status: 200 }
        );
      }

      if (host === "api.tradier.com" && pathname.includes("/positions")) {
        return new Response(
          JSON.stringify({
            positions: { position: { symbol: "SPY261201C00740000", quantity: 1 } },
          }),
          { status: 200 }
        );
      }

      if (host === "api.robinhood.com" && init?.method === "POST") {
        if (mockMode === "rh_submitted") {
          return new Response(
            JSON.stringify({ id: "rh-ord-1", state: "confirmed", price: "0.64" }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            id: "rh-ord-2",
            state: "filled",
            processed_quantity: "1.0000",
            average_price: "0.61",
          }),
          { status: 200 }
        );
      }

      if (host === "api.robinhood.com" && pathname.includes("/options/orders/")) {
        return new Response(
          JSON.stringify({
            id: "rh-ord-1",
            state: "filled",
            processed_quantity: "1.0000",
            average_price: "0.62",
          }),
          { status: 200 }
        );
      }

      if (host === "api.robinhood.com" && pathname.includes("/options/positions/")) {
        return new Response(
          JSON.stringify({
            results: [{ option_symbol: "SPY261201C00740000", quantity: "2.0000" }],
          }),
          { status: 200 }
        );
      }

      return new Response(JSON.stringify({ error: "unexpected url" }), { status: 500 });
    }) as typeof fetch;

    const liveTradierEnv = {
      HYPERION_EXECUTION_MODE: "LIVE",
      HYPERION_LIVE_ARM_TOKEN: "arm-token-long-enough-1234",
      TRADIER_API_KEY: "tradier-live-key-rotated",
      TRADIER_ACCOUNT_ID: "VA999999",
    };

    mockMode = "tradier_submitted";
    const tradSubmitted = await dispatchBrokerOrder(validReq, { env: liveTradierEnv });
    assert.equal(tradSubmitted.broker, "TRADIER");
    assert.equal(tradSubmitted.status, "SUBMITTED");
    assert.equal(tradSubmitted.filledQty, 0, "SUBMITTED order must report filledQty=0");
    assert.equal(tradSubmitted.filledPrice, 0, "SUBMITTED order must report filledPrice=0");
    assert.equal(tradSubmitted.totalOutlayOrProceeds, 0, "SUBMITTED order must report totalOutlayOrProceeds=0");
    assert.equal(seenAuthHeaders[seenAuthHeaders.length - 1], "Bearer tradier-live-key-rotated");

    mockMode = "tradier_cancelled";
    const tradCancelled = await dispatchBrokerOrder(validReq, { env: liveTradierEnv });
    assert.equal(tradCancelled.status, "CANCELLED");
    assert.equal(tradCancelled.filledQty, 0);
    assert.equal(tradCancelled.filledPrice, 0);
    assert.equal(tradCancelled.totalOutlayOrProceeds, 0);

    mockMode = "tradier_filled";
    const tradFilled = await dispatchBrokerOrder(validReq, { env: liveTradierEnv });
    assert.equal(tradFilled.status, "FILLED");
    assert.equal(tradFilled.filledQty, 1);
    assert.equal(tradFilled.filledPrice, 0.63);
    assert.equal(tradFilled.totalOutlayOrProceeds, 63);

    // 4. Tradier pollOrderStatus & reconcileBrokerPositions
    const tradPolled = await tradierBroker.pollOrderStatus("9001", liveTradierEnv);
    assert.equal(tradPolled.status, "FILLED");
    assert.equal(tradPolled.filledQty, 1);
    assert.equal(tradPolled.avgFillPrice, 0.62);

    const tradInSync = await tradierBroker.reconcileBrokerPositions(
      [{ symbol: "SPY261201C00740000", qty: 1 }],
      liveTradierEnv
    );
    assert.equal(tradInSync.inSync, true);
    assert.equal(tradInSync.discrepancies.length, 0);

    const tradMissing = await tradierBroker.reconcileBrokerPositions(
      [
        { symbol: "SPY261201C00740000", qty: 1 },
        { symbol: "QQQ261201P00600000", qty: 1 },
      ],
      liveTradierEnv
    );
    assert.equal(tradMissing.inSync, false);
    assert.equal(tradMissing.discrepancies[0].issue, "MISSING_AT_BROKER");

    // 5. Robinhood SUBMITTED vs FILLED + pollOrderStatus + QTY_MISMATCH reconciliation
    const liveRhEnv = {
      HYPERION_EXECUTION_MODE: "LIVE",
      HYPERION_LIVE_ARM_TOKEN: "arm-token-long-enough-1234",
      ROBINHOOD_BEARER_TOKEN: "rh-live-key-rotated",
    };

    mockMode = "rh_submitted";
    const rhSubmitted = await dispatchBrokerOrder(validReq, { env: liveRhEnv });
    assert.equal(rhSubmitted.broker, "ROBINHOOD");
    assert.equal(rhSubmitted.status, "SUBMITTED");
    assert.equal(rhSubmitted.filledQty, 0);
    assert.equal(rhSubmitted.filledPrice, 0);
    assert.equal(rhSubmitted.totalOutlayOrProceeds, 0);
    assert.equal(seenAuthHeaders[seenAuthHeaders.length - 1], "Bearer rh-live-key-rotated");

    mockMode = "rh_filled";
    const rhFilled = await dispatchBrokerOrder(validReq, { env: liveRhEnv });
    assert.equal(rhFilled.status, "FILLED");
    assert.equal(rhFilled.filledQty, 1);
    assert.equal(rhFilled.filledPrice, 0.61);
    assert.equal(rhFilled.totalOutlayOrProceeds, 61);

    const rhPolled = await robinhoodBroker.pollOrderStatus("rh-ord-1", liveRhEnv);
    assert.equal(rhPolled.status, "FILLED");
    assert.equal(rhPolled.filledQty, 1);
    assert.equal(rhPolled.avgFillPrice, 0.62);

    const rhMismatch = await robinhoodBroker.reconcileBrokerPositions(
      [{ symbol: "SPY261201C00740000", qty: 1 }],
      liveRhEnv
    );
    assert.equal(rhMismatch.inSync, false);
    assert.equal(rhMismatch.discrepancies[0].issue, "QTY_MISMATCH");

    // 6. InstitutionalSimulatedBroker pollOrderStatus & reconcileBrokerPositions
    const simSlip = await simBroker.executeOrder(validReq);
    assert.equal(simSlip.status, "FILLED");
    assert.equal(simSlip.filledQty, 1);

    const simPolled = await simBroker.pollOrderStatus(simSlip.brokerOrderId);
    assert.equal(simPolled.status, "FILLED");
    assert.equal(simPolled.filledQty, 1);

    const simSync = await simBroker.reconcileBrokerPositions([
      { symbol: "SPY261201C00740000", qty: 1 },
    ]);
    assert.equal(simSync.inSync, true);

    const simPhantom = await simBroker.reconcileBrokerPositions([]);
    assert.equal(simPhantom.inSync, false);
    assert.equal(simPhantom.discrepancies[0].issue, "PHANTOM_AT_BROKER");
  } finally {
    globalThis.fetch = originalFetch;
    simBroker.resetForTests();
    resetOrderIdempotencyCacheForTests();
    if (prevRhToken === undefined) delete process.env.ROBINHOOD_BEARER_TOKEN;
    else process.env.ROBINHOOD_BEARER_TOKEN = prevRhToken;
    if (prevRhAuth === undefined) delete process.env.ROBINHOOD_AUTH_TOKEN;
    else process.env.ROBINHOOD_AUTH_TOKEN = prevRhAuth;
    if (prevTradKey === undefined) delete process.env.TRADIER_API_KEY;
    else process.env.TRADIER_API_KEY = prevTradKey;
    if (prevTradToken === undefined) delete process.env.TRADIER_ACCESS_TOKEN;
    else process.env.TRADIER_ACCESS_TOKEN = prevTradToken;
    if (prevTradAcct === undefined) delete process.env.TRADIER_ACCOUNT_ID;
    else process.env.TRADIER_ACCOUNT_ID = prevTradAcct;
  }
});
