"use client";

import React from "react";
import type {
  GaiaExpirationInfo,
  GaiaSessionOption,
} from "@/app/api/gaia/route";
import type {
  ExpFilterMode,
  ExposureMode,
} from "@/components/gaia/math/gaiaDatasetBuilder";
import { cn } from "@/lib/utils";

export interface GaiaControlHeaderProps {
  atlasPalette: "ice" | "polarity";
  onAtlasPaletteChange: (palette: "ice" | "polarity") => void;
  guideExpanded: boolean;
  onToggleGuide: () => void;
  sessionHeaderText: string;
  sessionOptions: GaiaSessionOption[];
  selectedSessionValue: string;
  onSessionChange: (isoDate: string) => void;
  tickerInput: string;
  onTickerInputChange: (val: string) => void;
  loadedTicker: string;
  isLoading: boolean;
  onLoadTicker: (e?: React.FormEvent) => void;
  exposureMode: ExposureMode;
  onExposureModeChange: (mode: ExposureMode) => void;
  expFilter: ExpFilterMode;
  nextExpPillLabel: string;
  selectedDateExp: string;
  expirationOptions: GaiaExpirationInfo[];
  onSelectExpPill: (id: string) => void;
  onSelectDateExp: (val: string) => void;
  fluxFocusMode: boolean;
  onToggleFluxFocusMode: () => void;
  onFrameRthCorridor: () => void;
  onResetView: () => void;
  showAutoWidthReset: boolean;
  onAutoWidthReset: () => void;
  scopePreset: "focus" | "tactical" | "cone";
  onSelectScopePreset: (preset: "focus" | "tactical" | "cone") => void;
  yScale: number;
  isZoomedOrPanned: boolean;
  onZoomOut: () => void;
  onResetZoom: () => void;
  onZoomIn: () => void;
  errorMsg: string | null;
  onRetryLiveFeed: () => void;
}

export const GaiaControlHeader = React.memo(function GaiaControlHeader({
  atlasPalette,
  onAtlasPaletteChange,
  guideExpanded,
  onToggleGuide,
  sessionHeaderText,
  sessionOptions,
  selectedSessionValue,
  onSessionChange,
  tickerInput,
  onTickerInputChange,
  loadedTicker,
  isLoading,
  onLoadTicker,
  exposureMode,
  onExposureModeChange,
  expFilter,
  nextExpPillLabel,
  selectedDateExp,
  expirationOptions,
  onSelectExpPill,
  onSelectDateExp,
  fluxFocusMode,
  onToggleFluxFocusMode,
  onFrameRthCorridor,
  onResetView,
  showAutoWidthReset,
  onAutoWidthReset,
  scopePreset,
  onSelectScopePreset,
  yScale,
  isZoomedOrPanned,
  onZoomOut,
  onResetZoom,
  onZoomIn,
  errorMsg,
  onRetryLiveFeed,
}: GaiaControlHeaderProps) {
  const isSameTickerLoading =
    isLoading && (tickerInput.trim().toUpperCase() || "SPY") === loadedTicker;

  return (
    <>
      {/* 2A. Section Title & Scheme Selector */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-xl font-bold text-white tracking-tight">Gaia</h1>

            {/* Scheme Selector: Ice (Skylit) vs Polarity (GEX/VEX) */}
            <div className="bg-[#101520] border border-[#1e2638] rounded-xl p-0.5 flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => onAtlasPaletteChange("ice")}
                className={cn(
                  "px-3 py-1 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5",
                  atlasPalette === "ice"
                    ? "bg-gradient-to-r from-teal-500/25 via-sky-500/20 to-indigo-500/25 border border-teal-400/60 text-white font-bold shadow-[0_0_10px_rgba(45,212,191,0.2)]"
                    : "text-slate-400 hover:text-white"
                )}
              >
                <span>❄ Ice (Skylit)</span>
              </button>
              <button
                type="button"
                onClick={() => onAtlasPaletteChange("polarity")}
                className={cn(
                  "px-3 py-1 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5",
                  atlasPalette === "polarity"
                    ? "bg-gradient-to-r from-teal-500/25 via-sky-500/20 to-indigo-500/25 border border-teal-400/60 text-white font-bold shadow-[0_0_10px_rgba(45,212,191,0.2)]"
                    : "text-slate-400 hover:text-white"
                )}
              >
                <span>⚡ Polarity (GEX/VEX)</span>
              </button>
            </div>
          </div>

          <button
            type="button"
            onClick={onToggleGuide}
            className="text-xs font-bold text-[#38bdf8] hover:text-sky-300 transition cursor-pointer flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[#101520] border border-[#1e2638]"
          >
            <span>? How to read Gaia</span>
          </button>
        </div>

        {guideExpanded && (
          <div className="bg-[#101520] border border-[#1e2638] rounded-xl px-4 pb-4 pt-3 grid grid-cols-1 md:grid-cols-[165px_1fr] gap-y-2.5 gap-x-4 text-xs leading-relaxed">
            <div className="font-bold text-white">Candles &amp; Flow VWAP</div>
            <div className="text-slate-300">
              Regular session (09:30–16:00 ET, or 13:00 ET on NYSE half-days) in causal 5-minute candles overlaid with Spectral PDE Flow-VWAP, dynamic &plusmn;1&sigma;/&plusmn;2&sigma; dispersion bands, and 5m SMA(34).
            </div>

            <div className="font-bold text-white">Right-Gutter GEX/VEX</div>
            <div className="text-slate-300">
              The right-hand outlook gutter renders live horizontal strike exposure bars (
              <span className="text-cyan-300 font-semibold">+GEX/+VEX</span> in cyan,{" "}
              <span className="text-purple-300 font-semibold">-GEX/-VEX</span> in purple,{" "}
              <span className="text-amber-300 font-semibold">King</span> in gold) inside the dashed &plusmn;1&sigma; daily Expected-Move bracket.
            </div>

            <div className="font-bold text-white">MTF Divergence</div>
            <div className="text-slate-300">
              Non-repainting 3-left / 3-right pivot confirmation on SPY, QQQ, SPXW, and IWM:{" "}
              <span className="text-[#22c55e] font-bold">BULL</span> when price prints a lower low while both RSI(14) and MACD(12,26,9) histogram print higher lows;{" "}
              <span className="text-[#ef4444] font-bold">BEAR</span> on a higher high with lower highs on both oscillators.
            </div>

            <div className="font-bold text-white">Execution Markers</div>
            <div className="text-slate-300">
              Authoritative server <span className="text-emerald-300 font-semibold">BTO</span> /{" "}
              <span className="text-amber-300 font-semibold">STC</span> markers reflect Paper/Shadow single-contract sniper entries (09:35–14:30 ET) and mandatory 15:55 ET (12:55 ET half-day) MOC exits.
            </div>
          </div>
        )}
      </div>

      {/* 2B. Session Context & Ticker Loader Bar */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400 font-mono">
          <span>{sessionHeaderText}</span>
          {sessionOptions.length > 0 && (
            <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-400">
              <span>Session:</span>
              <select
                aria-label="Select trading session"
                value={selectedSessionValue}
                onChange={(e) => onSessionChange(e.target.value)}
                className="bg-[#101520] border border-[#1e2638] rounded-md px-2 py-0.5 text-[11px] font-mono text-slate-300 focus:outline-none focus:border-[#38bdf8]"
              >
                {sessionOptions.map((s) => (
                  <option key={s.isoDate} value={s.isoDate}>
                    {s.isoDate}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        <form
          onSubmit={onLoadTicker}
          className="bg-[#101520] border border-[#1e2638] rounded-xl p-1.5 flex items-center justify-between"
        >
          <input
            type="text"
            value={tickerInput}
            onChange={(e) => onTickerInputChange(e.target.value.toUpperCase())}
            placeholder="SPY"
            aria-label="Ticker symbol"
            className="bg-transparent text-white font-bold text-sm px-3 py-1 focus:outline-none flex-1 uppercase font-sans"
          />
          <button
            type="submit"
            disabled={isSameTickerLoading}
            className="bg-gradient-to-r from-[#38bdf8] to-[#818cf8] text-[#090d16] font-bold text-xs px-5 py-2 rounded-lg hover:opacity-95 transition cursor-pointer disabled:opacity-50"
          >
            {isSameTickerLoading ? "Loading..." : "Load"}
          </button>
        </form>
      </div>

      {/* 2C. Horizontal Pill Filter Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        {/* 1. Exposure Mode Group */}
        <div className="bg-[#151b28] border border-[#232d42] rounded-full p-1 flex items-center gap-1">
          {(["GEX", "VEX", "Combined"] as const).map((mode) => {
            const active = exposureMode === mode;
            return (
              <button
                key={mode}
                type="button"
                onClick={() => onExposureModeChange(mode)}
                className={cn(
                  "px-3.5 py-1 text-xs rounded-full transition cursor-pointer",
                  active
                    ? "bg-gradient-to-r from-[#38bdf8] to-[#818cf8] text-[#090d16] font-bold"
                    : "text-slate-300 hover:text-white"
                )}
              >
                {mode}
              </button>
            );
          })}
        </div>

        {/* 2. Expiration Filter Group */}
        <div className="bg-[#151b28] border border-[#232d42] rounded-full p-1 flex items-center gap-1">
          {[
            { id: "ALL", label: "All exp" },
            { id: "NEXT", label: nextExpPillLabel },
            { id: "WEEK", label: "This week" },
          ].map((item) => {
            const active = expFilter === item.id && selectedDateExp === "";
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectExpPill(item.id)}
                className={cn(
                  "px-3.5 py-1 text-xs rounded-full transition cursor-pointer",
                  active
                    ? "bg-gradient-to-r from-[#38bdf8] to-[#818cf8] text-[#090d16] font-bold"
                    : "text-slate-300 hover:text-white"
                )}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {/* 3. Date Dropdown Pill */}
        <div className="relative inline-flex items-center">
          <select
            aria-label="Filter by expiration date"
            value={selectedDateExp}
            onChange={(e) => onSelectDateExp(e.target.value)}
            className={cn(
              "appearance-none bg-[#151b28] border border-[#232d42] rounded-full pl-3.5 pr-7 py-1.5 text-xs cursor-pointer focus:outline-none",
              selectedDateExp
                ? "text-[#38bdf8] font-bold border-[#38bdf8]/60"
                : "text-slate-200 hover:text-white"
            )}
          >
            <option value="">Date</option>
            {expirationOptions.map((exp) => (
              <option key={exp.isoDate} value={exp.dateLabel}>
                {exp.dateLabel}
              </option>
            ))}
          </select>
          <span className="pointer-events-none absolute right-2.5 text-[10px] text-slate-400">
            ▾
          </span>
        </div>

        {/* Flux Focus Viewport Mode Toggle */}
        <button
          type="button"
          onClick={onToggleFluxFocusMode}
          className={cn(
            "rounded-full px-3 py-1.5 text-xs font-mono font-bold tracking-wider transition border cursor-pointer flex items-center gap-1.5",
            fluxFocusMode
              ? "bg-amber-500/20 text-amber-300 border-amber-400/50 shadow-[0_0_10px_rgba(245,158,11,0.25)]"
              : "bg-[#151b28] text-slate-400 border-[#232d42] hover:text-white"
          )}
          title="Toggle Full-Width Flux Corridor (88% Price Action Space) vs Expanded Outlook Cone"
        >
          <span
            className={cn(
              "w-2 h-2 rounded-full",
              fluxFocusMode ? "bg-amber-400 animate-pulse" : "bg-slate-500"
            )}
          />
          {fluxFocusMode ? "⚡ FLUX CORRIDOR: 88%" : "OUTLOOK CONE: EXPANDED"}
        </button>

        {/* 6. RTH Corridor (9:30-4:00) & Reset View Pills */}
        <button
          type="button"
          onClick={onFrameRthCorridor}
          title="Frame exact 9:30 AM – 4:00 PM ET RTH corridor between boundary lines"
          className="bg-[#151b28] border border-[#2dd4bf]/45 text-[#2dd4bf] hover:bg-[#2dd4bf]/15 rounded-full px-3.5 py-1.5 text-xs font-mono font-bold transition cursor-pointer"
        >
          RTH (9:30-4:00)
        </button>

        {/* 6b. Reset View Pill */}
        <button
          type="button"
          onClick={onResetView}
          className="bg-[#151b28] border border-[#232d42] text-slate-300 hover:text-white rounded-full px-3.5 py-1.5 text-xs transition cursor-pointer"
        >
          Reset view
        </button>

        {/* Auto Width Reset Pill */}
        {showAutoWidthReset && (
          <button
            type="button"
            onClick={onAutoWidthReset}
            title="Reset horizontal width and divider back to default"
            className="bg-cyan-500/20 border border-cyan-400/50 text-cyan-300 hover:bg-cyan-500/30 rounded-full px-3.5 py-1.5 text-xs font-bold transition cursor-pointer"
          >
            Auto Width (100%)
          </button>
        )}

        {/* 7. Window Scope Presets (Focus | Tactical | Cone 2σ) */}
        <div className="bg-[#151b28] border border-[#232d42] rounded-full p-1 flex items-center gap-1 font-mono text-xs">
          <button
            type="button"
            onClick={() => onSelectScopePreset("focus")}
            title="Focus: Tight view centered on intraday candle action"
            className={cn(
              "px-3 py-1 text-xs rounded-full transition cursor-pointer font-bold",
              scopePreset === "focus"
                ? "bg-gradient-to-r from-[#38bdf8] to-[#818cf8] text-[#090d16]"
                : "text-slate-300 hover:text-white"
            )}
          >
            Focus
          </button>
          <button
            type="button"
            onClick={() => onSelectScopePreset("tactical")}
            title="Tactical: Intraday candles + 1σ expected-move range"
            className={cn(
              "px-3 py-1 text-xs rounded-full transition cursor-pointer font-bold",
              scopePreset === "tactical"
                ? "bg-gradient-to-r from-[#38bdf8] to-[#818cf8] text-[#090d16]"
                : "text-slate-300 hover:text-white"
            )}
          >
            Tactical (1σ)
          </button>
          <button
            type="button"
            onClick={() => onSelectScopePreset("cone")}
            title="Cone: Full options board with ±2σ expected-move cone"
            className={cn(
              "px-3 py-1 text-xs rounded-full transition cursor-pointer font-bold",
              scopePreset === "cone"
                ? "bg-gradient-to-r from-[#38bdf8] to-[#818cf8] text-[#090d16]"
                : "text-slate-300 hover:text-white"
            )}
          >
            Cone (2σ)
          </button>
        </div>

        {/* 8. Zoom & Scale Adjustments */}
        <div className="flex items-center gap-0.5 bg-[#151b28] border border-[#232d42] rounded-full p-0.5 font-mono text-xs">
          <button
            type="button"
            onClick={onZoomOut}
            title="Zoom Out (Expand Price Range)"
            className="w-6 h-6 flex items-center justify-center rounded-full text-slate-300 hover:text-white hover:bg-white/10 transition cursor-pointer font-bold"
          >
            −
          </button>
          <button
            type="button"
            onClick={onResetZoom}
            title="Auto-Fit / Reset Zoom Scale (Double-click canvas)"
            className={cn(
              "px-2.5 py-0.5 rounded-full text-[11px] font-bold transition cursor-pointer",
              isZoomedOrPanned
                ? "bg-cyan-500/20 text-cyan-300 border border-cyan-400/40"
                : "text-slate-400 hover:text-white"
            )}
          >
            {(yScale * 100).toFixed(0)}%
          </button>
          <button
            type="button"
            onClick={onZoomIn}
            title="Zoom In (Focus on Candlesticks)"
            className="w-6 h-6 flex items-center justify-center rounded-full text-slate-300 hover:text-white hover:bg-white/10 transition cursor-pointer font-bold"
          >
            +
          </button>
        </div>
      </div>

      {/* Error State if Live Feed Fails */}
      {errorMsg && (
        <div className="bg-red-950/40 border border-red-500/40 rounded-xl px-4 py-3 text-xs text-red-200 flex items-center justify-between">
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={onRetryLiveFeed}
            className="px-3 py-1 rounded-md bg-red-500/20 hover:bg-red-500/30 text-red-100 font-semibold cursor-pointer"
          >
            Retry Live Feed
          </button>
        </div>
      )}
    </>
  );
});
