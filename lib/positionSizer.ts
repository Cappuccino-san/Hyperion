/**
 * Position Sizer & Strict Small-Account Capital Invariant Engine
 *
 * Mathematical Invariants Enforced:
 * 1. Total Capital Outlay Invariant:
 *    Total risk exposure per trade MUST be strictly UNDER $100.00 (maximum 1 or 2 contracts).
 * 2. Contract Sizing Invariant (1-Contract Sniper Mode):
 *    - Ask * 100 <= $100.00 -> Size strictly 1 contract (Total outlay: $1.00 - $100.00)
 *    - Ask * 100 > $100.00  -> REJECT execution immediately (Total outlay: $0.00, Never exceeds budget)
 * 3. Contract Quantity Invariant:
 *    Quantity MUST strictly be 1. Sizing 2+ contracts is mathematically impossible.
 */

import type { NormalizedOptionContract } from "@/lib/optionsExposure";

export interface PositionSizingResult {
  allowed: boolean;
  contractAsk: number;
  contractCost: number; // Ask * 100
  contractsQty: 1 | 2;
  totalOutlay: number; // in dollars (e.g. 78.00)
  rejectionReason?: string;
  sizingTier: "TWO_CONTRACTS" | "ONE_CONTRACT" | "BUDGET_REJECTED";
}

export const MAX_SMALL_ACCOUNT_BUDGET = 100.0; // Hard dollar ceiling: strictly <= $100.00
const MAX_OUTLAY_CENTS = 10000; // $100.00 in cents
export const MIN_OPTION_DELTA = 0.24;
export const POS_GAMMA_MIN_OPTION_DELTA = 0.35;
export const NEG_GAMMA_MIN_OPTION_DELTA = 0.24;
export const MAX_OPTION_DELTA = 0.50;
export const MAX_VERTICAL_LONG_DELTA = 0.65;
export const MAX_SPREAD_TO_EDGE_RATIO = 0.22; // Hard veto: round-trip spread / max(0.05, expectedDollarMove) > 0.22
export const DEFAULT_HOLD_HORIZON_MINUTES = 30; // 6 bars (5m) expected hold horizon
export const TRADING_MINUTES_PER_DAY = 390;
export const DEFAULT_VERTICAL_SPREAD_WIDTH = 2.0;

export type DeltaRegimeContext =
  | string
  | {
      regime?: string | null;
      absImpulsePeclet?: number;
      etMins?: number;
    }
  | number;

export interface TaylorPayoffEvaluation {
  allowed: boolean;
  expectedDollarMove: number;
  thetaDragDollars: number;
  roundTripSpreadDollars: number;
  netDollarEdge: number;
  netEvPerDollarAsk: number;
  spreadToEdgeRatio: number;
  rejectionReason:
    | "DELTA_OUT_OF_BAND"
    | "INVALID_QUOTE"
    | "SPREAD_TO_EDGE_VETO"
    | "NEGATIVE_NET_EV"
    | null;
}

/**
 * Regime & advection-conditioned minimum |delta| floor (eliminates the 10:30 AM etMins < 630 clock step):
 * - NEG_GAMMA_TREND / ZERO_GAMMA_FLIP or |impulsePeclet| >= 1.8 -> 0.24
 * - POS_GAMMA_PIN (without strong advection) -> 0.35
 * - Default fallback -> 0.24
 */
export function resolveMinOptionDelta(regimeOrOpts?: DeltaRegimeContext): number {
  if (typeof regimeOrOpts === "string") {
    return regimeOrOpts === "POS_GAMMA_PIN"
      ? POS_GAMMA_MIN_OPTION_DELTA
      : NEG_GAMMA_MIN_OPTION_DELTA;
  }
  if (regimeOrOpts && typeof regimeOrOpts === "object") {
    const absImpPe =
      typeof regimeOrOpts.absImpulsePeclet === "number" &&
      Number.isFinite(regimeOrOpts.absImpulsePeclet)
        ? Math.abs(regimeOrOpts.absImpulsePeclet)
        : 0;
    if (
      regimeOrOpts.regime === "NEG_GAMMA_TREND" ||
      regimeOrOpts.regime === "ZERO_GAMMA_FLIP" ||
      absImpPe >= 1.8
    ) {
      return NEG_GAMMA_MIN_OPTION_DELTA;
    }
    if (regimeOrOpts.regime === "POS_GAMMA_PIN") {
      return POS_GAMMA_MIN_OPTION_DELTA;
    }
    return MIN_OPTION_DELTA;
  }
  return MIN_OPTION_DELTA;
}

export function isDeltaInTargetBand(
  delta: number,
  regimeOrOpts?: DeltaRegimeContext
): boolean {
  if (!Number.isFinite(delta)) return false;
  const absDelta = Math.abs(delta);
  const minDelta = resolveMinOptionDelta(regimeOrOpts);
  return absDelta >= minDelta && absDelta <= MAX_OPTION_DELTA;
}

function resolveAbsThetaPerMinute(thetaPerMinute?: number, dailyTheta?: number): number {
  if (typeof thetaPerMinute === "number" && Number.isFinite(thetaPerMinute)) {
    return Math.abs(thetaPerMinute);
  }
  if (typeof dailyTheta === "number" && Number.isFinite(dailyTheta)) {
    return Math.abs(dailyTheta) / TRADING_MINUTES_PER_DAY;
  }
  return 0;
}

/**
 * Second-Order Taylor Net Payoff Router (Single-Leg & Vertical Debit Spreads):
 *   Single-leg:
 *     NetEV(K,T) = (|Delta| * dS_exp + 0.5 * Gamma * dS_exp^2 - |Theta_min| * holdMins - 1.0 * Spread) / Ask
 *   Vertical debit spread (charges full round-trip spread across BOTH legs):
 *     NetEV = (netExpectedMove - netThetaDrag - (longSpread + shortSpread)) / (longAsk - shortBid)
 * Paired with hard spread-to-edge veto:
 *   roundTripSpread / max(0.05, expectedDollarMove) > 0.22 -> VETO
 */
export function computeTaylorNetPayoff(params: {
  absDelta: number;
  gamma: number;
  dailyTheta?: number; // dollars per 390-min RTH trading day
  thetaPerMinute?: number; // unified intraday theta in dollars per RTH minute
  bid: number;
  ask: number;
  expectedUnderlyingMove: number; // dS_exp in dollars (> 0)
  holdMinutes?: number;
  minDelta?: number;
  maxDelta?: number;
  shortLeg?: {
    absDelta: number;
    gamma: number;
    dailyTheta?: number;
    thetaPerMinute?: number;
    bid: number;
    ask: number;
  };
  spreadWidth?: number;
}): TaylorPayoffEvaluation {
  const {
    absDelta,
    gamma,
    dailyTheta,
    thetaPerMinute,
    bid,
    ask,
    expectedUnderlyingMove,
    holdMinutes = DEFAULT_HOLD_HORIZON_MINUTES,
    minDelta = MIN_OPTION_DELTA,
    maxDelta,
    shortLeg,
    spreadWidth,
  } = params;

  if (!Number.isFinite(ask) || ask <= 0 || !Number.isFinite(bid) || bid < 0 || bid > ask) {
    return {
      allowed: false,
      expectedDollarMove: 0,
      thetaDragDollars: 0,
      roundTripSpreadDollars: 0,
      netDollarEdge: 0,
      netEvPerDollarAsk: -1,
      spreadToEdgeRatio: Infinity,
      rejectionReason: "INVALID_QUOTE",
    };
  }

  const effectiveMaxDelta = maxDelta ?? (shortLeg ? MAX_VERTICAL_LONG_DELTA : MAX_OPTION_DELTA);
  const absD = Math.abs(absDelta);
  if (!Number.isFinite(absD) || absD < minDelta || absD > effectiveMaxDelta) {
    return {
      allowed: false,
      expectedDollarMove: 0,
      thetaDragDollars: 0,
      roundTripSpreadDollars: 0,
      netDollarEdge: 0,
      netEvPerDollarAsk: -1,
      spreadToEdgeRatio: Infinity,
      rejectionReason: "DELTA_OUT_OF_BAND",
    };
  }

  const dS = Math.max(
    0.01,
    Number.isFinite(expectedUnderlyingMove) ? Math.abs(expectedUnderlyingMove) : 0.01
  );
  const safeGamma = Number.isFinite(gamma) && gamma > 0 ? gamma : 0;
  const longSpread = Math.max(0, ask - bid);
  const longThetaPerMin = resolveAbsThetaPerMinute(thetaPerMinute, dailyTheta);
  const effectiveHoldMins = Math.max(5, Number.isFinite(holdMinutes) ? holdMinutes : DEFAULT_HOLD_HORIZON_MINUTES);

  let expectedDollarMove: number;
  let thetaDragDollars: number;
  let roundTripSpreadDollars: number;
  let costBasis: number;

  if (shortLeg) {
    if (
      !Number.isFinite(shortLeg.ask) ||
      shortLeg.ask <= 0 ||
      !Number.isFinite(shortLeg.bid) ||
      shortLeg.bid < 0 ||
      shortLeg.bid > shortLeg.ask
    ) {
      return {
        allowed: false,
        expectedDollarMove: 0,
        thetaDragDollars: 0,
        roundTripSpreadDollars: 0,
        netDollarEdge: 0,
        netEvPerDollarAsk: -1,
        spreadToEdgeRatio: Infinity,
        rejectionReason: "INVALID_QUOTE",
      };
    }
    const netDebitAsk = ask - shortLeg.bid;
    if (!Number.isFinite(netDebitAsk) || netDebitAsk <= 0) {
      return {
        allowed: false,
        expectedDollarMove: 0,
        thetaDragDollars: 0,
        roundTripSpreadDollars: 0,
        netDollarEdge: 0,
        netEvPerDollarAsk: -1,
        spreadToEdgeRatio: Infinity,
        rejectionReason: "INVALID_QUOTE",
      };
    }
    const shortAbsD = Number.isFinite(shortLeg.absDelta) ? Math.abs(shortLeg.absDelta) : 0;
    const shortGamma = Number.isFinite(shortLeg.gamma) && shortLeg.gamma > 0 ? shortLeg.gamma : 0;
    const netDelta = Math.max(0, absD - shortAbsD);
    const netGamma = safeGamma - shortGamma;
    const rawMove = Math.max(0, netDelta * dS + 0.5 * netGamma * dS * dS);
    expectedDollarMove =
      typeof spreadWidth === "number" && Number.isFinite(spreadWidth) && spreadWidth > netDebitAsk
        ? Math.min(spreadWidth - netDebitAsk, rawMove)
        : rawMove;

    const shortSpread = Math.max(0, shortLeg.ask - shortLeg.bid);
    roundTripSpreadDollars = longSpread + shortSpread;

    const shortThetaPerMin = resolveAbsThetaPerMinute(shortLeg.thetaPerMinute, shortLeg.dailyTheta);
    const netThetaPerMin = Math.max(0, longThetaPerMin - shortThetaPerMin);
    thetaDragDollars = netThetaPerMin * effectiveHoldMins;
    costBasis = netDebitAsk;
  } else {
    expectedDollarMove = absD * dS + 0.5 * safeGamma * dS * dS;
    roundTripSpreadDollars = longSpread;
    thetaDragDollars = longThetaPerMin * effectiveHoldMins;
    costBasis = ask;
  }

  const netDollarEdge = expectedDollarMove - thetaDragDollars - roundTripSpreadDollars;
  const netEvPerDollarAsk = netDollarEdge / costBasis;
  const spreadToEdgeRatio = roundTripSpreadDollars / Math.max(0.05, expectedDollarMove);

  if (spreadToEdgeRatio > MAX_SPREAD_TO_EDGE_RATIO) {
    return {
      allowed: false,
      expectedDollarMove,
      thetaDragDollars,
      roundTripSpreadDollars,
      netDollarEdge,
      netEvPerDollarAsk,
      spreadToEdgeRatio,
      rejectionReason: "SPREAD_TO_EDGE_VETO",
    };
  }
  if (netEvPerDollarAsk <= 0) {
    return {
      allowed: false,
      expectedDollarMove,
      thetaDragDollars,
      roundTripSpreadDollars,
      netDollarEdge,
      netEvPerDollarAsk,
      spreadToEdgeRatio,
      rejectionReason: "NEGATIVE_NET_EV",
    };
  }

  return {
    allowed: true,
    expectedDollarMove,
    thetaDragDollars,
    roundTripSpreadDollars,
    netDollarEdge,
    netEvPerDollarAsk,
    spreadToEdgeRatio,
    rejectionReason: null,
  };
}

/**
 * @deprecated Near-ATM vertical debit spreads are disabled in live & shadow routing
 * until full dual-leg exit repricing is audited and verified.
 * Returns `false` by default (only enabled if explicitly forced via `ALLOW_VERTICAL_SPREADS=true`).
 */
export function isVerticalSpreadsAllowed(
  env: Record<string, string | undefined> = process.env
): boolean {
  const flag = env.ALLOW_VERTICAL_SPREADS?.trim().toLowerCase();
  return flag === "true" || flag === "1" || flag === "yes";
}

export interface VerticalSpreadContract {
  structure: "VERTICAL_DEBIT_SPREAD";
  optionType: "C" | "P";
  expiration: string;
  width: number;
  longLeg: NormalizedOptionContract;
  shortLeg: NormalizedOptionContract;
  netDebitAsk: number; // longAsk - shortBid (entry cost per share)
  netCreditBid: number; // longBid - shortAsk (liquidation value per share)
  roundTripSpread: number; // (longAsk - longBid) + (shortAsk - shortBid)
  maxRiskDollars: number; // netDebitAsk * 100 (strictly <= $100.00)
  maxProfitDollars: number; // (width - netDebitAsk) * 100
  netDelta: number;
  netGamma: number;
  netThetaPerMinute: number;
  netDailyTheta: number;
  taylorEval: TaylorPayoffEvaluation;
}

/**
 * Builds and prices the highest-NetEV near-ATM $2 vertical debit spread (<= $100 max risk).
 * Charges full round-trip bid-ask spread across BOTH legs in NetEV and entry/exit pricing.
 */
export function buildNearAtmVerticalDebitSpread(params: {
  contracts: ReadonlyArray<NormalizedOptionContract>;
  spot: number;
  optionType: "C" | "P";
  expectedUnderlyingMove: number;
  targetWidth?: number;
  maxRiskDollars?: number;
  holdMinutes?: number;
  expiration?: string;
  env?: Record<string, string | undefined>;
}): VerticalSpreadContract | null {
  const {
    contracts,
    spot,
    optionType,
    expectedUnderlyingMove,
    targetWidth = DEFAULT_VERTICAL_SPREAD_WIDTH,
    maxRiskDollars = MAX_SMALL_ACCOUNT_BUDGET,
    holdMinutes = DEFAULT_HOLD_HORIZON_MINUTES,
    expiration,
    env,
  } = params;

  if (!isVerticalSpreadsAllowed(env)) return null;
  if (!Array.isArray(contracts) || contracts.length < 2 || !Number.isFinite(spot) || spot <= 0) {
    return null;
  }
  const safeWidth = Math.max(0.5, Number.isFinite(targetWidth) ? targetWidth : DEFAULT_VERTICAL_SPREAD_WIDTH);
  const safeMaxRisk = Math.min(MAX_SMALL_ACCOUNT_BUDGET, Math.max(1, maxRiskDollars));
  const isCall = optionType === "C";

  // Group quoted contracts of matching optionType by expiration
  const byExp = new Map<string, NormalizedOptionContract[]>();
  for (const c of contracts) {
    if (!c || c.optionType !== optionType) continue;
    if (expiration && c.expiration !== expiration) continue;
    if (
      !Number.isFinite(c.strike) ||
      c.strike <= 0 ||
      typeof c.bid !== "number" ||
      typeof c.ask !== "number" ||
      !Number.isFinite(c.bid) ||
      !Number.isFinite(c.ask) ||
      c.bid <= 0 ||
      c.ask < c.bid
    ) {
      continue;
    }
    const list = byExp.get(c.expiration) ?? [];
    list.push(c);
    byExp.set(c.expiration, list);
  }

  let bestSpread: VerticalSpreadContract | null = null;
  const maxNearAtmDist = Math.max(2.5, spot * 0.015);

  for (const [exp, list] of byExp.entries()) {
    const byStrike = new Map<number, NormalizedOptionContract>();
    for (const c of list) {
      byStrike.set(Number(c.strike.toFixed(2)), c);
    }

    for (const longLeg of list) {
      if (Math.abs(longLeg.strike - spot) > maxNearAtmDist) continue;
      const longAbsDelta = Math.abs(longLeg.delta ?? 0);
      if (longAbsDelta < MIN_OPTION_DELTA || longAbsDelta > MAX_VERTICAL_LONG_DELTA) continue;

      const targetShortStrike = Number((isCall ? longLeg.strike + safeWidth : longLeg.strike - safeWidth).toFixed(2));
      const shortLeg = byStrike.get(targetShortStrike);
      if (!shortLeg) continue;

      const longAsk = longLeg.ask!;
      const longBid = longLeg.bid!;
      const shortAsk = shortLeg.ask!;
      const shortBid = shortLeg.bid!;

      const width = Number(Math.abs(shortLeg.strike - longLeg.strike).toFixed(2));
      if (width <= 0) continue;

      const netDebitAsk = Number((longAsk - shortBid).toFixed(2));
      if (netDebitAsk <= 0 || netDebitAsk >= width) continue;

      const riskDollars = Number((netDebitAsk * 100).toFixed(2));
      if (riskDollars > safeMaxRisk + 0.001) continue;

      const netCreditBid = Number(Math.max(0.01, longBid - shortAsk).toFixed(2));
      const roundTripSpread = Number(((longAsk - longBid) + (shortAsk - shortBid)).toFixed(2));

      const taylorEval = computeTaylorNetPayoff({
        absDelta: longAbsDelta,
        gamma: Math.max(0, longLeg.gamma ?? 0),
        dailyTheta: longLeg.theta ?? 0,
        bid: longBid,
        ask: longAsk,
        expectedUnderlyingMove,
        holdMinutes,
        minDelta: MIN_OPTION_DELTA,
        maxDelta: MAX_VERTICAL_LONG_DELTA,
        shortLeg: {
          absDelta: Math.abs(shortLeg.delta ?? 0),
          gamma: Math.max(0, shortLeg.gamma ?? 0),
          dailyTheta: shortLeg.theta ?? 0,
          bid: shortBid,
          ask: shortAsk,
        },
        spreadWidth: width,
      });

      if (!taylorEval.allowed) continue;

      const netDelta = Number(Math.max(0, longAbsDelta - Math.abs(shortLeg.delta ?? 0)).toFixed(4));
      const netGamma = Number(((longLeg.gamma ?? 0) - (shortLeg.gamma ?? 0)).toFixed(5));
      const netDailyTheta = Number(
        (-Math.max(0, Math.abs(longLeg.theta ?? 0) - Math.abs(shortLeg.theta ?? 0))).toFixed(4)
      );
      const netThetaPerMinute = Number((netDailyTheta / TRADING_MINUTES_PER_DAY).toFixed(6));

      const candidate: VerticalSpreadContract = {
        structure: "VERTICAL_DEBIT_SPREAD",
        optionType,
        expiration: exp,
        width,
        longLeg,
        shortLeg,
        netDebitAsk,
        netCreditBid,
        roundTripSpread,
        maxRiskDollars: riskDollars,
        maxProfitDollars: Number(((width - netDebitAsk) * 100).toFixed(2)),
        netDelta,
        netGamma,
        netThetaPerMinute,
        netDailyTheta,
        taylorEval,
      };

      if (!bestSpread || candidate.taylorEval.netEvPerDollarAsk > bestSpread.taylorEval.netEvPerDollarAsk) {
        bestSpread = candidate;
      }
    }
  }

  return bestSpread;
}

export interface SizingResult {
  allowed: boolean;
  contractsQty: number;
  totalOutlay: number;
  rejectionReason?: "BUDGET_REJECTED" | "SPREAD_TOO_WIDE" | "AFTER_HOURS_REJECTED" | "INVALID_QUOTE";
}

/**
 * Calculates position size based on contract ask price.
 * Enforces the strict small account rule: total capital outlay MUST always be <= $100.00.
 * Utilizes integer-cent arithmetic to eliminate IEEE-754 floating-point drift.
 */
export function calculateSmallAccountSize(contractAsk: number): PositionSizingResult {
  if (!Number.isFinite(contractAsk) || contractAsk <= 0) {
    return {
      allowed: false,
      contractAsk: 0,
      contractCost: 0,
      contractsQty: 1,
      totalOutlay: 0,
      rejectionReason: "INVALID_PRICE: Contract ask must be a positive finite number",
      sizingTier: "BUDGET_REJECTED",
    };
  }

  // Contract cost in integer cents = Ask price * 100 shares * 100 cents
  const singleContractCents = Math.round(contractAsk * 10000);
  const contractCost = singleContractCents / 100;

  // 1. If single contract cost exceeds $100.00 (10,000 cents), reject execution immediately
  if (singleContractCents > MAX_OUTLAY_CENTS) {
    return {
      allowed: false,
      contractAsk,
      contractCost,
      contractsQty: 1,
      totalOutlay: 0,
      rejectionReason: `BUDGET_EXCEEDED: Contract cost $${contractCost.toFixed(
        2
      )} exceeds maximum allowed outlay of $${MAX_SMALL_ACCOUNT_BUDGET.toFixed(2)}`,
      sizingTier: "BUDGET_REJECTED",
    };
  }

  // 2. Strict 1-Contract Sniper Automaton: size strictly 1 contract when Ask * 100 <= $100.00
  const contractsQty: 1 | 2 = 1;
  const totalOutlay = singleContractCents / 100;
  return {
    allowed: true,
    contractAsk,
    contractCost,
    contractsQty,
    totalOutlay,
    sizingTier: "ONE_CONTRACT",
  };
}

/**
 * Carbon Audit hardened position sizer with NBBO spread validation and integer-cent precision.
 */
export function calculatePositionSize(askPrice: number, bidPrice?: number): SizingResult {
  if (!Number.isFinite(askPrice) || askPrice <= 0) {
    return {
      allowed: false,
      contractsQty: 0,
      totalOutlay: 0,
      rejectionReason: "INVALID_QUOTE",
    };
  }

  if (bidPrice !== undefined && (!Number.isFinite(bidPrice) || bidPrice < 0 || bidPrice > askPrice)) {
    return {
      allowed: false,
      contractsQty: 0,
      totalOutlay: 0,
      rejectionReason: "INVALID_QUOTE",
    };
  }

  const singleContractCents = Math.round(askPrice * 10000);
  if (singleContractCents > MAX_OUTLAY_CENTS) {
    return {
      allowed: false,
      contractsQty: 0,
      totalOutlay: 0,
      rejectionReason: "BUDGET_REJECTED",
    };
  }

  if (bidPrice !== undefined) {
    const spread = (askPrice - bidPrice) / askPrice;
    if (spread > 0.25) {
      return {
        allowed: false,
        contractsQty: 0,
        totalOutlay: 0,
        rejectionReason: "SPREAD_TOO_WIDE",
      };
    }
  }

  // Strict 1-Contract Sniper Automaton
  return {
    allowed: true,
    contractsQty: 1,
    totalOutlay: singleContractCents / 100,
  };
}

/**
 * Invariant Validation Assertion.
 * Throws an error or returns false if any small account rule invariant is violated.
 */
export function assertSmallAccountInvariant(
  totalOutlay: number,
  contractsQty: number
): { valid: boolean; violation?: string } {
  if (contractsQty !== 1) {
    return {
      valid: false,
      violation: `CONTRACT_QTY_VIOLATION: Sized ${contractsQty} contracts. Must strictly be 1 contract.`,
    };
  }

  if (totalOutlay > MAX_SMALL_ACCOUNT_BUDGET + 0.001) {
    return {
      valid: false,
      violation: `OUTLAY_CAP_VIOLATION: Total outlay $${totalOutlay.toFixed(
        2
      )} exceeds strict $${MAX_SMALL_ACCOUNT_BUDGET.toFixed(2)} limit.`,
    };
  }

  return { valid: true };
}
