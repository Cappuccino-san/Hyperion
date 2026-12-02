import type {
  ComputedStrikeRow,
  DataSourceType,
  ExpectedMovesPayload,
  ExpirationColumnSpec,
  ExtendedQuoteInfo,
  OptionsAnalyticsPayload,
} from "@/lib/optionsExposure";
import type { PlaybookPayload } from "@/lib/types/playbook";
import type { SessionPlaybookPolicy } from "@/lib/persistenceStore";
import type { GammaLevels, KingNodeMetrics, NetMetrics } from "@/lib/tickerPresets";

export type ActiveView =
  | "Heatmap"
  | "Quad"
  | "Gaia"
  | "Scanner"
  | "Recap";

export type ExposureMetric = "GEX" | "VEX" | "DEX" | "Charm";
export type ExpirationFilter = "ALL" | "0DTE" | "THIS_WEEK" | "OPEX";
export type AlertType = "call" | "put" | "zero" | "king" | "bto" | "stc";

export interface GridFilters {
  metric: ExposureMetric;
  expiration: string;
}

export interface AlertItem {
  id: string;
  timestamp: string;
  message: string;
  type: AlertType;
}

export interface FlowGammaVwapData {
  flowVwap: number;
  upper1s: number;
  lower1s: number;
  upper2s: number;
  lower2s: number;
  sigma: number;
  pecletNumber?: number;
  ceilingShareChi?: number;
}

export interface IntradayPoint {
  time: string;
  spot: number;
  callWall: number;
  putWall: number;
  zeroGamma: number;
  flowVwap?: number;
  upper1s?: number;
  lower1s?: number;
  upper2s?: number;
  lower2s?: number;
}

export interface DiscordConfig {
  webhookUrl: string;
  enabled: boolean;
}

export const DEFAULT_DISCORD_WEBHOOK_URL = "";

export const DEFAULT_DISCORD_CONFIG: DiscordConfig = {
  webhookUrl: DEFAULT_DISCORD_WEBHOOK_URL,
  enabled: false,
};

export const DISCORD_STORAGE_KEY = "hyperion_discord_config";
export const LEGACY_DISCORD_STORAGE_KEY = ["terra", "shade_discord_config"].join("");

export const EMPTY_NET_METRICS: NetMetrics = {
  netGex: 0,
  netVex: 0,
  netDex: 0,
  netCharm: 0,
};

export const EMPTY_GAMMA_LEVELS: GammaLevels = {
  putWall: 0,
  callWall: 0,
  zeroGamma: 0,
  hasZeroGammaFlip: false,
};

export const EMPTY_KING_NODE: KingNodeMetrics = {
  allExpKing: 0,
  filteredKing: 0,
  filteredLabel: "Syncing...",
  zeroDteKing: 0,
  zeroDteDate: "",
  hasZeroDte: false,
  weeklyKing: 0,
  weeklyDate: "",
  kingValue: 0,
  secondLargestStrike: 0,
  secondLargestValue: 0,
  totalBoardGamma: 0,
  kingStrength: 0,
  isContested: false,
};

export interface UiPrefsSlice {
  activeView: ActiveView;
  toastMessage: string | null;
  discordConfig: DiscordConfig;
  isSetupModalOpen: boolean;
  uiMode: "signal" | "quant";
  audioAlertsMuted: boolean;
  toggleUiMode: () => void;
  setUiMode: (mode: "signal" | "quant") => void;
  setActiveView: (view: ActiveView) => void;
  setToastMessage: (msg: string | null) => void;
  setSetupModalOpen: (open: boolean) => void;
  setAudioAlertsMuted: (muted: boolean) => void;
  hydrateDiscordConfig: () => void;
  updateDiscordConfig: (cfg: Partial<DiscordConfig>) => void;
}

export interface ExecutionSlice {
  executionArmState: "PAPER" | "LOCKED";
  adminToken: string;
  serverActivePositions: Record<string, any>;
  serverClosedTrades: any[];
  serverTradeAlerts: any[];
  serverTradesLoaded: boolean;
  supervisorPolicy: SessionPlaybookPolicy | null;
  setAdminToken: (token: string) => void;
  setExecutionArmState: (mode: "PAPER" | "LOCKED") => void;
  toggleExecutionLock: (flattenPaper?: boolean) => Promise<void>;
  setServerTrades: (payload: {
    activePositions?: Record<string, any>;
    closedPositions?: any[];
    alerts?: any[];
    supervisorPolicy?: SessionPlaybookPolicy | null;
    loaded?: boolean;
  }) => void;
  fetchServerTrades: (ticker?: string, sessionDate?: string) => Promise<void>;
}

export interface MarketDataSlice {
  activeTicker: string;
  loadedTicker: string;
  dataSource: DataSourceType;
  isLoadingChain: boolean;
  lastUpdated: string;
  bookTimestamp: string | null;
  spotPrice: number;
  previousClose: number;
  impliedVolatility: number;
  strikeStep: number;
  extendedQuote: ExtendedQuoteInfo | null;
  expectedMoves: ExpectedMovesPayload | null;
  netMetrics: NetMetrics;
  allExpNetMetrics: NetMetrics;
  gammaLevels: GammaLevels;
  allExpGammaLevels: GammaLevels;
  gammaLevelsByFilter: Record<string, GammaLevels> | null;
  kingNode: KingNodeMetrics;
  allExpKingNode: KingNodeMetrics;
  kingByFilter: OptionsAnalyticsPayload["kingByFilter"] | null;
  chainExpirations: ExpirationColumnSpec[];
  chainStrikes: ComputedStrikeRow[];
  gridFilters: GridFilters;
  alerts: AlertItem[];
  intradayData: IntradayPoint[];
  flowGammaVwapData: FlowGammaVwapData | null;
  connectionStatus: "LIVE" | "SYNCING" | "RECONNECTING" | "OFFLINE";
  isStaleSnapshot: boolean;
  cboeSpotLagDollars: number | null;
  optionsCacheAgeSec: number | null;
  liveTickPrice: number | null;
  liveTickTimestamp: number;
  liveTickDirection: "up" | "down" | "flat";
  liveTickCount: number;
  liveTickMarketOpen: boolean | null;
  playbookPayload: PlaybookPayload | null;
  setLiveTick: (ticker: string, price: number, timestamp?: number, marketOpen?: boolean) => void;
  setPlaybookPayload: (payload: PlaybookPayload) => void;
  fetchPlaybook: () => Promise<void>;
  updatePlaybookWithSpot: (ticker: string, newSpot: number) => void;
  setTicker: (ticker: string) => void;
  setFlowGammaVwapData: (data: FlowGammaVwapData | null) => void;
  fetchFlowGammaVwap: (ticker?: string) => Promise<void>;
  updateSpot: (newSpot: number, timeLabel?: string) => void;
  updateGammaWalls: (walls: Partial<GammaLevels>) => void;
  updateKingNode: (partial: Partial<KingNodeMetrics>) => void;
  addAlert: (alert: { message: string; type: AlertType; timestamp?: string }) => void;
  setFilters: (filters: Partial<GridFilters>) => void;
  hydrateFromMarketData: (payload: OptionsAnalyticsPayload) => void;
  fetchOptionsChain: (
    ticker?: string,
    force?: boolean,
    showToastOnSimulated?: boolean
  ) => Promise<void>;
}

export type DashboardState = UiPrefsSlice & ExecutionSlice & MarketDataSlice;
