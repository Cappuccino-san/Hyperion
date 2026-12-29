import type { StateCreator } from "zustand";
import { buildAdminJsonHeaders } from "@/lib/utils";
import type { DashboardState, ExecutionSlice } from "@/store/slices/types";

let serverTradesAbortCtrl: AbortController | null = null;
let serverTradesReqSeq = 0;

export function abortInFlightServerTrades(): void {
  serverTradesAbortCtrl?.abort();
}

export const createExecutionSlice: StateCreator<
  DashboardState,
  [],
  [],
  ExecutionSlice
> = (set, get) => ({
  executionArmState: "PAPER",
  adminToken: "",
  serverActivePositions: {},
  serverClosedTrades: [],
  serverTradeAlerts: [],
  serverTradesLoaded: false,
  supervisorPolicy: null,

  setAdminToken: (token) => {
    const trimmed = token.trim();
    if (typeof window !== "undefined") {
      try {
        localStorage.removeItem("hyperion_admin_token");
        if (trimmed) {
          sessionStorage.setItem("hyperion_admin_token", trimmed);
        } else {
          sessionStorage.removeItem("hyperion_admin_token");
        }
      } catch {}
    }
    set({ adminToken: trimmed });
  },

  setExecutionArmState: (mode) => set({ executionArmState: mode }),

  setServerTrades: (payload) =>
    set((state) => ({
      serverActivePositions: payload.activePositions ?? {},
      serverClosedTrades: payload.closedPositions ?? [],
      serverTradeAlerts: payload.alerts ?? [],
      serverTradesLoaded: payload.loaded ?? true,
      supervisorPolicy:
        payload.supervisorPolicy !== undefined
          ? payload.supervisorPolicy
          : state.supervisorPolicy,
    })),

  fetchServerTrades: async (ticker, sessionDate) => {
    const targetTicker = (ticker || get().activeTicker || "SPY").toUpperCase();
    serverTradesAbortCtrl?.abort();
    const ctrl = new AbortController();
    serverTradesAbortCtrl = ctrl;
    const reqId = ++serverTradesReqSeq;
    const dateParam =
      sessionDate && /^\d{4}-\d{2}-\d{2}$/.test(sessionDate)
        ? `&date=${encodeURIComponent(sessionDate)}`
        : "";
    try {
      const res = await fetch(
        `/api/signals?ticker=${encodeURIComponent(targetTicker)}&scope=all${dateParam}`,
        { cache: "no-store", keepalive: true, signal: ctrl.signal }
      );
      if (
        ctrl.signal.aborted ||
        reqId !== serverTradesReqSeq ||
        get().activeTicker.toUpperCase() !== targetTicker
      ) {
        return;
      }
      if (res.ok) {
        const data = await res.json();
        if (
          ctrl.signal.aborted ||
          reqId !== serverTradesReqSeq ||
          get().activeTicker.toUpperCase() !== targetTicker
        ) {
          return;
        }
        set({
          serverActivePositions: data?.activePositions ?? {},
          serverClosedTrades: data?.closedPositions ?? [],
          serverTradeAlerts: data?.alerts ?? [],
          serverTradesLoaded: true,
          supervisorPolicy: data?.supervisorPolicy ?? null,
          ...(typeof data?.executionLocked === "boolean"
            ? { executionArmState: data.executionLocked ? "LOCKED" : "PAPER" }
            : {}),
        });
      }
    } catch {
      // silent fallback
    }
  },

  toggleExecutionLock: async (flattenPaper = false) => {
    const current = get().executionArmState;
    const token = get().adminToken.trim();
    const locking = flattenPaper ? true : current !== "LOCKED";
    const action = flattenPaper
      ? "FLATTEN_PAPER_POSITIONS"
      : locking
        ? "EMERGENCY_LOCK"
        : "UNLOCK_EXECUTION";
    try {
      const res = await fetch("/api/signals", {
        method: "POST",
        headers: buildAdminJsonHeaders(token),
        body: JSON.stringify({ action }),
      });
      if (res.status === 401 || res.status === 403) {
        const errData = await res.json().catch(() => null);
        set({
          isSetupModalOpen: true,
          toastMessage:
            errData?.error ||
            "Admin token required (HTTP 401/403) — enter session token in Setup",
        });
        return;
      }
      if (res.ok) {
        const data = await res.json();
        const isLocked = Boolean(data?.executionLocked);
        const flattened = Array.isArray(data?.flattenedTickers) ? data.flattenedTickers : [];
        set({
          executionArmState: isLocked ? "LOCKED" : "PAPER",
          toastMessage: flattenPaper
            ? flattened.length > 0
              ? `LOCKED · Paper positions flattened: ${flattened.join(", ")}`
              : "LOCKED · No open paper positions to flatten"
            : isLocked
              ? "EXECUTION LOCKED · Stand-Aside safety engaged (Paper/Shadow)"
              : "PAPER / SHADOW MODE resumed",
        });
        void get().fetchServerTrades(get().activeTicker);
      } else {
        set({ toastMessage: `Failed to toggle execution lock (HTTP ${res.status})` });
      }
    } catch {
      set({ toastMessage: "Failed to toggle execution lock" });
    }
  },
});
