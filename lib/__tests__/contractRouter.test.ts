import test from "node:test";
import assert from "node:assert/strict";
import type { NormalizedOptionContract } from "../optionsExposure";
import {
  LOW_DELTA_FRAGILITY_THRESHOLD,
  MAX_LOW_DELTA_TOLL_RATIO_15M,
  MIN_TOLL_CLEARANCE_RATIO_15M,
  evaluateContractTollClearance,
  formatExpirationHuman,
  selectSmallAccountContract,
} from "../execution/contractRouter";

function makeContract(
  overrides: Partial<NormalizedOptionContract> & {
    strike: number;
    expiration: string;
    optionType: "C" | "P";
  }
): NormalizedOptionContract {
  const { strike, expiration, optionType, ...rest } = overrides;
  const expCompact = expiration.replace(/-/g, "").slice(2);
  const strikeCode = String(Math.round(strike * 1000)).padStart(8, "0");
  return {
    symbol: `SPY${expCompact}${optionType}${strikeCode}`,
    strike,
    expiration,
    optionType,
    bid: 0.62,
    ask: 0.65,
    last: 0.64,
    volume: 1500,
    openInterest: 3000,
    iv: 0.16,
    delta: optionType === "C" ? 0.32 : -0.32,
    gamma: 0.04,
    vega: 0.05,
    theta: -0.18,
    percentChange: 0,
    quoteSource: "TRADIER_LIVE",
    ...rest,
  };
}

test("evaluateContractTollClearance enforces 0.30 min toll clearance and <0.22 low-delta glass-jaw veto", () => {
  assert.equal(MIN_TOLL_CLEARANCE_RATIO_15M, 0.30);
  assert.equal(LOW_DELTA_FRAGILITY_THRESHOLD, 0.22);
  assert.equal(MAX_LOW_DELTA_TOLL_RATIO_15M, 0.48);

  // 1. Clean liquid mid-delta contract passes (>= 0.30 toll ratio, |delta| >= 0.22)
  const healthy = evaluateContractTollClearance({
    absDelta: 0.32,
    atr5m: 1.0,
    bid: 0.63,
    ask: 0.65,
    dailyTheta: 0.20,
  });
  assert.equal(healthy.allowed, true);
  assert.equal(healthy.rejectionReason, null);
  assert.ok(healthy.tollRatio15 >= MIN_TOLL_CLEARANCE_RATIO_15M);

  // 2. Wide spread + weak ATR/delta fails TOLL_CLEARANCE_BELOW_MIN (< 0.30)
  const belowMin = evaluateContractTollClearance({
    absDelta: 0.25,
    atr5m: 0.80,
    bid: 0.55,
    ask: 0.65,
    dailyTheta: 0.30,
  });
  assert.equal(belowMin.allowed, false);
  assert.equal(belowMin.rejectionReason, "TOLL_CLEARANCE_BELOW_MIN");
  assert.ok(belowMin.tollRatio15 < MIN_TOLL_CLEARANCE_RATIO_15M);

  // 3. Far-OTM low-delta (< 0.22) with high leverage (> 0.48) triggers LOW_DELTA_GLASS_JAW
  const glassJaw = evaluateContractTollClearance({
    absDelta: 0.18,
    atr5m: 1.20,
    bid: 0.43,
    ask: 0.45,
    dailyTheta: 0.15,
  });
  assert.equal(glassJaw.allowed, false);
  assert.equal(glassJaw.rejectionReason, "LOW_DELTA_GLASS_JAW");
  assert.ok(glassJaw.tollRatio15 > MAX_LOW_DELTA_TOLL_RATIO_15M);

  // 4. Low-delta (< 0.22) inside [0.30, 0.48] window is admitted
  const boundedLowDelta = evaluateContractTollClearance({
    absDelta: 0.20,
    atr5m: 1.0,
    bid: 0.53,
    ask: 0.55,
    dailyTheta: 0.15,
  });
  assert.equal(boundedLowDelta.allowed, true);
  assert.equal(boundedLowDelta.rejectionReason, null);
  assert.ok(
    boundedLowDelta.tollRatio15 >= MIN_TOLL_CLEARANCE_RATIO_15M &&
      boundedLowDelta.tollRatio15 <= MAX_LOW_DELTA_TOLL_RATIO_15M
  );

  // 5. Non-positive ATR or Ask gracefully bypasses without NaN
  assert.deepEqual(
    evaluateContractTollClearance({ absDelta: 0.3, atr5m: 0, bid: 0.5, ask: 0.55 }),
    { allowed: true, tollRatio15: 0, rejectionReason: null }
  );
  assert.deepEqual(
    evaluateContractTollClearance({ absDelta: 0.3, atr5m: 1.0, bid: 0, ask: 0 }),
    { allowed: true, tollRatio15: 0, rejectionReason: null }
  );
});

test("formatExpirationHuman formats 0DTE, 1DTE, multi-DTE, Robinhood tabs, and negative expired DTE", () => {
  const zeroDte = formatExpirationHuman("2026-12-01", "2026-12-01");
  assert.equal(zeroDte.dte, 0);
  assert.match(zeroDte.expHuman, /0 DTE/);
  assert.equal(zeroDte.robinhoodTab, "December 1 (0d)");
  assert.equal(zeroDte.robinhoodExp, "Dec 1, 2026");

  const oneDte = formatExpirationHuman("2026-12-02", "2026-12-01");
  assert.equal(oneDte.dte, 1);
  assert.match(oneDte.expHuman, /1 DTE/);
  assert.equal(oneDte.robinhoodTab, "December 2 (1d)");

  const threeDte = formatExpirationHuman("2026-12-04", "2026-12-01");
  assert.equal(threeDte.dte, 3);
  assert.match(threeDte.expHuman, /3 DTE/);

  const expired = formatExpirationHuman("2026-11-30", "2026-12-01");
  assert.equal(expired.dte, -1);
});

test("selectSmallAccountContract enforces Expired Contract Firewall (dte < 0 and post-close 0DTE)", async () => {
  const nowRth = new Date("2026-12-01T15:00:00Z"); // 10:00 AM ET

  // Only expired contract available -> must strictly return null
  const expiredOnly = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "CALL",
    spotPrice: 740,
    target1Spot: 742.5,
    target2Spot: 744.5,
    stopLossSpot: 738.5,
    nowEt: nowRth,
    contractsAlreadyAnchored: true,
    dataSource: "TRADIER_LIVE",
    contracts: [
      makeContract({
        strike: 741,
        expiration: "2026-11-30",
        optionType: "C",
        bid: 0.60,
        ask: 0.62,
        delta: 0.42,
      }),
    ],
  });
  assert.equal(expiredOnly, null, "Expired contract batch must strictly return null");

  // Expired contract paired with live contract -> must ignore expired and select live
  const mixed = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "CALL",
    spotPrice: 740,
    target1Spot: 742.5,
    target2Spot: 744.5,
    stopLossSpot: 738.5,
    nowEt: nowRth,
    contractsAlreadyAnchored: true,
    dataSource: "TRADIER_LIVE",
    contracts: [
      makeContract({
        strike: 741,
        expiration: "2026-11-30",
        optionType: "C",
        bid: 0.50,
        ask: 0.51,
        delta: 0.45,
      }),
      makeContract({
        strike: 741,
        expiration: "2026-12-02",
        optionType: "C",
        bid: 0.68,
        ask: 0.70,
        delta: 0.34,
      }),
    ],
  });
  assert.ok(mixed, "Expected valid live contract to be selected");
  assert.equal(mixed.expiration, "2026-12-02");
  assert.ok(mixed.dte >= 1);

  // Post-close (16:05 ET) must reject 0DTE contract
  const postClose0Dte = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "CALL",
    spotPrice: 740,
    target1Spot: 742.5,
    target2Spot: 744.5,
    stopLossSpot: 738.5,
    nowEt: new Date("2026-12-01T21:05:00Z"), // 16:05 ET
    contractsAlreadyAnchored: true,
    dataSource: "TRADIER_LIVE",
    contracts: [
      makeContract({
        strike: 741,
        expiration: "2026-12-01",
        optionType: "C",
        bid: 0.62,
        ask: 0.65,
        delta: 0.34,
      }),
    ],
  });
  assert.equal(postClose0Dte, null, "Post-close 0DTE contract must be rejected");
});

test("selectSmallAccountContract enforces <= $0.99 ask ceiling, $0.15/$0.45 floors, liquidity, spread & 1-contract sizing", async () => {
  const nowRth = new Date("2026-12-01T15:00:00Z"); // 10:00 AM ET

  const rejectedBatch = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "CALL",
    spotPrice: 740,
    target1Spot: 742.5,
    target2Spot: 744.5,
    stopLossSpot: 738.5,
    nowEt: nowRth,
    contractsAlreadyAnchored: true,
    dataSource: "TRADIER_LIVE",
    contracts: [
      // Over $0.99 ceiling ($101 outlay)
      makeContract({ strike: 740, expiration: "2026-12-02", optionType: "C", bid: 0.99, ask: 1.01 }),
      // Below $0.15 floor
      makeContract({ strike: 742, expiration: "2026-12-02", optionType: "C", bid: 0.11, ask: 0.12 }),
      // 0DTE below $0.45 floor
      makeContract({ strike: 742, expiration: "2026-12-01", optionType: "C", bid: 0.33, ask: 0.35 }),
      // Ghost liquidity (OI < 100 and volume < 250)
      makeContract({ strike: 741, expiration: "2026-12-02", optionType: "C", bid: 0.62, ask: 0.65, openInterest: 15, volume: 10 }),
      // Wide spread > 24%
      makeContract({ strike: 741, expiration: "2026-12-02", optionType: "C", bid: 0.40, ask: 0.65 }),
      // Crossed quote (bid > ask)
      makeContract({ strike: 741, expiration: "2026-12-02", optionType: "C", bid: 0.70, ask: 0.65 }),
    ],
  });
  assert.equal(rejectedBatch, null, "All invalid microstructure candidates must be rejected");

  // Valid liquid $0.65 contract passes with strict 1-contract / <= $100 outlay
  const valid = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "CALL",
    spotPrice: 740,
    target1Spot: 742.5,
    target2Spot: 744.5,
    stopLossSpot: 738.5,
    atr5m: 1.1,
    nowEt: nowRth,
    contractsAlreadyAnchored: true,
    dataSource: "TRADIER_LIVE",
    contracts: [
      makeContract({
        strike: 741,
        expiration: "2026-12-02",
        optionType: "C",
        bid: 0.63,
        ask: 0.65,
        delta: 0.34,
        openInterest: 4500,
        volume: 1200,
      }),
    ],
  });
  assert.ok(valid, "Expected valid liquid contract to be selected");
  assert.equal(valid.contractsQty, 1);
  assert.equal(valid.totalOutlay, 65);
  assert.ok(valid.totalOutlay <= 100);
  assert.equal(valid.optionAsk, 0.65);
  assert.ok(valid.estTp1Mid > valid.optionAsk);
  assert.ok(valid.estStopMid < valid.optionAsk);
});

test("selectSmallAccountContract enforces Early-Close 13:00 ET 0DTE ban on 2026-12-24 and shifts to 1-2DTE", async () => {
  // Christmas Eve 2026-12-24 is a NYSE 13:00 ET early close; 11:00 AM ET = 120 mins remaining
  const earlyClose11am = new Date("2026-12-24T16:00:00Z");

  const selected = await selectSmallAccountContract({
    ticker: "SPY",
    contractType: "CALL",
    spotPrice: 740,
    target1Spot: 742.5,
    target2Spot: 744.5,
    stopLossSpot: 738.5,
    preferredDte: "0DTE",
    nowEt: earlyClose11am,
    contractsAlreadyAnchored: true,
    dataSource: "TRADIER_LIVE",
    contracts: [
      makeContract({
        strike: 741,
        expiration: "2026-12-24",
        optionType: "C",
        bid: 0.58,
        ask: 0.60,
        delta: 0.38,
      }),
      makeContract({
        strike: 741,
        expiration: "2026-12-28",
        optionType: "C",
        bid: 0.72,
        ask: 0.75,
        delta: 0.36,
      }),
    ],
  });

  assert.ok(selected, "Expected future-expiration contract on early-close day");
  assert.equal(
    selected.expiration,
    "2026-12-28",
    "0DTE must be vetoed in favor of next session on NYSE 13:00 ET early-close day"
  );
  assert.ok(selected.dte > 0);
});

test("selectSmallAccountContract maps SPXW to 1/10-scale SPY proxy with altContractNote", async () => {
  const nowRth = new Date("2026-12-01T15:00:00Z"); // 10:00 AM ET

  const spxwRouted = await selectSmallAccountContract({
    ticker: "SPXW",
    contractType: "CALL",
    spotPrice: 7400,
    target1Spot: 7425,
    target2Spot: 7445,
    stopLossSpot: 7385,
    atr5m: 11.0,
    zeroDteCallWall: 7450,
    zeroDtePutWall: 7350,
    nowEt: nowRth,
    contractsAlreadyAnchored: true,
    dataSource: "TRADIER_LIVE",
    contracts: [
      makeContract({
        strike: 741,
        expiration: "2026-12-02",
        optionType: "C",
        bid: 0.63,
        ask: 0.65,
        delta: 0.34,
      }),
    ],
  });

  assert.ok(spxwRouted, "Expected SPXW to route cleanly to SPY proxy contract");
  assert.equal(spxwRouted.contractsQty, 1);
  assert.equal(spxwRouted.totalOutlay, 65);
  assert.match(spxwRouted.contractLabel, /^SPY /);
  assert.match(spxwRouted.altContractNote ?? "", /SPXW Index.*SPY Equivalent/);
});
