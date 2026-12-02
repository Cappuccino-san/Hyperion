"use client";

import React from "react";
import { toEpochSec } from "@/lib/gaiaSessionGuards";

export interface FluxHistogramPoint {
  timestamp: number;
  etMins: number;
  baseX: number;
  histValue: number;
  ts?: number;
  startSec?: number;
}

export interface FluxHistogramLayerProps {
  uid: string;
  padLeft: number;
  plotW: number;
  histTop: number;
  histZeroY: number;
  histHalfH: number;
  totalSessionSlots: number;
  currentXScale: number;
  effectiveReplayTsSec: number;
  points: FluxHistogramPoint[];
}

export const FluxHistogramLayer = React.memo(function FluxHistogramLayer({
  uid,
  padLeft,
  plotW,
  histTop,
  histZeroY,
  histHalfH,
  totalSessionSlots,
  currentXScale,
  effectiveReplayTsSec,
  points,
}: FluxHistogramLayerProps) {
  const latestActualRaw =
    points.length > 0 ? Number(points[points.length - 1]?.timestamp ?? 0) : 0;
  const latestActualSec = latestActualRaw > 0 ? toEpochSec(latestActualRaw) : 0;
  const nowSec =
    effectiveReplayTsSec > 0
      ? effectiveReplayTsSec
      : Math.floor(Date.now() / 1000);
  const slotW = (plotW / Math.max(1, totalSessionSlots)) * currentXScale;
  const barW = Math.max(2.4, slotW - 2.0);

  return (
    <g>
      {/* Zero Axis */}
      <line
        x1={padLeft}
        y1={histZeroY}
        x2={padLeft + plotW}
        y2={histZeroY}
        stroke="rgba(255, 255, 255, 0.18)"
        strokeWidth="1"
      />

      <text
        x={padLeft}
        y={histTop - 6}
        fill="rgba(255, 255, 255, 0.5)"
        fontSize="9"
        fontFamily="monospace"
        letterSpacing="0.15em"
      >
        BOUNDARY FLUX (J_NET / PE)
      </text>

      <g clipPath={`url(#plot-clip-${uid})`}>
        {points.map((pt, i) => {
          const rawSlotTs = Number(pt.ts ?? pt.timestamp ?? pt.startSec ?? 0);
          const normSlotTs = rawSlotTs > 0 ? toEpochSec(rawSlotTs) : 0;
          const slotIsFuture =
            normSlotTs > 0 &&
            (normSlotTs > nowSec ||
              (latestActualSec > 0 && normSlotTs > latestActualSec));
          if (pt.baseX < padLeft || pt.baseX > padLeft + plotW + 2) return null;
          const val = pt.histValue;
          const barH = Math.max(2, Math.abs(val) * histHalfH);
          const isPos = val >= 0;
          const y = isPos ? histZeroY - barH : histZeroY;
          const col = slotIsFuture
            ? "rgba(148, 163, 184, 0.25)"
            : isPos
              ? "#00F5D4"
              : "#FF2A55";
          const isExtendedHours = pt.etMins < 570 || pt.etMins >= 960;
          const baseOp = slotIsFuture
            ? 0.22
            : Math.max(0.45, Math.min(0.95, 0.45 + Math.abs(val) * 0.5));
          const op =
            !slotIsFuture && isExtendedHours
              ? Number((baseOp * 0.55).toFixed(2))
              : baseOp;

          return (
            <rect
              key={`hist-${i}`}
              x={pt.baseX - barW / 2}
              y={y}
              width={barW}
              height={barH}
              rx="1"
              fill={col}
              fillOpacity={op}
            />
          );
        })}
      </g>
    </g>
  );
});
