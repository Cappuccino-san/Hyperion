"use client";

import React from "react";
import {
  PrzmCallLogDeck,
  type PrzmCandlePoint,
  type PrzmSignalPoint,
  type ServerTradeData,
} from "./PrzmTacticalHud";
import type { ZeroShadowReadout } from "@/lib/zeroShadowLedger";

export interface CallLogPanelProps {
  signals: PrzmSignalPoint[];
  series: PrzmCandlePoint[];
  liveSpot: number;
  activeFsmState: "LONG" | "SHORT" | "STAND_ASIDE";
  serverTrades?: ServerTradeData;
  zeroShadow?: ZeroShadowReadout | null;
  ticker: string;
  replayBarTsSec?: number;
}

export const CallLogPanel = React.memo(function CallLogPanel(
  props: CallLogPanelProps
) {
  return <PrzmCallLogDeck {...props} />;
});
