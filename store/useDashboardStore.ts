import { create } from "zustand";
import { createExecutionSlice } from "@/store/slices/executionSlice";
import { createMarketDataSlice } from "@/store/slices/marketDataSlice";
import type { DashboardState } from "@/store/slices/types";
import { createUiPrefsSlice } from "@/store/slices/uiPrefsSlice";

export * from "@/lib/tickerPresets";
export { computeFilteredSummaryMetrics } from "@/lib/filteredSummaryMetrics";
export {
  DEFAULT_DISCORD_CONFIG,
  DEFAULT_DISCORD_WEBHOOK_URL,
  type ActiveView,
  type AlertItem,
  type AlertType,
  type DashboardState,
  type DiscordConfig,
  type ExecutionSlice,
  type ExpirationFilter,
  type ExposureMetric,
  type FlowGammaVwapData,
  type GridFilters,
  type IntradayPoint,
  type MarketDataSlice,
  type UiPrefsSlice,
} from "@/store/slices/types";

export const useDashboardStore = create<DashboardState>()((...a) => ({
  ...createUiPrefsSlice(...a),
  ...createExecutionSlice(...a),
  ...createMarketDataSlice(...a),
}));
