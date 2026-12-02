import type { StateCreator } from "zustand";
import {
  DEFAULT_DISCORD_CONFIG,
  DEFAULT_DISCORD_WEBHOOK_URL,
  DISCORD_STORAGE_KEY,
  LEGACY_DISCORD_STORAGE_KEY,
  type DashboardState,
  type DiscordConfig,
  type UiPrefsSlice,
} from "@/store/slices/types";

export function getInitialDiscordConfig(): DiscordConfig {
  if (typeof window === "undefined") return DEFAULT_DISCORD_CONFIG;
  try {
    const saved =
      localStorage.getItem(DISCORD_STORAGE_KEY) ??
      localStorage.getItem(LEGACY_DISCORD_STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      const enabled = typeof parsed.enabled === "boolean" ? parsed.enabled : false;
      // Scrub any legacy plaintext webhookUrl persisted in browser storage
      if (typeof parsed.webhookUrl === "string" && parsed.webhookUrl.trim().length > 0) {
        localStorage.setItem(DISCORD_STORAGE_KEY, JSON.stringify({ enabled }));
        localStorage.removeItem(LEGACY_DISCORD_STORAGE_KEY);
      }
      return {
        webhookUrl: DEFAULT_DISCORD_WEBHOOK_URL,
        enabled,
      };
    }
  } catch {}
  return DEFAULT_DISCORD_CONFIG;
}

export const createUiPrefsSlice: StateCreator<
  DashboardState,
  [],
  [],
  UiPrefsSlice
> = (set) => ({
  activeView: "Heatmap",
  toastMessage: null,
  discordConfig: DEFAULT_DISCORD_CONFIG,
  isSetupModalOpen: false,
  uiMode: "signal",
  audioAlertsMuted: false,

  toggleUiMode: () =>
    set((state) => ({ uiMode: state.uiMode === "signal" ? "quant" : "signal" })),
  setUiMode: (mode) => set({ uiMode: mode }),
  setActiveView: (view) => set({ activeView: view }),
  setToastMessage: (msg) => set({ toastMessage: msg }),
  setSetupModalOpen: (open) => set({ isSetupModalOpen: open }),

  setAudioAlertsMuted: (muted) => {
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem("hyperion_audio_muted", muted ? "true" : "false");
      } catch {}
    }
    set({ audioAlertsMuted: muted });
  },

  hydrateDiscordConfig: () => {
    let muted = false;
    let sessionToken = "";
    if (typeof window !== "undefined") {
      try {
        muted = localStorage.getItem("hyperion_audio_muted") === "true";
        // Strictly sessionStorage / React memory only — NEVER read or write admin token in localStorage
        localStorage.removeItem("hyperion_admin_token");
        sessionToken = sessionStorage.getItem("hyperion_admin_token")?.trim() ?? "";
      } catch {}
    }
    set({
      discordConfig: getInitialDiscordConfig(),
      audioAlertsMuted: muted,
      adminToken: sessionToken,
    });
  },

  updateDiscordConfig: (cfg) => {
    set((state) => {
      const next = { ...state.discordConfig, ...cfg };
      if (typeof window !== "undefined") {
        try {
          // Never persist Discord webhook URLs (bearer credentials) in browser localStorage
          localStorage.setItem(
            DISCORD_STORAGE_KEY,
            JSON.stringify({ enabled: next.enabled })
          );
          localStorage.removeItem(LEGACY_DISCORD_STORAGE_KEY);
        } catch {}
      }
      return { discordConfig: next };
    });
  },
});
