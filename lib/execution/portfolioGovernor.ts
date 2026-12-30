/**
 * Shared Portfolio-Wide Risk Governor (`SPY` / `QQQ` / `IWM`).
 * Single deterministic source of truth for:
 * - Single-slot portfolio mutex (max 1 open position across all tickers)
 * - Daily loss kill-switch (`>= 2` realized losses OR `<= -$75` realized PnL across portfolio)
 * - Profit-gated same-direction continuation (max 2 CALLs OR 2 PUTs portfolio-wide,
 *   zero opposite-direction flips, unlocked ONLY after Leg 1 closed profitably `>= +10%` or `>= +0.25R`)
 * - Cooldowns & RTH entry window enforcement
 */

import { DEFAULT_HARD_OPTION_STOP_LOSS_PCT } from "@/lib/bracketOrderEngine";
import { getSessionBoundsEt } from "@/lib/gaiaSessionGuards";
import type {
  ContractType,
  DailyTradeStore,
  OptionTradePosition,
} from "@/lib/execution/types";

export const PORTFOLIO_MAX_DAILY_LOSSES = 2;
export const PORTFOLIO_MAX_DAILY_LOSS_DOLLARS = -75;
export const PORTFOLIO_MAX_SAME_DIRECTION_LEGS = 2;
export const CONTINUATION_MIN_PROFIT_PCT = 10;
export const CONTINUATION_MIN_PROFIT_R = 0.25;
export const CONTINUATION_COOLDOWN_SEC = 900; // 15 minutes
export const SHAKEOUT_COOLDOWN_SEC = 900; // 15 minutes
/** Morning-session BTO entry cutoff: < 12:00 ET (09:35-11:59 ET; matches 250-day chronological benchmark winner) */
export const MORNING_ENTRY_CUTOFF_EXCLUSIVE_MINS = 720;

export type PortfolioBlockReason =
  | "ACTIVE_SLOT_OCCUPIED"
  | "DAILY_LOSS_KILL_SWITCH"
  | "MAX_DAILY_TRADES"
  | "DIRECTION_LOCKED"
  | "LEG1_NOT_PROFITABLE_FOR_CONTINUATION"
  | "COOLDOWN_ACTIVE"
  | "OUTSIDE_ENTRY_WINDOW";

export interface PortfolioGovernorInput {
  store: DailyTradeStore;
  nowTs: number;
  etTotalMinutes: number;
  sessionDate: string;
  candidateDirection?: ContractType;
  includeBackfill?: boolean;
}

export interface PortfolioGovernorDecision {
  canOpenNewPosition: boolean;
  blockReason: PortfolioBlockReason | null;
  hasActiveSlot: boolean;
  activeTickers: string[];
  closedRealCount: number;
  losingClosedCount: number;
  realizedPnlDollars: number;
  callClosedCount: number;
  putClosedCount: number;
  isKillSwitchHit: boolean;
  lockedDirection: ContractType | null;
  allowedDirections: ContractType[];
  isContinuationWindow: boolean;
  isShakeoutRecoveryWindow: boolean;
  lastClosed?: OptionTradePosition;
  cooldownRemainingSec: number;
}

export function getRealClosedPositions(
  store: DailyTradeStore,
  includeBackfill = false
): OptionTradePosition[] {
  const list = Array.isArray(store.closedPositions) ? store.closedPositions : [];
  if (includeBackfill) return list;
  return list.filter((p) => p && p.originBackfill !== true);
}

export function computeRealizedPnlDollars(closed: OptionTradePosition[]): number {
  let total = 0;
  for (const p of closed) {
    const outlay =
      typeof p.totalOutlay === "number" && Number.isFinite(p.totalOutlay) && p.totalOutlay > 0
        ? p.totalOutlay
        : (p.btoOptionAsk ?? p.optionAsk ?? p.btoOptionMid ?? 0.7) * 100 * (p.contractsQty || 1);
    const pct = typeof p.pnlOptionPct === "number" && Number.isFinite(p.pnlOptionPct)
      ? p.pnlOptionPct
      : 0;
    total += (outlay * pct) / 100;
  }
  return Number(total.toFixed(2));
}

function isPositionProfitableForContinuation(pos: OptionTradePosition): boolean {
  const pct = typeof pos.pnlOptionPct === "number" && Number.isFinite(pos.pnlOptionPct)
    ? pos.pnlOptionPct
    : 0;
  const rMultiple = pct / DEFAULT_HARD_OPTION_STOP_LOSS_PCT;
  return pct >= CONTINUATION_MIN_PROFIT_PCT || rMultiple >= CONTINUATION_MIN_PROFIT_R;
}

export function evaluatePortfolioGovernor(
  input: PortfolioGovernorInput
): PortfolioGovernorDecision {
  const {
    store,
    nowTs,
    etTotalMinutes,
    sessionDate,
    candidateDirection,
    includeBackfill = false,
  } = input;

  const sessionBounds = getSessionBoundsEt(sessionDate);
  const activeMap = store.activePositions || {};
  const activeTickers = Object.keys(activeMap).filter((k) => {
    const pos = activeMap[k];
    if (!pos || pos.status === "CLOSED") return false;
    if (!includeBackfill && pos.originBackfill === true) return false;
    return true;
  });
  const hasActiveSlot = activeTickers.length > 0;

  const closedReal = getRealClosedPositions(store, includeBackfill);
  const closedRealCount = closedReal.length;
  const callClosedCount = closedReal.filter((p) => p.contractType === "CALL").length;
  const putClosedCount = closedReal.filter((p) => p.contractType === "PUT").length;
  const losingClosedCount = closedReal.filter(
    (p) => typeof p.pnlOptionPct === "number" && Number.isFinite(p.pnlOptionPct) && p.pnlOptionPct < 0
  ).length;
  const realizedPnlDollars = computeRealizedPnlDollars(closedReal);
  const isKillSwitchHit =
    losingClosedCount >= PORTFOLIO_MAX_DAILY_LOSSES ||
    realizedPnlDollars <= PORTFOLIO_MAX_DAILY_LOSS_DOLLARS;

  const lastClosed = closedReal.reduce<OptionTradePosition | undefined>(
    (latest, cur) => (!latest || (cur.closedTs ?? 0) >= (latest.closedTs ?? 0) ? cur : latest),
    undefined
  );

  // Direction lock: once a real leg closes, only same-direction continuation is ever allowed
  // (max 2 CALLs OR 2 PUTs portfolio-wide, zero opposite-direction flips).
  const lockedDirection: ContractType | null = lastClosed ? lastClosed.contractType : null;
  const hasReachedMaxLegs =
    closedRealCount >= PORTFOLIO_MAX_SAME_DIRECTION_LEGS ||
    callClosedCount >= PORTFOLIO_MAX_SAME_DIRECTION_LEGS ||
    putClosedCount >= PORTFOLIO_MAX_SAME_DIRECTION_LEGS;

  const leg1Profitable = Boolean(
    closedRealCount === 1 && lastClosed && isPositionProfitableForContinuation(lastClosed)
  );
  const isShakeoutRecoveryWindow = Boolean(
    !isKillSwitchHit &&
      closedRealCount === 1 &&
      lastClosed &&
      leg1Profitable &&
      typeof lastClosed.pnlOptionPct === "number" &&
      lastClosed.pnlOptionPct < 25 &&
      /RATCHET|BREAKEVEN/i.test(lastClosed.exitReason || "")
  );
  const isContinuationWindow = Boolean(
    !isKillSwitchHit &&
      !hasReachedMaxLegs &&
      closedRealCount === 1 &&
      lastClosed &&
      leg1Profitable
  );

  const minCooldownSec = isShakeoutRecoveryWindow
    ? SHAKEOUT_COOLDOWN_SEC
    : CONTINUATION_COOLDOWN_SEC;
  const elapsedSinceLastClose =
    typeof lastClosed?.closedTs === "number" ? Math.max(0, nowTs - lastClosed.closedTs) : Infinity;
  const cooldownRemainingSec =
    closedRealCount >= 1 && Number.isFinite(elapsedSinceLastClose)
      ? Math.max(0, minCooldownSec - elapsedSinceLastClose)
      : 0;

  let allowedDirections: ContractType[];
  if (isKillSwitchHit || hasReachedMaxLegs) {
    allowedDirections = [];
  } else if (closedRealCount === 0) {
    allowedDirections = ["CALL", "PUT"];
  } else if (leg1Profitable && lockedDirection) {
    allowedDirections = [lockedDirection];
  } else {
    allowedDirections = [];
  }

  const isWithinRthEntryWindow =
    etTotalMinutes >= sessionBounds.entryStartMins &&
    etTotalMinutes < MORNING_ENTRY_CUTOFF_EXCLUSIVE_MINS &&
    etTotalMinutes < sessionBounds.entryCutoffMins;

  let blockReason: PortfolioBlockReason | null = null;
  if (hasActiveSlot) {
    blockReason = "ACTIVE_SLOT_OCCUPIED";
  } else if (isKillSwitchHit) {
    blockReason = "DAILY_LOSS_KILL_SWITCH";
  } else if (!isWithinRthEntryWindow) {
    blockReason = "OUTSIDE_ENTRY_WINDOW";
  } else if (hasReachedMaxLegs) {
    blockReason = "MAX_DAILY_TRADES";
  } else if (closedRealCount >= 1 && !leg1Profitable) {
    blockReason = "LEG1_NOT_PROFITABLE_FOR_CONTINUATION";
  } else if (closedRealCount >= 1 && cooldownRemainingSec > 0) {
    blockReason = "COOLDOWN_ACTIVE";
  } else if (
    candidateDirection &&
    allowedDirections.length > 0 &&
    !allowedDirections.includes(candidateDirection)
  ) {
    blockReason = "DIRECTION_LOCKED";
  }

  return {
    canOpenNewPosition: blockReason === null,
    blockReason,
    hasActiveSlot,
    activeTickers,
    closedRealCount,
    losingClosedCount,
    realizedPnlDollars,
    callClosedCount,
    putClosedCount,
    isKillSwitchHit,
    lockedDirection,
    allowedDirections,
    isContinuationWindow: isContinuationWindow && cooldownRemainingSec === 0,
    isShakeoutRecoveryWindow: isShakeoutRecoveryWindow && cooldownRemainingSec === 0,
    lastClosed,
    cooldownRemainingSec,
  };
}
