import type { NormalizedOptionContract } from "@/lib/optionsExposure";
import type { MarketRegimeId } from "@/lib/persistenceStore";
import {
  AFTERNOON_DTE_SHIFT_REM_MINS,
  OTM_0DTE_BAN_REM_MINS,
  STRICT_OTM_0DTE_BAN_REM_MINS,
  getRemainingRthMinutes,
  getSessionBoundsEt,
  getTodayEt,
} from "@/lib/gaiaSessionGuards";
import {
  selectOptimalSmallAccountContract,
  type ContractCandidateInput,
} from "@/lib/alphaScorer";
import { DEFAULT_HARD_OPTION_STOP_LOSS_PCT } from "@/lib/bracketOrderEngine";
import { MAX_OPTION_DELTA, resolveMinOptionDelta } from "@/lib/positionSizer";
import type { ContractType, SelectedOptionContract } from "@/lib/execution/types";
import {
  MIN_REALISTIC_OPTION_IV,
  computeRemainingYearsForExpirationIso,
  computeRemainingYearsToExpiration,
  fetchLiveCboeOptions,
  formatEtIsoDate,
  getContractMidPrice,
  getNowEtTime,
  reanchorDelayedContractsToSpot,
  repriceOptionBS,
  repriceOptionBSExact,
  solveImpliedVol,
} from "@/lib/execution/optionPricing";

export const MIN_TOLL_CLEARANCE_RATIO_15M = 0.30;
export const LOW_DELTA_FRAGILITY_THRESHOLD = 0.22;
export const MAX_LOW_DELTA_TOLL_RATIO_15M = 0.48;

/**
 * 1.25x ATR15m Option Toll-Clearance & Scoped Low-Delta Glass-Jaw Guard:
 * - Rejects contracts where a winning +1.25x ATR5m spot impulse cannot clear spread + 15m theta by >= 30% of Ask.
 * - Rejects far-OTM glass-jaw contracts (`|delta| < 0.22 && tollRatio15 > 0.48`) where routine noise trips the -45% stop.
 */
export function evaluateContractTollClearance(params: {
  absDelta: number;
  atr5m: number;
  bid: number;
  ask: number;
  dailyTheta?: number;
  thetaWindowMins?: number;
}): {
  allowed: boolean;
  tollRatio15: number;
  rejectionReason: "TOLL_CLEARANCE_BELOW_MIN" | "LOW_DELTA_GLASS_JAW" | null;
} {
  const { absDelta, atr5m, bid, ask, dailyTheta, thetaWindowMins = 15 } = params;
  if (!Number.isFinite(atr5m) || atr5m <= 0 || !Number.isFinite(ask) || ask <= 0) {
    return { allowed: true, tollRatio15: 0, rejectionReason: null };
  }
  const spread = Math.max(0.01, ask - bid);
  const thetaPerDay =
    typeof dailyTheta === "number" && Number.isFinite(dailyTheta)
      ? Math.abs(dailyTheta)
      : 0.15;
  const theta15m = thetaPerDay * (thetaWindowMins / 390);
  const tollRatio15 =
    (Math.abs(absDelta) * 1.25 * atr5m - spread - theta15m) / Math.max(0.01, ask);

  if (tollRatio15 < MIN_TOLL_CLEARANCE_RATIO_15M) {
    return {
      allowed: false,
      tollRatio15: Number(tollRatio15.toFixed(4)),
      rejectionReason: "TOLL_CLEARANCE_BELOW_MIN",
    };
  }
  if (
    Math.abs(absDelta) < LOW_DELTA_FRAGILITY_THRESHOLD &&
    tollRatio15 > MAX_LOW_DELTA_TOLL_RATIO_15M
  ) {
    return {
      allowed: false,
      tollRatio15: Number(tollRatio15.toFixed(4)),
      rejectionReason: "LOW_DELTA_GLASS_JAW",
    };
  }
  return {
    allowed: true,
    tollRatio15: Number(tollRatio15.toFixed(4)),
    rejectionReason: null,
  };
}

/**
 * Formats an ISO expiration date (YYYY-MM-DD) into clear human strings and Robinhood tab names
 */
export function formatExpirationHuman(
  expIso: string,
  todayIso: string
): { expHuman: string; robinhoodExp: string; robinhoodTab: string; dte: number } {
  try {
    const [ey, em, ed] = expIso.split("-").map(Number);
    const [ty, tm, td] = todayIso.split("-").map(Number);
    const expDate = new Date(Date.UTC(ey, em - 1, ed, 16, 0, 0));
    const todayDate = new Date(Date.UTC(ty, tm - 1, td, 16, 0, 0));
    const diffDays = Math.round(
      (expDate.getTime() - todayDate.getTime()) / (1000 * 60 * 60 * 24)
    );
    const dte = diffDays;

    const fullMonths = [
      "January", "February", "March", "April", "May", "June",
      "July", "August", "September", "October", "November", "December",
    ];
    const monthNames = [
      "Jan", "Feb", "Mar", "Apr", "May", "Jun",
      "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const expDayName = dayNames[expDate.getUTCDay()];
    const expMonth = monthNames[em - 1];
    const fullMonth = fullMonths[em - 1];

    const robinhoodTab = `${fullMonth} ${ed} (${dte}d)`;
    const robinhoodExp = `${expMonth} ${ed}, ${ey}`;

    let expHuman: string;
    if (dte === 0) {
      expHuman = `Today, ${expMonth} ${ed} (0 DTE · Same-Day)`;
    } else if (dte === 1) {
      expHuman = `Tomorrow, ${expDayName} ${expMonth} ${ed} (1 DTE)`;
    } else {
      expHuman = `${expDayName}, ${expMonth} ${ed} (${dte} DTE)`;
    }

    return { expHuman, robinhoodExp, robinhoodTab, dte };
  } catch {
    return { expHuman: expIso, robinhoodExp: expIso, robinhoodTab: expIso, dte: 1 };
  }
}

/**
 * Strict Sub-$1.00 Contract Selector & 1-Contract Position Sizer
 * - Fetches or uses real live/re-anchored option chains (never manufactures fake dates/prices)
 * - Price Cap: strictly $0.15 <= ask <= $0.99 (1 contract max, <= $100 outlay)
 * - Delta & Payoff Routing: conditions |delta| floor on microstructural regime / |Pe|
 *   and ranks candidates by Second-Order Taylor NetEV(K,T) with 0.22 spread-to-edge veto
 * - SPXW routing: maps to liquid SPY contract matching underlying SPX move
 */
export async function selectSmallAccountContract(params: {
  ticker: string;
  contractType: ContractType;
  spotPrice: number;
  target1Spot: number;
  target2Spot: number;
  stopLossSpot: number;
  contracts?: NormalizedOptionContract[] | null;
  conviction?: number;
  nowEt?: Date;
  zeroDteCallWall?: number;
  zeroDtePutWall?: number;
  preferredDte?: "0DTE" | "1-2DTE" | "NONE";
  regime?: MarketRegimeId;
  absImpulsePeclet?: number;
  remainingExpectedMove?: number;
  atr5m?: number;
  dataSource?: string;
  referenceSpotPrice?: number;
  contractsAlreadyAnchored?: boolean;
  signal?: AbortSignal;
}): Promise<SelectedOptionContract | null> {
  const {
    ticker,
    contractType,
    spotPrice,
    target1Spot,
    target2Spot,
    stopLossSpot,
    nowEt,
    zeroDteCallWall,
    zeroDtePutWall,
    preferredDte,
    regime,
    absImpulsePeclet,
    remainingExpectedMove,
    atr5m,
    dataSource,
    referenceSpotPrice,
    contractsAlreadyAnchored,
    signal,
  } = params;

  if (signal?.aborted) return null;
  let contracts = params.contracts;
  const sym = ticker.trim().toUpperCase();
  const isSpxw = sym === "SPXW" || sym === "SPX";
  const todayEt = nowEt ? formatEtIsoDate(nowEt) : getTodayEt();
  const etTime = getNowEtTime(nowEt);
  const sessionBounds = getSessionBoundsEt(todayEt);
  const typeLetter = contractType === "CALL" ? "C" : "P";
  const isCall = contractType === "CALL";

  let altContractNote: string | undefined = undefined;

  let effectiveSym = sym;
  let effectiveSpot = spotPrice;
  let effectiveTarget1 = target1Spot;
  let effectiveTarget2 = target2Spot;
  let effectiveStopLoss = stopLossSpot;

  if (isSpxw) {
    effectiveSym = "SPY";
    effectiveSpot = Number((spotPrice / 10).toFixed(2));
    effectiveTarget1 = Number((target1Spot / 10).toFixed(2));
    effectiveTarget2 = Number((target2Spot / 10).toFixed(2));
    effectiveStopLoss = Number((stopLossSpot / 10).toFixed(2));
    altContractNote = `SPXW Index > $1.00/contract · Using SPY Equivalent for Sub-$1.00 Small Account`;
  }

  const hasSpxScaleChain =
    isSpxw &&
    Array.isArray(contracts) &&
    contracts.length > 0 &&
    contracts.some((c) => c.strike > effectiveSpot * 3);
  if (!contracts || contracts.length === 0 || hasSpxScaleChain) {
    contracts = await fetchLiveCboeOptions(effectiveSym, signal);
    if (signal?.aborted) return null;
  } else if (
    dataSource !== "TRADIER_LIVE" &&
    dataSource !== "tradier" &&
    dataSource !== "BACKFILL" &&
    !contractsAlreadyAnchored &&
    typeof referenceSpotPrice === "number" &&
    referenceSpotPrice > 0
  ) {
    const normalizedRefSpot = isSpxw && referenceSpotPrice > effectiveSpot * 3
      ? Number((referenceSpotPrice / 10).toFixed(2))
      : referenceSpotPrice;
    if (Math.abs(normalizedRefSpot - effectiveSpot) > 0.01) {
      contracts = reanchorDelayedContractsToSpot({
        contracts,
        referenceSpot: normalizedRefSpot,
        liveSpot: effectiveSpot,
        nowMs: (nowEt ?? new Date()).getTime(),
      });
    }
  }

  if (contracts && contracts.length > 0) {
    const validCandidates: ContractCandidateInput[] = [];
    const minsRemaining = getRemainingRthMinutes(etTime.totalMinutes, sessionBounds);
    const isShortHorizon0Dte =
      sessionBounds.isEarlyClose || minsRemaining <= OTM_0DTE_BAN_REM_MINS;
    const isAfternoon =
      sessionBounds.isEarlyClose || minsRemaining <= AFTERNOON_DTE_SHIFT_REM_MINS;
    const hasFutureExpirations = contracts.some(
      (item) => typeof item.expiration === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item.expiration) && item.expiration > todayEt
    );
    const effectiveAtr5m =
      typeof atr5m === "number" && Number.isFinite(atr5m) && atr5m > 0
        ? (isSpxw ? atr5m / 10 : atr5m)
        : 0;
    const spotStopDist = Math.abs(effectiveSpot - effectiveStopLoss);

    const minOptionDelta = resolveMinOptionDelta({
      regime,
      absImpulsePeclet,
      etMins: etTime.totalMinutes,
    });
    const highIvFallbackCandidates: typeof validCandidates = [];
    let hasPricedOutNearAtm = false;
    let hasRejectedFragileNearAtm0Dte = false;
    const fallbackMinDelta = Math.min(minOptionDelta, 0.18);
    const normRemEm =
      typeof remainingExpectedMove === "number" && remainingExpectedMove > 0
        ? (isSpxw ? remainingExpectedMove / 10 : remainingExpectedMove)
        : 0;
    const target2Dist = Math.abs(effectiveTarget2 - effectiveSpot);
    const maxFallbackOtmDistance = Math.max(
      Math.min(3.50, effectiveSpot * 0.0045),
      Math.min(
        Math.max(4.0, effectiveSpot * 0.011),
        Math.max(effectiveSpot * 0.0095, normRemEm * 0.90, target2Dist * 0.85)
      )
    );

    for (const c of contracts) {
      if (c.optionType !== typeLetter) continue;
      if (typeof c.expiration !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(c.expiration)) continue;
      const mid = getContractMidPrice(c);

      const rawBid = typeof c.bid === "number" && Number.isFinite(c.bid) ? c.bid : undefined;
      const rawAsk = typeof c.ask === "number" && Number.isFinite(c.ask) ? c.ask : undefined;
      const askPrice = rawAsk !== undefined ? rawAsk : mid;
      const maxOtmDistance = Math.min(3.50, effectiveSpot * 0.0045);
      const otmDist = Math.abs(c.strike - effectiveSpot);
      if (askPrice > 0.99) {
        if (otmDist <= maxOtmDistance && c.expiration >= todayEt) {
          hasPricedOutNearAtm = true;
        }
        continue;
      }
      if (askPrice < 0.15) continue;

      const absDelta = typeof c.delta === "number" && Number.isFinite(c.delta) ? Math.abs(c.delta) : 0;
      if (absDelta < fallbackMinDelta || absDelta > MAX_OPTION_DELTA) continue;

      const effectiveBid = rawBid ?? (askPrice > 0 ? 0 : -1);
      if (effectiveBid < 0 || askPrice <= 0 || effectiveBid > askPrice) continue;
      const spreadPct = (askPrice - effectiveBid) / askPrice;
      if (spreadPct > 0.24) continue;

      if (isCall && c.strike < effectiveSpot * 0.998) continue;
      if (!isCall && c.strike > effectiveSpot * 1.002) continue;

      const passesPrimaryTier = absDelta >= minOptionDelta && otmDist <= maxOtmDistance;
      if (!passesPrimaryTier && otmDist > maxFallbackOtmDistance) continue;

      const { expHuman, robinhoodExp, robinhoodTab, dte } = formatExpirationHuman(c.expiration, todayEt);
      // Institutional liquidity firewall: reject ghost contracts with OI < 100 (unless 0DTE volume >= 250)
      const contractOi = Number(c.openInterest ?? 0);
      const contractVol = Number(c.volume ?? 0);
      if (contractOi < 100 && !(dte === 0 && contractVol >= 250)) {
        continue;
      }
      const minAskFloor = dte === 0 ? 0.45 : 0.15;
      if (askPrice < minAskFloor) {
        continue;
      }
      if (
        !Number.isFinite(dte) ||
        dte < 0 ||
        c.expiration < todayEt ||
        ((Boolean(nowEt) || hasFutureExpirations) && etTime.totalMinutes >= sessionBounds.rthCloseMins && dte <= 0)
      ) {
        continue;
      }
      if (dte === 0 && isShortHorizon0Dte) {
        if (sessionBounds.isEarlyClose && hasFutureExpirations) {
          continue;
        }
        const isStrictOtmBan =
          sessionBounds.isEarlyClose || minsRemaining <= STRICT_OTM_0DTE_BAN_REM_MINS;
        const isBannedOtm0Dte = isStrictOtmBan
          ? isCall
            ? c.strike > effectiveSpot
            : c.strike < effectiveSpot
          : isCall
            ? c.strike > Math.ceil(effectiveSpot)
            : c.strike < Math.floor(effectiveSpot);
        if (isBannedOtm0Dte) {
          continue;
        }
      }

      // 0DTE Convexity / Hard-Stop Gap-Through Guard:
      // Reject 0DTE contracts where a routine 0.5 * ATR5m adverse wiggle (strictly inside stopLossSpot)
      // already breaches the -45% option hard stop at Bid after 1 bar (5m).
      if (
        dte === 0 &&
        effectiveAtr5m > 0 &&
        spotStopDist > 0 &&
        0.5 * effectiveAtr5m < spotStopDist * 0.90
      ) {
        const candTYears = computeRemainingYearsToExpiration(
          (nowEt ?? new Date()).getTime(),
          0
        );
        const candAskIv = solveImpliedVol(askPrice, effectiveSpot, c.strike, candTYears, isCall);
        const adverseSpot = isCall
          ? effectiveSpot - 0.5 * effectiveAtr5m
          : effectiveSpot + 0.5 * effectiveAtr5m;
        const tAdverse = Math.max(1 / 525600, candTYears - 5 / (252 * 390));
        const bsAdverseMid = repriceOptionBSExact(adverseSpot, c.strike, tAdverse, candAskIv, isCall);
        const halfSpread = Math.max(0.01, (askPrice - effectiveBid) / 2);
        const modeledAdverseBid = Math.max(0.01, bsAdverseMid - halfSpread);
        const rawHardStop = Math.max(
          0.05,
          askPrice * (1 - DEFAULT_HARD_OPTION_STOP_LOSS_PCT / 100)
        );
        const hardStopBid = Number(
          (Math.round((rawHardStop + Number.EPSILON) * 100) / 100).toFixed(2)
        );
        if (modeledAdverseBid <= hardStopBid) {
          hasRejectedFragileNearAtm0Dte = true;
          continue;
        }
      }

      const normZeroDteCw = typeof zeroDteCallWall === "number" && zeroDteCallWall > 0
        ? (isSpxw ? zeroDteCallWall / 10 : zeroDteCallWall) : 0;
      const normZeroDtePw = typeof zeroDtePutWall === "number" && zeroDtePutWall > 0
        ? (isSpxw ? zeroDtePutWall / 10 : zeroDtePutWall) : 0;
      const overheadCeiling = normZeroDteCw > effectiveSpot ? normZeroDteCw : 0;
      if (contractType === "CALL" && overheadCeiling > 0 && c.strike > overheadCeiling) {
        continue;
      }
      const floorSupport = normZeroDtePw > 0 && normZeroDtePw < effectiveSpot ? normZeroDtePw : 0;
      const putFloorBuffer = dte === 0 && !passesPrimaryTier ? 0 : Math.max(0.5, effectiveSpot * 0.0027);
      if (contractType === "PUT" && floorSupport > 0 && c.strike < floorSupport - putFloorBuffer) {
        if (dte === 0) hasRejectedFragileNearAtm0Dte = true;
        continue;
      }
      // Never buy a far-OTM 0DTE fallback contract whose strike is strictly beyond Target 2 ($0 intrinsic even at T2)
      if (dte === 0 && !passesPrimaryTier && effectiveTarget2 > 0) {
        if (isCall && effectiveTarget2 > effectiveSpot && c.strike > Math.ceil(effectiveTarget2)) {
          hasRejectedFragileNearAtm0Dte = true;
          continue;
        }
        if (!isCall && effectiveTarget2 < effectiveSpot && c.strike < Math.floor(effectiveTarget2)) {
          hasRejectedFragileNearAtm0Dte = true;
          continue;
        }
      }

      (passesPrimaryTier ? validCandidates : highIvFallbackCandidates).push({
        contract: c,
        mid,
        bid: effectiveBid,
        ask: askPrice,
        dte,
        expHuman,
        robinhoodExp,
        robinhoodTab,
        absDelta,
        theta: typeof c.theta === "number" ? c.theta : undefined,
      });
    }

    const usingHighIvFallback =
      validCandidates.length === 0 &&
      highIvFallbackCandidates.length > 0 &&
      (hasPricedOutNearAtm || hasRejectedFragileNearAtm0Dte) &&
      regime !== "POS_GAMMA_PIN";
    const effectivePreferredDte =
      isShortHorizon0Dte && hasFutureExpirations && preferredDte === "0DTE"
        ? "1-2DTE"
        : preferredDte;
    const selection = selectOptimalSmallAccountContract({
      candidates: validCandidates.length > 0
        ? validCandidates
        : usingHighIvFallback
          ? highIvFallbackCandidates
          : [],
      spotPrice: effectiveSpot,
      target1Spot: effectiveTarget1,
      target2Spot: effectiveTarget2,
      isCall,
      isSpxw,
      zeroDteCallWall,
      zeroDtePutWall,
      isAfternoon,
      preferredDte: effectivePreferredDte,
      regime,
      absImpulsePeclet,
      remainingExpectedMove:
        typeof remainingExpectedMove === "number" && remainingExpectedMove > 0
          ? (isSpxw ? remainingExpectedMove / 10 : remainingExpectedMove)
          : undefined,
      etMins: etTime.totalMinutes,
      nowMs: (nowEt ?? new Date()).getTime(),
      minDeltaOverride: usingHighIvFallback ? fallbackMinDelta : undefined,
      maxOtmDistOverride: usingHighIvFallback ? maxFallbackOtmDistance : undefined,
      preferMultiDteInHighIv: usingHighIvFallback,
    });
    const chosen = selection?.chosen;

    if (chosen) {
      const c = chosen.contract;
      const mid = chosen.mid;
      const bid = chosen.bid;
      const ask = chosen.ask;
      const dte = chosen.dte;
      const delta = chosen.absDelta || 0.30;
      const expHuman = chosen.expHuman;
      const robinhoodExp = chosen.robinhoodExp;
      const robinhoodTab = chosen.robinhoodTab;

      const entryAsk = ask > 0 ? ask : mid;
      if (entryAsk > 1.00 || entryAsk < 0.15) {
        return null;
      }

      if (effectiveAtr5m > 0) {
        const chosenToll = evaluateContractTollClearance({
          absDelta: delta,
          atr5m: effectiveAtr5m,
          bid,
          ask: entryAsk,
          dailyTheta: chosen.dailyTheta,
          thetaWindowMins: 15,
        });
        if (!chosenToll.allowed) {
          return null;
        }
      }

      const contractsQty: 1 = 1;
      const singleContractCents = Math.round(entryAsk * 10000);
      if (singleContractCents > 10000) {
        return null;
      }
      const totalOutlay = singleContractCents / 100;

      const nowEpochMs = (nowEt ?? new Date()).getTime();
      const tYears = /^\d{4}-\d{2}-\d{2}$/.test(c.expiration)
        ? computeRemainingYearsForExpirationIso(nowEpochMs, c.expiration)
        : computeRemainingYearsToExpiration(nowEpochMs, Math.max(0, dte));
      const rawChainIv =
        typeof c.iv === "number" && Number.isFinite(c.iv) && c.iv > 0
          ? c.iv > 4
            ? c.iv / 100
            : c.iv
          : 0;
      const midForIv = mid > 0 ? mid : entryAsk;
      const impliedMidIv = solveImpliedVol(midForIv, effectiveSpot, c.strike, tYears, isCall);
      const impliedAskIv = solveImpliedVol(entryAsk, effectiveSpot, c.strike, tYears, isCall);
      const hasLiveChainIv =
        c.quoteSource !== "DELAYED_CBOE" &&
        rawChainIv >= MIN_REALISTIC_OPTION_IV &&
        rawChainIv <= 2.50;
      const solvedIv = Number(
        Math.max(MIN_REALISTIC_OPTION_IV, hasLiveChainIv ? rawChainIv : impliedMidIv).toFixed(4)
      );
      const bsEntryCheck = hasLiveChainIv
        ? repriceOptionBS(effectiveSpot, c.strike, tYears, solvedIv, isCall)
        : entryAsk;
      const rawRepriceIv =
        hasLiveChainIv && Math.abs(bsEntryCheck - entryAsk) > Math.max(0.02, entryAsk * 0.10)
          ? impliedAskIv
          : hasLiveChainIv
            ? solvedIv
            : impliedAskIv;
      const repriceIv = Math.max(MIN_REALISTIC_OPTION_IV, rawRepriceIv);

      const bsEntryAnchor = repriceOptionBSExact(effectiveSpot, c.strike, tYears, repriceIv, isCall);
      const ivFloorOffset = Math.abs(bsEntryAnchor - entryAsk) > 0.02 ? entryAsk - bsEntryAnchor : 0;
      const bsTp1Raw = repriceOptionBSExact(effectiveTarget1, c.strike, tYears * 0.96, repriceIv, isCall);
      const bsTp2Raw = repriceOptionBSExact(effectiveTarget2, c.strike, tYears * 0.92, repriceIv, isCall);
      const bsStopRaw = repriceOptionBSExact(effectiveStopLoss, c.strike, tYears * 0.96, repriceIv, isCall);
      const bsTp1Mid = Number(Math.max(0.01, bsTp1Raw + ivFloorOffset).toFixed(2));
      const bsTp2Mid = Number(Math.max(0.01, bsTp2Raw + ivFloorOffset).toFixed(2));
      const bsStopMid = Number(Math.max(0.01, bsStopRaw + ivFloorOffset).toFixed(2));

      const estTp1Mid = Number(Math.max(entryAsk + 0.05, bsTp1Mid).toFixed(2));
      const estTp2Mid = Number(Math.max(estTp1Mid + 0.05, bsTp2Mid).toFixed(2));
      const hardStopMult = 1 - DEFAULT_HARD_OPTION_STOP_LOSS_PCT / 100;
      const estStopMid = Number(Math.max(entryAsk * hardStopMult, Math.min(entryAsk - 0.01, bsStopMid)).toFixed(2));

      const tp1Pct = Number((((estTp1Mid - entryAsk) / entryAsk) * 100).toFixed(0));
      const tp2Pct = Number((((estTp2Mid - entryAsk) / entryAsk) * 100).toFixed(0));

      const expClean = c.expiration.replace(/-/g, "").slice(2);
      const strikeLabel = Number.isInteger(c.strike) ? c.strike.toString() : c.strike.toFixed(1);
      const displaySym = isSpxw && c.strike > 1000 ? "SPXW" : effectiveSym;
      const contractLabel = `${displaySym} ${expClean} ${strikeLabel}${typeLetter} (${expHuman} · $${entryAsk.toFixed(2)})`;

      return {
        symbol: c.symbol || `${effectiveSym}${expClean}${typeLetter}${strikeLabel}`,
        strike: c.strike,
        expiration: c.expiration,
        expHuman,
        robinhoodExp,
        robinhoodTab,
        dte,
        contractType,
        contractLabel,
        optionBid: bid,
        optionAsk: ask,
        optionMid: mid,
        delta,
        contractsQty,
        totalOutlay,
        estTp1Mid,
        estTp2Mid,
        estStopMid,
        tp1Pct,
        tp2Pct,
        altContractNote,
        entryIv: solvedIv,
        entryTYears: tYears,
      };
    }
  }

  return null;
}

export const selectOptimalContract = selectSmallAccountContract;
