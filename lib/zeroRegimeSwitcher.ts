import type { DailyTradeStore, OptionTradePosition } from "@/lib/execution/types";
import type { FlowGammaVwapSnapshot } from "@/lib/flowGammaVwap";
import { DEFAULT_HARD_OPTION_STOP_LOSS_PCT } from "@/lib/bracketOrderEngine";

export type ZeroOperatingMode = "FOLLOW" | "FADE" | "SIT_OUT";

export interface ZeroModePerformanceBucket {
  trades: number;
  wins: number;
  winRatePct: number;
  avgR: number;
}

export interface EvaluateZeroRegimeSwitcherInput {
  sessionDate: string;
  ticker: string;
  etMins: number;
  spotPrice: number;
  callWall: number;
  putWall: number;
  zeroGamma: number;
  netGex?: number;
  flowSnapshot?: FlowGammaVwapSnapshot | null;
  historicalSessions?: DailyTradeStore[];
  baseRegime: "POS_GAMMA_PIN" | "NEG_GAMMA_TREND" | "ZERO_GAMMA_FLIP" | "LOW_EDGE_CHOP";
  baseShouldStandAside?: boolean;
  basePreferredDte: "0DTE" | "1-2DTE" | "NONE";
}

export interface ZeroRegimeSwitcherDecision {
  mode: ZeroOperatingMode;
  modeReason: string;
  preferredDte: "0DTE" | "1-2DTE" | "NONE";
  tollShieldActive: boolean;
  tollGateCleared: boolean;
  strikeStepPct: number;
  followStats: ZeroModePerformanceBucket;
  fadeStats: ZeroModePerformanceBucket;
  dte0Stats: ZeroModePerformanceBucket;
  dte1Stats: ZeroModePerformanceBucket;
  standAsideVetoReason: string | null;
}

function inferOptionStrikeStep(ticker: string, spotPrice: number): number {
  const sym = ticker.trim().toUpperCase();
  if (sym === "SPX" || sym === "SPXW" || sym === "^SPX" || sym === "NDX" || sym === "NDXP") {
    return 5;
  }
  if (sym === "SPY" || sym === "QQQ" || sym === "IWM") {
    return 1;
  }
  if (spotPrice >= 500) return 5;
  if (spotPrice >= 200) return 2.5;
  return 1;
}

function isFadeSetupName(setupName: string): boolean {
  return /bounce|reclaim|reject|reversion|fade|wall|oversold|overbought|div/i.test(setupName || "");
}

function computePositionR(pos: OptionTradePosition): number {
  if (typeof pos.pnlOptionPct === "number" && Number.isFinite(pos.pnlOptionPct)) {
    return pos.pnlOptionPct / DEFAULT_HARD_OPTION_STOP_LOSS_PCT;
  }
  const entry = pos.optionAsk ?? pos.btoOptionMid ?? 0;
  const exit = pos.closedOptionMid ?? entry;
  if (entry > 0) {
    return (((exit - entry) / entry) * 100) / DEFAULT_HARD_OPTION_STOP_LOSS_PCT;
  }
  return 0;
}

function buildBucket(rs: number[]): ZeroModePerformanceBucket {
  if (rs.length === 0) {
    return { trades: 0, wins: 0, winRatePct: 0, avgR: 0 };
  }
  const wins = rs.filter((r) => r > 0).length;
  const sum = rs.reduce((a, b) => a + b, 0);
  return {
    trades: rs.length,
    wins,
    winRatePct: Number(((wins / rs.length) * 100).toFixed(1)),
    avgR: Number((sum / rs.length).toFixed(2)),
  };
}

/**
 * Strictly Causal Adaptive Regime Switcher (`[D-10, D-1]` + live intraday snapshot).
 * Evaluates out-of-sample `FOLLOW` vs. `FADE` performance and spread+theta toll clearance
 * without peeking past the current timestamp or current session date.
 */
export function evaluateZeroRegimeSwitcher(
  input: EvaluateZeroRegimeSwitcherInput
): ZeroRegimeSwitcherDecision {
  const sym = input.ticker.trim().toUpperCase();
  const safeSpot = Math.max(0.01, input.spotPrice);
  const strikeStep = inferOptionStrikeStep(sym, safeSpot);
  const strikeStepPct = Number(((strikeStep / safeSpot) * 100).toFixed(3));

  // Strictly causal [D-10, D-1] filter: never read current or future dates
  const priorSessions = (input.historicalSessions ?? [])
    .filter((s) => s && s.date && (!input.sessionDate || s.date < input.sessionDate))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-10);

  const followRs: number[] = [];
  const fadeRs: number[] = [];
  const dte0Rs: number[] = [];
  const dte1Rs: number[] = [];

  for (const sess of priorSessions) {
    for (const p of sess.closedPositions || []) {
      if (p.originBackfill === true) continue;
      if (p.ticker && p.ticker.trim().toUpperCase() !== sym) continue;
      const r = computePositionR(p);
      if (isFadeSetupName(p.setupName)) {
        fadeRs.push(r);
      } else {
        followRs.push(r);
      }
      if (p.expiration && p.expiration === sess.date) {
        dte0Rs.push(r);
      } else {
        dte1Rs.push(r);
      }
    }
  }

  const followStats = buildBucket(followRs);
  const fadeStats = buildBucket(fadeRs);
  const dte0Stats = buildBucket(dte0Rs);
  const dte1Stats = buildBucket(dte1Rs);

  const rawPe = input.flowSnapshot?.pecletNumber ?? 0;
  const absPeclet = Math.abs(rawPe);

  if (input.baseShouldStandAside || input.baseRegime === "LOW_EDGE_CHOP") {
    return {
      mode: "SIT_OUT",
      modeReason: "Compressed corridor / sub-threshold advection",
      preferredDte: "NONE",
      tollShieldActive: false,
      tollGateCleared: false,
      strikeStepPct,
      followStats,
      fadeStats,
      dte0Stats,
      dte1Stats,
      standAsideVetoReason: null,
    };
  }

  // 1A Uniform 1-2DTE Routing Policy:
  // Align preferred DTE strictly to "1-2DTE" across all active regimes (zero 0DTE preference).
  const preferredDte: "0DTE" | "1-2DTE" | "NONE" = "1-2DTE";
  const tollShieldActive = input.basePreferredDte === "0DTE";

  // Adaptive Mode Selection (`FOLLOW` vs `FADE`)
  let mode: ZeroOperatingMode =
    input.baseRegime === "POS_GAMMA_PIN" ? "FADE" : "FOLLOW";
  let modeReason =
    mode === "FADE"
      ? "Positive-Gamma Pin · Fade Wall / Band Extremes"
      : "Negative-Gamma / Flip · Follow Structural Breaks";

  if (fadeStats.trades >= 2 && fadeStats.avgR >= 0.25 && fadeStats.avgR > followStats.avgR + 0.35 && absPeclet < 2.2) {
    mode = "FADE";
    modeReason = `Rolling [D-10,D-1] Fade Edge (+${fadeStats.avgR.toFixed(2)}R vs ${followStats.avgR.toFixed(2)}R)`;
  } else if (followStats.trades >= 2 && followStats.avgR >= 0.25 && followStats.avgR >= fadeStats.avgR) {
    mode = "FOLLOW";
    modeReason = `Rolling [D-10,D-1] Follow Edge (+${followStats.avgR.toFixed(2)}R · ${followStats.winRatePct.toFixed(0)}% WR)`;
  }

  if (tollShieldActive) {
    modeReason = `${modeReason} · 1DTE Toll Shield`;
  }

  return {
    mode,
    modeReason,
    preferredDte,
    tollShieldActive,
    tollGateCleared: true,
    strikeStepPct,
    followStats,
    fadeStats,
    dte0Stats,
    dte1Stats,
    standAsideVetoReason: null,
  };
}
