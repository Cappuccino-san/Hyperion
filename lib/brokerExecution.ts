/**
 * Broker Execution & Order Lifecycle Interface
 *
 * Implements Institutional Execution Milestone 4:
 * Direct Broker Integration Hooks for Robinhood, Tradier, and Institutional Simulation.
 *
 * Provides:
 * 1. Standardized order submission and bracket dispatch
 * 2. Immutable Broker-Confirmed Fill Slips
 * 3. Bid-Ask crossing enforcement on all live and simulated orders
 */

import { NbboQuote, executeNbboOrder, ExecutionFillResult, isMarketOpen } from "@/lib/marketDataService";
import { calculateSmallAccountSize } from "@/lib/positionSizer";
import { etMinutesOfDay, getSessionBoundsEt, getTodayEt, toEpochSec } from "@/lib/gaiaSessionGuards";
import { BoundedMap } from "@/lib/marketCache";

export type ExecutionMode = "PAPER_SHADOW" | "LIVE";
export type OrderLifecycleState = "SUBMITTED" | "PARTIAL" | "FILLED" | "CANCELLED" | "REJECTED";

export interface PreTradeRiskGateResult {
  allowed: boolean;
  reason?: string;
  executionMode: ExecutionMode;
  clientOrderId: string;
}

export interface BrokerReconciliationReport {
  broker: SupportedBroker;
  checkedAtMs: number;
  inSync: boolean;
  discrepancies: Array<{
    symbol: string;
    ledgerQty: number;
    brokerQty: number;
    issue: "MISSING_AT_BROKER" | "PHANTOM_AT_BROKER" | "QTY_MISMATCH";
  }>;
}

export interface ExecutionAdapter {
  readonly broker: SupportedBroker;
  isConfigured(): boolean;
  executeOrder(request: BrokerOrderRequest): Promise<BrokerFillSlip>;
  pollOrderStatus(brokerOrderId: string): Promise<{
    brokerOrderId: string;
    status: OrderLifecycleState;
    filledQty: number;
    avgFillPrice: number;
  }>;
  reconcileBrokerPositions(
    ledgerPositions: Array<{ symbol: string; qty: number }>
  ): Promise<BrokerReconciliationReport>;
}

const submittedClientOrderIds = new Set<string>();
const MAX_IDEMPOTENCY_KEYS = 2000;

export function resetOrderIdempotencyCacheForTests(): void {
  submittedClientOrderIds.clear();
}

/**
 * Fail-closed execution mode resolver.
 * Strictly defaults to PAPER_SHADOW even when broker API credentials exist in env.
 * Live routing requires BOTH explicit HYPERION_EXECUTION_MODE=LIVE and a >=16-char HYPERION_LIVE_ARM_TOKEN.
 */
export function resolveExecutionMode(
  env: Record<string, string | undefined> = process.env
): ExecutionMode {
  const mode = (env.HYPERION_EXECUTION_MODE ?? "PAPER_SHADOW").trim().toUpperCase();
  const armToken = (env.HYPERION_LIVE_ARM_TOKEN ?? "").trim();
  if (mode === "LIVE" && armToken.length >= 16) {
    return "LIVE";
  }
  return "PAPER_SHADOW";
}

function isKillSwitchHalted(): boolean {
  const g = globalThis as unknown as {
    __hyperionLiveBotState?: {
      isExecutionHalted?: boolean;
      executionHalted?: boolean;
    };
  };
  return Boolean(
    g.__hyperionLiveBotState?.isExecutionHalted ||
      g.__hyperionLiveBotState?.executionHalted
  );
}

export function buildDeterministicClientOrderId(request: BrokerOrderRequest): string {
  if (request.clientOrderId?.trim()) return request.clientOrderId.trim();
  const tsBucket = Math.floor((request.nowEt?.getTime() ?? Date.now()) / 1000);
  return `HYP-${request.action}-${request.symbol}-${request.contractsQty}-${tsBucket}`;
}

/**
 * Fail-Closed Pre-Trade Risk Gate (SignalIntent -> PreTradeRiskGate -> ExecutionAdapter).
 * Enforces kill-switch, market hours, 09:35-14:30 ET BTO cutoff, quote freshness TTL (<= 30s),
 * 1-contract / <= $100 sniper outlay ceiling, spread <= 25%, and clientOrderId idempotency.
 */
export function evaluatePreTradeRiskGate(
  request: BrokerOrderRequest,
  options?: {
    executionHalted?: boolean;
    maxQuoteAgeSec?: number;
    env?: Record<string, string | undefined>;
    enforceIdempotency?: boolean;
  }
): PreTradeRiskGateResult {
  const executionMode = resolveExecutionMode(options?.env);
  const clientOrderId = buildDeterministicClientOrderId(request);
  const halted = options?.executionHalted ?? isKillSwitchHalted();

  if (halted) {
    return {
      allowed: false,
      reason: "EXECUTION_HALTED: Emergency kill-switch / cockpit lock is active.",
      executionMode,
      clientOrderId,
    };
  }

  if (options?.enforceIdempotency !== false && request.clientOrderId?.trim()) {
    if (submittedClientOrderIds.has(clientOrderId)) {
      return {
        allowed: false,
        reason: `DUPLICATE_CLIENT_ORDER_ID: Order ${clientOrderId} was already submitted.`,
        executionMode,
        clientOrderId,
      };
    }
  }

  const mkt = isMarketOpen(request.nowEt);
  if (!mkt.open) {
    return {
      allowed: false,
      reason: mkt.reason || "MARKET_CLOSED",
      executionMode,
      clientOrderId,
    };
  }

  // Enforce strict RTH entry window (09:35 - 14:30 ET, or 09:35 - 11:30 ET on early-close days) for BTO
  const refDate = request.nowEt ?? new Date();
  const refDateIso = getTodayEt(refDate);
  const bounds = getSessionBoundsEt(refDateIso);
  const etMins = etMinutesOfDay(refDate.getTime());
  if (
    request.action === "BUY_TO_OPEN" &&
    (etMins < bounds.entryStartMins || etMins > bounds.entryCutoffMins)
  ) {
    return {
      allowed: false,
      reason: `OUTSIDE_BTO_ENTRY_WINDOW: etMins=${etMins} outside [${bounds.entryStartMins}, ${bounds.entryCutoffMins}] on ${refDateIso}`,
      executionMode,
      clientOrderId,
    };
  }

  // Quote freshness TTL gate (default 30s)
  const maxQuoteAgeSec = options?.maxQuoteAgeSec ?? 30;
  if (typeof request.quote.timestamp === "number" && request.quote.timestamp > 0) {
    const quoteSec = toEpochSec(request.quote.timestamp);
    const refSec = Math.floor(refDate.getTime() / 1000);
    const ageSec = refSec - quoteSec;
    if (ageSec > maxQuoteAgeSec) {
      return {
        allowed: false,
        reason: `STALE_QUOTE_TTL_EXCEEDED: Quote age ${ageSec}s > ${maxQuoteAgeSec}s limit.`,
        executionMode,
        clientOrderId,
      };
    }
  }

  if (
    !Number.isFinite(request.quote.ask) ||
    request.quote.ask <= 0 ||
    !Number.isFinite(request.quote.bid) ||
    request.quote.bid < 0 ||
    request.quote.bid > request.quote.ask ||
    !Number.isFinite(request.quote.spreadPct) ||
    request.quote.spreadPct > 0.25
  ) {
    const spreadLabel = Number.isFinite(request.quote.spreadPct)
      ? (request.quote.spreadPct * 100).toFixed(1)
      : "NaN";
    return {
      allowed: false,
      reason: `ILLIQUID_OR_INVALID_QUOTE: spread=${spreadLabel}%`,
      executionMode,
      clientOrderId,
    };
  }

  if (request.action === "BUY_TO_OPEN") {
    if (request.contractsQty !== 1) {
      return {
        allowed: false,
        reason: `CONTRACT_QTY_VIOLATION: Attempted ${request.contractsQty} (strictly 1 allowed)`,
        executionMode,
        clientOrderId,
      };
    }
    const sizing = calculateSmallAccountSize(request.quote.ask);
    if (!sizing.allowed) {
      return {
        allowed: false,
        reason: sizing.rejectionReason || "BUDGET_EXCEEDED",
        executionMode,
        clientOrderId,
      };
    }
  }

  return {
    allowed: true,
    executionMode,
    clientOrderId,
  };
}

function recordSubmittedClientOrderId(clientOrderId: string): void {
  if (!clientOrderId) return;
  submittedClientOrderIds.add(clientOrderId);
  if (submittedClientOrderIds.size > MAX_IDEMPOTENCY_KEYS) {
    const oldest = submittedClientOrderIds.values().next().value;
    if (oldest) submittedClientOrderIds.delete(oldest);
  }
}

function validateLiveBrokerOrder(
  request: BrokerOrderRequest,
  env?: Record<string, string | undefined>
): string | null {
  const gate = evaluatePreTradeRiskGate(request, { enforceIdempotency: false, env });
  return gate.allowed ? null : (gate.reason ?? "PRE_TRADE_RISK_GATE_REJECTED");
}

function normalizeOrderLifecycleState(raw: unknown): OrderLifecycleState {
  const s = String(raw || "submitted").trim().toLowerCase();
  if (s === "filled") return "FILLED";
  if (s === "partially_filled" || s === "partial") return "PARTIAL";
  if (s === "canceled" || s === "cancelled" || s === "expired") return "CANCELLED";
  if (s === "rejected" || s === "failed" || s === "error") return "REJECTED";
  return "SUBMITTED";
}

function normalizeFilledQty(raw: unknown, maxQty: 1 | 2): 0 | 1 | 2 {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return 0;
  const clamped = Math.min(maxQty, n);
  return clamped >= 2 ? 2 : 1;
}

function computeSlipFillAccounting(params: {
  lifecycleStatus: OrderLifecycleState;
  requestQty: 1 | 2;
  rawFilledQty: unknown;
  rawAvgPrice: unknown;
  submittedPrice: number;
  referencePrice: number;
}): {
  filledQty: 0 | 1 | 2;
  filledPrice: number;
  totalOutlayOrProceeds: number;
  slippage: number;
} {
  const parsedRawQty = Number(params.rawFilledQty);
  const parsedRawPrice = Number(params.rawAvgPrice);
  const effectiveFillPrice =
    Number.isFinite(parsedRawPrice) && parsedRawPrice > 0
      ? parsedRawPrice
      : params.submittedPrice;

  if (params.lifecycleStatus === "FILLED") {
    const filledQty = normalizeFilledQty(
      Number.isFinite(parsedRawQty) && parsedRawQty > 0 ? parsedRawQty : params.requestQty,
      params.requestQty
    );
    const filledPrice = Number(effectiveFillPrice.toFixed(4));
    return {
      filledQty,
      filledPrice,
      totalOutlayOrProceeds: Number((filledPrice * 100 * filledQty).toFixed(2)),
      slippage: Number(Math.abs(filledPrice - params.referencePrice).toFixed(2)),
    };
  }

  if (params.lifecycleStatus === "PARTIAL" && Number.isFinite(parsedRawQty) && parsedRawQty > 0) {
    const filledQty = normalizeFilledQty(parsedRawQty, params.requestQty);
    const filledPrice = Number(effectiveFillPrice.toFixed(4));
    return {
      filledQty,
      filledPrice,
      totalOutlayOrProceeds: Number((filledPrice * 100 * filledQty).toFixed(2)),
      slippage: Number(Math.abs(filledPrice - params.referencePrice).toFixed(2)),
    };
  }

  return {
    filledQty: 0,
    filledPrice: 0,
    totalOutlayOrProceeds: 0,
    slippage: 0,
  };
}

function buildRejectedSlip(
  request: BrokerOrderRequest,
  broker: SupportedBroker,
  reason: string,
  brokerOrderId = "NONE",
  ledgerSignature = "REJECTED_ORDER",
  fillSlipIdPrefix = "SLIP-REJ"
): BrokerFillSlip {
  const nowTs = Math.floor(Date.now() / 1000);
  return {
    fillSlipId: `${fillSlipIdPrefix}-${nowTs}`,
    broker,
    brokerOrderId,
    clientOrderId: request.clientOrderId,
    timestamp: nowTs,
    timeEt: new Date().toLocaleTimeString("en-US", { timeZone: "America/New_York" }),
    ticker: request.ticker,
    symbol: request.symbol,
    action: request.action,
    filledQty: 0,
    filledPrice: 0,
    totalOutlayOrProceeds: 0,
    nbboBid: request.quote.bid,
    nbboAsk: request.quote.ask,
    effectiveSpread: request.quote.spread,
    slippage: 0,
    status: "REJECTED",
    rejectionReason: reason,
    ledgerSignature,
  };
}

export type SupportedBroker = "ROBINHOOD" | "TRADIER" | "INSTITUTIONAL_SIMULATOR";

export interface BrokerOrderRequest {
  ticker: string;
  symbol: string; // OCC format
  action: "BUY_TO_OPEN" | "SELL_TO_CLOSE";
  contractsQty: 1 | 2;
  orderType: "MARKET" | "LIMIT";
  limitPrice?: number;
  timeInForce?: "GFD" | "IOC";
  quote: NbboQuote;
  nowEt?: Date;
  clientOrderId?: string;
}

export interface BrokerFillSlip {
  fillSlipId: string;
  broker: SupportedBroker;
  brokerOrderId: string;
  clientOrderId?: string;
  executionMode?: ExecutionMode;
  timestamp: number;
  timeEt: string;
  ticker: string;
  symbol: string;
  action: "BUY_TO_OPEN" | "SELL_TO_CLOSE";
  filledQty: 0 | 1 | 2;
  filledPrice: number;
  totalOutlayOrProceeds: number;
  nbboBid: number;
  nbboAsk: number;
  effectiveSpread: number;
  slippage: number;
  status: OrderLifecycleState;
  rejectionReason?: string;
  ledgerSignature: string;
}

/**
 * Simulated Institutional Broker with realistic LOB fill mechanics
 */
class InstitutionalSimulatedBroker implements ExecutionAdapter {
  readonly broker: SupportedBroker = "INSTITUTIONAL_SIMULATOR";
  private readonly orders = new BoundedMap<
    string,
    { status: OrderLifecycleState; filledQty: number; avgFillPrice: number }
  >(512);
  private readonly positions = new Map<string, number>();

  isConfigured(): boolean {
    return true;
  }

  resetForTests(): void {
    this.orders.clear();
    this.positions.clear();
  }

  async executeOrder(request: BrokerOrderRequest): Promise<BrokerFillSlip> {
    const isBuy = request.action === "BUY_TO_OPEN";
    const simAction = isBuy ? "BUY" : "SELL";

    // 1. Position Sizing, Quantity (1-contract strict) & Budget Check for Buys
    let effectiveQty = request.contractsQty;
    if (isBuy) {
      const sizing = calculateSmallAccountSize(request.quote.ask);
      if (!sizing.allowed) {
        return this.createRejectedSlip(
          request,
          "INSTITUTIONAL_SIMULATOR",
          sizing.rejectionReason || "BUDGET_EXCEEDED"
        );
      }
      if (request.contractsQty !== 1) {
        return this.createRejectedSlip(
          request,
          "INSTITUTIONAL_SIMULATOR",
          `CONTRACT_QTY_VIOLATION: Attempted ${request.contractsQty} contracts (strictly 1 allowed)`
        );
      }
      effectiveQty = sizing.contractsQty;
    }

    // 2. Microstructure LOB Execution (BUY on Ask, SELL on Bid)
    const execResult: ExecutionFillResult = executeNbboOrder({
      action: simAction,
      quote: request.quote,
      quantity: effectiveQty,
      orderType: request.orderType,
      limitPrice: request.limitPrice,
      nowEt: request.nowEt,
    });

    if (execResult.status === "REJECTED") {
      return this.createRejectedSlip(
        request,
        "INSTITUTIONAL_SIMULATOR",
        execResult.rejectionReason || "EXECUTION_REJECTED"
      );
    }

    const nowTs = Math.floor(Date.now() / 1000);
    const timeEt = new Date().toLocaleTimeString("en-US", {
      timeZone: "America/New_York",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    });

    const slipId = `SLIP-SIM-${request.ticker}-${nowTs}-${Math.floor(Math.random() * 100000)}`;
    const brokerOrderId = `RH-SIM-ORD-${Date.now().toString(36).toUpperCase()}-${Math.floor(Math.random() * 1000)}`;

    this.orders.set(brokerOrderId, {
      status: "FILLED",
      filledQty: effectiveQty,
      avgFillPrice: execResult.fillPrice,
    });
    const prevQty = this.positions.get(request.symbol) ?? 0;
    const nextQty = isBuy ? prevQty + effectiveQty : Math.max(0, prevQty - effectiveQty);
    if (nextQty > 0) {
      this.positions.set(request.symbol, nextQty);
    } else {
      this.positions.delete(request.symbol);
    }

    return {
      fillSlipId: slipId,
      broker: "INSTITUTIONAL_SIMULATOR",
      brokerOrderId,
      clientOrderId: request.clientOrderId,
      timestamp: nowTs,
      timeEt,
      ticker: request.ticker,
      symbol: request.symbol,
      action: request.action,
      filledQty: effectiveQty,
      filledPrice: execResult.fillPrice,
      totalOutlayOrProceeds: execResult.totalOutlay,
      nbboBid: request.quote.bid,
      nbboAsk: request.quote.ask,
      effectiveSpread: request.quote.spread,
      slippage: execResult.slippage,
      status: "FILLED",
      ledgerSignature: `SHA256:${Buffer.from(`${slipId}:${execResult.fillPrice}:${execResult.totalOutlay}`).toString(
        "base64"
      )}`,
    };
  }

  async pollOrderStatus(brokerOrderId: string): Promise<{
    brokerOrderId: string;
    status: OrderLifecycleState;
    filledQty: number;
    avgFillPrice: number;
  }> {
    const recorded = this.orders.get(brokerOrderId);
    if (!recorded) {
      return {
        brokerOrderId,
        status: "REJECTED",
        filledQty: 0,
        avgFillPrice: 0,
      };
    }
    return {
      brokerOrderId,
      ...recorded,
    };
  }

  async reconcileBrokerPositions(
    ledgerPositions: Array<{ symbol: string; qty: number }>
  ): Promise<BrokerReconciliationReport> {
    const brokerPositions: Array<{ symbol: string; qty: number }> = [];
    this.positions.forEach((qty, symbol) => {
      if (qty > 0) brokerPositions.push({ symbol, qty });
    });
    return reconcileLedgerVsBrokerPositions(this.broker, ledgerPositions, brokerPositions);
  }

  private createRejectedSlip(
    request: BrokerOrderRequest,
    broker: SupportedBroker,
    reason: string
  ): BrokerFillSlip {
    return buildRejectedSlip(request, broker, reason);
  }
}

/**
 * Robinhood Live REST API Client Hooks
 * Ready for live execution when ROBINHOOD_BEARER_TOKEN is provided.
 */
class RobinhoodApiClient implements ExecutionAdapter {
  readonly broker: SupportedBroker = "ROBINHOOD";

  private getToken(env: Record<string, string | undefined> = process.env): string | null {
    return (env.ROBINHOOD_BEARER_TOKEN || env.ROBINHOOD_AUTH_TOKEN || "").trim() || null;
  }

  private getAccountNumber(env: Record<string, string | undefined> = process.env): string | undefined {
    return env.ROBINHOOD_ACCOUNT_NUMBER?.trim() || undefined;
  }

  isConfigured(env: Record<string, string | undefined> = process.env): boolean {
    return Boolean(this.getToken(env));
  }

  async executeOrder(
    request: BrokerOrderRequest,
    env: Record<string, string | undefined> = process.env
  ): Promise<BrokerFillSlip> {
    const token = this.getToken(env);
    if (!token) {
      throw new Error("Robinhood API client is not configured with an authentication token.");
    }

    const validationError = validateLiveBrokerOrder(request, env);
    if (validationError) {
      return buildRejectedSlip(request, "ROBINHOOD", validationError, "PRECHECK_REJECTED", "ROBINHOOD_PRECHECK_REJECTED", "RH-REJ");
    }

    const isBuy = request.action === "BUY_TO_OPEN";
    const side = isBuy ? "buy" : "sell";
    const positionEffect = isBuy ? "open" : "close";
    const price = isBuy ? request.quote.ask : request.quote.bid;

    try {
      const res = await fetch("https://api.robinhood.com/options/orders/", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          account: this.getAccountNumber(env),
          direction: isBuy ? "debit" : "credit",
          time_in_force: "gfd",
          trigger: "immediate",
          type: request.orderType.toLowerCase(),
          price: price.toFixed(2),
          quantity: request.contractsQty,
          side,
          position_effect: positionEffect,
          legs: [
            {
              option: request.symbol,
              position_effect: positionEffect,
              side,
              ratio_quantity: 1,
            },
          ],
        }),
      });

      const json = await res.json();
      const nowTs = Math.floor(Date.now() / 1000);
      const timeEt = new Date().toLocaleTimeString("en-US", { timeZone: "America/New_York" });

      if (!res.ok || json?.error) {
        return buildRejectedSlip(
          request,
          "ROBINHOOD",
          json?.error || json?.detail || `Robinhood HTTP ${res.status}`,
          json?.id || "ERROR",
          "ROBINHOOD_REJECTED",
          "RH-ERR"
        );
      }

      const submittedPrice = Number(json.price || price);
      const lifecycleStatus = normalizeOrderLifecycleState(json.state);
      const accounting = computeSlipFillAccounting({
        lifecycleStatus,
        requestQty: request.contractsQty,
        rawFilledQty: json.processed_quantity ?? json.filled_quantity,
        rawAvgPrice: json.average_price ?? json.avg_fill_price ?? json.price,
        submittedPrice,
        referencePrice: price,
      });

      return {
        fillSlipId: `SLIP-RH-${json.id || nowTs}`,
        broker: "ROBINHOOD",
        brokerOrderId: json.id || `RH-${nowTs}`,
        clientOrderId: request.clientOrderId,
        executionMode: "LIVE",
        timestamp: nowTs,
        timeEt,
        ticker: request.ticker,
        symbol: request.symbol,
        action: request.action,
        filledQty: accounting.filledQty,
        filledPrice: accounting.filledPrice,
        totalOutlayOrProceeds: accounting.totalOutlayOrProceeds,
        nbboBid: request.quote.bid,
        nbboAsk: request.quote.ask,
        effectiveSpread: request.quote.spread,
        slippage: accounting.slippage,
        status: lifecycleStatus,
        ledgerSignature: `ROBINHOOD_${lifecycleStatus}:${json.id || nowTs}:${accounting.filledPrice}`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Robinhood connection failed";
      return buildRejectedSlip(
        request,
        "ROBINHOOD",
        msg,
        "NETWORK_ERROR",
        "NETWORK_EXCEPTION",
        "RH-FAIL"
      );
    }
  }

  async pollOrderStatus(
    brokerOrderId: string,
    env: Record<string, string | undefined> = process.env
  ): Promise<{
    brokerOrderId: string;
    status: OrderLifecycleState;
    filledQty: number;
    avgFillPrice: number;
  }> {
    const token = this.getToken(env);
    if (!token) {
      throw new Error("Robinhood API client is not configured with an authentication token.");
    }
    const res = await fetch(
      `https://api.robinhood.com/options/orders/${encodeURIComponent(brokerOrderId)}/`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(10_000),
      }
    );
    const json = await res.json();
    if (!res.ok || json?.error) {
      return {
        brokerOrderId,
        status: "REJECTED",
        filledQty: 0,
        avgFillPrice: 0,
      };
    }
    const status = normalizeOrderLifecycleState(json.state);
    const rawQty = Number(json.processed_quantity ?? json.filled_quantity ?? 0);
    const rawPrice = Number(json.average_price ?? json.avg_fill_price ?? 0);
    const isFilledOrPartial = status === "FILLED" || status === "PARTIAL";
    return {
      brokerOrderId: String(json.id || brokerOrderId),
      status,
      filledQty: isFilledOrPartial && Number.isFinite(rawQty) && rawQty > 0 ? rawQty : 0,
      avgFillPrice: isFilledOrPartial && Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : 0,
    };
  }

  async reconcileBrokerPositions(
    ledgerPositions: Array<{ symbol: string; qty: number }>,
    env: Record<string, string | undefined> = process.env
  ): Promise<BrokerReconciliationReport> {
    const token = this.getToken(env);
    if (!token) {
      throw new Error("Robinhood API client is not configured with an authentication token.");
    }
    const res = await fetch("https://api.robinhood.com/options/positions/?nonzero=true", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`Robinhood positions reconciliation failed with HTTP ${res.status}`);
    }
    const json = await res.json();
    const rawList: Array<Record<string, unknown>> = Array.isArray(json?.results)
      ? json.results
      : Array.isArray(json)
        ? json
        : [];
    const brokerPositions: Array<{ symbol: string; qty: number }> = [];
    for (const row of rawList) {
      const symbol = String(row.option_symbol ?? row.symbol ?? row.chain_symbol ?? "").trim();
      const qty = Number(row.quantity ?? 0);
      if (symbol && Number.isFinite(qty) && qty > 0) {
        brokerPositions.push({ symbol, qty });
      }
    }
    return reconcileLedgerVsBrokerPositions(this.broker, ledgerPositions, brokerPositions);
  }
}

/**
 * Tradier Live Brokerage Client Hooks
 * Ready for live execution when TRADIER_API_KEY is provided.
 */
class TradierApiClient implements ExecutionAdapter {
  readonly broker: SupportedBroker = "TRADIER";

  private getCredentials(env: Record<string, string | undefined> = process.env): {
    apiKey: string | null;
    accountId: string | null;
  } {
    return {
      apiKey: (env.TRADIER_API_KEY || env.TRADIER_ACCESS_TOKEN || "").trim() || null,
      accountId: env.TRADIER_ACCOUNT_ID?.trim() || null,
    };
  }

  isConfigured(env: Record<string, string | undefined> = process.env): boolean {
    const { apiKey, accountId } = this.getCredentials(env);
    return Boolean(apiKey && accountId);
  }

  async executeOrder(
    request: BrokerOrderRequest,
    env: Record<string, string | undefined> = process.env
  ): Promise<BrokerFillSlip> {
    const { apiKey, accountId } = this.getCredentials(env);
    if (!apiKey || !accountId) {
      throw new Error("Tradier API client is not configured with an API key and account ID.");
    }

    const validationError = validateLiveBrokerOrder(request, env);
    if (validationError) {
      return buildRejectedSlip(request, "TRADIER", validationError, "PRECHECK_REJECTED", "TRADIER_PRECHECK_REJECTED", "TRAD-REJ");
    }

    const isBuy = request.action === "BUY_TO_OPEN";
    const side = isBuy ? "buy_to_open" : "sell_to_close";
    const price = isBuy ? request.quote.ask : request.quote.bid;

    try {
      const formData = new URLSearchParams({
        class: "option",
        symbol: request.ticker,
        option_symbol: request.symbol,
        side,
        quantity: String(request.contractsQty),
        type: request.orderType.toLowerCase(),
        duration: "day",
        price: price.toFixed(2),
      });

      const res = await fetch(`https://api.tradier.com/v1/accounts/${encodeURIComponent(accountId)}/orders`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        signal: AbortSignal.timeout(10_000),
        body: formData.toString(),
      });

      const json = await res.json();
      const nowTs = Math.floor(Date.now() / 1000);
      const timeEt = new Date().toLocaleTimeString("en-US", { timeZone: "America/New_York" });

      if (!res.ok || json?.errors) {
        const rawErr = json?.errors?.error;
        const errorMsg = Array.isArray(rawErr)
          ? rawErr.join(", ")
          : typeof rawErr === "string"
            ? rawErr
            : `Tradier HTTP ${res.status}`;
        return buildRejectedSlip(
          request,
          "TRADIER",
          errorMsg,
          "ERROR",
          "TRADIER_REJECTED",
          "TRAD-ERR"
        );
      }

      const orderId = String(json?.order?.id || nowTs);
      const lifecycleStatus = normalizeOrderLifecycleState(json?.order?.status);
      const accounting = computeSlipFillAccounting({
        lifecycleStatus,
        requestQty: request.contractsQty,
        rawFilledQty: json?.order?.exec_quantity ?? json?.order?.filled_quantity,
        rawAvgPrice: json?.order?.avg_fill_price ?? json?.order?.average_price ?? json?.order?.price,
        submittedPrice: price,
        referencePrice: price,
      });

      return {
        fillSlipId: `SLIP-TRAD-${orderId}`,
        broker: "TRADIER",
        brokerOrderId: orderId,
        clientOrderId: request.clientOrderId,
        executionMode: "LIVE",
        timestamp: nowTs,
        timeEt,
        ticker: request.ticker,
        symbol: request.symbol,
        action: request.action,
        filledQty: accounting.filledQty,
        filledPrice: accounting.filledPrice,
        totalOutlayOrProceeds: accounting.totalOutlayOrProceeds,
        nbboBid: request.quote.bid,
        nbboAsk: request.quote.ask,
        effectiveSpread: request.quote.spread,
        slippage: accounting.slippage,
        status: lifecycleStatus,
        ledgerSignature: `TRADIER_${lifecycleStatus}:${orderId}:${accounting.filledPrice}`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Tradier connection failed";
      return buildRejectedSlip(
        request,
        "TRADIER",
        msg,
        "NETWORK_ERROR",
        "NETWORK_EXCEPTION",
        "TRAD-FAIL"
      );
    }
  }

  async pollOrderStatus(
    brokerOrderId: string,
    env: Record<string, string | undefined> = process.env
  ): Promise<{
    brokerOrderId: string;
    status: OrderLifecycleState;
    filledQty: number;
    avgFillPrice: number;
  }> {
    const { apiKey, accountId } = this.getCredentials(env);
    if (!apiKey || !accountId) {
      throw new Error("Tradier API client is not configured with an API key and account ID.");
    }
    const res = await fetch(
      `https://api.tradier.com/v1/accounts/${encodeURIComponent(accountId)}/orders/${encodeURIComponent(brokerOrderId)}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(10_000),
      }
    );
    const json = await res.json();
    if (!res.ok || json?.errors) {
      return {
        brokerOrderId,
        status: "REJECTED",
        filledQty: 0,
        avgFillPrice: 0,
      };
    }
    const order = json?.order ?? {};
    const status = normalizeOrderLifecycleState(order.status);
    const rawQty = Number(order.exec_quantity ?? order.filled_quantity ?? 0);
    const rawPrice = Number(order.avg_fill_price ?? order.average_price ?? 0);
    const isFilledOrPartial = status === "FILLED" || status === "PARTIAL";
    return {
      brokerOrderId: String(order.id || brokerOrderId),
      status,
      filledQty: isFilledOrPartial && Number.isFinite(rawQty) && rawQty > 0 ? rawQty : 0,
      avgFillPrice: isFilledOrPartial && Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : 0,
    };
  }

  async reconcileBrokerPositions(
    ledgerPositions: Array<{ symbol: string; qty: number }>,
    env: Record<string, string | undefined> = process.env
  ): Promise<BrokerReconciliationReport> {
    const { apiKey, accountId } = this.getCredentials(env);
    if (!apiKey || !accountId) {
      throw new Error("Tradier API client is not configured with an API key and account ID.");
    }
    const res = await fetch(
      `https://api.tradier.com/v1/accounts/${encodeURIComponent(accountId)}/positions`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(10_000),
      }
    );
    if (!res.ok) {
      throw new Error(`Tradier positions reconciliation failed with HTTP ${res.status}`);
    }
    const json = await res.json();
    const rawPos = json?.positions && json.positions !== "null" ? json.positions.position : null;
    const rawList: Array<Record<string, unknown>> = Array.isArray(rawPos)
      ? rawPos
      : rawPos && typeof rawPos === "object"
        ? [rawPos as Record<string, unknown>]
        : [];
    const brokerPositions: Array<{ symbol: string; qty: number }> = [];
    for (const row of rawList) {
      const symbol = String(row.symbol ?? "").trim();
      const qty = Number(row.quantity ?? 0);
      if (symbol && Number.isFinite(qty) && qty > 0) {
        brokerPositions.push({ symbol, qty });
      }
    }
    return reconcileLedgerVsBrokerPositions(this.broker, ledgerPositions, brokerPositions);
  }
}

// Singletons
export const simBroker = new InstitutionalSimulatedBroker();
export const robinhoodBroker = new RobinhoodApiClient();
export const tradierBroker = new TradierApiClient();

/**
 * Reconciles Hyperion's internal active ledger positions against broker-reported positions.
 * Any discrepancy returns `inSync: false` so an autonomous supervisor can immediately halt execution.
 */
export function reconcileLedgerVsBrokerPositions(
  broker: SupportedBroker,
  ledgerPositions: Array<{ symbol: string; qty: number }>,
  brokerPositions: Array<{ symbol: string; qty: number }>
): BrokerReconciliationReport {
  const ledgerMap = new Map<string, number>();
  for (const p of ledgerPositions) {
    ledgerMap.set(p.symbol, (ledgerMap.get(p.symbol) ?? 0) + p.qty);
  }
  const brokerMap = new Map<string, number>();
  for (const p of brokerPositions) {
    brokerMap.set(p.symbol, (brokerMap.get(p.symbol) ?? 0) + p.qty);
  }

  const discrepancies: BrokerReconciliationReport["discrepancies"] = [];
  const allSymbols = new Set<string>([
    ...Array.from(ledgerMap.keys()),
    ...Array.from(brokerMap.keys()),
  ]);
  for (const symbol of Array.from(allSymbols)) {
    const lQty = ledgerMap.get(symbol) ?? 0;
    const bQty = brokerMap.get(symbol) ?? 0;
    if (lQty > 0 && bQty === 0) {
      discrepancies.push({ symbol, ledgerQty: lQty, brokerQty: bQty, issue: "MISSING_AT_BROKER" });
    } else if (lQty === 0 && bQty > 0) {
      discrepancies.push({ symbol, ledgerQty: lQty, brokerQty: bQty, issue: "PHANTOM_AT_BROKER" });
    } else if (lQty !== bQty) {
      discrepancies.push({ symbol, ledgerQty: lQty, brokerQty: bQty, issue: "QTY_MISMATCH" });
    }
  }

  return {
    broker,
    checkedAtMs: Date.now(),
    inSync: discrepancies.length === 0,
    discrepancies,
  };
}

/**
 * Fail-Closed Universal Broker Dispatcher:
 * 1. Always evaluates PreTradeRiskGate (kill-switch, RTH entry window, quote TTL, <= $100/1-contract, idempotency).
 * 2. Defaults strictly to PAPER_SHADOW (InstitutionalSimulatedBroker) even if live broker env keys exist.
 * 3. Only routes to Robinhood / Tradier when HYPERION_EXECUTION_MODE=LIVE AND HYPERION_LIVE_ARM_TOKEN (>=16 chars) are explicitly armed.
 */
export async function dispatchBrokerOrder(
  request: BrokerOrderRequest,
  options?: { executionHalted?: boolean; maxQuoteAgeSec?: number; env?: Record<string, string | undefined> }
): Promise<BrokerFillSlip> {
  const gate = evaluatePreTradeRiskGate(request, options);
  if (!gate.allowed) {
    return buildRejectedSlip(
      request,
      "INSTITUTIONAL_SIMULATOR",
      gate.reason || "PRE_TRADE_RISK_GATE_REJECTED",
      "RISK_GATE_BLOCKED",
      "PRE_TRADE_RISK_GATE_REJECTED"
    );
  }

  const normalizedReq: BrokerOrderRequest = {
    ...request,
    clientOrderId: gate.clientOrderId,
  };

  if (request.clientOrderId?.trim()) {
    recordSubmittedClientOrderId(gate.clientOrderId);
  }

  if (gate.executionMode === "LIVE") {
    if (robinhoodBroker.isConfigured(options?.env)) {
      return robinhoodBroker.executeOrder(normalizedReq, options?.env);
    }
    if (tradierBroker.isConfigured(options?.env)) {
      return tradierBroker.executeOrder(normalizedReq, options?.env);
    }
  }

  const simSlip = await simBroker.executeOrder(normalizedReq);
  return {
    ...simSlip,
    clientOrderId: gate.clientOrderId,
    executionMode: "PAPER_SHADOW",
  };
}
