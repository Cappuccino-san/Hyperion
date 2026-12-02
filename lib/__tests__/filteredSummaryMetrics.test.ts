import test from "node:test";
import assert from "node:assert/strict";
import type { ComputedStrikeRow, ExpirationColumnSpec } from "../optionsExposure";
import { getStaticTickerPreset, type GammaLevels, type KingNodeMetrics, type NetMetrics } from "../tickerPresets";
import { computeFilteredSummaryMetrics } from "../filteredSummaryMetrics";

function makeExpirations(): ExpirationColumnSpec[] {
  return [
    {
      id: "2026-12-02",
      isoDate: "2026-12-02",
      tag: "0DTE",
      filterGroup: "0DTE",
      inThisWeek: true,
      dateLabel: "Dec 2",
      dteDays: 0,
    },
    {
      id: "2026-12-04",
      isoDate: "2026-12-04",
      tag: "FRI",
      filterGroup: "THIS_WEEK",
      inThisWeek: true,
      dateLabel: "Dec 4",
      dteDays: 2,
    },
    {
      id: "2026-12-18",
      isoDate: "2026-12-18",
      tag: "OPEX",
      filterGroup: "OPEX",
      inThisWeek: false,
      dateLabel: "Dec 18",
      dteDays: 16,
    },
  ];
}

function makeStrikeRow(
  strike: number,
  gexByExp: Record<string, number>,
  opts?: { vexByExp?: Record<string, number>; dexByExp?: Record<string, number>; charmByExp?: Record<string, number> }
): ComputedStrikeRow {
  const entries = Object.entries(gexByExp);
  const totalNetGex = entries.reduce((acc, [, v]) => acc + v, 0);
  const totalAbsGex = entries.reduce((acc, [, v]) => acc + Math.abs(v), 0);
  const callGex: Record<string, number> = {};
  const putGex: Record<string, number> = {};
  let totalCallGamma = 0;
  let totalPutGamma = 0;
  let kingPeakColId = entries[0]?.[0] ?? "2026-12-02";
  let bestAbs = -1;
  for (const [colId, val] of entries) {
    if (Math.abs(val) > bestAbs) {
      bestAbs = Math.abs(val);
      kingPeakColId = colId;
    }
    if (val >= 0) {
      callGex[colId] = val;
      putGex[colId] = 0;
      totalCallGamma += val;
    } else {
      callGex[colId] = 0;
      putGex[colId] = Math.abs(val);
      totalPutGamma += Math.abs(val);
    }
  }
  return {
    strike,
    totalNetGex,
    totalAbsGex,
    totalCallGamma,
    totalPutGamma,
    kingPeakColId,
    gex: gexByExp,
    callGex,
    putGex,
    vex: opts?.vexByExp ?? {},
    dex: opts?.dexByExp ?? {},
    charm: opts?.charmByExp ?? {},
    openPctChange: {},
  };
}

const baseAllExpNet: NetMetrics = { netGex: 1.5, netVex: 2.0, netDex: 0.5, netCharm: 0.1 };
const baseAllExpGamma: GammaLevels = {
  putWall: 735,
  callWall: 745,
  zeroGamma: 738.5,
  hasZeroGammaFlip: true,
};
const baseAllExpKing: KingNodeMetrics = {
  allExpKing: 740,
  filteredKing: 740,
  filteredLabel: "All-exp",
  zeroDteKing: 740,
  zeroDteDate: "Dec 2",
  hasZeroDte: true,
  weeklyKing: 740,
  weeklyDate: "Dec 4",
  kingValue: 500,
  secondLargestStrike: 745,
  secondLargestValue: 200,
  totalBoardGamma: 1000,
  kingStrength: 60,
  isContested: false,
};

test("HYP-403: computeFilteredSummaryMetrics accurately filters ALL, 0DTE, THIS_WEEK, OPEX, and custom ISO dates", () => {
  const preset = getStaticTickerPreset("SPY");
  const expirations = makeExpirations();
  const strikes: ComputedStrikeRow[] = [
    // Put wall dominant at 735 (negative GEX)
    makeStrikeRow(735, { "2026-12-02": -120, "2026-12-04": -80, "2026-12-18": -200 }),
    // 0DTE King dominant at 740
    makeStrikeRow(740, { "2026-12-02": 450, "2026-12-04": 50, "2026-12-18": 100 }),
    // Custom date / THIS_WEEK dominant at 742
    makeStrikeRow(742, { "2026-12-02": 30, "2026-12-04": 520, "2026-12-18": 40 }),
    // OPEX Call Wall & King dominant at 745
    makeStrikeRow(745, { "2026-12-02": 60, "2026-12-04": 100, "2026-12-18": 750 }),
  ];

  // 1. ALL filter
  const allRes = computeFilteredSummaryMetrics({
    expirationFilter: "ALL",
    preset,
    expirations,
    strikes,
    allExpNetMetrics: baseAllExpNet,
    allExpKingNode: baseAllExpKing,
    allExpGammaLevels: baseAllExpGamma,
    spotPrice: 740,
  });
  assert.equal(allRes.kingNode.allExpKing, 745, "ALL filter should identify 745 (total 910M) as All-exp King");
  assert.equal(allRes.kingNode.zeroDteKing, 740, "0DTE King should be 740");
  assert.equal(allRes.kingNode.weeklyKing, 742, "THIS_WEEK King should be 742 (550M vs 740 500M)");
  assert.equal(allRes.gammaLevels.putWall, 735);
  assert.equal(allRes.gammaLevels.callWall, 745);

  // 2. 0DTE filter
  const zeroDteRes = computeFilteredSummaryMetrics({
    expirationFilter: "0DTE",
    preset,
    expirations,
    strikes,
    allExpNetMetrics: baseAllExpNet,
    allExpKingNode: baseAllExpKing,
    allExpGammaLevels: baseAllExpGamma,
    gammaLevelsByFilter: {},
    spotPrice: 740,
  });
  assert.equal(zeroDteRes.kingNode.filteredKing, 740);
  assert.equal(zeroDteRes.gammaLevels.putWall, 735);

  // 3. THIS_WEEK filter
  const weekRes = computeFilteredSummaryMetrics({
    expirationFilter: "THIS_WEEK",
    preset,
    expirations,
    strikes,
    allExpNetMetrics: baseAllExpNet,
    allExpKingNode: baseAllExpKing,
    allExpGammaLevels: baseAllExpGamma,
    gammaLevelsByFilter: {},
    spotPrice: 740,
  });
  assert.equal(weekRes.kingNode.filteredKing, 742);

  // 4. OPEX filter
  const opexRes = computeFilteredSummaryMetrics({
    expirationFilter: "OPEX",
    preset,
    expirations,
    strikes,
    allExpNetMetrics: baseAllExpNet,
    allExpKingNode: baseAllExpKing,
    allExpGammaLevels: baseAllExpGamma,
    gammaLevelsByFilter: {},
    spotPrice: 740,
  });
  assert.equal(opexRes.kingNode.filteredKing, 745);
  assert.equal(opexRes.gammaLevels.callWall, 745);
  assert.equal(opexRes.gammaLevels.putWall, 735);

  // 5. Custom ISO date filter ("2026-12-04")
  const customDateRes = computeFilteredSummaryMetrics({
    expirationFilter: "2026-12-04",
    preset,
    expirations,
    strikes,
    allExpNetMetrics: baseAllExpNet,
    allExpKingNode: baseAllExpKing,
    allExpGammaLevels: baseAllExpGamma,
    gammaLevelsByFilter: {},
    spotPrice: 740,
  });
  assert.equal(customDateRes.kingNode.filteredKing, 742);
  assert.equal(customDateRes.gammaLevels.callWall, 742);
});

test("HYP-403: computeFilteredSummaryMetrics detects contested King (second >= 90% of King) vs clear King", () => {
  const preset = getStaticTickerPreset("SPY");
  const expirations = makeExpirations();

  const contestedStrikes: ComputedStrikeRow[] = [
    makeStrikeRow(735, { "2026-12-02": -100, "2026-12-04": 0, "2026-12-18": 0 }),
    makeStrikeRow(740, { "2026-12-02": 500, "2026-12-04": 0, "2026-12-18": 0 }),
    // 460 >= 0.90 * 500 (450) -> contested!
    makeStrikeRow(745, { "2026-12-02": 460, "2026-12-04": 0, "2026-12-18": 0 }),
  ];

  const contested = computeFilteredSummaryMetrics({
    expirationFilter: "ALL",
    preset,
    expirations,
    strikes: contestedStrikes,
    allExpNetMetrics: baseAllExpNet,
    allExpKingNode: baseAllExpKing,
    allExpGammaLevels: baseAllExpGamma,
    spotPrice: 740,
  });
  assert.equal(contested.kingNode.isContested, true, "Expected isContested=true when runner-up is >= 90% of King");

  const clearStrikes: ComputedStrikeRow[] = [
    makeStrikeRow(735, { "2026-12-02": -100, "2026-12-04": 0, "2026-12-18": 0 }),
    makeStrikeRow(740, { "2026-12-02": 500, "2026-12-04": 0, "2026-12-18": 0 }),
    // 200 << 0.90 * 500 -> clear dominant King
    makeStrikeRow(745, { "2026-12-02": 200, "2026-12-04": 0, "2026-12-18": 0 }),
  ];

  const clear = computeFilteredSummaryMetrics({
    expirationFilter: "ALL",
    preset,
    expirations,
    strikes: clearStrikes,
    allExpNetMetrics: baseAllExpNet,
    allExpKingNode: baseAllExpKing,
    allExpGammaLevels: baseAllExpGamma,
    spotPrice: 740,
  });
  assert.equal(clear.kingNode.isContested, false, "Expected isContested=false when King clearly dominates");
});
