"use client";

import React from "react";
import type { GaiaIntradayCandle } from "@/app/api/gaia/route";
import {
  formatBookLevelValue,
  formatPct,
  type ExpFilterMode,
  type ExposureMode,
  type StrikeExposureColumn,
} from "@/components/gaia/math/gaiaDatasetBuilder";
import { cn } from "@/lib/utils";

export interface GaiaPreChartTelemetryStripProps {
  sigma1Move: number;
  activeCandle: GaiaIntradayCandle;
  activeBookCol: StrikeExposureColumn;
  headerBookCol: StrikeExposureColumn;
  exposureMode: ExposureMode;
  expFilter: ExpFilterMode;
  liveAllExpKingStrike: number;
  liveFilteredKingStrike: number;
  has0DteActive: boolean;
  nextExpShortDate: string;
  isSma34Bullish: boolean;
}

export const GaiaPreChartTelemetryStrip = React.memo(
  function GaiaPreChartTelemetryStrip({
    sigma1Move,
    activeCandle,
    activeBookCol,
    headerBookCol,
    exposureMode,
    expFilter,
    liveAllExpKingStrike,
    liveFilteredKingStrike,
    has0DteActive,
    nextExpShortDate,
    isSma34Bullish,
  }: GaiaPreChartTelemetryStripProps) {
    return (
      <div className="space-y-2 pt-0.5">
        {/* 1. Dual Pre-Chart King Pill Badges */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="bg-yellow-500/15 border border-yellow-500/80 text-[#fde047] rounded-full px-3.5 py-1 text-xs font-bold inline-flex items-center">
            All-exp King {liveAllExpKingStrike} ·{" "}
            {formatPct(headerBookCol.allExpKingConcPct)}%
          </span>
          {(exposureMode === "VEX" || exposureMode === "Combined") && (
            <span className="bg-amber-500/15 border border-amber-400/80 text-[#fde047] rounded-full px-3.5 py-1 text-xs font-bold inline-flex items-center">
              VEX King (multi-day) {liveAllExpKingStrike}
            </span>
          )}
          {(expFilter !== "ALL" ||
            liveAllExpKingStrike !== liveFilteredKingStrike) && (
            <span className="bg-[#151b28] border border-cyan-500/60 text-[#38bdf8] rounded-full px-3.5 py-1 text-xs font-bold inline-flex items-center">
              {expFilter === "ALL" || expFilter === "NEXT"
                ? has0DteActive
                  ? `0DTE King ${liveFilteredKingStrike} · ${formatPct(headerBookCol.filteredKingConcPct)}%`
                  : `Next exp King ${liveFilteredKingStrike}${nextExpShortDate ? ` (${nextExpShortDate})` : ""} · ${formatPct(headerBookCol.filteredKingConcPct)}%`
                : expFilter === "WEEK"
                  ? `Week King ${liveFilteredKingStrike} · ${formatPct(headerBookCol.filteredKingConcPct)}%`
                  : `${expFilter} King ${liveFilteredKingStrike} · ${formatPct(headerBookCol.filteredKingConcPct)}%`}
            </span>
          )}
          {liveAllExpKingStrike !== liveFilteredKingStrike &&
            ((headerBookCol.allExpKingConcPct < 15 &&
              headerBookCol.filteredKingConcPct >= 20) ||
              Math.abs(liveAllExpKingStrike - activeCandle.close) >
                sigma1Move * 1.05) && (
              <span className="bg-amber-950/50 border border-amber-500/50 text-amber-200 rounded-full px-3.5 py-1 text-[11px] font-semibold inline-flex items-center gap-1.5">
                <span className="text-amber-400 font-bold">
                  ⚠️ King Trap Guardrail:
                </span>
                <span>
                  All-exp {liveAllExpKingStrike} is distant (
                  {formatPct(headerBookCol.allExpKingConcPct)}% share) · Active
                  Intraday Pin is{" "}
                  <strong className="text-cyan-300">
                    ${liveFilteredKingStrike} (
                    {formatPct(headerBookCol.filteredKingConcPct)}%)
                  </strong>
                  {activeCandle.close >= activeCandle.sma34 &&
                  liveAllExpKingStrike < activeCandle.close
                    ? " — Avoid shorting HOD / deep OTM Puts above SMA34"
                    : ""}
                </span>
              </span>
            )}
        </div>

        {/* 2. Moving Average Readout Row */}
        <div className="text-[11px] font-mono tabular-nums flex flex-wrap items-center gap-4 text-slate-400">
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-3 h-[2px] bg-[#ffffff]" />
            <span>SMA 5 (D)</span>
            <span className="font-bold text-white">
              {activeCandle.sma5d.toFixed(2)}
            </span>
          </span>

          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-3 h-[2px] bg-[#14b8a6]" />
            <span>EMA 21 (D)</span>
            <span className="font-bold text-white">
              {activeCandle.ema21d.toFixed(2)}
            </span>
          </span>

          <span className="inline-flex items-center gap-1.5">
            <span
              className="inline-block w-3 h-[2px]"
              style={{
                backgroundColor: isSma34Bullish ? "#22c55e" : "#ef4444",
              }}
            />
            <span>SMA 34 (5m)</span>
            <span className="font-bold text-white">
              {activeCandle.sma34.toFixed(2)}
            </span>
          </span>

          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-3 h-[2px] bg-[#f97316]" />
            <span>SMA 55 (D)</span>
            <span className="font-bold text-white">
              {activeCandle.sma55d.toFixed(2)}
            </span>
          </span>
        </div>

        {/* 3. Active Candle Book Readout */}
        <div className="text-[11px] font-mono tabular-nums text-slate-400 flex flex-wrap items-center gap-x-2 gap-y-1">
          <span>{activeCandle.timeLabel}</span>
          <span>·</span>
          <span>
            Net {exposureMode}{" "}
            <strong className="text-white font-bold">
              {activeBookCol.netGexB >= 0 ? "+" : ""}
              {activeBookCol.netGexB.toFixed(2)}B
            </strong>
          </span>
          <span>·</span>
          <span className="inline-flex flex-wrap items-center gap-2">
            <span>{exposureMode} levels</span>
            {activeBookCol.topLevels.map((lvl, idx) => {
              const isKingLvl = idx === 0;
              const valFormatted = formatBookLevelValue(lvl.valueM);
              if (isKingLvl) {
                return (
                  <span key={lvl.strike} className="font-bold text-[#facc15]">
                    {lvl.strike} {valFormatted}
                  </span>
                );
              }
              return (
                <span key={lvl.strike} className="inline-flex items-center gap-1">
                  <strong className="text-white font-bold">{lvl.strike}</strong>
                  <span
                    className={cn(
                      "font-bold",
                      lvl.valueM >= 0 ? "text-[#22d3ee]" : "text-[#a855f7]"
                    )}
                  >
                    {valFormatted}
                  </span>
                </span>
              );
            })}
          </span>
          <span>·</span>
          <span>today&apos;s book</span>
        </div>

        {/* 4. Interactive Legend Row */}
        <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-4">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[#22d3ee] shadow-[0_0_8px_#22d3ee] inline-block" />
            <span>Positive γ</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[#a855f7] inline-block" />
            <span>Negative γ</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[#facc15] shadow-[0_0_8px_rgba(250,204,21,0.7)] inline-block" />
            <span>King</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[#fbbf24] inline-block" />
            <span>Zero Γ</span>
          </span>
          {expFilter !== "ALL" && (
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-full bg-[#38bdf8] inline-block" />
              <span>Filter</span>
            </span>
          )}
        </div>
      </div>
    );
  }
);
