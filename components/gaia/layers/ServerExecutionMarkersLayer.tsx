"use client";

import React from "react";

export interface HudFallbackMarker {
  id: string;
  x: number;
  y: number;
  isCall: boolean;
  isPending?: boolean;
  isOpen?: boolean;
  mfePoints: number;
  label: string;
  price: number;
}

export interface HudServerTradeMarker {
  id: string;
  contractType: "CALL" | "PUT";
  pnlOptionPct?: number;
  entryX: number;
  entryY: number;
  entryHighY: number;
  entryLowY: number;
  isClosed: boolean;
  exitX: number;
  exitY: number;
  exitHighY: number;
  exitLowY: number;
}

export interface ServerExecutionMarkersLayerProps {
  uid: string;
  padLeft: number;
  padRight: number;
  padTop: number;
  svgWidth: number;
  chartBottom: number;
  markers: HudFallbackMarker[];
  svgServerTradeMarkers: HudServerTradeMarker[];
  hasAuthoritativeTradeOverlay: boolean;
}

export const ServerExecutionMarkersLayer = React.memo(
  function ServerExecutionMarkersLayer({
    uid,
    padLeft,
    padRight,
    padTop,
    svgWidth,
    chartBottom,
    markers,
    svgServerTradeMarkers,
    hasAuthoritativeTradeOverlay,
  }: ServerExecutionMarkersLayerProps) {
    const occupiedSvgPills: Array<{ x: number; y: number; w: number; h: number }> = [];
    const placeSvgPill = (
      x: number,
      rawY: number,
      w: number,
      h: number,
      preferUp: boolean
    ): number => {
      const minY = padTop + 2;
      const maxY = chartBottom - h - 2;
      const collides = (cy: number) =>
        occupiedSvgPills.some(
          (r) =>
            x < r.x + r.w + 3 &&
            x + w + 3 > r.x &&
            cy < r.y + r.h + 2 &&
            cy + h + 2 > r.y
        );
      const clamped = Math.max(minY, Math.min(maxY, rawY));
      if (!collides(clamped)) {
        occupiedSvgPills.push({ x, y: clamped, w, h });
        return clamped;
      }
      const step = h + 4;
      for (let k = 1; k <= 6; k++) {
        const first = Math.max(
          minY,
          Math.min(maxY, clamped + (preferUp ? -k : k) * step)
        );
        if (!collides(first)) {
          occupiedSvgPills.push({ x, y: first, w, h });
          return first;
        }
        const second = Math.max(
          minY,
          Math.min(maxY, clamped + (preferUp ? k : -k) * step)
        );
        if (!collides(second)) {
          occupiedSvgPills.push({ x, y: second, w, h });
          return second;
        }
      }
      occupiedSvgPills.push({ x, y: clamped, w, h });
      return clamped;
    };

    return (
      <>
        {/* Pinned Intraday Trade Markers (fallback only when no authoritative server trade overlay) */}
        {(svgServerTradeMarkers.length > 0 ? [] : markers).map((m) => {
          if (m.x < padLeft - 20 || m.x > svgWidth - padRight + 20) return null;
          if (hasAuthoritativeTradeOverlay) return null;
          const isCall = m.isCall;
          const isPending = m.isPending ?? false;
          const isOpen = m.isOpen ?? false;
          const showBadgeCallout = isPending || isOpen;
          const markerColor = isCall ? "#00F5D4" : "#FF2A55";
          const excursionText =
            m.mfePoints >= 0.2 ? ` +$${m.mfePoints.toFixed(1)}` : "";
          const badgeY = isCall
            ? Math.min(chartBottom - 12, m.y + 26)
            : Math.max(padTop + 14, m.y - 28);
          const badgeWidth = isPending ? 116 : m.mfePoints >= 0.2 ? 104 : 88;

          return (
            <g key={m.id} className="cursor-pointer" opacity={isPending ? 0.8 : 1.0}>
              <g transform={`translate(${m.x.toFixed(1)}, ${m.y.toFixed(1)})`}>
                {isCall ? (
                  <>
                    <polygon
                      points="0,-15 -6.5,-3 6.5,-3"
                      fill={markerColor}
                      filter={`url(#white-glow-${uid})`}
                    />
                    <path
                      d="M -5 7 L -1.5 11 L 6 3"
                      fill="none"
                      stroke="#00F5D4"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </>
                ) : (
                  <>
                    <polygon
                      points="0,15 -6.5,3 6.5,3"
                      fill={markerColor}
                      filter={`url(#white-glow-${uid})`}
                    />
                    <path
                      d="M -5 -7 L -1.5 -11 L 6 -3"
                      fill="none"
                      stroke="#FF2A55"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </>
                )}
              </g>

              {showBadgeCallout && (
                <g transform={`translate(${m.x.toFixed(1)}, ${badgeY.toFixed(1)})`}>
                  <rect
                    x={-badgeWidth / 2}
                    y={-10}
                    width={badgeWidth}
                    height={20}
                    rx={4}
                    fill="rgba(9, 13, 22, 0.92)"
                    stroke={markerColor}
                    strokeWidth={1.2}
                    strokeDasharray={isPending ? "3 3" : undefined}
                    filter={`url(#white-glow-${uid})`}
                  />
                  <text
                    x={0}
                    y={-0.5}
                    textAnchor="middle"
                    fill={markerColor}
                    fontSize="8.5"
                    fontWeight="800"
                    fontFamily="monospace"
                  >
                    {isCall ? "▲ " : "▼ "}
                    {m.label}
                  </text>
                  <text
                    x={0}
                    y={7.5}
                    textAnchor="middle"
                    fill="#ffffff"
                    fontSize="7.5"
                    fontWeight="700"
                    fontFamily="monospace"
                  >
                    ${m.price.toFixed(2)}
                    {excursionText && (
                      <tspan fill={isCall ? "#00F5D4" : "#F59E0B"}>
                        {excursionText}
                      </tspan>
                    )}
                  </text>
                </g>
              )}
            </g>
          );
        })}

        {/* Authoritative Server BTO / STC Execution Markers, Trajectory Line & De-Collided PnL Pill Badges */}
        {svgServerTradeMarkers.map((st) => {
          const isPut = st.contractType === "PUT";
          const btoColor = isPut ? "#ef4444" : "#10b981";
          const btoLabel = isPut ? "BTO PUT" : "BTO CALL";
          const pnlPct = st.pnlOptionPct ?? 0;
          const isProfit = pnlPct >= 0;
          const stcColor = isProfit ? "#10b981" : "#ef4444";
          const stcFill = isProfit
            ? "rgba(16, 185, 129, 0.22)"
            : "rgba(239, 68, 68, 0.22)";
          const stcText = `STC ${pnlPct >= 0 ? "+" : ""}${Math.round(pnlPct)}%`;
          const stcBadgeW = Math.max(86, stcText.length * 8.5 + 16);

          const btoTipY = isPut
            ? Math.max(padTop + 18, st.entryHighY - 6)
            : Math.min(chartBottom - 18, st.entryLowY + 6);
          const btoPillX = Math.max(
            padLeft + 2,
            Math.min(svgWidth - padRight - 62, st.entryX - 30)
          );
          const rawBtoPillY = isPut
            ? Math.max(padTop + 2, btoTipY - 26)
            : Math.min(chartBottom - 18, btoTipY + 12);
          const btoPillY = placeSvgPill(btoPillX, rawBtoPillY, 60, 15, isPut);

          const stcHasClearanceBelow = st.exitLowY + 22 <= chartBottom;
          const stcTipY = isPut
            ? stcHasClearanceBelow
              ? st.exitLowY + 6
              : Math.max(padTop + 20, st.exitHighY - 6)
            : Math.max(padTop + 20, st.exitHighY - 6);
          const rawBadgeX = st.exitX + 9;
          const stcBadgeX =
            rawBadgeX + stcBadgeW > svgWidth - padRight
              ? Math.max(padLeft + 4, st.exitX - stcBadgeW - 6)
              : rawBadgeX;
          const rawStcBadgeY = isPut
            ? stcHasClearanceBelow
              ? Math.min(chartBottom - 20, stcTipY + 2)
              : Math.max(padTop + 4, stcTipY - 20)
            : Math.max(padTop + 4, stcTipY - 20);
          const stcBadgeY = st.isClosed
            ? placeSvgPill(
                stcBadgeX,
                rawStcBadgeY,
                stcBadgeW,
                18,
                !isPut || !stcHasClearanceBelow
              )
            : rawStcBadgeY;

          return (
            <g key={`srv-trade-${st.id}`}>
              {/* Dotted Trajectory Connector Line */}
              <line
                x1={st.entryX}
                y1={st.entryY}
                x2={st.exitX}
                y2={st.exitY}
                stroke={st.isClosed ? stcColor : btoColor}
                strokeWidth="1.75"
                strokeDasharray="4 4"
                opacity="0.82"
              />
              <circle cx={st.entryX} cy={st.entryY} r="3" fill={btoColor} />
              {st.isClosed && (
                <circle cx={st.exitX} cy={st.exitY} r="3" fill={stcColor} />
              )}

              {/* BTO Entry Triangle & Label */}
              {st.entryX >= padLeft - 20 &&
                st.entryX <= svgWidth - padRight + 20 && (
                  <g>
                    <polygon
                      points={
                        isPut
                          ? `${st.entryX},${btoTipY} ${st.entryX - 6.5},${btoTipY - 9.5} ${st.entryX + 6.5},${btoTipY - 9.5}`
                          : `${st.entryX},${btoTipY} ${st.entryX - 6.5},${btoTipY + 9.5} ${st.entryX + 6.5},${btoTipY + 9.5}`
                      }
                      fill={btoColor}
                      stroke="#ffffff"
                      strokeWidth="1"
                    />
                    <rect
                      x={btoPillX}
                      y={btoPillY}
                      width="60"
                      height="15"
                      rx="4"
                      fill="rgba(15, 23, 42, 0.92)"
                      stroke={btoColor}
                      strokeWidth="1.2"
                    />
                    <text
                      x={btoPillX + 30}
                      y={btoPillY + 10.5}
                      textAnchor="middle"
                      fill={isPut ? "#fca5a5" : "#6ee7b7"}
                      fontSize="9"
                      fontWeight="bold"
                      fontFamily="monospace"
                    >
                      {btoLabel}
                    </text>
                  </g>
                )}

              {/* STC Cover Triangle & Glowing PnL Pill Badge */}
              {st.isClosed &&
                st.exitX >= padLeft - 20 &&
                st.exitX <= svgWidth - padRight + 20 && (
                  <g>
                    <polygon
                      points={
                        isPut
                          ? `${st.exitX},${stcTipY} ${st.exitX - 6.5},${stcTipY + 9.5} ${st.exitX + 6.5},${stcTipY + 9.5}`
                          : `${st.exitX},${stcTipY} ${st.exitX - 6.5},${stcTipY - 9.5} ${st.exitX + 6.5},${stcTipY - 9.5}`
                      }
                      fill={stcColor}
                      stroke="#ffffff"
                      strokeWidth="1"
                    />
                    <rect
                      x={stcBadgeX}
                      y={stcBadgeY}
                      width={stcBadgeW}
                      height="18"
                      rx="5"
                      fill="rgba(9, 13, 22, 0.9)"
                    />
                    <rect
                      x={stcBadgeX}
                      y={stcBadgeY}
                      width={stcBadgeW}
                      height="18"
                      rx="5"
                      fill={stcFill}
                      stroke={stcColor}
                      strokeWidth="1.4"
                    />
                    <text
                      x={stcBadgeX + stcBadgeW / 2}
                      y={stcBadgeY + 12.5}
                      textAnchor="middle"
                      fill={stcColor}
                      fontSize="10"
                      fontWeight="bold"
                      fontFamily="monospace"
                    >
                      {stcText}
                    </text>
                  </g>
                )}
            </g>
          );
        })}
      </>
    );
  }
);
