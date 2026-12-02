"use client";

import React from "react";

export interface HudTimeTick {
  timestamp: number;
  x: number;
  shortLabel: string;
  fullLabel: string;
  isMajor: boolean;
  isRthOpen: boolean;
}

export interface HudRegimeSegment {
  path: string;
  regime: "CALL" | "PUT";
  opacity: number;
}

export interface FlowVwapBandsLayerProps {
  uid: string;
  padLeft: number;
  padTop: number;
  plotW: number;
  histBottom: number;
  timeTicks: HudTimeTick[];
  regimeSegments: HudRegimeSegment[];
  vwapLineD: string;
  lineD: string;
}

export const FlowVwapBandsLayer = React.memo(function FlowVwapBandsLayer({
  uid,
  padLeft,
  padTop,
  plotW,
  histBottom,
  timeTicks,
  regimeSegments,
  vwapLineD,
  lineD,
}: FlowVwapBandsLayerProps) {
  return (
    <>
      {/* Vertical Time Milestone Guides (cutting across all panes for clear timing) */}
      {timeTicks.map((t, idx) => {
        if (t.x < padLeft || t.x > padLeft + plotW + 2) return null;
        return (
          <line
            key={`time-guide-${idx}`}
            x1={t.x}
            y1={padTop}
            x2={t.x}
            y2={histBottom}
            stroke={t.isRthOpen ? "#2dd4bf" : "#1e293b"}
            strokeWidth={t.isRthOpen ? 1.5 : 1}
            strokeDasharray={t.isRthOpen ? "none" : "3 5"}
            opacity={t.isRthOpen ? 0.75 : 0.6}
          />
        );
      })}

      {/* Dynamic Regime Area Shading Underneath Price Curve */}
      {regimeSegments.map((seg, idx) => (
        <path
          key={`seg-${idx}`}
          d={seg.path}
          fill={
            seg.regime === "CALL"
              ? `url(#cyan-regime-${uid})`
              : `url(#red-regime-${uid})`
          }
          opacity={seg.opacity}
        />
      ))}

      {/* Flow VWAP Trajectory (Orange Smooth Curve) */}
      <path
        d={vwapLineD}
        fill="none"
        stroke="#f59e0b"
        strokeWidth="1.6"
        strokeDasharray="4 3"
        opacity="0.8"
      />

      {/* Glowing White Price Trajectory Line */}
      <path
        d={lineD}
        fill="none"
        stroke="#ffffff"
        strokeWidth="2.4"
        strokeLinejoin="round"
        strokeLinecap="round"
        filter={`url(#white-glow-${uid})`}
      />
    </>
  );
});
