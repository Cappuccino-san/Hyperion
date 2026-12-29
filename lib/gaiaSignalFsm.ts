/**
 * Gaia Signal Finite State Machine (Non-Repainting Institutional Architecture)
 *
 * Implements strict online causal evaluation (Zero Lookahead):
 * 1. Dispersion around structural equilibrium: chi_0 = 0.50, flux_0 = 0.0 (No drifting-mean suicide)
 * 2. Strictly causal rolling volatility baseline (bars 0..i, using pre-market for 9:30 AM warm-up)
 * 3. Mutually exclusive macro regime gating (Bull Macro forbids SHORT; Bear Macro forbids LONG)
 * 4. Multi-bar exit hysteresis (requires 2 consecutive closed bars against position to exit)
 * 5. Dynamic bar duration inference and explicit RTH gating (9:30 AM - 4:00 PM ET)
 */

import {
  etMinutesOfDay,
  getSessionBoundsEt,
  getTodayEt,
} from "@/lib/gaiaSessionGuards";

export type GaiaFsmState = "STAND_ASIDE" | "LONG" | "SHORT";

/** Structural map supplied by the options book (all optional; omitted → equilibrium-only logic). */
export interface GaiaStructuralLevels {
  zeroGamma?: number;
  callWall?: number;
  putWall?: number;
  bookCenter?: number;
  bookCenterSlope?: number;
  zeroDteKing?: number;
  allExpKing?: number;
  priorClose?: number;
  pdh?: number;
  pdl?: number;
  sigma1dLower?: number;
  sigma1dUpper?: number;
}

/** Minimum hold before non-stop reversal exits (2 closed 5m bars = 10 min). */
const MIN_HOLD_BARS = 2;
/** Cooldown between Phase 1 exit and Phase 2 opposite-regime entry (30 min = 1800s). */
const PHASE2_COOLDOWN_SEC = 1800;
/** Minimum reward:risk to the structural target. */
const MIN_REWARD_RISK = 1.5;

export interface AdaptiveQuantMetrics {
  minWallRoom: number;
  wallProximityBuffer: number;
  minReversalInvalidation: number;
  maxSignalBarBody: number;
  unitRisk: number;
  stopWickBuffer: number;
}

export function computeAdaptiveQuantMetrics(spot: number, atr5m: number): AdaptiveQuantMetrics {
  const safeSpot = Math.max(1, Number.isFinite(spot) && spot > 0 ? spot : 100);
  const safeAtr = Math.max(0, Number.isFinite(atr5m) ? atr5m : safeSpot * 0.0015);
  return {
    minWallRoom: Math.max(safeSpot * 0.0020, 0.75 * safeAtr),
    wallProximityBuffer: Math.max(safeSpot * 0.0016, 0.50 * safeAtr),
    minReversalInvalidation: Math.max(safeSpot * 0.0012, 0.85 * safeAtr),
    maxSignalBarBody: Math.max(safeSpot * 0.0030, 1.75 * safeAtr),
    unitRisk: Math.max(safeSpot * 0.0012, 1.15 * safeAtr),
    stopWickBuffer: Math.max(0.03, safeSpot * 0.0002),
  };
}

export interface GaiaBarData {
  barTimestamp: number; // Bar open in epoch seconds
  barCloseTimestamp?: number;
  barSpanSeconds?: number;
  etMins?: number; // Minutes from midnight ET (570 = 9:30 AM, 960 = 16:00 ET)
  open: number;
  high: number;
  low: number;
  close: number;
  chi: number;
  bias: number;
  netFlux: number;
  peclet: number;
  impulsePeclet?: number;
  impulseChi?: number;
  deltaNetFlux6Bar?: number;
  netGex?: number;
  sigmaMinus1?: number | null;
  sigmaPlus1?: number | null;
  tf30m?: "BULL" | "BEAR" | "NO";
  bookCenterSlope?: number;
  flowVwap?: number;
  prevFlowVwap?: number;
  vwapSlope?: number;
  upperBand1?: number;
  lowerBand1?: number;
  upperBand2?: number;
  lowerBand2?: number;
  sma34?: number;
  prevSma34?: number;
  prevChi?: number;
  prevNetFlux?: number;
  recentHigh3?: number; // Max high over bars [i-3..i]
  recentLow4?: number; // Min low over bars [i-4..i]
  bullDiv5m?: boolean; // Confirmed 5m bullish divergence within the last few bars
  bearDiv5m?: boolean; // Confirmed 5m bearish divergence within the last few bars
  isClosed: boolean;
}

export interface GaiaMacroContext {
  macroRegime: "CALL" | "PUT";
  sessionBiasScore?: number; // SES driver (-99 to +99)
  callDominancePct?: number; // Header chi% (0 to 100)
  netGex?: number;
  structuralLevels?: GaiaStructuralLevels;
}

/**
 * Resolves ET minutes-of-day for a bar. Uses bar.etMins when present, otherwise derives
 * it from a real epoch timestamp. Returns undefined for synthetic timestamps (legacy/test
 * bars without time info), in which case time gates are not applied.
 */
function resolveGaiaBarEtMinutes(bar: Pick<GaiaBarData, "etMins" | "barTimestamp">): number | undefined {
  if (typeof bar.etMins === "number" && Number.isFinite(bar.etMins)) return bar.etMins;
  if (typeof bar.barTimestamp === "number" && bar.barTimestamp > 1e9) return etMinutesOfDay(bar.barTimestamp);
  return undefined;
}

interface TransitionResult {
  nextState: GaiaFsmState;
  reason?: string;
  /** Fill price for exits that occur at a level (target touch / stop) rather than the bar close. */
  fillPrice?: number;
  targetWall?: number;
  stopPrice?: number;
}

export interface GaiaEquilibriumDispersion {
  sigmaChi: number;
  sigmaFlux: number;
  barDurationSec: number;
  atr: number;
}

export interface GaiaCommittedSignal {
  id: string;
  idempotencyKey: string; // `${barTimestamp}_${toState}`
  sequence: number;
  barTimestamp: number;
  barCloseTimestamp: number;
  barSpanSeconds: number;
  fromState: GaiaFsmState;
  toState: GaiaFsmState;
  reason: string;
  price: number;
  chi: number;
  chiPct: number;
  bias: number;
  netFlux: number;
  peclet: number;
  isHistoricalBackfill: boolean;
  entryPrice?: number;
  exitPrice?: number;
  realizedPnl?: number;
  targetWallPrice?: number;
  stopLossPrice?: number;
}

export interface GaiaFsmSnapshot {
  committedState: GaiaFsmState;
  livePreviewState: GaiaFsmState;
  isPendingTransition: boolean;
  committedCallLog: GaiaCommittedSignal[];
}

/**
 * Computes causal dispersion around physical equilibrium (chi=0.5, flux=0.0)
 * using only historical bars up to the current evaluation index (zero lookahead).
 */
export function computeCausalEquilibriumDispersion(
  bars: GaiaBarData[],
  uptoIndex: number
): GaiaEquilibriumDispersion {
  if (!Array.isArray(bars) || bars.length === 0 || uptoIndex < 0) {
    return {
      sigmaChi: 0.035,
      sigmaFlux: 0.045,
      barDurationSec: 300,
      atr: 0.08,
    };
  }
  const k = Math.min(bars.length, Math.max(1, uptoIndex + 1));
  const slice = bars.slice(0, k);

  // Compute dynamic bar duration from consecutive timestamps
  const intervals: number[] = [];
  for (let i = 1; i < slice.length; i++) {
    const dt = Math.abs(slice[i].barTimestamp - slice[i - 1].barTimestamp);
    if (dt >= 10 && dt <= 86400) {
      intervals.push(dt);
    }
  }
  intervals.sort((a, b) => a - b);
  const barDurationSec =
    intervals.length > 0 ? intervals[Math.floor(intervals.length / 2)] : 300;

  let sumSqChiDev = 0;
  let sumSqFluxDev = 0;
  const atrPeriod = Math.min(14, slice.length);
  const atrStart = slice.length - atrPeriod;
  const atrAlpha = 2 / (atrPeriod + 1);
  let emaAtr = 0;

  for (let j = 0; j < slice.length; j++) {
    const b = slice[j];
    const chiDev = b.chi - 0.50;
    const fluxDev = b.netFlux;
    sumSqChiDev += chiDev * chiDev;
    sumSqFluxDev += fluxDev * fluxDev;

    if (j >= atrStart) {
      const prevClose = j > 0 ? slice[j - 1].close : b.open;
      const tr = Math.max(
        b.high - b.low,
        Math.abs(b.high - prevClose),
        Math.abs(b.low - prevClose)
      );
      emaAtr = j === atrStart ? tr : atrAlpha * tr + (1 - atrAlpha) * emaAtr;
    }
  }

  // Rolling RMS around structural equilibrium (chi=0.5, flux=0.0)
  const rmsChi = Math.sqrt(sumSqChiDev / slice.length);
  const rmsFlux = Math.sqrt(sumSqFluxDev / slice.length);
  const latestClose = slice[slice.length - 1]?.close || 100;
  const rawAtr = atrPeriod > 0 ? emaAtr : latestClose * 0.0008;
  const atr = Math.max(rawAtr, latestClose * 0.0008);

  return {
    sigmaChi: Math.max(rmsChi, 0.035),
    sigmaFlux: Math.max(rmsFlux, 0.045),
    barDurationSec,
    atr,
  };
}

export class GaiaSignalFsm {
  private committedState: GaiaFsmState = "STAND_ASIDE";
  private committedCallLog: GaiaCommittedSignal[] = [];
  private committedBarTimestamps = new Set<number>();
  private currentSessionEtDate: string = "";
  private lastEtMinsSeen: number | undefined = undefined;
  private localExtremePrice: number = 0;
  private currentEntryPrice: number = 0;
  private activeTargetWall: number = 0;
  private activeStopPrice: number = 0;
  private activeSetupReason: string = "";
  private prevBarLow: number = 0;
  private prevBarHigh: number = 0;
  private barsHeld: number = 0;
  private closedTradesToday: number = 0;
  private lastClosedDirection: "LONG" | "SHORT" | null = null;
  private lastExitBarTs: number = 0;
  private bouncedPutWallPrice: number = 0;

  constructor(initialState: GaiaFsmState = "STAND_ASIDE") {
    this.committedState = initialState;
  }

  public reset(initialState: GaiaFsmState = "STAND_ASIDE"): void {
    this.committedState = initialState;
    this.committedCallLog = [];
    this.committedBarTimestamps.clear();
    this.currentSessionEtDate = "";
    this.lastEtMinsSeen = undefined;
    this.localExtremePrice = 0;
    this.currentEntryPrice = 0;
    this.activeTargetWall = 0;
    this.activeStopPrice = 0;
    this.activeSetupReason = "";
    this.prevBarLow = 0;
    this.prevBarHigh = 0;
    this.barsHeld = 0;
    this.closedTradesToday = 0;
    this.lastClosedDirection = null;
    this.lastExitBarTs = 0;
    this.bouncedPutWallPrice = 0;
  }

  /**
   * Evaluates state transition strictly aligned with structural macro regime
   * and structural equilibrium dispersion.
   */
  public evaluateTransition(
    currentState: GaiaFsmState,
    bar: GaiaBarData,
    dispersion: GaiaEquilibriumDispersion,
    macro?: GaiaMacroContext,
    trackedLocalExtreme: number = 0,
    entryPriceRef: number = 0,
    targetWallRef: number = 0
  ): TransitionResult {
    const etMins = resolveGaiaBarEtMinutes(bar);
    const barEtDate =
      typeof bar.barTimestamp === "number" && bar.barTimestamp > 1e9
        ? getTodayEt(new Date(bar.barTimestamp > 1e11 ? bar.barTimestamp : bar.barTimestamp * 1000))
        : this.currentSessionEtDate || "2026-11-18";
    const bounds = getSessionBoundsEt(barEtDate);

    // 1. Strict After-Hours & Pre-Market Firewall (< 09:30 ET, or >= RTH close when already flat)
    if (
      typeof etMins === "number" &&
      (etMins < bounds.rthOpenMins || (etMins >= bounds.rthCloseMins && currentState === "STAND_ASIDE"))
    ) {
      return { nextState: currentState };
    }

    // 2. Mandatory Hard EOD Flat Liquidation (15:55 ET regular, 12:55 ET on NYSE early-close half-days)
    if (typeof etMins === "number" && etMins >= bounds.eodFlatMins) {
      if (currentState !== "STAND_ASIDE") {
        const mocReason = bounds.isEarlyClose ? "EOD_1255_FORCE_CLOSE" : "EOD_1555_FORCE_CLOSE";
        return { nextState: "STAND_ASIDE", reason: mocReason, fillPrice: bar.close };
      }
      return { nextState: "STAND_ASIDE" };
    }

    // 3. Strict Entry Window (09:35 ET through 14:30 ET regular / 11:30 ET on early-close half-days)
    const isWithinEntryWindow = typeof etMins === "number"
      ? (bounds.isTradingDay && etMins >= bounds.entryStartMins && etMins <= bounds.entryCutoffMins)
      : false;

    // Excursion from structural equilibrium (chi=0.5, flux=0.0)
    const eChi = (bar.chi - 0.50) / dispersion.sigmaChi;
    const eFlux = bar.netFlux / dispersion.sigmaFlux;

    // Mutually exclusive macro regime gating with strict neutral chop deadband (0.44 < chi < 0.56)
    const effectiveChi = typeof macro?.callDominancePct === "number" ? macro.callDominancePct / 100 : bar.chi;
    const isNeutralChopZone = effectiveChi > 0.44 && effectiveChi < 0.56;
    const hasValidPeclet = typeof bar.peclet === "number" && Number.isFinite(bar.peclet);
    const isBullMacro = macro
      ? !isNeutralChopZone && macro.macroRegime === "CALL" && effectiveChi >= 0.56
      : bar.chi >= 0.56;
    const isBearMacro = macro
      ? !isNeutralChopZone && !isBullMacro && (macro.macroRegime === "PUT" || effectiveChi <= 0.44)
      : !isNeutralChopZone && effectiveChi <= 0.44;
    const strictBullFlux =
      bar.chi >= 0.56 &&
      bar.netFlux > 0 &&
      (bar.peclet === undefined || !hasValidPeclet || bar.peclet > 0) &&
      !isNeutralChopZone;
    const strictBearFlux =
      bar.chi <= 0.44 &&
      bar.netFlux < 0 &&
      (bar.peclet === undefined || !hasValidPeclet || bar.peclet < 0) &&
      !isNeutralChopZone;

    // Dynamic SNR Flux Threshold scaled by normalized session volatility
    const volRatio = dispersion.atr / Math.max(1, bar.close * 0.0035);
    const zFluxThreshold = Math.max(0.50, Math.min(1.20, 0.50 + volRatio * 0.25));

    // Dynamic VWAP slope calculation if not pre-computed
    const vwapSlope =
      bar.vwapSlope ??
      (bar.flowVwap !== undefined && bar.prevFlowVwap !== undefined
        ? bar.flowVwap - bar.prevFlowVwap
        : 0);

    const levels = macro?.structuralLevels;
    const zg = levels?.zeroGamma && levels.zeroGamma > 0 ? levels.zeroGamma : undefined;
    const callWall = levels?.callWall && levels.callWall > 0 ? levels.callWall : undefined;
    const putWall = levels?.putWall && levels.putWall > 0 ? levels.putWall : undefined;
    const bookCenter = levels?.bookCenter && levels.bookCenter > 0 ? levels.bookCenter : undefined;
    const pdh = levels?.pdh && levels.pdh > 0 ? levels.pdh : undefined;
    const pdl = levels?.pdl && levels.pdl > 0 ? levels.pdl : undefined;
    const sigma1dLower = levels?.sigma1dLower && levels.sigma1dLower > 0 ? levels.sigma1dLower : undefined;
    const sigma1dUpper = levels?.sigma1dUpper && levels.sigma1dUpper > 0 ? levels.sigma1dUpper : undefined;
    const sigmaMinus1 = bar.sigmaMinus1 ?? bar.lowerBand1 ?? sigma1dLower ?? null;
    const sigmaPlus1 = bar.sigmaPlus1 ?? bar.upperBand1 ?? sigma1dUpper ?? null;
    const impulseChi = bar.impulseChi ?? bar.chi;
    const deltaNetFlux6Bar = bar.deltaNetFlux6Bar ?? bar.netFlux;
    const netGex = bar.netGex ?? macro?.netGex;
    const isPositiveGamma =
      (netGex === undefined || netGex > 0) &&
      zg !== undefined &&
      bar.close > zg;

    // Overhead & Underlying Wall Proximity Computation
    const overheadCandidates = [callWall, zg].filter(
      (lvl): lvl is number => typeof lvl === "number" && lvl > bar.close
    );
    const nearestOverheadWall =
      overheadCandidates.length > 0 ? Math.min(...overheadCandidates) : undefined;
    const qm = computeAdaptiveQuantMetrics(bar.close, dispersion.atr);
    const barBody = bar.close - bar.open;
    const smallWickBuf = Math.max(0.02, bar.close * 0.00013);
    const trailBuf = Math.max(0.02, bar.close * 0.00007);
    const fallbackTargetDist = Math.max(qm.minWallRoom, bar.close * 0.0033);

    const callBlockedByWall =
      nearestOverheadWall !== undefined && nearestOverheadWall - bar.close < qm.wallProximityBuffer;

    const minOpposingWallClearance =
      bar.close >= 400 ? Math.max(2.25, bar.close * 0.0032) : bar.close * 0.0032;
    const decisivePutBreakdown =
      putWall !== undefined &&
      bar.close < putWall &&
      bar.chi <= 0.44 &&
      (bar.peclet === undefined || !hasValidPeclet || bar.peclet <= -1.5);
    const decisiveCallBreakout =
      callWall !== undefined &&
      bar.close > callWall &&
      bar.chi >= 0.56 &&
      (bar.peclet === undefined || !hasValidPeclet || bar.peclet >= 1.5);
    const putBlockedByWall =
      putWall !== undefined &&
      !decisivePutBreakdown &&
      (bar.close >= putWall
        ? bar.close - putWall < Math.max(qm.wallProximityBuffer, minOpposingWallClearance)
        : true);
    const callBlockedByWallStrict =
      callBlockedByWall ||
      (callWall !== undefined &&
        !decisiveCallBreakout &&
        bar.close <= callWall &&
        callWall - bar.close < Math.max(qm.wallProximityBuffer, minOpposingWallClearance));

    const unitRisk = qm.unitRisk;

    if (currentState === "STAND_ASIDE") {
      if (putWall !== undefined && bar.low <= putWall * 1.0015 && bar.close > putWall) {
        this.bouncedPutWallPrice = putWall;
      }
      const bouncedPutWallRecently =
        putWall !== undefined &&
        this.bouncedPutWallPrice > 0 &&
        Math.abs(this.bouncedPutWallPrice - putWall) <= Math.max(0.5, putWall * 0.002);
      const testUpperHigh = bar.recentHigh3 ?? Math.max(bar.high, bar.open);
      const nearUpperResistance = [zg, callWall, pdh, sigmaPlus1].some(
        (lvl) => typeof lvl === "number" && lvl > (putWall ?? 0) && testUpperHigh >= lvl * 0.9965
      );
      const midRangePutBlockedAfterBounce =
        bouncedPutWallRecently && putWall !== undefined && bar.close >= putWall && !nearUpperResistance;
      if (!isWithinEntryWindow) {
        return { nextState: "STAND_ASIDE" };
      }
      if (this.closedTradesToday >= 2) {
        return { nextState: "STAND_ASIDE" };
      }
      const isLeg2 = this.closedTradesToday === 1;
      if (isLeg2) {
        const phase2WindowOk = typeof etMins === "number" ? etMins >= 630 && etMins <= bounds.entryCutoffMins : true;
        const cooldownOk = this.lastExitBarTs > 0 ? bar.barTimestamp - this.lastExitBarTs >= PHASE2_COOLDOWN_SEC : false;
        if (!phase2WindowOk || !cooldownOk) {
          return { nextState: "STAND_ASIDE" };
        }
      }
      // 8A: Close counter-trend CALL firewall bypass & purge anti-predictive impulseChi/impulsePeclet/6-bar deltas.
      // Same-direction continuation only for Leg 2 (zero opposite-direction flips).
      const callTrendAligned =
        (bar.sma34 === undefined || bar.close >= bar.sma34) &&
        (bar.flowVwap === undefined || bar.close >= bar.flowVwap) &&
        (zg === undefined || bar.close >= zg);
      const putTrendAligned =
        (bar.sma34 === undefined || bar.close <= bar.sma34) &&
        (bar.flowVwap === undefined || bar.close <= bar.flowVwap) &&
        (zg === undefined || bar.close <= zg);
      const allowShort =
        strictBearFlux &&
        putTrendAligned &&
        !midRangePutBlockedAfterBounce &&
        (this.closedTradesToday === 0 || this.lastClosedDirection === "SHORT");
      const allowLong =
        strictBullFlux &&
        callTrendAligned &&
        !callBlockedByWallStrict &&
        (this.closedTradesToday === 0 || this.lastClosedDirection === "LONG");

      // =========================================================================
      // LEG 2 HIGH-CONVICTION OPPOSITE-DIRECTION STRUCTURAL ROTATION (10:30-14:30 ET)
      // =========================================================================
      if (isLeg2 && levels) {
        const leg2TestLow = bar.recentLow4 ?? bar.low;
        const leg2TestHigh = bar.recentHigh3 ?? bar.high;
        const testedPutWallOrSigma1 =
          (putWall !== undefined && Math.abs(leg2TestLow - putWall) / bar.close <= 0.0035) ||
          (sigmaMinus1 !== null && sigmaMinus1 > 0 && leg2TestLow <= sigmaMinus1 * 1.0035);
        const testedCallWallOrSigma1 =
          (callWall !== undefined && Math.abs(leg2TestHigh - callWall) / bar.close <= 0.0035) ||
          (sigmaPlus1 !== null && sigmaPlus1 > 0 && leg2TestHigh >= sigmaPlus1 * 0.9965);
        const bullSmaOrVwap =
          (bar.sma34 === undefined && bar.flowVwap === undefined) ||
          (bar.sma34 !== undefined && bar.close >= bar.sma34) ||
          (bar.flowVwap !== undefined && bar.close >= bar.flowVwap);
        const bearSmaOrVwap =
          (bar.sma34 === undefined && bar.flowVwap === undefined) ||
          (bar.sma34 !== undefined && bar.close <= bar.sma34) ||
          (bar.flowVwap !== undefined && bar.close <= bar.flowVwap);
        const leg2BullReclaim =
          (Boolean(bar.bullDiv5m) && bullSmaOrVwap) ||
          (bar.close > bar.open && (bar.sma34 === undefined || bar.close > bar.sma34) && (bar.flowVwap === undefined || bar.close > bar.flowVwap)) ||
          ((pdl !== undefined || bookCenter !== undefined) &&
            bar.close > (bookCenter ?? pdl!) &&
            (bar.flowVwap === undefined || bar.close >= bar.flowVwap));
        const leg2BearReject =
          (Boolean(bar.bearDiv5m) && bearSmaOrVwap) ||
          (bar.close < bar.open && (bar.sma34 === undefined || bar.close < bar.sma34) && (bar.flowVwap === undefined || bar.close < bar.flowVwap)) ||
          ((pdh !== undefined || bookCenter !== undefined) &&
            bar.close < (bookCenter ?? pdh!) &&
            (bar.flowVwap === undefined || bar.close <= bar.flowVwap));
        const leg2CallTarget =
          callWall && callWall > bar.close + qm.minWallRoom
            ? callWall
            : zg && zg > bar.close + qm.minWallRoom
              ? zg
              : undefined;
        const leg2PutTarget =
          putWall && bar.close - putWall >= qm.minWallRoom
            ? putWall
            : zg && bar.close - zg >= qm.minWallRoom
              ? zg
              : undefined;
        const leg2CallRoom = Math.max(
          zg !== undefined ? zg - bar.close : 0,
          callWall !== undefined ? callWall - bar.close : 0
        );
        const leg2PutRoom = Math.max(
          zg !== undefined ? bar.close - zg : 0,
          putWall !== undefined ? bar.close - putWall : 0
        );

        const leg2LongStop = Number((leg2TestLow - qm.stopWickBuffer).toFixed(2));
        const leg2LongRisk = Math.max(bar.close * 0.0012, bar.close - leg2LongStop);
        const leg2LongDest =
          leg2CallTarget ??
          Number((bar.close + Math.max(bar.close * 0.0027, 2.0 * dispersion.atr, MIN_REWARD_RISK * leg2LongRisk)).toFixed(2));
        if (
          allowLong &&
          testedPutWallOrSigma1 &&
          leg2BullReclaim &&
          impulseChi >= 0.60 &&
          (deltaNetFlux6Bar > 0 || bullSmaOrVwap) &&
          barBody <= qm.maxSignalBarBody &&
          leg2CallRoom >= Math.max(qm.minWallRoom, MIN_REWARD_RISK * leg2LongRisk) &&
          leg2LongDest - bar.close >= MIN_REWARD_RISK * leg2LongRisk
        ) {
          return {
            nextState: "LONG",
            reason: "LEG2_PUT_WALL_BULL_RECLAIM_CALL",
            targetWall: leg2LongDest,
            stopPrice: leg2LongStop,
          };
        }

        const leg2ShortStop = Number((leg2TestHigh + qm.stopWickBuffer).toFixed(2));
        const leg2ShortRisk = Math.max(bar.close * 0.0012, leg2ShortStop - bar.close);
        const leg2ShortDest =
          leg2PutTarget ??
          Number((bar.close - Math.max(bar.close * 0.0027, 2.0 * dispersion.atr, MIN_REWARD_RISK * leg2ShortRisk)).toFixed(2));
        if (
          allowShort &&
          testedCallWallOrSigma1 &&
          leg2BearReject &&
          impulseChi <= 0.40 &&
          (deltaNetFlux6Bar < 0 || bearSmaOrVwap) &&
          -barBody <= qm.maxSignalBarBody &&
          leg2PutRoom >= Math.max(qm.minWallRoom, MIN_REWARD_RISK * leg2ShortRisk) &&
          bar.close - leg2ShortDest >= MIN_REWARD_RISK * leg2ShortRisk
        ) {
          return {
            nextState: "SHORT",
            reason: "LEG2_CALL_WALL_BEAR_REJECTION_PUT",
            targetWall: leg2ShortDest,
            stopPrice: leg2ShortStop,
          };
        }

        return { nextState: "STAND_ASIDE" };
      }

      // =========================================================================
      // DYNAMIC GEX/VEX PRIORITY: POSITIVE-GAMMA WALL-TO-WALL MEAN REVERSION
      // =========================================================================
      if (isPositiveGamma && Math.abs(bar.peclet) < 1.5 && levels) {
        const pgTestLow = bar.recentLow4 ?? Math.min(bar.low, bar.open);
        const pgTestHigh = bar.recentHigh3 ?? Math.max(bar.high, bar.open);
        const sweptLowerWall =
          (putWall !== undefined && Math.abs(pgTestLow - putWall) / bar.close <= 0.0035) ||
          (sigmaMinus1 !== null && sigmaMinus1 > 0 && pgTestLow <= sigmaMinus1 * 1.0035);
        const sweptUpperWall =
          (callWall !== undefined && Math.abs(pgTestHigh - callWall) / bar.close <= 0.0035) ||
          (sigmaPlus1 !== null && sigmaPlus1 > 0 && pgTestHigh >= sigmaPlus1 * 0.9965);
        const reclaimedMean =
          (bar.flowVwap === undefined || bar.close >= bar.flowVwap) ||
          (bar.sma34 === undefined || bar.close > bar.sma34);
        const rejectedMean =
          (bar.flowVwap === undefined || bar.close <= bar.flowVwap) ||
          (bar.sma34 === undefined || bar.close < bar.sma34);
        const pgCallTarget = bookCenter && bookCenter > bar.close + qm.wallProximityBuffer ? bookCenter : (callWall ?? zg ?? bar.close + fallbackTargetDist);
        const pgPutTarget = bookCenter && bar.close - bookCenter >= qm.wallProximityBuffer ? bookCenter : (putWall ?? zg ?? bar.close - fallbackTargetDist);
        const pgCallDest = callWall && callWall > pgCallTarget ? callWall : pgCallTarget;
        const pgPutDest = putWall && putWall < pgPutTarget ? putWall : pgPutTarget;

        if (
          allowLong &&
          !callBlockedByWall &&
          sweptLowerWall &&
          Boolean(bar.bullDiv5m) &&
          reclaimedMean &&
          pgCallDest - bar.close >= MIN_REWARD_RISK * unitRisk
        ) {
          return {
            nextState: "LONG",
            reason: "POSITIVE_GAMMA_PUT_WALL_BOUNCE_CALL",
            targetWall: pgCallDest,
            stopPrice: Number((pgTestLow - smallWickBuf).toFixed(2)),
          };
        }

        if (
          allowShort &&
          !putBlockedByWall &&
          sweptUpperWall &&
          Boolean(bar.bearDiv5m) &&
          rejectedMean &&
          bar.close - pgPutDest >= MIN_REWARD_RISK * unitRisk
        ) {
          return {
            nextState: "SHORT",
            reason: "POSITIVE_GAMMA_CALL_WALL_REJECTION_PUT",
            targetWall: pgPutDest,
            stopPrice: Number((pgTestHigh + smallWickBuf).toFixed(2)),
          };
        }
      }

      // =========================================================================
      // HIGH-CONVICTION BTO PUT EVALUATION (Setups P-A & P-B)
      // =========================================================================
      if (allowShort && !putBlockedByWall && levels) {
        // Setup P-A (Upper Wall / +1sigma / Zero-Gamma / PDH Rejection)
        const testHigh = bar.recentHigh3 ?? Math.max(bar.high, bar.open);
        const nearUpper = [zg, callWall, pdh, sigmaPlus1].some(
          (lvl) => typeof lvl === "number" && lvl > 0 && Math.abs(testHigh - lvl) / lvl <= 0.0035
        );
        const belowFlowAndSma =
          (bar.flowVwap === undefined || bar.close < bar.flowVwap) &&
          (bar.sma34 === undefined || bar.close < bar.sma34);
        const negativeFluxConfirm =
          (bar.peclet <= -1.5 && bar.chi <= 0.44 && bar.netFlux < 0) ||
          (bar.netFlux < 0 && bar.chi <= 0.44) ||
          (Boolean(bar.bearDiv5m) && (bar.netFlux < 0 || bar.chi <= 0.48));
        const downsideTarget = putWall ?? bookCenter ?? bar.close - fallbackTargetDist;
        const downsideRoom = (bar.close - downsideTarget) >= MIN_REWARD_RISK * unitRisk;

        if (nearUpper && belowFlowAndSma && negativeFluxConfirm && downsideRoom) {
          return {
            nextState: "SHORT",
            reason: "STRUCTURAL_PUT_UPPER_WALL_REJECTION",
            targetWall: putWall ?? downsideTarget,
            stopPrice: testHigh + smallWickBuf,
          };
        }

        // Setup P-C (Pre-Market Upper Flux Field / Zero-Gamma Rejection + Bearish Opening Lean)
      if (!putBlockedByWall && typeof etMins === "number" && etMins >= bounds.entryStartMins && etMins <= 630) {
        const rejectedOverhead = (zg !== undefined && bar.close < zg) &&
          (callWall !== undefined && bar.close < callWall);
        const bearishLean = (bar.flowVwap !== undefined && bar.close < bar.flowVwap) &&
          bar.netFlux < 0 && bar.chi <= 0.45 && isBearMacro;
        const downsideRoom = (bar.close - (putWall ?? bar.close - fallbackTargetDist)) >= MIN_REWARD_RISK * unitRisk;
        if (rejectedOverhead && bearishLean && downsideRoom) {
          return { nextState: "SHORT", reason: "PREMARKET_FLUX_REJECTION_PUT", targetWall: putWall };
        }
      }

      // Setup P-B (Zero-Gamma / Book Center Breakdown Flush)
        if (zg !== undefined && bar.close < zg && bookCenter !== undefined) {
          const brokeCenter = bar.close < bookCenter && (bar.sma34 === undefined || bar.close < bar.sma34);
          const downsideRoomFlush = (bar.close - (putWall ?? bar.close - fallbackTargetDist)) >= MIN_REWARD_RISK * unitRisk;
          const expandingBearFlux = bar.netFlux < 0 && (bar.prevNetFlux === undefined || bar.netFlux <= bar.prevNetFlux || bar.chi < 0.48);
          if (brokeCenter && expandingBearFlux && downsideRoomFlush) {
            return {
              nextState: "SHORT",
              reason: "STRUCTURAL_PUT_BREAKDOWN_FLUSH",
              targetWall: putWall,
              stopPrice: bookCenter + Math.max(0.03, bar.close * 0.00027),
            };
          }
        }
      }

      // =========================================================================
      // HIGH-CONVICTION BTO CALL EVALUATION (Setups C-A & C-B)
      // =========================================================================
      if (allowLong && !callBlockedByWall && levels) {
        // Primary Flux-Field Call Entry (Lower -1.5sigma Flux Exhaustion + Cyan Boundary Flux Flip & Flow VWAP Reclaim)
      if (!callBlockedByWall && !bar.bearDiv5m) {
        const vwapRef = bar.flowVwap ?? bookCenter ?? bar.sma34;
        const fluxScale = Math.max(qm.minReversalInvalidation, dispersion.atr);
        const fluxDistSigma = vwapRef !== undefined && dispersion.atr > 0 ? (bar.close - vwapRef) / fluxScale : 0;
        const testLow = bar.recentLow4 ?? bar.low;
        const touchedLowerFluxOrWall =
          (bar.lowerBand2 !== undefined && testLow <= bar.lowerBand2 * 1.0008) ||
          (bar.lowerBand1 !== undefined && testLow <= bar.lowerBand1 && bar.close > bar.lowerBand1) ||
          (vwapRef !== undefined && (testLow - vwapRef) / fluxScale <= -1.25) ||
          [putWall, pdl].some((lvl) => typeof lvl === "number" && Math.abs(testLow - lvl) / lvl <= 0.0030);
        const cyanFluxFlip = bar.netFlux > 0 && (bar.peclet >= 0.40 || bar.chi >= 0.48 || (bar.prevChi !== undefined && bar.chi - bar.prevChi >= 0.06));
        const reclaimedEquilibrium = (vwapRef !== undefined && bar.close >= vwapRef) || (bar.sma34 !== undefined && bar.close > bar.sma34);
        const upsideRoom = ((callWall ?? zg ?? (vwapRef ? vwapRef + 2.0 * fluxScale : bar.close + fallbackTargetDist)) - bar.close) >= MIN_REWARD_RISK * unitRisk;
        if (touchedLowerFluxOrWall && cyanFluxFlip && reclaimedEquilibrium && fluxDistSigma < 1.25 && upsideRoom) {
          const upperFluxTarget = vwapRef ? Number((vwapRef + 2.0 * fluxScale).toFixed(2)) : undefined;
          return {
            nextState: "LONG",
            reason: "FLUX_FIELD_EXTREMITY_RECLAIM_CALL",
            targetWall: callWall && callWall > bar.close + Math.max(0.15, bar.close * 0.0013) ? callWall : upperFluxTarget,
          };
        }
      }

      // Setup C-A (Put Wall / PDL Reversal + Reclaim)
        const testLow = bar.recentLow4 ?? Math.min(bar.low, bar.open);
        const nearLower = [putWall, pdl, sigma1dLower].some(
          (lvl) => typeof lvl === "number" && Math.abs(testLow - lvl) / lvl <= 0.0025
        ) || Boolean(bar.bullDiv5m);
        const reclaimed =
          (bookCenter !== undefined && bar.close > bookCenter) ||
          (bar.sma34 !== undefined && bar.close > bar.sma34);
        const improvingFlux =
          (bar.prevChi !== undefined && bar.chi > bar.prevChi) ||
          bar.netFlux > 0 ||
          bar.close > bar.open;
        const upsideTarget = callWall ?? zg ?? bar.close + fallbackTargetDist;
        const upsideRoom = (upsideTarget - bar.close) >= MIN_REWARD_RISK * unitRisk;

        if (nearLower && reclaimed && improvingFlux && upsideRoom) {
          return {
            nextState: "LONG",
            reason: "STRUCTURAL_CALL_WALL_BOUNCE_RECLAIM",
            targetWall: upsideTarget,
            stopPrice: testLow - smallWickBuf,
          };
        }

        // Setup C-B (Zero-Gamma / Positive-Gamma Breakout)
        if (zg !== undefined && bar.close > zg) {
          const aboveVwap = bar.flowVwap === undefined || bar.close > bar.flowVwap;
          const upsideRoomBreakout = ((callWall ?? bar.close + Math.max(qm.minWallRoom, bar.close * 0.0040)) - bar.close) >= MIN_REWARD_RISK * unitRisk;
          if (aboveVwap && bar.netFlux > 0 && bar.chi >= 0.50 && upsideRoomBreakout) {
            return {
              nextState: "LONG",
              reason: "STRUCTURAL_CALL_WALL_BREAKOUT",
              targetWall: callWall,
              stopPrice: zg - Math.max(0.03, bar.close * 0.00027),
            };
          }
        }
      }

      // Setup 1C: Jane Street Zero-Gamma Flip & Flux Field Reclaim (Post-10:15 AM V-Bottom Squeeze)
        const zgLevel = typeof zg === "number" && zg > 0 ? zg : 0;
        const vwapLevel = typeof bar.flowVwap === "number" && bar.flowVwap > 0 ? bar.flowVwap : 0;
        const reclaimedZeroGamma = zgLevel > 0 && bar.close > zgLevel && bar.close > vwapLevel && vwapLevel > 0;
        const fluxImpulseBull = (bar.chi >= 0.46 || eFlux >= 0.35) && bar.peclet >= 0.50 && vwapSlope >= 0;
        const setup1cTarget =
          callWall && callWall > bar.close
            ? callWall
            : Number((vwapLevel + 2.0 * Math.max(qm.minReversalInvalidation, 1.25 * dispersion.atr)).toFixed(2));
        const setup1cStop = Number((vwapLevel - qm.stopWickBuffer).toFixed(2));
        const setup1cRisk = Math.max(bar.close * 0.0012, bar.close - setup1cStop);
        if (
          allowLong &&
          reclaimedZeroGamma &&
          fluxImpulseBull &&
          isBullMacro &&
          !callBlockedByWall &&
          setup1cTarget - bar.close >= MIN_REWARD_RISK * setup1cRisk
        ) {
          return {
            nextState: "LONG",
            reason: "ZERO_GAMMA_FLUX_RECLAIM_CALL",
            targetWall: setup1cTarget,
            stopPrice: setup1cStop,
          };
        }

        // Standard Equilibrium Dispersion Breakout Fallback
        // Jane Street Invariant: When structural gamma levels are supplied, never fire mid-range noise scalps;
        // execute strictly on Structural Wall + PDE Boundary Flux setups (P-A, P-B, C-A, C-B) above.
        const hasStructuralMap = Boolean(levels && (zg || callWall || putWall));
        if (hasStructuralMap) {
          return { nextState: "STAND_ASIDE" };
        }

        const vwapLongOk =
          bar.flowVwap === undefined || (bar.close >= bar.flowVwap && vwapSlope >= 0);
        if (
          allowLong &&
          eChi >= 0.85 &&
          eFlux >= zFluxThreshold &&
          bar.chi >= 0.50 &&
          isBullMacro &&
          vwapLongOk &&
          !callBlockedByWall
        ) {
          return { nextState: "LONG", reason: "EQUILIBRIUM_CALL_BREAKOUT", targetWall: callWall };
        }

        const vwapShortOk =
          bar.flowVwap === undefined || (bar.close <= bar.flowVwap && vwapSlope <= 0);
        if (
          allowShort &&
          eChi <= -0.85 &&
          eFlux <= -zFluxThreshold &&
          bar.chi < 0.50 &&
          isBearMacro &&
          !isBullMacro &&
          vwapShortOk &&
          !putBlockedByWall
        ) {
          return { nextState: "SHORT", reason: "EQUILIBRIUM_PUT_BREAKDOWN", targetWall: putWall };
        }

        return { nextState: "STAND_ASIDE" };
    }

    if (currentState === "LONG") {
      const entryP = entryPriceRef || this.currentEntryPrice || bar.close;
      const adverseMove = entryP - bar.close;
      const minHoldMet = this.barsHeld >= MIN_HOLD_BARS;
      const clampFill = (p: number) => Number(Math.max(bar.low, Math.min(bar.high, p)).toFixed(2));
      const solidBullFlux = bar.netFlux > 0 && bar.chi > 0.85;
      const fluxDecelerating = bar.prevNetFlux !== undefined && bar.netFlux <= bar.prevNetFlux;
      const upperFluxBand = bar.upperBand2 ?? (bar.flowVwap !== undefined ? bar.flowVwap + 1.95 * Math.max(qm.minReversalInvalidation, dispersion.atr) : undefined);
      if (minHoldMet && ((upperFluxBand !== undefined && bar.high >= upperFluxBand && (fluxDecelerating || !solidBullFlux)) || (adverseMove >= qm.minReversalInvalidation && bar.netFlux < 0 && bar.peclet <= -0.75 && bar.flowVwap !== undefined && bar.close < bar.flowVwap))) {
        return { nextState: "STAND_ASIDE", reason: "UPPER_FLUX_FIELD_TARGET_OR_FLUX_FLIP", fillPrice: bar.close };
      }
      const targetW = targetWallRef || this.activeTargetWall;
      const targetTouchBuf = Math.min(0.25, Math.max(0.03, bar.close * 0.0012));

      // 1. Structural Target Hit: High reaches within proportional buffer of targetWall
      if (targetW > entryP && bar.high >= targetW - targetTouchBuf) {
        return {
          nextState: "STAND_ASIDE",
          reason: "STRUCTURAL_TARGET_HIT",
          fillPrice: clampFill(targetW - targetTouchBuf),
        };
      }

      // 2. Progressive Profit Ratchets
      if (targetW > entryP) {
        const totalDist = targetW - entryP;
        const peakGain = Math.max(0, (trackedLocalExtreme || bar.high) - entryP);
        const progress = peakGain / totalDist;
        const be10Stop = entryP + totalDist * 0.10;

        // Stage 2 Ratchet (75% progress): Trail under prior 5m low with Stage-1 BE+10% floor
        if (progress >= 0.75) {
          const refLow = this.prevBarLow > 0 ? this.prevBarLow : bar.open;
          const trailStop = Number(Math.max(be10Stop, refLow - trailBuf).toFixed(2));
          if (bar.close < trailStop) {
            return {
              nextState: "STAND_ASIDE",
              reason: "PROFIT_RATCHET_STAGE2_TRAIL_STOP",
              fillPrice: clampFill(trailStop),
            };
          }
        } else if (progress >= 0.50) {
          // Stage 1 Ratchet (50% progress): Lock Breakeven + 10%
          if (bar.close < be10Stop) {
            return {
              nextState: "STAND_ASIDE",
              reason: "PROFIT_RATCHET_STAGE1_BE10",
              fillPrice: clampFill(be10Stop),
            };
          }
        }
      }

      // Direct flip disabled: must exit to STAND_ASIDE and respect 30-min Phase 2 cooldown

      // Structural Stop Check for Setup C-A / C-B
        if (this.activeStopPrice > 0 && bar.close < this.activeStopPrice) {
          return { nextState: "STAND_ASIDE", reason: "STRUCTURAL_STOP_LOSS", fillPrice: bar.close };
        }
        // If macro flips to BEAR, neutralize ONLY non-structural equilibrium trades
        const isStructuralLong =
          this.activeSetupReason.startsWith("STRUCTURAL_CALL") ||
          this.activeSetupReason.startsWith("LEG2_") ||
          this.activeSetupReason.startsWith("POSITIVE_GAMMA_") ||
          this.activeSetupReason.includes("FLUX");
        if (minHoldMet && adverseMove >= qm.minReversalInvalidation && !isStructuralLong && !solidBullFlux && isBearMacro && !isBullMacro) {
          return { nextState: "STAND_ASIDE", reason: "MACRO_REGIME_BEAR_FLIP" };
        }

      // Trailing Volatility Envelope Exit: Breach of 1.5 * ATR from localHigh AND adverse flux confirmation
      const peakPrice = Math.max(trackedLocalExtreme || bar.close, bar.high);
      const atrStop = peakPrice - 1.5 * dispersion.atr;
      const adverseFluxConfirmed = bar.netFlux < 0 && bar.chi < 0.50;

      if (bar.close < atrStop && adverseFluxConfirmed) {
        return { nextState: "STAND_ASIDE", reason: "ATR_VOLATILITY_ENVELOPE_BREACH" };
      }

      return { nextState: "LONG" };
    }

    if (currentState === "SHORT") {
      const entryP = entryPriceRef || this.currentEntryPrice || bar.close;
      const adverseMove = bar.close - entryP;
      const minHoldMet = this.barsHeld >= MIN_HOLD_BARS;
      const clampFill = (p: number) => Number(Math.max(bar.low, Math.min(bar.high, p)).toFixed(2));
      const solidBearFlux = bar.netFlux < 0 && bar.chi < 0.15;
      const fluxDecelerating = bar.prevNetFlux !== undefined && bar.netFlux >= bar.prevNetFlux;
      const lowerFluxBand = bar.lowerBand2 ?? (bar.flowVwap !== undefined ? bar.flowVwap - 1.95 * Math.max(qm.minReversalInvalidation, dispersion.atr) : undefined);
      if (minHoldMet && ((lowerFluxBand !== undefined && bar.low <= lowerFluxBand && (fluxDecelerating || !solidBearFlux)) || (adverseMove >= qm.minReversalInvalidation && bar.netFlux > 0 && bar.peclet >= 0.75 && bar.flowVwap !== undefined && bar.close > bar.flowVwap))) {
        return { nextState: "STAND_ASIDE", reason: "LOWER_FLUX_FIELD_TARGET_OR_FLUX_FLIP", fillPrice: bar.close };
      }
      const targetW = targetWallRef || this.activeTargetWall;
      const targetTouchBuf = Math.min(0.25, Math.max(0.03, bar.close * 0.0012));

      // 1. Structural Target Hit: Low reaches within proportional buffer of targetWall
      if (targetW > 0 && targetW < entryP && bar.low <= targetW + targetTouchBuf) {
        return {
          nextState: "STAND_ASIDE",
          reason: "STRUCTURAL_TARGET_HIT",
          fillPrice: clampFill(targetW + targetTouchBuf),
        };
      }

      // 2. Progressive Profit Ratchets
      if (targetW > 0 && targetW < entryP) {
        const totalDist = entryP - targetW;
        const peakGain = Math.max(0, entryP - (trackedLocalExtreme || bar.low));
        const progress = peakGain / totalDist;
        const be10Stop = entryP - totalDist * 0.10;

        // Stage 2 Ratchet (75% progress): Trail above prior 5m high with Stage-1 BE+10% floor
        if (progress >= 0.75) {
          const refHigh = this.prevBarHigh > 0 ? this.prevBarHigh : bar.open;
          const trailStop = Number(Math.min(be10Stop, refHigh + trailBuf).toFixed(2));
          if (bar.close > trailStop) {
            return {
              nextState: "STAND_ASIDE",
              reason: "PROFIT_RATCHET_STAGE2_TRAIL_STOP",
              fillPrice: clampFill(trailStop),
            };
          }
        } else if (progress >= 0.50) {
          // Stage 1 Ratchet (50% progress): Lock Breakeven + 10%
          if (bar.close > be10Stop) {
            return {
              nextState: "STAND_ASIDE",
              reason: "PROFIT_RATCHET_STAGE1_BE10",
              fillPrice: clampFill(be10Stop),
            };
          }
        }
      }

      // Direct flip disabled: must exit to STAND_ASIDE and respect 30-min Phase 2 cooldown

      // Structural Stop Check for Setup P-A / P-B
        if (this.activeStopPrice > 0 && bar.close > this.activeStopPrice) {
          return { nextState: "STAND_ASIDE", reason: "STRUCTURAL_STOP_LOSS", fillPrice: bar.close };
        }
        // If macro flips to BULL, neutralize ONLY non-structural equilibrium trades
        const isStructuralShort =
          this.activeSetupReason.startsWith("STRUCTURAL_PUT") ||
          this.activeSetupReason.startsWith("LEG2_") ||
          this.activeSetupReason.startsWith("POSITIVE_GAMMA_") ||
          this.activeSetupReason.includes("FLUX");
        if (minHoldMet && adverseMove >= qm.minReversalInvalidation && !isStructuralShort && !solidBearFlux && isBullMacro && !isBearMacro) {
          return { nextState: "STAND_ASIDE", reason: "MACRO_REGIME_BULL_FLIP" };
        }

      // Trailing Volatility Envelope Exit: Breach of 1.5 * ATR from localLow AND adverse flux confirmation
      const troughPrice = Math.min(trackedLocalExtreme || bar.close, bar.low);
      const atrStop = troughPrice + 1.5 * dispersion.atr;
      const adverseFluxConfirmed = bar.netFlux > 0 && bar.chi > 0.50;

      if (bar.close > atrStop && adverseFluxConfirmed) {
        return { nextState: "STAND_ASIDE", reason: "ATR_VOLATILITY_ENVELOPE_BREACH" };
      }

      return { nextState: "SHORT" };
    }

    return { nextState: currentState };
  }

  /**
   * Commits a closed bar into the append-only history.
   */
  public commitClosedBar(
    bar: GaiaBarData,
    dispersion?: GaiaEquilibriumDispersion,
    macro?: GaiaMacroContext,
    opts?: { isHistoricalBackfill: boolean }
  ): GaiaCommittedSignal | null {
    if (!bar.isClosed) return null;
    if (this.committedBarTimestamps.has(bar.barTimestamp)) return null;

    // Daily counter reset on new ET trading date / session rollover
    const resolvedEtMins = resolveGaiaBarEtMinutes(bar);
    const barEtDate =
      typeof bar.barTimestamp === "number" && bar.barTimestamp > 1e9
        ? getTodayEt(new Date(bar.barTimestamp > 1e11 ? bar.barTimestamp : bar.barTimestamp * 1000))
        : "";
    const isNewDay =
      (barEtDate !== "" && this.currentSessionEtDate !== "" && barEtDate !== this.currentSessionEtDate) ||
      (typeof resolvedEtMins === "number" && this.lastEtMinsSeen !== undefined && resolvedEtMins < this.lastEtMinsSeen);
    if (isNewDay) {
      this.closedTradesToday = 0;
      this.lastClosedDirection = null;
      this.lastExitBarTs = 0;
      this.prevBarLow = 0;
      this.prevBarHigh = 0;
      this.bouncedPutWallPrice = 0;
    }
    if (barEtDate) this.currentSessionEtDate = barEtDate;
    if (typeof resolvedEtMins === "number") this.lastEtMinsSeen = resolvedEtMins;

    // RTH Gate: Pre-market (etMins < rthOpenMins) and post-close (etMins >= rthCloseMins when flat) bars are strictly gated
    const commitBounds = getSessionBoundsEt(barEtDate || this.currentSessionEtDate || "2026-11-18");
    if (
      typeof resolvedEtMins === "number" &&
      (!commitBounds.isTradingDay ||
        resolvedEtMins < commitBounds.rthOpenMins ||
        (resolvedEtMins >= commitBounds.rthCloseMins && this.committedState === "STAND_ASIDE"))
    ) {
      return null;
    }

    const disp = dispersion || {
      sigmaChi: 0.05,
      sigmaFlux: 0.05,
      barDurationSec: bar.barSpanSeconds || 300,
      atr: bar.close * 0.0015,
    };

    this.committedBarTimestamps.add(bar.barTimestamp);

    // Update localized extreme price before transition check
    if (this.committedState === "LONG") {
      this.barsHeld += 1;
      this.localExtremePrice = Math.max(this.localExtremePrice || bar.close, bar.high);
    } else if (this.committedState === "SHORT") {
      this.barsHeld += 1;
      this.localExtremePrice = Math.min(this.localExtremePrice || bar.close, bar.low);
    }

    const transition = this.evaluateTransition(
      this.committedState,
      bar,
      disp,
      macro,
      this.localExtremePrice,
      this.currentEntryPrice,
      this.activeTargetWall
    );
    this.prevBarLow = bar.low;
    this.prevBarHigh = bar.high;
    const { nextState, reason, fillPrice, targetWall, stopPrice } = transition;

    if (nextState === this.committedState) {
      return null;
    }

    const fromState = this.committedState;
    this.committedState = nextState;

    let entryPrice: number | undefined;
    let exitPrice: number | undefined;
    let realizedPnl: number | undefined;

    if (fromState === "STAND_ASIDE" && (nextState === "LONG" || nextState === "SHORT")) {
      this.barsHeld = 0;
      this.currentEntryPrice = bar.close;
      this.localExtremePrice = bar.close;
      this.activeTargetWall = targetWall || 0;
      this.activeStopPrice = stopPrice || 0;
      this.activeSetupReason = reason || "";
      entryPrice = bar.close;
    } else if ((fromState === "LONG" || fromState === "SHORT") && nextState === "STAND_ASIDE") {
      entryPrice = this.currentEntryPrice;
      exitPrice = fillPrice ?? bar.close;
      realizedPnl = fromState === "LONG" ? exitPrice - entryPrice : entryPrice - exitPrice;
      this.closedTradesToday += 1;
      this.lastClosedDirection = fromState;
      this.lastExitBarTs = bar.barTimestamp;
      this.barsHeld = 0;
      this.currentEntryPrice = 0;
      this.localExtremePrice = 0;
      this.activeTargetWall = 0;
      this.activeStopPrice = 0;
    } else if (fromState === "LONG" && nextState === "SHORT") {
      entryPrice = this.currentEntryPrice;
      exitPrice = fillPrice ?? bar.close;
      realizedPnl = exitPrice - entryPrice;
      this.currentEntryPrice = bar.close;
      this.localExtremePrice = bar.close;
      this.activeTargetWall = targetWall || 0;
      this.activeStopPrice = stopPrice || 0;
      this.activeSetupReason = reason || "";
    } else if (fromState === "SHORT" && nextState === "LONG") {
      entryPrice = this.currentEntryPrice;
      exitPrice = fillPrice ?? bar.close;
      realizedPnl = entryPrice - exitPrice;
      this.currentEntryPrice = bar.close;
      this.localExtremePrice = bar.close;
      this.activeTargetWall = targetWall || 0;
      this.activeStopPrice = stopPrice || 0;
      this.activeSetupReason = reason || "";
    } else {
      this.localExtremePrice = 0;
      this.activeTargetWall = 0;
      this.activeStopPrice = 0;
    }

    const barSpanSec = bar.barSpanSeconds || disp.barDurationSec;
    const signal: GaiaCommittedSignal = {
      id: `gaia-${bar.barTimestamp}-${nextState}`,
      idempotencyKey: `${bar.barTimestamp}_${nextState}`,
      sequence: this.committedCallLog.length + 1,
      barTimestamp: bar.barTimestamp,
      barCloseTimestamp: bar.barCloseTimestamp || bar.barTimestamp + barSpanSec,
      barSpanSeconds: barSpanSec,
      fromState,
      toState: nextState,
      reason: reason || `${fromState}->${nextState}`,
      price: exitPrice ?? bar.close,
      chi: bar.chi,
      chiPct: Math.round(bar.chi * 100),
      bias: bar.bias,
      netFlux: bar.netFlux,
      peclet: bar.peclet,
      isHistoricalBackfill: opts?.isHistoricalBackfill ?? false,
      entryPrice,
      exitPrice,
      realizedPnl,
      targetWallPrice: targetWall || (fromState !== "STAND_ASIDE" ? this.activeTargetWall : undefined),
      stopLossPrice: stopPrice,
    };

    this.committedCallLog.push(signal);
    return signal;
  }

  /**
   * Processes a full series of bars causally bar-by-bar.
   */
  public commitSeries(
    bars: GaiaBarData[],
    macro?: GaiaMacroContext,
    opts: { currentServerEpochSeconds?: number } = {}
  ): {
    newlyCommitted: GaiaCommittedSignal[];
    snapshot: GaiaFsmSnapshot;
  } {
    const newlyCommitted: GaiaCommittedSignal[] = [];
    const nowSec = opts.currentServerEpochSeconds ?? Math.floor(Date.now() / 1000);

    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i];
      if (bar.isClosed) {
        // Compute dispersion strictly causally using historical bars 0..i (Zero Lookahead)
        const dispersion = computeCausalEquilibriumDispersion(bars, i);
        const barSpan = bar.barSpanSeconds || dispersion.barDurationSec;
        const closeTs = bar.barCloseTimestamp || bar.barTimestamp + barSpan;
        const isBackfill = nowSec - closeTs > Math.round(barSpan * 1.5);

        const sig = this.commitClosedBar(bar, dispersion, macro, {
          isHistoricalBackfill: isBackfill,
        });
        if (sig) {
          newlyCommitted.push(sig);
        }
      }
    }

    const lastIdx = bars.length - 1;
    const unclosedBar = bars.length > 0 && !bars[lastIdx].isClosed ? bars[lastIdx] : undefined;
    const latestDispersion = computeCausalEquilibriumDispersion(bars, lastIdx);

    return {
      newlyCommitted,
      snapshot: this.getSnapshot(unclosedBar, latestDispersion, macro),
    };
  }

  public getSnapshot(
    liveUnclosedBar?: GaiaBarData,
    dispersion?: GaiaEquilibriumDispersion,
    macro?: GaiaMacroContext
  ): GaiaFsmSnapshot {
    let livePreviewState = this.committedState;
    if (liveUnclosedBar && !liveUnclosedBar.isClosed && dispersion) {
      const liveExtreme =
        this.committedState === "LONG"
          ? Math.max(this.localExtremePrice || liveUnclosedBar.close, liveUnclosedBar.high)
          : this.committedState === "SHORT"
          ? Math.min(this.localExtremePrice || liveUnclosedBar.close, liveUnclosedBar.low)
          : 0;

      livePreviewState = this.evaluateTransition(
        this.committedState,
        liveUnclosedBar,
        dispersion,
        macro,
        liveExtreme,
        this.currentEntryPrice,
        this.activeTargetWall
      ).nextState;
    }

    return {
      committedState: this.committedState,
      livePreviewState,
      isPendingTransition: livePreviewState !== this.committedState,
      committedCallLog: [...this.committedCallLog],
    };
  }
}
