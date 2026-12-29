import path from "path";
import fs from "fs";
import {
  DEFAULT_PRIOR_STRENGTH_M,
  classifyMarketRegime,
  computeDailyOptionTheta,
  estimateRemainingYears,
  getNeutralDefaultAlphaPriors,
  MarketRegimeClassification,
  resolveEtMinutesFromMs,
  scoreSetupExpectancy,
} from "@/lib/alphaScorer";
import { FlowGammaVwapSnapshot } from "@/lib/flowGammaVwap";
import { computeLocalMtfDivergence } from "@/lib/divergenceDetector";
import {
  etMinutesOfDay,
  getSessionBoundsEt,
  getTodayEt,
  isNyseHoliday,
} from "@/lib/gaiaSessionGuards";
import { DEFAULT_HARD_OPTION_STOP_LOSS_PCT } from "@/lib/bracketOrderEngine";
import {
  AlphaFeatureWeights,
  AlphaPriorsState,
  CounterfactualEvalRecord,
  FeatureIcMap,
  MarketRegimeId,
  PostMarketAttributionReport,
  SessionPlaybookPolicy,
  ShadowParityReport,
  getPersistenceCacheDir,
  readAlphaPriorsSync,
  readPostMarketAttribution,
  readSupervisorPolicySync,
  writeAlphaPriors,
  writeAlphaPriorsSync,
  writePostMarketAttribution,
  writeSupervisorPolicy,
  writeSupervisorPolicySync,
} from "@/lib/persistenceStore";
import type {
  DailyTradeStore,
  ExecutionMode,
  OptionTradePosition,
} from "@/lib/execution/types";
import { computeTradeRealizedPnl } from "@/lib/execution/pnlAccounting";
import { evaluateZeroRegimeSwitcher } from "@/lib/zeroRegimeSwitcher";

export const ROLLING_IC_HISTORY_MAX_SESSIONS = 20;
export const MAX_DAILY_WEIGHT_DRIFT = 0.02;
export const MIN_FEATURE_WEIGHT = 0.25;
export const MAX_FEATURE_WEIGHT = 1.50;
export const DEALER_FLOW_TAPE_GRADUATION_TARGET_SESSIONS = 40;
export const DEALER_FLOW_TAPE_MIN_OOS_HAC_T = 2.0;
export const CIRCUIT_BREAKER_ROLLING_TRADES = 10;
export const CIRCUIT_BREAKER_MIN_EXPECTANCY_R = -0.15;
export const CIRCUIT_BREAKER_SLIPPAGE_SESSIONS = 5;
export const CIRCUIT_BREAKER_MAX_SLIPPAGE_PCT = 10;
export const PROMOTION_TARGET_CONSECUTIVE_SESSIONS = 10;
export const PROMOTION_TARGET_REAL_TRADES = 15;
export const PROMOTION_MIN_WIN_RATE_PCT = 45;
export const PROMOTION_MAX_MEAN_SLIPPAGE_PCT = 10;

export interface RollingIcSessionEntry {
  sessionDate: string;
  ticker: string;
  ic: FeatureIcMap;
}

export interface DealerFlowFeatureHorizonStats {
  horizonMins: 15 | 30 | 60;
  sampleCount: number;
  isSpearmanIc: number;
  isHacTStat: number;
  oosSpearmanIc: number;
  oosHacTStat: number;
  passesOosThreshold: boolean;
}

export interface DealerFlowFeatureGraduationSummary {
  feature: string;
  horizons: Record<"15m" | "30m" | "60m", DealerFlowFeatureHorizonStats>;
  bestOosHacT: number;
  passesOosGate: boolean;
}

export interface EvaluateDealerFlowTapeGraduationParams {
  tapeDir?: string;
  tickers?: string[];
  targetSessions?: number;
  minOosHacT?: number;
  asOfSessionDate?: string;
}

export interface DealerFlowTapeGraduationReport {
  evaluatedAt: string;
  sessionsRecorded: number;
  targetSessions: number;
  sessionDates: string[];
  featureMode: "REGIME-ONLY";
  isSplitSessions: number;
  oosSplitSessions: number;
  features: DealerFlowFeatureGraduationSummary[];
  maxOosHacT: number;
  readyForManualApproval: boolean;
  summary: string;
}

export interface SessionSlippageObservation {
  sessionDate: string;
  meanSlippagePct: number;
  sampleCount?: number;
}

export interface EvaluateLiveCircuitBreakerParams {
  executionMode?: ExecutionMode;
  sessions?: DailyTradeStore[];
  closedTrades?: OptionTradePosition[];
  sessionSlippages?: SessionSlippageObservation[];
  maxRollingTrades?: number;
  minRollingExpectancyR?: number;
  maxSlippageSessions?: number;
  maxRollingSlippagePct?: number;
  asOfSessionDate?: string;
}

export interface LiveCircuitBreakerDecision {
  tripped: boolean;
  shouldDemoteToPaperShadow: boolean;
  nextExecutionMode: ExecutionMode;
  reason: string | null;
  rollingTradeCount: number;
  rollingExpectancyR: number | null;
  rollingSlippageSessions: number;
  rollingSlippagePct: number | null;
  breachedExpectancy: boolean;
  breachedSlippage: boolean;
}

export interface EvaluatePromotionReadinessParams {
  sessions?: DailyTradeStore[];
  closedTrades?: OptionTradePosition[];
  sessionSlippages?: SessionSlippageObservation[];
  allowedTickers?: string[];
  targetConsecutiveSessions?: number;
  targetRealTrades?: number;
  minWinRatePct?: number;
  maxMeanSlippagePct?: number;
  asOfSessionDate?: string;
}

export interface PromotionReadinessReport {
  ready: boolean;
  consecutiveRthSessions: number;
  targetConsecutiveSessions: number;
  realShadowTrades: number;
  targetRealTrades: number;
  realizedExpectancyR: number;
  realizedWinRatePct: number;
  meanSlippagePct: number;
  sampleGateMet: boolean;
  expectancyGateMet: boolean;
  winRateGateMet: boolean;
  slippageGateMet: boolean;
  blockingReasons: string[];
  summary: string;
}

declare module "@/lib/persistenceStore" {
  interface AlphaPriorsState {
    rollingIcHistory?: RollingIcSessionEntry[];
  }
  interface PostMarketAttributionReport {
    weightDeltas?: Partial<Record<keyof AlphaFeatureWeights, number>>;
    dealerFlowTapeGraduation?: DealerFlowTapeGraduationReport;
    circuitBreaker?: LiveCircuitBreakerDecision;
    promotionReadiness?: PromotionReadinessReport;
  }
}

export interface SessionPlaybookInput {
  sessionDate: string;
  ticker: string;
  nowMs?: number;
  spotPrice: number;
  prevSpotPrice?: number;
  callWall: number;
  putWall: number;
  zeroGamma: number;
  zeroDteKing?: number;
  allExpKing?: number;
  bookCenter?: number;
  netGex?: number;
  flowSnapshot?: FlowGammaVwapSnapshot | null;
  historicalSessions?: DailyTradeStore[];
  directionHint?: "CALL" | "PUT";
  candleHigh?: number;
  candleLow?: number;
}

export interface AttributionBar {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  sma34?: number;
}

export interface AttributionCandidateSetup {
  timestamp: number;
  direction: "CALL" | "PUT";
  setupName: string;
  regime: MarketRegimeId;
  entrySpot: number;
  target1Spot: number;
  stopLossSpot: number;
  wasExecuted: boolean;
  skipReason?: string;
  realizedOptionR?: number;
}

export interface FeatureIcSample {
  features: FeatureIcMap;
  mfeR: number;
  maeR: number;
}

export interface RunPostMarketAttributionInput {
  sessionDate: string;
  ticker: string;
  bars: AttributionBar[];
  flowSeries?: FlowGammaVwapSnapshot[];
  callWall?: number;
  putWall?: number;
  zeroGamma?: number;
  zeroDteKing?: number;
  executedTrades?: DailyTradeStore["closedPositions"];
  shadowReplayTrades?: DailyTradeStore["closedPositions"];
  candidateSetups?: AttributionCandidateSetup[];
  featureSamples?: FeatureIcSample[];
  atmIv?: number;
  force?: boolean;
  persist?: boolean;
  priorsOverride?: AlphaPriorsState;
  historicalSessions?: DailyTradeStore[];
  executionMode?: ExecutionMode;
  sessionSlippages?: SessionSlippageObservation[];
  tapeDir?: string;
}

function formatEtTimeShort(tsSec: number): string {
  try {
    return new Date(tsSec * 1000).toLocaleTimeString("en-US", {
      timeZone: "America/New_York",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return "16:05 ET";
  }
}

export function resolveSupervisorCheckpoint(
  etMins: number,
  zeroGammaFlipped: boolean
): SessionPlaybookPolicy["checkpoint"] {
  if (zeroGammaFlipped) return "ZERO_GAMMA_FLIP";
  if (etMins >= 780) return "AFTERNOON_1300";
  if (etMins >= 630) return "MID_MORNING_1030";
  if (etMins >= 575 && etMins < 600) return "OPEN_0935";
  return "INTRADAY";
}

/**
 * Computes trailing 5-day equity drawdown & net dollar P&L from durable session ledgers.
 */
export function computeTrailing5dEquityStats(
  sessions: DailyTradeStore[],
  excludeSessionDate?: string
): { trailing5dDrawdownDollars: number; trailing5dPnlDollars: number } {
  const prior = sessions
    .filter((s) => s && s.date && (!excludeSessionDate || s.date < excludeSessionDate))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-5);

  let equity = 0;
  let peak = 0;
  let maxDd = 0;

  for (const s of prior) {
    for (const p of s.closedPositions || []) {
      if (!p || p.originBackfill === true) continue;
      const pnl = computeTradeRealizedPnl(p).realizedDollarPnl;
      equity += pnl;
      if (equity > peak) peak = equity;
      maxDd = Math.max(maxDd, peak - equity);
    }
  }

  return {
    trailing5dDrawdownDollars: Number(maxDd.toFixed(2)),
    trailing5dPnlDollars: Number(equity.toFixed(2)),
  };
}

/**
 * Evaluates and updates the intraday SessionPlaybookPolicy at scheduled checkpoints
 * (09:35, 10:30, 13:00 ET) or whenever Zero Gamma flips.
 */
export function evaluateSessionPlaybook(
  input: SessionPlaybookInput
): SessionPlaybookPolicy {
  const nowMs = input.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const etMins = etMinutesOfDay(nowSec);
  const sym = input.ticker.trim().toUpperCase();
  const sessionDate = input.sessionDate || getTodayEt(new Date(nowSec * 1000));

  const zeroGammaFlipped = Boolean(
    input.zeroGamma > 0 &&
      typeof input.prevSpotPrice === "number" &&
      input.prevSpotPrice > 0 &&
      ((input.prevSpotPrice <= input.zeroGamma && input.spotPrice > input.zeroGamma) ||
        (input.prevSpotPrice >= input.zeroGamma && input.spotPrice < input.zeroGamma))
  );

  const regimeInfo: MarketRegimeClassification = classifyMarketRegime({
    spotPrice: input.spotPrice,
    callWall: input.callWall,
    putWall: input.putWall,
    zeroGamma: input.zeroGamma,
    zeroDteKing: input.zeroDteKing,
    bookCenter: input.bookCenter,
    flowVwap: input.flowSnapshot?.flowVwap,
    netGex: input.netGex,
    flowSnapshot: input.flowSnapshot,
    directionHint: input.directionHint,
    candleHigh: input.candleHigh ?? input.flowSnapshot?.candleHigh,
    candleLow: input.candleLow ?? input.flowSnapshot?.candleLow,
  });

  const kingDivPct =
    input.zeroDteKing &&
    input.allExpKing &&
    input.zeroDteKing > 0 &&
    input.allExpKing > 0
      ? Number(
          (
            (Math.abs(input.zeroDteKing - input.allExpKing) / Math.max(0.01, input.spotPrice)) *
            100
          ).toFixed(2)
        )
      : 0;

  const { trailing5dDrawdownDollars, trailing5dPnlDollars } = computeTrailing5dEquityStats(
    input.historicalSessions ?? [],
    sessionDate
  );

  let minExpectancyR = 0.35;
  let minWinRatePct = 58.0;
  let allowedRegimes: MarketRegimeId[] =
    regimeInfo.regime === "POS_GAMMA_PIN"
      ? ["POS_GAMMA_PIN", "ZERO_GAMMA_FLIP"]
      : regimeInfo.regime === "LOW_EDGE_CHOP"
        ? []
        : ["NEG_GAMMA_TREND", "ZERO_GAMMA_FLIP", "POS_GAMMA_PIN"];
  let preferredDte: SessionPlaybookPolicy["preferredDte"] = regimeInfo.preferredDte;
  let standAsideVetoReason: string | null = null;

  if (regimeInfo.shouldStandAside || regimeInfo.regime === "LOW_EDGE_CHOP") {
    standAsideVetoReason = regimeInfo.reason;
    allowedRegimes = [];
    preferredDte = "NONE";
  } else if (kingDivPct >= 0.8 && regimeInfo.absPeclet < 1.2) {
    standAsideVetoReason = `0DTE/All-Exp King conflict (${kingDivPct.toFixed(2)}%) with weak advection (|Pe|=${regimeInfo.absPeclet.toFixed(2)})`;
    allowedRegimes = [];
    preferredDte = "NONE";
  }

  const zeroSwitch = evaluateZeroRegimeSwitcher({
    sessionDate,
    ticker: sym,
    etMins,
    spotPrice: input.spotPrice,
    callWall: input.callWall,
    putWall: input.putWall,
    zeroGamma: input.zeroGamma,
    netGex: input.netGex,
    flowSnapshot: input.flowSnapshot,
    historicalSessions: input.historicalSessions,
    baseRegime: regimeInfo.regime,
    baseShouldStandAside: Boolean(standAsideVetoReason),
    basePreferredDte: preferredDte,
  });

  if (!standAsideVetoReason && zeroSwitch.standAsideVetoReason) {
    standAsideVetoReason = zeroSwitch.standAsideVetoReason;
    allowedRegimes = [];
    preferredDte = "NONE";
  } else if (!standAsideVetoReason) {
    preferredDte = zeroSwitch.preferredDte;
  }

  // Drawdown protection governor: if 5d drawdown exceeds $150, raise required E[R] & win rate
  if (trailing5dDrawdownDollars >= 150 && !standAsideVetoReason) {
    minExpectancyR = 0.5;
    minWinRatePct = 62.0;
    allowedRegimes = allowedRegimes.filter((r) => r === regimeInfo.regime);
  }

  const zeroGammaSide: SessionPlaybookPolicy["zeroGammaSide"] =
    input.zeroGamma <= 0
      ? "AT"
      : input.spotPrice > input.zeroGamma * 1.0005
        ? "ABOVE"
        : input.spotPrice < input.zeroGamma * 0.9995
          ? "BELOW"
          : "AT";

  const checkpoint = resolveSupervisorCheckpoint(etMins, zeroGammaFlipped);
  const evaluatedAtEt = formatEtTimeShort(nowSec);
  const zeroMode: NonNullable<SessionPlaybookPolicy["zeroMode"]> = standAsideVetoReason
    ? "SIT_OUT"
    : zeroSwitch.mode;
  const summary = standAsideVetoReason
    ? `STAND ASIDE · ${standAsideVetoReason}`
    : `${regimeInfo.regime} · Mode ${zeroMode} · Pref ${preferredDte} · Min E[R] +${minExpectancyR.toFixed(2)}R (${minWinRatePct.toFixed(0)}% WR)`;

  return {
    sessionDate,
    ticker: sym,
    checkpoint,
    evaluatedAtEt,
    evaluatedAtTs: nowSec,
    regime: regimeInfo.regime,
    allowedRegimes,
    preferredDte,
    minExpectancyR,
    minWinRatePct,
    standAsideVetoReason,
    kingDivergencePct: kingDivPct,
    trailing5dDrawdownDollars,
    trailing5dPnlDollars,
    zeroGammaSide,
    wallCorridorPct: regimeInfo.wallCorridorPct,
    absPeclet: regimeInfo.absPeclet,
    summary,
    zeroMode,
    zeroModeReason: zeroSwitch.modeReason,
    tollShieldActive: zeroSwitch.tollShieldActive,
  };
}

export function shouldRefreshSupervisorCheckpoint(
  existing: SessionPlaybookPolicy | null,
  etMins: number,
  zeroGammaFlipped: boolean,
  currentAbsPeclet?: number
): boolean {
  if (!existing) return true;
  if (zeroGammaFlipped) return true;
  if (
    existing.standAsideVetoReason &&
    typeof currentAbsPeclet === "number" &&
    Math.abs(currentAbsPeclet) >= 1.2
  ) {
    return true;
  }
  if (existing.evaluatedAtTs > 0) {
    const prevMins = etMinutesOfDay(existing.evaluatedAtTs);
    if (prevMins < 615 && etMins >= 615) return true;
  }
  const targetCheckpoint = resolveSupervisorCheckpoint(etMins, false);
  if (existing.checkpoint !== targetCheckpoint) return true;
  return false;
}

export function evaluateAndPersistSessionPlaybookSync(
  input: SessionPlaybookInput
): SessionPlaybookPolicy {
  const policy = evaluateSessionPlaybook(input);
  writeSupervisorPolicySync(policy);
  return policy;
}

export async function evaluateAndPersistSessionPlaybook(
  input: SessionPlaybookInput
): Promise<SessionPlaybookPolicy> {
  const policy = evaluateSessionPlaybook(input);
  await writeSupervisorPolicy(policy);
  return policy;
}

export function getLatestSupervisorPolicy(
  sessionDate: string,
  ticker: string = "SPY"
): SessionPlaybookPolicy | null {
  return readSupervisorPolicySync(sessionDate, ticker);
}

/**
 * Evaluates MFE/MAE & Black-Scholes theta-adjusted counterfactual R-multiple
 * with pessimistic adverse-wick-first ordering across up to `maxHorizonBars` future 5m bars.
 */
function simulateCounterfactualSetup(params: {
  bars: AttributionBar[];
  startIdx: number;
  direction: "CALL" | "PUT";
  entrySpot: number;
  target1Spot: number;
  stopLossSpot: number;
  atmIv: number;
  maxHorizonBars?: number;
}): { outcomeR: number; mfeR: number; maeR: number; thetaAdjustedPnlPct: number } {
  const {
    bars,
    startIdx,
    direction,
    entrySpot,
    target1Spot,
    stopLossSpot,
    atmIv,
    maxHorizonBars = 12,
  } = params;

  const isCall = direction === "CALL";
  const risk = Math.max(0.1, Math.abs(entrySpot - stopLossSpot));
  const targetDist = Math.abs(target1Spot - entrySpot);
  const targetR = Number((targetDist / risk).toFixed(2));

  let mfe = 0;
  let mae = 0;
  let realizedR = 0;
  let hitTerminal = false;
  let exitSpot = bars[startIdx]?.close ?? entrySpot;
  let exitIdx = startIdx;

  const endIdx = Math.min(bars.length - 1, startIdx + maxHorizonBars);
  for (let j = startIdx + 1; j <= endIdx; j++) {
    const b = bars[j];
    const barFav = isCall ? b.high - entrySpot : entrySpot - b.low;
    const barAdv = isCall ? entrySpot - b.low : b.high - entrySpot;
    mfe = Math.max(mfe, barFav);
    mae = Math.max(mae, barAdv);

    // Pessimistic intrabar ordering: check stop-loss adverse extreme first
    if ((isCall && b.low <= stopLossSpot) || (!isCall && b.high >= stopLossSpot)) {
      realizedR = -1.0;
      exitSpot = stopLossSpot;
      exitIdx = j;
      hitTerminal = true;
      break;
    }
    if ((isCall && b.high >= target1Spot) || (!isCall && b.low <= target1Spot)) {
      realizedR = targetR;
      exitSpot = target1Spot;
      exitIdx = j;
      hitTerminal = true;
      break;
    }
    exitSpot = b.close;
    exitIdx = j;
  }

  if (!hitTerminal) {
    const dirMove = isCall ? exitSpot - entrySpot : entrySpot - exitSpot;
    realizedR = Number((dirMove / risk).toFixed(2));
  }

  // Approximate Black-Scholes theta-adjusted option % return assuming ~0.40 delta sub-$1 contract
  const entryTsMs = (bars[startIdx]?.ts ?? 0) * 1000;
  const heldDays = Math.max(1 / 78, (exitIdx - startIdx) / 78);
  const tYears = estimateRemainingYears(entryTsMs || Date.now(), 0);
  const dailyTheta = Math.abs(
    computeDailyOptionTheta(entrySpot, Math.round(entrySpot), tYears, atmIv, isCall)
  );
  const estOptionBase = 0.65;
  const deltaGain = (isCall ? exitSpot - entrySpot : entrySpot - exitSpot) * 0.4;
  const thetaDecay = dailyTheta * heldDays;
  const thetaAdjustedPnlPct = Number(
    (Math.max(-25, ((deltaGain - thetaDecay) / estOptionBase) * 100)).toFixed(1)
  );

  // If directional move didn't cover theta decay on a flat horizon hold, adjust R downward
  const adjustedR =
    !hitTerminal && thetaAdjustedPnlPct < 0 && realizedR >= 0
      ? Number((realizedR - 0.15).toFixed(2))
      : realizedR;

  return {
    outcomeR: adjustedR,
    mfeR: Number((mfe / risk).toFixed(2)),
    maeR: Number((mae / risk).toFixed(2)),
    thetaAdjustedPnlPct,
  };
}

const FEATURE_KEYS: Array<keyof AlphaFeatureWeights> = [
  "fluxAlignment",
  "flowVwapBand",
  "wallRoom",
  "kingMagnet",
  "mtfDivergence",
  "regimeFit",
];

function zeroFeatureIc(): FeatureIcMap {
  return {
    fluxAlignment: 0,
    flowVwapBand: 0,
    wallRoom: 0,
    kingMagnet: 0,
    mtfDivergence: 0,
    regimeFit: 0,
  };
}

function pearsonCorrelation(xs: number[], ys: number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return 0;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i];
    sumY += ys[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let cov = 0;
  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    cov += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }
  if (varX <= 1e-9 || varY <= 1e-9) return 0;
  const r = cov / Math.sqrt(varX * varY);
  if (!Number.isFinite(r)) return 0;
  return Number(Math.max(-1, Math.min(1, r)).toFixed(4));
}

/**
 * Computes out-of-sample Information Coefficient (IC) for each alpha feature against
 * forward 6-bar directional payoff asymmetry (mfeR - maeR).
 */
function filterCleanRthAttributionBars(
  rawBars: AttributionBar[],
  sessionDate?: string
): { bars: AttributionBar[]; indices: number[] } {
  const sortedWithIdx = rawBars
    .map((b, idx) => ({ b, idx }))
    .filter(({ b }) => b && Number.isFinite(b.ts) && Number.isFinite(b.close) && b.close > 0)
    .sort((a, b) => a.b.ts - b.b.ts);
  if (sortedWithIdx.length === 0) return { bars: [], indices: [] };

  const bounds = getSessionBoundsEt(sessionDate);
  const rthFiltered = sortedWithIdx.filter(({ b }) => {
    const etMins = resolveEtMinutesFromMs(b.ts * 1000);
    return etMins >= bounds.rthOpenMins && etMins < bounds.rthCloseMins;
  });
  const base = rthFiltered.length >= 6 ? rthFiltered : sortedWithIdx;

  // Drop stale pre-open quote jumps (> 3.5% single-bar discontinuity on index/ETF bars)
  const cleaned: typeof base = [];
  for (let i = 0; i < base.length; i++) {
    const cur = base[i];
    if (
      i === 0 &&
      base.length >= 3 &&
      Math.abs(base[1].b.open - cur.b.close) / Math.max(0.01, cur.b.close) > 0.035
    ) {
      continue;
    }
    cleaned.push(cur);
  }
  return {
    bars: cleaned.map((x) => x.b),
    indices: cleaned.map((x) => x.idx),
  };
}

export function computeFeatureInformationCoefficients(input: {
  bars?: AttributionBar[];
  flowSeries?: FlowGammaVwapSnapshot[];
  callWall?: number;
  putWall?: number;
  zeroGamma?: number;
  zeroDteKing?: number;
  priors?: AlphaPriorsState;
  samples?: FeatureIcSample[];
  sessionDate?: string;
}): FeatureIcMap {
  let samples: FeatureIcSample[] = input.samples
    ? input.samples.map((s) => ({
        features: s.features,
        mfeR: Math.max(-1.0, Math.min(4.0, s.mfeR)),
        maeR: Math.max(0.0, Math.min(4.0, s.maeR)),
      }))
    : [];

  if (samples.length === 0 && Array.isArray(input.bars) && input.bars.length >= 13) {
    const { bars, indices } = filterCleanRthAttributionBars(input.bars, input.sessionDate);
    const rawFlowSeries = input.flowSeries ?? [];
    const flowSeries = indices.map((origIdx) => rawFlowSeries[origIdx]);
    for (let i = 6; i < bars.length - 6; i++) {
      const b = bars[i];
      const flow = flowSeries[i];
      const priorSlice = bars.slice(0, i + 1);
      const hasLiveWalls = Boolean(
        input.callWall &&
          input.callWall > 0 &&
          input.putWall &&
          input.putWall > 0 &&
          input.zeroGamma &&
          input.zeroGamma > 0
      );
      const cw = hasLiveWalls ? (input.callWall as number) : 0;
      const pw = hasLiveWalls ? (input.putWall as number) : 0;
      const zg = hasLiveWalls ? (input.zeroGamma as number) : 0;
      const direction: "CALL" | "PUT" =
        (flow?.netFluxJ ?? (b.close - b.open)) >= 0 ? "CALL" : "PUT";
      const isCall = direction === "CALL";
      const risk = Math.max(0.2, b.close * 0.0014);
      const stopLossSpot = isCall ? b.close - risk : b.close + risk;
      const target1Spot = isCall ? b.close + risk * 1.5 : b.close - risk * 1.5;
      const target2Spot = isCall ? b.close + risk * 2.5 : b.close - risk * 2.5;

      const regimeInfo = classifyMarketRegime({
        spotPrice: b.close,
        callWall: cw,
        putWall: pw,
        zeroGamma: zg,
        zeroDteKing: input.zeroDteKing,
        flowSnapshot: flow,
        directionHint: direction,
        candleHigh: b.high,
        candleLow: b.low,
        hasLiveStructuralWalls: hasLiveWalls,
      });
      const localDiv = computeLocalMtfDivergence(priorSlice, b.ts);
      const scored = scoreSetupExpectancy({
        direction,
        setupName: isCall ? "Impulse Flux Reclaim" : "Bearish Zero-Gamma Flush",
        spotPrice: b.close,
        stopLossSpot,
        target1Spot,
        target2Spot,
        callWall: cw,
        putWall: pw,
        zeroGamma: zg,
        zeroDteKing: input.zeroDteKing,
        divergence5m: localDiv.divergence5m,
        divergence30m: localDiv.divergence30m,
        flowSnapshot: flow,
        regimeClassification: regimeInfo,
        priors: input.priors,
      });

      let mfe = 0;
      let mae = 0;
      const endIdx = Math.min(bars.length - 1, i + 6);
      for (let j = i + 1; j <= endIdx; j++) {
        const fb = bars[j];
        const fav = isCall ? fb.high - b.close : b.close - fb.low;
        const adv = isCall ? b.close - fb.low : fb.high - b.close;
        mfe = Math.max(mfe, fav);
        mae = Math.max(mae, adv);
      }

      samples.push({
        features: scored.featureBreakdown,
        mfeR: Math.max(-1.0, Math.min(4.0, mfe / risk)),
        maeR: Math.max(0.0, Math.min(4.0, mae / risk)),
      });
    }
  }

  if (samples.length < 3) {
    return zeroFeatureIc();
  }

  const netR = samples.map((s) => s.mfeR - s.maeR);
  const out = zeroFeatureIc();
  for (const key of FEATURE_KEYS) {
    out[key] = pearsonCorrelation(
      samples.map((s) => s.features[key]),
      netR
    );
  }
  return out;
}

/**
 * Post-Market Counterfactual Attribution Engine (16:05 ET)
 * Replays the day's 5m bars, evaluates executed + skipped setups with pessimistic fills
 * and theta decay, computes rolling Feature ICs, and adapts Empirical Bayes priors for [D+1].
 */

export interface IdealBenchmarkSwing {
  direction: "CALL" | "PUT";
  entryTs: number;
  entryTimeEt: string;
  entrySpot: number;
  exitTs: number;
  exitTimeEt: string;
  exitSpot: number;
  stopLossSpot: number;
  target1Spot: number;
  mfeR: number;
  maeR: number;
  spotMovePts: number;
  regime: string;
  chi?: number;
  peclet?: number;
  netFluxJ?: number;
  flowVwap?: number;
}

function getBarEtMinutes(tsSec: number): number {
  const str = new Date(tsSec * 1000).toLocaleTimeString("en-US", {
    timeZone: "America/New_York",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  });
  const [h, m] = str.split(":").map(Number);
  return (h % 24) * 60 + (m || 0);
}

/**
 * Dynamically mines a completed session's 5m RTH bars for top non-overlapping >= 2.0R
 * directional swings (up to 2 CALL + 2 PUT) with zero hardcoded prices or dates.
 */
export function discoverIdealSessionSwings(params: {
  bars: AttributionBar[];
  flowSeries: Array<FlowGammaVwapSnapshot | undefined>;
  callWall?: number;
  putWall?: number;
  zeroGamma?: number;
  zeroDteKing?: number;
}): IdealBenchmarkSwing[] {
  const { bars, flowSeries, callWall, putWall, zeroGamma, zeroDteKing } = params;
  if (bars.length < 12) return [];

  const rawSwings: Array<IdealBenchmarkSwing & { entryIdx: number; exitIdx: number }> = [];

  for (let i = 3; i < bars.length - 4; i++) {
    const b = bars[i];
    const etMins = getBarEtMinutes(b.ts);
    if (etMins < 575 || etMins > 870) continue; // Strict 09:35 - 14:30 ET entry window

    const atrSlice = bars.slice(Math.max(0, i - 13), i + 1);
    const atr5m =
      atrSlice.reduce((acc, x) => acc + Math.max(0.05, x.high - x.low), 0) /
      Math.max(1, atrSlice.length);
    const risk = Math.max(0.25, b.close * 0.0016, atr5m * 1.0);
    const flow = flowSeries[i];
    const flowVwap = typeof flow?.flowVwap === "number" && flow.flowVwap > 0 ? flow.flowVwap : undefined;

    const dirs: Array<"CALL" | "PUT"> = [];
    if (b.close < b.open && (!flowVwap || b.close <= flowVwap * 1.0015)) dirs.push("PUT");
    if (b.close > b.open && (!flowVwap || b.close >= flowVwap * 0.9985)) dirs.push("CALL");

    for (const dir of dirs) {
      const isCall = dir === "CALL";
      const stopSpot = Number((isCall ? b.close - risk : b.close + risk).toFixed(2));
      let bestFav = 0;
      let bestExitIdx = i;
      let bestExitSpot = b.close;
      let worstAdvBeforePeak = 0;
      let curWorstAdv = 0;

      const maxJ = Math.min(bars.length - 1, i + 36);
      for (let j = i + 1; j <= maxJ; j++) {
        const fb = bars[j];
        if (getBarEtMinutes(fb.ts) > 955) break;
        const adv = isCall ? Math.max(0, b.close - fb.low) : Math.max(0, fb.high - b.close);
        curWorstAdv = Math.max(curWorstAdv, adv);
        if (curWorstAdv >= risk) break; // Stopped out before reaching target

        const fav = isCall ? fb.high - b.close : b.close - fb.low;
        if (fav > bestFav) {
          bestFav = fav;
          bestExitIdx = j;
          bestExitSpot = isCall ? fb.high : fb.low;
          worstAdvBeforePeak = curWorstAdv;
        }
      }

      const mfeR = bestFav / risk;
      const maeR = worstAdvBeforePeak / risk;
      if (mfeR >= 2.0 && maeR <= 0.85 && bestExitIdx > i) {
        const hasLiveWalls = Boolean(callWall && callWall > 0 && putWall && putWall > 0 && zeroGamma && zeroGamma > 0);
        const regimeInfo = classifyMarketRegime({
          spotPrice: b.close,
          callWall: hasLiveWalls ? (callWall as number) : 0,
          putWall: hasLiveWalls ? (putWall as number) : 0,
          zeroGamma: hasLiveWalls ? (zeroGamma as number) : 0,
          zeroDteKing,
          flowSnapshot: flow,
          directionHint: dir,
          candleHigh: b.high,
          candleLow: b.low,
          hasLiveStructuralWalls: hasLiveWalls,
        });
        const flowAny = flow as Record<string, unknown> | undefined;
        rawSwings.push({
          entryIdx: i,
          exitIdx: bestExitIdx,
          direction: dir,
          entryTs: b.ts,
          entryTimeEt: formatEtTimeShort(b.ts),
          entrySpot: Number(b.close.toFixed(2)),
          exitTs: bars[bestExitIdx].ts,
          exitTimeEt: formatEtTimeShort(bars[bestExitIdx].ts),
          exitSpot: Number(bestExitSpot.toFixed(2)),
          stopLossSpot: stopSpot,
          target1Spot: Number((isCall ? b.close + risk * 2.0 : b.close - risk * 2.0).toFixed(2)),
          mfeR: Number(mfeR.toFixed(2)),
          maeR: Number(maeR.toFixed(2)),
          spotMovePts: Number((isCall ? bestExitSpot - b.close : b.close - bestExitSpot).toFixed(2)),
          regime: regimeInfo.regime,
          chi: typeof flowAny?.ceilingShareChi === "number" ? Number((flowAny.ceilingShareChi as number).toFixed(3)) : undefined,
          peclet: typeof flow?.pecletNumber === "number" ? Number(flow.pecletNumber.toFixed(2)) : undefined,
          netFluxJ: typeof flowAny?.netFluxJ === "number" ? Number((flowAny.netFluxJ as number).toFixed(3)) : undefined,
          flowVwap: flowVwap ? Number(flowVwap.toFixed(2)) : undefined,
        });
      }
    }
  }

  rawSwings.sort((a, b) => b.mfeR - a.mfeR);
  const selected: Array<IdealBenchmarkSwing & { entryIdx: number; exitIdx: number }> = [];
  let callCount = 0;
  let putCount = 0;

  for (const s of rawSwings) {
    if (selected.length >= 4) break;
    if (s.direction === "CALL" && callCount >= 2) continue;
    if (s.direction === "PUT" && putCount >= 2) continue;
    const overlaps = selected.some(
      (x) =>
        Math.abs(x.entryIdx - s.entryIdx) < 6 ||
        (s.entryIdx >= x.entryIdx && s.entryIdx <= x.exitIdx) ||
        (x.entryIdx >= s.entryIdx && x.entryIdx <= s.exitIdx)
    );
    if (overlaps) continue;
    selected.push(s);
    if (s.direction === "CALL") callCount++;
    else putCount++;
  }

  return selected
    .sort((a, b) => a.entryTs - b.entryTs)
    .map(({ entryIdx: _ei, exitIdx: _xi, ...rest }) => rest);
}

export async function runPostMarketAttribution(
  input: RunPostMarketAttributionInput
): Promise<PostMarketAttributionReport> {
  const sym = input.ticker.trim().toUpperCase();
  const priors: AlphaPriorsState = input.priorsOverride
    ? JSON.parse(JSON.stringify(input.priorsOverride))
    : JSON.parse(JSON.stringify(readAlphaPriorsSync()));

  const lastDateForTicker =
    priors.lastAttributionDateByTicker?.[sym] ??
    (sym === "SPY" && !priors.lastAttributionDateByTicker ? priors.lastAttributionDate : undefined);
  if (!input.force && lastDateForTicker === input.sessionDate) {
    const existing = await readPostMarketAttribution(input.sessionDate, sym);
    if (existing) return existing;
  }

  const { bars, indices: rthIndices } = filterCleanRthAttributionBars(input.bars, input.sessionDate);
  const rawFlowSeries = input.flowSeries ?? [];
  const flowSeries = rthIndices.map((origIdx) => rawFlowSeries[origIdx]);
  const atmIv = input.atmIv ?? 0.18;
  const records: CounterfactualEvalRecord[] = [];
  // Exclude originBackfill === true trades from post-market attribution & prior updates (4A)
  const tickerExecutedTrades = (input.executedTrades ?? []).filter(
    (t) =>
      t.originBackfill !== true &&
      (!t.ticker || t.ticker.trim().toUpperCase() === sym)
  );

  // 1. Score executed closed trades using canonical entry/exit fill and true -45% 1R stop denominator
  for (const pos of tickerExecutedTrades) {
    const posAny = pos as unknown as Record<string, unknown>;
    const entryAsk =
      (typeof posAny.btoOptionAsk === "number" && posAny.btoOptionAsk > 0 ? posAny.btoOptionAsk : 0) ||
      pos.optionAsk ||
      pos.btoOptionMid ||
      0.5;
    const exitBid =
      (typeof posAny.closedOptionBid === "number" && posAny.closedOptionBid > 0
        ? posAny.closedOptionBid
        : null) ??
      pos.closedOptionMid ??
      entryAsk;
    const pnlPct =
      typeof pos.pnlOptionPct === "number"
        ? pos.pnlOptionPct
        : Number((((exitBid - entryAsk) / Math.max(0.01, entryAsk)) * 100).toFixed(1));
    const realizedR = Number((pnlPct / 45).toFixed(2));
    const idx = bars.findIndex((b) => b.ts >= (pos.openedTs || 0));
    const flow = idx >= 0 ? flowSeries[idx] : undefined;
    const regimeInfo = classifyMarketRegime({
      spotPrice: pos.btoSpotPrice,
      callWall: input.callWall && input.callWall > 0 ? input.callWall : 0,
      putWall: input.putWall && input.putWall > 0 ? input.putWall : 0,
      zeroGamma: input.zeroGamma && input.zeroGamma > 0 ? input.zeroGamma : 0,
      zeroDteKing: input.zeroDteKing,
      flowSnapshot: flow,
      directionHint: pos.contractType,
      candleHigh: idx >= 0 ? bars[idx]?.high : undefined,
      candleLow: idx >= 0 ? bars[idx]?.low : undefined,
    });
    const sim =
      idx >= 0
        ? simulateCounterfactualSetup({
            bars,
            startIdx: idx,
            direction: pos.contractType,
            entrySpot: pos.btoSpotPrice,
            target1Spot: pos.target1Spot,
            stopLossSpot: pos.stopLossSpot,
            atmIv,
          })
        : { outcomeR: realizedR, mfeR: Math.max(0, realizedR), maeR: realizedR < 0 ? 1 : 0, thetaAdjustedPnlPct: pnlPct };

    records.push({
      timestamp: pos.openedTs || 0,
      timeEt: pos.openedAt || formatEtTimeShort(pos.openedTs || 0),
      direction: pos.contractType,
      setupName: pos.setupName,
      regime: regimeInfo.regime,
      wasExecuted: true,
      entrySpot: pos.btoSpotPrice,
      target1Spot: pos.target1Spot,
      stopLossSpot: pos.stopLossSpot,
      realizedOptionR: realizedR,
      mfeR: sim.mfeR,
      maeR: sim.maeR,
      thetaAdjustedPnlPct: pnlPct,
    });
  }

  // 1B. Dynamically discover session's ideal >= 2.0R benchmark swings (up to 2C / 2P) & feed missed moves into learning loop
  const idealSwings = discoverIdealSessionSwings({
    bars,
    flowSeries,
    callWall: input.callWall,
    putWall: input.putWall,
    zeroGamma: input.zeroGamma,
    zeroDteKing: input.zeroDteKing,
  });
  if (!input.priorsOverride && idealSwings.length > 0) {
    try {
      const cacheDir = path.join(process.cwd(), ".cache");
      if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
      const benchFile = path.join(cacheDir, `ideal-benchmark-${input.sessionDate}-${sym}.json`);
      fs.writeFileSync(
        benchFile,
        JSON.stringify(
          {
            sessionDate: input.sessionDate,
            ticker: sym,
            discoveredAt: new Date().toISOString(),
            swings: idealSwings,
          },
          null,
          2
        ),
        "utf8"
      );
    } catch {
      // Non-fatal benchmark persistence
    }
  }

  // 2. Evaluate explicit or automatically discovered skipped candidate setups
  // (Ex-post >= 2.0R swing mining removed from prior updates to eliminate hindsight inflation)
  const candidates: AttributionCandidateSetup[] = [...(input.candidateSetups ?? [])];
  if (candidates.length === 0 && bars.length >= 12) {
    const hasLiveWalls = Boolean(
      input.callWall && input.callWall > 0 && input.putWall && input.putWall > 0 && input.zeroGamma && input.zeroGamma > 0
    );
    for (let i = 6; i < bars.length - 4; i += 6) {
      const b = bars[i];
      const flow = flowSeries[i];
      const regimeInfo = classifyMarketRegime({
        spotPrice: b.close,
        callWall: hasLiveWalls ? (input.callWall as number) : 0,
        putWall: hasLiveWalls ? (input.putWall as number) : 0,
        zeroGamma: hasLiveWalls ? (input.zeroGamma as number) : 0,
        zeroDteKing: input.zeroDteKing,
        flowSnapshot: flow,
        candleHigh: b.high,
        candleLow: b.low,
        hasLiveStructuralWalls: hasLiveWalls,
      });
      if (regimeInfo.shouldStandAside || (flow && Math.abs(flow.pecletNumber ?? 0) < 1.2)) {
        const dir: "CALL" | "PUT" = b.close >= b.open ? "CALL" : "PUT";
        const risk = Math.max(0.5, b.close * 0.0014);
        candidates.push({
          timestamp: b.ts,
          direction: dir,
          setupName: "Skipped Chop Setup",
          regime: regimeInfo.regime,
          entrySpot: b.close,
          target1Spot: dir === "CALL" ? b.close + risk * 1.5 : b.close - risk * 1.5,
          stopLossSpot: dir === "CALL" ? b.close - risk : b.close + risk,
          wasExecuted: false,
          skipReason: regimeInfo.reason,
        });
      }
    }
  }

  for (const cand of candidates) {
    if (cand.wasExecuted) continue;
    const idx = Math.max(
      0,
      bars.findIndex((b) => b.ts >= cand.timestamp)
    );
    const sim = simulateCounterfactualSetup({
      bars,
      startIdx: idx,
      direction: cand.direction,
      entrySpot: cand.entrySpot,
      target1Spot: cand.target1Spot,
      stopLossSpot: cand.stopLossSpot,
      atmIv,
    });
    records.push({
      timestamp: cand.timestamp,
      timeEt: formatEtTimeShort(cand.timestamp),
      direction: cand.direction,
      setupName: cand.setupName,
      regime: cand.regime,
      wasExecuted: false,
      skipReason: cand.skipReason,
      entrySpot: cand.entrySpot,
      target1Spot: cand.target1Spot,
      stopLossSpot: cand.stopLossSpot,
      realizedOptionR: sim.outcomeR,
      mfeR: sim.mfeR,
      maeR: sim.maeR,
      thetaAdjustedPnlPct: sim.thetaAdjustedPnlPct,
    });
  }

  // 3. Update Empirical Bayes Regime Stats & Bounded Feature Weights
  const executed = records.filter((r) => r.wasExecuted);
  const skipped = records.filter((r) => !r.wasExecuted);
  const executedAvgR =
    executed.length > 0
      ? Number((executed.reduce((s, r) => s + r.realizedOptionR, 0) / executed.length).toFixed(2))
      : 0;
  const skippedCounterfactualAvgR =
    skipped.length > 0
      ? Number((skipped.reduce((s, r) => s + r.realizedOptionR, 0) / skipped.length).toFixed(2))
      : 0;
  const missedAlphaCount = skipped.filter((r) => r.realizedOptionR > 0.35).length;
  const savedChopCount = skipped.filter((r) => r.realizedOptionR <= 0).length;

  for (const rec of executed) {
    const stat = priors.regimeStats[rec.regime] ?? {
      wins: 0,
      losses: 0,
      sumR: 0,
      avgR: 0,
      winRatePct: 50,
    };
    if (rec.realizedOptionR > 0) stat.wins += 1;
    else stat.losses += 1;
    stat.sumR = Number((stat.sumR + rec.realizedOptionR).toFixed(2));
    const n = Math.max(1, stat.wins + stat.losses);
    stat.avgR = Number((stat.sumR / n).toFixed(2));
    stat.winRatePct = Number(((stat.wins / n) * 100).toFixed(1));
    stat.lastUpdatedDate = input.sessionDate;
    priors.regimeStats[rec.regime] = stat;

    // Update per-setup Empirical Bayes statistics so setupStats tracks real setup performance
    const setupKey = rec.setupName.trim() || "UNKNOWN_SETUP";
    const setupStat = priors.setupStats[setupKey] ?? {
      wins: 0,
      losses: 0,
      sumR: 0,
      avgR: 0,
      winRatePct: 50,
    };
    if (rec.realizedOptionR > 0) setupStat.wins += 1;
    else setupStat.losses += 1;
    setupStat.sumR = Number((setupStat.sumR + rec.realizedOptionR).toFixed(2));
    const sn = Math.max(1, setupStat.wins + setupStat.losses);
    setupStat.avgR = Number((setupStat.sumR / sn).toFixed(2));
    setupStat.winRatePct = Number(((setupStat.wins / sn) * 100).toFixed(1));
    setupStat.lastUpdatedDate = input.sessionDate;
    priors.setupStats[setupKey] = setupStat;
  }

  // 5A Safe Closed-Loop Learning:
  // 1) Maintain a 20-session rolling causal IC ledger (rollingIcHistory capped at 20 sessions).
  // 2) Bound per-session feature weight drift strictly to +/-0.02/day inside [0.25, 1.50].
  // 3) Zero blind loss-boost on executedAvgR < 0 (eliminated).
  priors.priorStrengthM = Math.max(
    DEFAULT_PRIOR_STRENGTH_M,
    priors.priorStrengthM || DEFAULT_PRIOR_STRENGTH_M
  );
  const sessionIc = computeFeatureInformationCoefficients({
    bars,
    flowSeries,
    callWall: input.callWall,
    putWall: input.putWall,
    zeroGamma: input.zeroGamma,
    zeroDteKing: input.zeroDteKing,
    priors,
    samples: input.featureSamples,
    sessionDate: input.sessionDate,
  });

  const existingHistory = Array.isArray(priors.rollingIcHistory)
    ? priors.rollingIcHistory.filter(
        (entry) =>
          entry &&
          typeof entry.sessionDate === "string" &&
          !(entry.sessionDate === input.sessionDate && entry.ticker === sym)
      )
    : [];
  const nextHistory: RollingIcSessionEntry[] = [
    ...existingHistory,
    { sessionDate: input.sessionDate, ticker: sym, ic: sessionIc },
  ]
    .sort((a, b) =>
      a.sessionDate === b.sessionDate
        ? a.ticker.localeCompare(b.ticker)
        : a.sessionDate.localeCompare(b.sessionDate)
    )
    .slice(-ROLLING_IC_HISTORY_MAX_SESSIONS);
  priors.rollingIcHistory = nextHistory;

  const nextRollingIc = zeroFeatureIc();
  for (const key of FEATURE_KEYS) {
    const avg =
      nextHistory.reduce((acc, entry) => acc + (entry.ic?.[key] ?? 0), 0) /
      Math.max(1, nextHistory.length);
    nextRollingIc[key] = Number(avg.toFixed(4));
  }
  priors.rollingFeatureIc = nextRollingIc;

  const weightDeltas: Partial<Record<keyof AlphaFeatureWeights, number>> = {};
  for (const key of FEATURE_KEYS) {
    const prevWeight = priors.featureWeights[key];
    // Preserve purged 8A mtfDivergence=0 weight so anti-predictive 5m RSI divergence never re-enters
    if (key === "mtfDivergence" && prevWeight === 0) {
      weightDeltas[key] = 0;
      continue;
    }
    const rollingIc = nextRollingIc[key];
    let rawDelta = 0;
    if (rollingIc < -0.05) {
      rawDelta = -Math.min(MAX_DAILY_WEIGHT_DRIFT, Math.max(0.005, Math.abs(rollingIc) * 0.05));
    } else if (rollingIc > 0.08) {
      rawDelta = Math.min(MAX_DAILY_WEIGHT_DRIFT, Math.max(0.005, rollingIc * 0.05));
    }
    rawDelta = Math.max(-MAX_DAILY_WEIGHT_DRIFT, Math.min(MAX_DAILY_WEIGHT_DRIFT, rawDelta));
    const clampedTarget = Math.max(
      MIN_FEATURE_WEIGHT,
      Math.min(MAX_FEATURE_WEIGHT, prevWeight + rawDelta)
    );
    const boundedDelta = Math.max(
      -MAX_DAILY_WEIGHT_DRIFT,
      Math.min(MAX_DAILY_WEIGHT_DRIFT, clampedTarget - prevWeight)
    );
    const nextWeight = Number(
      Math.max(MIN_FEATURE_WEIGHT, Math.min(MAX_FEATURE_WEIGHT, prevWeight + boundedDelta)).toFixed(4)
    );
    priors.featureWeights[key] = nextWeight;
    weightDeltas[key] = Number((nextWeight - prevWeight).toFixed(4));
  }

  // 4A/5A: Keep baselineExpectancyR anchored at neutral 0.0 (no ex-post missedAlphaCount inflation).
  priors.baselineExpectancyR = 0;

  priors.updatedAt = new Date().toISOString();
  priors.lastAttributionDate = input.sessionDate;
  priors.lastAttributionDateByTicker = {
    ...(priors.lastAttributionDateByTicker || {}),
    [sym]: input.sessionDate,
  };

  const dealerFlowTapeGraduation = evaluateDealerFlowTapeGraduation({
    tapeDir: input.tapeDir,
    asOfSessionDate: input.sessionDate,
  });
  const circuitBreaker = evaluateLiveCircuitBreaker({
    executionMode: input.executionMode ?? "PAPER_SHADOW",
    sessions: input.historicalSessions,
    closedTrades: tickerExecutedTrades,
    sessionSlippages: input.sessionSlippages,
    asOfSessionDate: input.sessionDate,
  });
  const promotionReadiness = evaluatePromotionReadiness({
    sessions: input.historicalSessions,
    closedTrades: tickerExecutedTrades,
    sessionSlippages: input.sessionSlippages,
    asOfSessionDate: input.sessionDate,
  });

  const deltaSummary = FEATURE_KEYS.filter((k) => Math.abs(weightDeltas[k] ?? 0) > 0)
    .map((k) => `${k}:${(weightDeltas[k] ?? 0) >= 0 ? "+" : ""}${(weightDeltas[k] ?? 0).toFixed(3)}`)
    .join(",");

  const updatedPriorsSummary =
    `RegimeFit=${priors.featureWeights.regimeFit.toFixed(2)} Flux=${priors.featureWeights.fluxAlignment.toFixed(2)} ` +
    `Deltas=[${deltaSummary || "0"}] ` +
    `IC20(${nextHistory.length}s:Flux=${nextRollingIc.fluxAlignment.toFixed(2)},Regime=${nextRollingIc.regimeFit.toFixed(2)}) ` +
    `Tape=${dealerFlowTapeGraduation.sessionsRecorded}/${dealerFlowTapeGraduation.targetSessions} ` +
    `CB=${circuitBreaker.tripped ? "TRIPPED" : "OK"} ` +
    `Promo=${promotionReadiness.ready ? "READY" : `${promotionReadiness.consecutiveRthSessions}/${promotionReadiness.targetConsecutiveSessions}s,${promotionReadiness.realShadowTrades}/${promotionReadiness.targetRealTrades}t`} ` +
    `SavedChop=${savedChopCount} MissedAlpha=${missedAlphaCount}`;

  const shadowParityReport = computeShadowReplayParity(
    tickerExecutedTrades,
    input.shadowReplayTrades
  );

  const report: PostMarketAttributionReport = {
    sessionDate: input.sessionDate,
    ticker: sym,
    evaluatedAtEt: bars.length > 0 ? formatEtTimeShort(bars[bars.length - 1].ts) : "4:05 PM",
    executedCount: executed.length,
    executedAvgR,
    skippedCount: skipped.length,
    skippedCounterfactualAvgR,
    missedAlphaCount,
    savedChopCount,
    featureIc: sessionIc,
    shadowParityReport,
    weightDeltas,
    dealerFlowTapeGraduation,
    circuitBreaker,
    promotionReadiness,
    updatedPriorsSummary,
    records,
  };

  if (input.persist !== false) {
    writeAlphaPriorsSync(priors);
    await writeAlphaPriors(priors);
    await writePostMarketAttribution(report);
  }

  return report;
}

/**
 * Compares live executed closed positions against deterministic shadow replay trades
 * to surface execution drift (spot slip, R-multiple drift, direction mismatch) at 16:05 ET.
 */
export function computeShadowReplayParity(
  rawLiveTrades: DailyTradeStore["closedPositions"] = [],
  shadowReplayTrades?: DailyTradeStore["closedPositions"]
): ShadowParityReport {
  const liveTrades = (rawLiveTrades ?? []).filter((t) => t && t.originBackfill !== true);
  if (!Array.isArray(shadowReplayTrades) || shadowReplayTrades.length === 0) {
    return {
      liveTradeCount: liveTrades.length,
      replayTradeCount: 0,
      matchedCount: 0,
      directionMatchPct: liveTrades.length === 0 ? 100 : 0,
      meanEntrySpotDrift: 0,
      meanOutcomeRDrift: 0,
      maxPnlPctDrift: 0,
      parityStatus: "NO_DATA",
    };
  }

  if (liveTrades.length === 0) {
    return {
      liveTradeCount: 0,
      replayTradeCount: shadowReplayTrades.length,
      matchedCount: 0,
      directionMatchPct: 0,
      meanEntrySpotDrift: 0,
      meanOutcomeRDrift: 0,
      maxPnlPctDrift: 0,
      parityStatus: "DRIFT_WARN",
    };
  }

  const sortedLive = [...liveTrades].sort((a, b) => (a.openedTs || 0) - (b.openedTs || 0));
  const sortedReplay = [...shadowReplayTrades].sort((a, b) => (a.openedTs || 0) - (b.openedTs || 0));
  const pairCount = Math.min(sortedLive.length, sortedReplay.length);

  let dirMatches = 0;
  let spotDriftSum = 0;
  let outcomeRDriftSum = 0;
  let maxPnlPctDrift = 0;

  for (let i = 0; i < pairCount; i++) {
    const live = sortedLive[i];
    const replay = sortedReplay[i];
    if (live.contractType === replay.contractType) {
      dirMatches++;
    }
    const spotDrift = Math.abs((live.btoSpotPrice || 0) - (replay.btoSpotPrice || 0));
    spotDriftSum += spotDrift;

    const livePnl = typeof live.pnlOptionPct === "number" ? live.pnlOptionPct : 0;
    const replayPnl = typeof replay.pnlOptionPct === "number" ? replay.pnlOptionPct : 0;
    const pnlDrift = Math.abs(livePnl - replayPnl);
    maxPnlPctDrift = Math.max(maxPnlPctDrift, pnlDrift);
    outcomeRDriftSum += Math.abs(
      livePnl / DEFAULT_HARD_OPTION_STOP_LOSS_PCT -
        replayPnl / DEFAULT_HARD_OPTION_STOP_LOSS_PCT
    );
  }

  const directionMatchPct = Number(((dirMatches / pairCount) * 100).toFixed(1));
  const meanEntrySpotDrift = Number((spotDriftSum / pairCount).toFixed(3));
  const meanOutcomeRDrift = Number((outcomeRDriftSum / pairCount).toFixed(3));
  const countMismatch = sortedLive.length !== sortedReplay.length;
  const parityStatus: ShadowParityReport["parityStatus"] =
    countMismatch || directionMatchPct < 100 || meanOutcomeRDrift > 0.35 || maxPnlPctDrift > 25
      ? "DRIFT_WARN"
      : "PASS";

  return {
    liveTradeCount: sortedLive.length,
    replayTradeCount: sortedReplay.length,
    matchedCount: pairCount,
    directionMatchPct,
    meanEntrySpotDrift,
    meanOutcomeRDrift,
    maxPnlPctDrift: Number(maxPnlPctDrift.toFixed(1)),
    parityStatus,
  };
}

// ============================================================================
// 5A & 6A: DEALER-FLOW TAPE GRADUATION, LIVE CIRCUIT BREAKER & PROMOTION GATE
// ============================================================================

const DEALER_FLOW_TAPE_FEATURES = [
  "netGex",
  "zeroGammaDistPct",
  "wallSkew",
  "netVex",
  "netCharm",
  "cushionIndex",
  "hedgingFlowPerPtM",
] as const;

type DealerFlowFeatureName = (typeof DEALER_FLOW_TAPE_FEATURES)[number];

function computeAverageRanks(values: number[]): number[] {
  const n = values.length;
  const indexed = values.map((v, idx) => ({ v, idx })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && indexed[j + 1].v === indexed[i].v) {
      j++;
    }
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) {
      ranks[indexed[k].idx] = avgRank;
    }
    i = j + 1;
  }
  return ranks;
}

/**
 * Computes Spearman Rank IC and Newey-West Bartlett-kernel HAC t-statistic
 * on rank-standardized cross-products (accounting for overlapping horizon autocorrelation).
 */
function computeSpearmanAndNeweyWestHac(
  xs: number[],
  ys: number[],
  horizonMins: 15 | 30 | 60
): { spearmanIc: number; hacTStat: number } {
  const n = Math.min(xs.length, ys.length);
  if (n < 5) {
    return { spearmanIc: 0, hacTStat: 0 };
  }
  const rx = computeAverageRanks(xs.slice(0, n));
  const ry = computeAverageRanks(ys.slice(0, n));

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
  const sdX = Math.sqrt(varX / n);
  const sdY = Math.sqrt(varY / n);
  if (sdX <= 1e-12 || sdY <= 1e-12) {
    return { spearmanIc: 0, hacTStat: 0 };
  }

  const z = new Array<number>(n);
  let meanZ = 0;
  for (let i = 0; i < n; i++) {
    const zi = ((rx[i] - meanX) / sdX) * ((ry[i] - meanY) / sdY);
    z[i] = zi;
    meanZ += zi;
  }
  meanZ /= n;
  const spearmanIc = Math.max(-1, Math.min(1, meanZ));

  // Demeaned series e_t for Newey-West long-run variance
  const e = new Array<number>(n);
  let gamma0 = 0;
  for (let i = 0; i < n; i++) {
    const ei = z[i] - meanZ;
    e[i] = ei;
    gamma0 += ei * ei;
  }
  gamma0 /= n;

  const overlapLag = Math.max(1, Math.floor(horizonMins / 5));
  const autoLag = Math.floor(4 * Math.pow(n / 100, 2 / 9));
  const maxLag = Math.min(n - 1, Math.max(overlapLag, autoLag));

  let lrv = gamma0;
  for (let lag = 1; lag <= maxLag; lag++) {
    let cov = 0;
    for (let t = lag; t < n; t++) {
      cov += e[t] * e[t - lag];
    }
    cov /= n;
    const bartlettWeight = 1 - lag / (maxLag + 1);
    lrv += 2 * bartlettWeight * cov;
  }

  if (!Number.isFinite(lrv) || lrv <= 1e-12) {
    return {
      spearmanIc: Number(spearmanIc.toFixed(4)),
      hacTStat: 0,
    };
  }
  const se = Math.sqrt(lrv / n);
  const hacTStat = Number.isFinite(se) && se > 1e-12 ? spearmanIc / se : 0;

  return {
    spearmanIc: Number(spearmanIc.toFixed(4)),
    hacTStat: Number(Math.max(-50, Math.min(50, hacTStat)).toFixed(3)),
  };
}

interface ParsedTapePoint {
  ts: number;
  spotPrice: number;
  features: Record<DealerFlowFeatureName, number | null>;
}

function extractTapeFeaturePoint(raw: Record<string, unknown>): ParsedTapePoint | null {
  if (raw.isStale === true) return null;
  const ts = typeof raw.ts === "number" && Number.isFinite(raw.ts) ? raw.ts : 0;
  const spotPrice =
    typeof raw.spotPrice === "number" && Number.isFinite(raw.spotPrice) ? raw.spotPrice : 0;
  if (!(ts > 0 && spotPrice > 0)) return null;

  const etMins = resolveEtMinutesFromMs(ts * 1000);
  if (etMins < 570 || etMins >= 960) return null;

  const callWall =
    typeof raw.callWall === "number" && Number.isFinite(raw.callWall) ? raw.callWall : 0;
  const putWall =
    typeof raw.putWall === "number" && Number.isFinite(raw.putWall) ? raw.putWall : 0;
  const zeroGamma =
    typeof raw.zeroGamma === "number" && Number.isFinite(raw.zeroGamma) ? raw.zeroGamma : 0;

  const zeroGammaDistPct = zeroGamma > 0 ? (spotPrice - zeroGamma) / spotPrice : null;
  const wallSkew =
    callWall > spotPrice && putWall > 0 && putWall < spotPrice
      ? (callWall - spotPrice - (spotPrice - putWall)) / Math.max(0.01, callWall - putWall)
      : null;

  const numOrNull = (val: unknown): number | null =>
    typeof val === "number" && Number.isFinite(val) ? val : null;

  return {
    ts,
    spotPrice,
    features: {
      netGex: numOrNull(raw.netGex),
      zeroGammaDistPct,
      wallSkew,
      netVex: numOrNull(raw.netVex),
      netCharm: numOrNull(raw.netCharm),
      cushionIndex: numOrNull(raw.cushionIndex),
      hedgingFlowPerPtM: numOrNull(raw.hedgingFlowPerPtM),
    },
  };
}

/**
 * Daily 16:05 ET Shadow-Advisory Dealer-Flow Tape Graduation Evaluator (strictly read-only).
 * Reads real `.cache/dealer-flow-tape/*.jsonl` snapshots without modifying any file, computes
 * causal Spearman IC and Newey-West HAC t-stats on forward 15m/30m/60m RTH returns across a
 * chronological 60% IS / 40% OOS session split, and keeps GEX features strictly `REGIME-ONLY`
 * until manual operator approval once `sessionsRecorded >= 40 && maxOosHacT >= 2.0`.
 */
export function evaluateDealerFlowTapeGraduation(
  params?: EvaluateDealerFlowTapeGraduationParams
): DealerFlowTapeGraduationReport {
  const tapeDir = params?.tapeDir ?? path.join(getPersistenceCacheDir(), "dealer-flow-tape");
  const targetSessions = params?.targetSessions ?? DEALER_FLOW_TAPE_GRADUATION_TARGET_SESSIONS;
  const minOosHacT = params?.minOosHacT ?? DEALER_FLOW_TAPE_MIN_OOS_HAC_T;
  const tickerFilter = new Set(
    (params?.tickers ?? ["SPY", "QQQ", "IWM"]).map((t) => t.trim().toUpperCase())
  );
  const asOfSessionDate = params?.asOfSessionDate;

  const filesBySession = new Map<string, string[]>();
  if (fs.existsSync(tapeDir)) {
    try {
      const entries = fs.readdirSync(tapeDir);
      for (const name of entries) {
        const match = name.match(/^(\d{4}-\d{2}-\d{2})-([A-Z0-9._-]+)\.jsonl$/i);
        if (!match) continue;
        const dateIso = match[1];
        const sym = match[2].toUpperCase();
        if (tickerFilter.size > 0 && !tickerFilter.has(sym)) continue;
        if (asOfSessionDate && dateIso > asOfSessionDate) continue;
        const fullPath = path.join(tapeDir, name);
        const list = filesBySession.get(dateIso) ?? [];
        list.push(fullPath);
        filesBySession.set(dateIso, list);
      }
    } catch {
      // Read-only fallback
    }
  }

  const parsedBySession = new Map<string, ParsedTapePoint[][]>();
  for (const [dateIso, filePaths] of filesBySession.entries()) {
    const seriesList: ParsedTapePoint[][] = [];
    for (const filePath of filePaths) {
      try {
        const content = fs.readFileSync(filePath, "utf-8");
        const lines = content.split(/\r?\n/);
        const bucketMap = new Map<number, ParsedTapePoint>();
        for (const line of lines) {
          if (!line || line[0] !== "{") continue;
          try {
            const raw = JSON.parse(line) as Record<string, unknown>;
            const pt = extractTapeFeaturePoint(raw);
            if (!pt) continue;
            const bucket5m = Math.floor(pt.ts / 300);
            bucketMap.set(bucket5m, pt);
          } catch {
            // Skip malformed trailing line
          }
        }
        if (bucketMap.size > 0) {
          const sorted = Array.from(bucketMap.values()).sort((a, b) => a.ts - b.ts);
          seriesList.push(sorted);
        }
      } catch {
        // Non-fatal read error
      }
    }
    if (seriesList.length > 0) {
      parsedBySession.set(dateIso, seriesList);
    }
  }

  const sessionDates = Array.from(parsedBySession.keys()).sort((a, b) => a.localeCompare(b));
  const sessionsRecorded = sessionDates.length;
  const isSplitSessions =
    sessionsRecorded >= 2 ? Math.max(1, Math.floor(sessionsRecorded * 0.6)) : sessionsRecorded;
  const oosSplitSessions = Math.max(0, sessionsRecorded - isSplitSessions);
  const isDateSet = new Set(sessionDates.slice(0, isSplitSessions));
  const oosDateSet = new Set(sessionDates.slice(isSplitSessions));

  const horizons: Array<15 | 30 | 60> = [15, 30, 60];
  type PairBuckets = { isX: number[]; isY: number[]; oosX: number[]; oosY: number[] };
  const featureData: Record<DealerFlowFeatureName, Record<15 | 30 | 60, PairBuckets>> =
    {} as Record<DealerFlowFeatureName, Record<15 | 30 | 60, PairBuckets>>;
  for (const feat of DEALER_FLOW_TAPE_FEATURES) {
    featureData[feat] = {
      15: { isX: [], isY: [], oosX: [], oosY: [] },
      30: { isX: [], isY: [], oosX: [], oosY: [] },
      60: { isX: [], isY: [], oosX: [], oosY: [] },
    };
  }

  for (const dateIso of sessionDates) {
    const isInSample = isDateSet.has(dateIso);
    const isOutSample = oosDateSet.has(dateIso);
    const seriesList = parsedBySession.get(dateIso) ?? [];
    for (const series of seriesList) {
      for (let i = 0; i < series.length; i++) {
        const cur = series[i];
        for (const h of horizons) {
          const minTargetTs = cur.ts + h * 60;
          const maxTargetTs = cur.ts + (h + 10) * 60;
          let fwdPt: ParsedTapePoint | null = null;
          for (let j = i + 1; j < series.length; j++) {
            if (series[j].ts >= minTargetTs) {
              if (series[j].ts <= maxTargetTs) {
                fwdPt = series[j];
              }
              break;
            }
          }
          if (!fwdPt) continue;
          const fwdRet = (fwdPt.spotPrice - cur.spotPrice) / cur.spotPrice;
          for (const feat of DEALER_FLOW_TAPE_FEATURES) {
            const val = cur.features[feat];
            if (val === null) continue;
            const bucket = featureData[feat][h];
            if (isInSample) {
              bucket.isX.push(val);
              bucket.isY.push(fwdRet);
            } else if (isOutSample) {
              bucket.oosX.push(val);
              bucket.oosY.push(fwdRet);
            }
          }
        }
      }
    }
  }

  const features: DealerFlowFeatureGraduationSummary[] = DEALER_FLOW_TAPE_FEATURES.map((feat) => {
    const makeHorizon = (h: 15 | 30 | 60): DealerFlowFeatureHorizonStats => {
      const b = featureData[feat][h];
      const isStats = computeSpearmanAndNeweyWestHac(b.isX, b.isY, h);
      const oosStats = computeSpearmanAndNeweyWestHac(b.oosX, b.oosY, h);
      const sampleCount = b.isX.length + b.oosX.length;
      const passesOosThreshold =
        b.oosX.length >= 10 && Math.abs(oosStats.hacTStat) >= minOosHacT;
      return {
        horizonMins: h,
        sampleCount,
        isSpearmanIc: isStats.spearmanIc,
        isHacTStat: isStats.hacTStat,
        oosSpearmanIc: oosStats.spearmanIc,
        oosHacTStat: oosStats.hacTStat,
        passesOosThreshold,
      };
    };

    const h15 = makeHorizon(15);
    const h30 = makeHorizon(30);
    const h60 = makeHorizon(60);
    const bestOosHacT = Number(
      Math.max(Math.abs(h15.oosHacTStat), Math.abs(h30.oosHacTStat), Math.abs(h60.oosHacTStat)).toFixed(3)
    );
    const passesOosGate =
      h15.passesOosThreshold || h30.passesOosThreshold || h60.passesOosThreshold;

    return {
      feature: feat,
      horizons: { "15m": h15, "30m": h30, "60m": h60 },
      bestOosHacT,
      passesOosGate,
    };
  });

  const maxOosHacT = Number(
    Math.max(0, ...features.map((f) => f.bestOosHacT)).toFixed(3)
  );
  const readyForManualApproval =
    sessionsRecorded >= targetSessions &&
    maxOosHacT >= minOosHacT &&
    features.some((f) => f.passesOosGate);

  const summary =
    `Tape ${sessionsRecorded}/${targetSessions} sessions (IS=${isSplitSessions}/OOS=${oosSplitSessions}) · ` +
    `Mode REGIME-ONLY · max|OOS HAC t|=${maxOosHacT.toFixed(2)} · ` +
    `${readyForManualApproval ? "READY_FOR_MANUAL_APPROVAL" : "SHADOW_COLLECTING"}`;

  return {
    evaluatedAt: new Date().toISOString(),
    sessionsRecorded,
    targetSessions,
    sessionDates,
    featureMode: "REGIME-ONLY",
    isSplitSessions,
    oosSplitSessions,
    features,
    maxOosHacT,
    readyForManualApproval,
    summary,
  };
}

function collectRealClosedTrades(params: {
  sessions?: DailyTradeStore[];
  closedTrades?: OptionTradePosition[];
  allowedTickers?: string[];
  asOfSessionDate?: string;
}): Array<{ trade: OptionTradePosition; sessionDate: string }> {
  const tickerSet =
    params.allowedTickers && params.allowedTickers.length > 0
      ? new Set(params.allowedTickers.map((t) => t.trim().toUpperCase()))
      : null;
  const byId = new Map<string, { trade: OptionTradePosition; sessionDate: string }>();

  const addTrade = (trade: OptionTradePosition, fallbackDate: string) => {
    if (!trade || trade.originBackfill === true) return;
    const sym = (trade.ticker || "").trim().toUpperCase();
    if (tickerSet && sym && !tickerSet.has(sym)) return;
    const sessionDate =
      fallbackDate ||
      (typeof trade.openedTs === "number" && trade.openedTs > 0
        ? getTodayEt(new Date(trade.openedTs * 1000))
        : "");
    if (params.asOfSessionDate && sessionDate && sessionDate > params.asOfSessionDate) return;
    const dedupKey = trade.id || `${sym}:${trade.openedTs}:${trade.closedTs ?? 0}`;
    if (!byId.has(dedupKey)) {
      byId.set(dedupKey, { trade, sessionDate });
    }
  };

  for (const s of params.sessions ?? []) {
    if (!s || !s.date) continue;
    if (params.asOfSessionDate && s.date > params.asOfSessionDate) continue;
    for (const pos of s.closedPositions || []) {
      addTrade(pos, s.date);
    }
  }
  for (const pos of params.closedTrades ?? []) {
    const inferredDate =
      typeof pos.openedTs === "number" && pos.openedTs > 0
        ? getTodayEt(new Date(pos.openedTs * 1000))
        : params.asOfSessionDate ?? "";
    addTrade(pos, inferredDate);
  }

  return Array.from(byId.values()).sort((a, b) => {
    const ta = a.trade.closedTs ?? a.trade.openedTs ?? 0;
    const tb = b.trade.closedTs ?? b.trade.openedTs ?? 0;
    return ta - tb;
  });
}

function resolveSessionSlippages(params: {
  sessionSlippages?: SessionSlippageObservation[];
  realTrades: Array<{ trade: OptionTradePosition; sessionDate: string }>;
  asOfSessionDate?: string;
}): SessionSlippageObservation[] {
  if (Array.isArray(params.sessionSlippages) && params.sessionSlippages.length > 0) {
    return params.sessionSlippages
      .filter(
        (s) =>
          s &&
          typeof s.sessionDate === "string" &&
          Number.isFinite(s.meanSlippagePct) &&
          (!params.asOfSessionDate || s.sessionDate <= params.asOfSessionDate)
      )
      .sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
  }

  const byDate = new Map<string, number[]>();
  for (const { trade, sessionDate } of params.realTrades) {
    if (!sessionDate) continue;
    const modeled =
      typeof trade.modeledEntryAsk === "number" &&
      Number.isFinite(trade.modeledEntryAsk) &&
      trade.modeledEntryAsk > 0
        ? trade.modeledEntryAsk
        : null;
    const actual =
      typeof trade.btoOptionAsk === "number" && trade.btoOptionAsk > 0
        ? trade.btoOptionAsk
        : typeof trade.optionAsk === "number" && trade.optionAsk > 0
          ? trade.optionAsk
          : trade.btoOptionMid;
    if (modeled === null || !(typeof actual === "number" && actual > 0)) continue;
    const slipPct = (Math.abs(actual - modeled) / modeled) * 100;
    const arr = byDate.get(sessionDate) ?? [];
    arr.push(slipPct);
    byDate.set(sessionDate, arr);
  }

  return Array.from(byDate.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([sessionDate, vals]) => ({
      sessionDate,
      meanSlippagePct: Number(
        (vals.reduce((acc, v) => acc + v, 0) / Math.max(1, vals.length)).toFixed(2)
      ),
      sampleCount: vals.length,
    }));
}

function resolveTradeRMultiple(trade: OptionTradePosition): number {
  const hasExplicitExitPrice =
    (typeof trade.closedOptionBid === "number" && Number.isFinite(trade.closedOptionBid)) ||
    (typeof trade.closedOptionMid === "number" && Number.isFinite(trade.closedOptionMid));
  if (hasExplicitExitPrice) {
    return computeTradeRealizedPnl(trade).rMultiple;
  }
  if (typeof trade.pnlOptionPct === "number" && Number.isFinite(trade.pnlOptionPct)) {
    return Number((trade.pnlOptionPct / DEFAULT_HARD_OPTION_STOP_LOSS_PCT).toFixed(4));
  }
  return computeTradeRealizedPnl(trade).rMultiple;
}

/**
 * Live Safety Circuit Breaker (5A/6A):
 * Auto-demotes `LIVE -> PAPER_SHADOW` if either:
 * - Rolling 10-trade realized E[R] < -0.15 (strictly excluding `originBackfill === true`), OR
 * - 5-session rolling fill-vs-modeled slippage drift > 10%.
 */
export function evaluateLiveCircuitBreaker(
  params: EvaluateLiveCircuitBreakerParams
): LiveCircuitBreakerDecision {
  const executionMode: ExecutionMode = params.executionMode ?? "PAPER_SHADOW";
  const maxRollingTrades = params.maxRollingTrades ?? CIRCUIT_BREAKER_ROLLING_TRADES;
  const minRollingExpectancyR =
    params.minRollingExpectancyR ?? CIRCUIT_BREAKER_MIN_EXPECTANCY_R;
  const maxSlippageSessions = params.maxSlippageSessions ?? CIRCUIT_BREAKER_SLIPPAGE_SESSIONS;
  const maxRollingSlippagePct =
    params.maxRollingSlippagePct ?? CIRCUIT_BREAKER_MAX_SLIPPAGE_PCT;

  const realTrades = collectRealClosedTrades({
    sessions: params.sessions,
    closedTrades: params.closedTrades,
    asOfSessionDate: params.asOfSessionDate,
  });

  const rollingWindow = realTrades.slice(-maxRollingTrades);
  const rollingTradeCount = rollingWindow.length;
  const rollingExpectancyR =
    rollingTradeCount > 0
      ? Number(
          (
            rollingWindow.reduce(
              (acc, item) => acc + resolveTradeRMultiple(item.trade),
              0
            ) / rollingTradeCount
          ).toFixed(4)
        )
      : null;
  const breachedExpectancy =
    rollingTradeCount >= maxRollingTrades &&
    rollingExpectancyR !== null &&
    rollingExpectancyR < minRollingExpectancyR;

  const slippageObs = resolveSessionSlippages({
    sessionSlippages: params.sessionSlippages,
    realTrades,
    asOfSessionDate: params.asOfSessionDate,
  });
  const rollingSlipWindow = slippageObs.slice(-maxSlippageSessions);
  const rollingSlippageSessions = rollingSlipWindow.length;
  const rollingSlippagePct =
    rollingSlippageSessions > 0
      ? Number(
          (
            rollingSlipWindow.reduce((acc, s) => acc + s.meanSlippagePct, 0) /
            rollingSlippageSessions
          ).toFixed(2)
        )
      : null;
  const breachedSlippage =
    rollingSlippageSessions >= 1 &&
    rollingSlippagePct !== null &&
    rollingSlippagePct > maxRollingSlippagePct;

  const reasons: string[] = [];
  if (breachedExpectancy && rollingExpectancyR !== null) {
    reasons.push(
      `rolling ${rollingTradeCount}-trade E[R]=${rollingExpectancyR.toFixed(2)}R < ${minRollingExpectancyR.toFixed(2)}R`
    );
  }
  if (breachedSlippage && rollingSlippagePct !== null) {
    reasons.push(
      `${rollingSlippageSessions}-session slippage=${rollingSlippagePct.toFixed(1)}% > ${maxRollingSlippagePct}%`
    );
  }

  const tripped = breachedExpectancy || breachedSlippage;
  const shouldDemoteToPaperShadow = executionMode === "LIVE" && tripped;
  const nextExecutionMode: ExecutionMode = shouldDemoteToPaperShadow
    ? "PAPER_SHADOW"
    : executionMode;

  return {
    tripped,
    shouldDemoteToPaperShadow,
    nextExecutionMode,
    reason: reasons.length > 0 ? `CIRCUIT_BREAKER_TRIPPED: ${reasons.join(" & ")}` : null,
    rollingTradeCount,
    rollingExpectancyR,
    rollingSlippageSessions,
    rollingSlippagePct,
    breachedExpectancy,
    breachedSlippage,
  };
}

function hasMissedNyseTradingDayBetween(prevIso: string, nextIso: string): boolean {
  const prevMs = Date.parse(`${prevIso}T12:00:00Z`);
  const nextMs = Date.parse(`${nextIso}T12:00:00Z`);
  if (!Number.isFinite(prevMs) || !Number.isFinite(nextMs) || nextMs <= prevMs) return false;
  for (let ms = prevMs + 86_400_000; ms < nextMs; ms += 86_400_000) {
    const dt = new Date(ms);
    const dow = dt.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const iso = dt.toISOString().slice(0, 10);
    if (isNyseHoliday(iso)) continue;
    return true;
  }
  return false;
}

function countConsecutiveRthSessions(
  sessions: DailyTradeStore[] | undefined,
  asOfSessionDate?: string
): number {
  const uniqueDates = Array.from(
    new Set(
      (sessions ?? [])
        .map((s) => s?.date)
        .filter((d): d is string => {
          if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
          if (asOfSessionDate && d > asOfSessionDate) return false;
          const dow = new Date(`${d}T12:00:00Z`).getUTCDay();
          if (dow === 0 || dow === 6) return false;
          if (isNyseHoliday(d)) return false;
          return true;
        })
    )
  ).sort((a, b) => a.localeCompare(b));

  if (uniqueDates.length === 0) return 0;
  let streak = 1;
  for (let i = 1; i < uniqueDates.length; i++) {
    if (hasMissedNyseTradingDayBetween(uniqueDates[i - 1], uniqueDates[i])) {
      streak = 1;
    } else {
      streak += 1;
    }
  }
  return streak;
}

/**
 * Promotion Readiness Gate (6A):
 * Requires `10` consecutive RTH sessions OR `>= 15` real non-backfill shadow trades across
 * `SPY`/`QQQ`(+`IWM`) with realized `E[R] > 0`, `WR >= 45%`, and mean slippage `< 10%`.
 */
export function evaluatePromotionReadiness(
  params: EvaluatePromotionReadinessParams
): PromotionReadinessReport {
  const allowedTickers = params.allowedTickers ?? ["SPY", "QQQ", "IWM"];
  const targetConsecutiveSessions =
    params.targetConsecutiveSessions ?? PROMOTION_TARGET_CONSECUTIVE_SESSIONS;
  const targetRealTrades = params.targetRealTrades ?? PROMOTION_TARGET_REAL_TRADES;
  const minWinRatePct = params.minWinRatePct ?? PROMOTION_MIN_WIN_RATE_PCT;
  const maxMeanSlippagePct = params.maxMeanSlippagePct ?? PROMOTION_MAX_MEAN_SLIPPAGE_PCT;

  const consecutiveRthSessions = countConsecutiveRthSessions(
    params.sessions,
    params.asOfSessionDate
  );

  const realTrades = collectRealClosedTrades({
    sessions: params.sessions,
    closedTrades: params.closedTrades,
    allowedTickers,
    asOfSessionDate: params.asOfSessionDate,
  });

  const realShadowTrades = realTrades.length;
  let wins = 0;
  let sumR = 0;
  for (const { trade } of realTrades) {
    const r = resolveTradeRMultiple(trade);
    if (r > 0) wins += 1;
    sumR += r;
  }
  const realizedExpectancyR =
    realShadowTrades > 0 ? Number((sumR / realShadowTrades).toFixed(4)) : 0;
  const realizedWinRatePct =
    realShadowTrades > 0 ? Number(((wins / realShadowTrades) * 100).toFixed(1)) : 0;

  const slipObs = resolveSessionSlippages({
    sessionSlippages: params.sessionSlippages,
    realTrades,
    asOfSessionDate: params.asOfSessionDate,
  });
  const meanSlippagePct =
    slipObs.length > 0
      ? Number(
          (
            slipObs.reduce((acc, s) => acc + s.meanSlippagePct, 0) / slipObs.length
          ).toFixed(2)
        )
      : 0;

  const sampleGateMet =
    consecutiveRthSessions >= targetConsecutiveSessions ||
    realShadowTrades >= targetRealTrades;
  const expectancyGateMet = realShadowTrades > 0 && realizedExpectancyR > 0;
  const winRateGateMet = realShadowTrades > 0 && realizedWinRatePct >= minWinRatePct;
  const slippageGateMet = meanSlippagePct < maxMeanSlippagePct;

  const blockingReasons: string[] = [];
  if (!sampleGateMet) {
    blockingReasons.push(
      `Need ${targetConsecutiveSessions} consecutive RTH sessions (have ${consecutiveRthSessions}) OR >= ${targetRealTrades} real shadow trades (have ${realShadowTrades})`
    );
  }
  if (!expectancyGateMet) {
    blockingReasons.push(
      realShadowTrades === 0
        ? "No real non-backfill shadow trades recorded yet"
        : `Realized E[R]=${realizedExpectancyR.toFixed(2)}R <= 0`
    );
  }
  if (!winRateGateMet) {
    blockingReasons.push(
      `Realized WR=${realizedWinRatePct.toFixed(1)}% < ${minWinRatePct}%`
    );
  }
  if (!slippageGateMet) {
    blockingReasons.push(
      `Mean slippage=${meanSlippagePct.toFixed(1)}% >= ${maxMeanSlippagePct}%`
    );
  }

  const ready = sampleGateMet && expectancyGateMet && winRateGateMet && slippageGateMet;
  const summary =
    `${ready ? "READY_FOR_LIVE_PROMOTION" : "SHADOW_PROBATION"} · ` +
    `Sessions ${consecutiveRthSessions}/${targetConsecutiveSessions} · ` +
    `Trades ${realShadowTrades}/${targetRealTrades} · ` +
    `E[R]=${realizedExpectancyR >= 0 ? "+" : ""}${realizedExpectancyR.toFixed(2)}R · ` +
    `WR=${realizedWinRatePct.toFixed(1)}% · Slip=${meanSlippagePct.toFixed(1)}%`;

  return {
    ready,
    consecutiveRthSessions,
    targetConsecutiveSessions,
    realShadowTrades,
    targetRealTrades,
    realizedExpectancyR,
    realizedWinRatePct,
    meanSlippagePct,
    sampleGateMet,
    expectancyGateMet,
    winRateGateMet,
    slippageGateMet,
    blockingReasons,
    summary,
  };
}

export function cloneDefaultAlphaPriors(): AlphaPriorsState {
  return getNeutralDefaultAlphaPriors();
}
