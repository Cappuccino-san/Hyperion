import { NextResponse } from "next/server";
import {
  ensureLiveBotRunning,
  getGovernanceHealthSnapshot,
  getLiveBotStatus,
  isExecutionHalted,
} from "@/lib/liveBotDaemon";
import { isExecutionLeader } from "@/lib/executionLease";
import { getActiveDurableBackendKind } from "@/lib/persistenceStore";
import { isMarketOpen } from "@/lib/marketDataService";
import { resolveOptionsQuoteProvider, resolveTradierAccessToken } from "@/lib/optionsExposure";
import { getDealerFlowTapeStats } from "@/lib/dealerFlowRecorder";

export const dynamic = "force-dynamic";

export async function GET() {
  ensureLiveBotRunning();
  const mkt = isMarketOpen();
  const persistenceBackend = getActiveDurableBackendKind();
  const ephemeralStorageWarning = persistenceBackend === "local-cache";
  const optionsQuoteProvider = resolveOptionsQuoteProvider();
  const governance = await getGovernanceHealthSnapshot();
  const liveBot = getLiveBotStatus();
  return NextResponse.json({
    ok: true,
    marketStatus: mkt.open ? "OPEN" : "CLOSED",
    executionMode: governance.executionMode,
    executionLocked: isExecutionHalted(),
    trackedTickers: liveBot.trackedTickers,
    optionsQuoteProvider,
    tradierConfigured: resolveTradierAccessToken().length > 0,
    persistenceBackend,
    ephemeralStorageWarning,
    leaseLeaderActive: isExecutionLeader(),
    liveBot,
    dealerFlowTape: getDealerFlowTapeStats(),
    promotionReadiness: governance.promotionReadiness,
    circuitBreaker: governance.circuitBreaker,
    dealerFlowTapeGraduation: governance.dealerFlowTapeGraduation,
    timestamp: new Date().toISOString(),
  });
}
