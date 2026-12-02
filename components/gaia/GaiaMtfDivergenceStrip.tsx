"use client";

import React from "react";
import type { GaiaIntradayCandle } from "@/app/api/gaia/route";
import type { FlowGammaVwapSnapshot } from "@/lib/flowGammaVwap";

export interface GaiaMtfDivergenceStripProps {
  candles: GaiaIntradayCandle[];
  safeActiveIdx: number;
  priorClose: number;
  flowVwapPoints: FlowGammaVwapSnapshot[];
  isHistoricalOrReplay: boolean;
  zeroGamma?: number | null;
}

export const GaiaMtfDivergenceStrip = React.memo(function GaiaMtfDivergenceStrip({
  candles,
  safeActiveIdx,
  priorClose,
  flowVwapPoints,
  isHistoricalOrReplay,
  zeroGamma,
}: GaiaMtfDivergenceStripProps) {
  const c = candles[safeActiveIdx] || candles[candles.length - 1];
  const cur = c?.close ?? priorClose ?? 0;
  const vwap = flowVwapPoints[safeActiveIdx]?.flowVwap ?? cur;
  const zg =
    !isHistoricalOrReplay && zeroGamma && zeroGamma > 0
      ? zeroGamma
      : priorClose ?? vwap;

  const sliceMean = (n: number) => {
    const arr = candles.slice(
      Math.max(0, safeActiveIdx - n + 1),
      safeActiveIdx + 1
    );
    return arr.reduce((s, x) => s + x.close, 0) / Math.max(1, arr.length);
  };

  const tfs = [
    { label: "5m", bull: cur >= sliceMean(6) && cur >= vwap },
    { label: "30m", bull: cur >= sliceMean(12) && cur >= vwap },
    { label: "2H", bull: cur >= sliceMean(24) && cur >= zg },
    { label: "1D", bull: cur >= (priorClose || zg) },
    { label: "1W", bull: cur >= zg },
  ];

  return (
    <div className="pl-6 flex items-center gap-2 font-mono text-[11px] text-slate-400 select-none">
      <span className="text-slate-500 font-semibold tracking-wider">MTF:</span>
      {tfs.map((tf, idx) => (
        <React.Fragment key={tf.label}>
          {idx > 0 && <span className="text-slate-700">|</span>}
          <span>
            {tf.label}{" "}
            <strong className={tf.bull ? "text-emerald-400" : "text-rose-400"}>
              {tf.bull ? "▲" : "▼"}
            </strong>
          </span>
        </React.Fragment>
      ))}
    </div>
  );
});
