import {
  RTH_CLOSE_MINS as GUARD_RTH_CLOSE_MINS,
  RTH_OPEN_MINS as GUARD_RTH_OPEN_MINS,
} from "@/lib/gaiaSessionGuards";
import { GAIA_CHART_PAD_LEFT } from "@/components/gaia/constants";

export const EXTENDED_SESSION_START_MINS = 0; // 12:00 AM ET (0 * 60)
export const EXTENDED_SESSION_END_MINS = 1440; // 12:00 AM next day ET (24 * 60)
export const EXTENDED_SESSION_SPAN_MINS = 1440; // Full 24 hours (1440 mins, 288 5m slots)
export const RTH_OPEN_MINS = GUARD_RTH_OPEN_MINS; // 09:30 AM ET (570)
export const RTH_CLOSE_MINS = GUARD_RTH_CLOSE_MINS; // 04:00 PM ET (960)

export interface SessionTickMilestone {
  etMins: number;
  label: string;
  isMajor?: boolean;
  isRthBoundary?: boolean;
}

export const EXTENDED_SESSION_TICKS: readonly SessionTickMilestone[] = [
  { etMins: 0, label: "12:00am", isMajor: true },
  { etMins: 180, label: "3:00am", isMajor: true },
  { etMins: 360, label: "6:00am", isMajor: true },
  { etMins: 570, label: "9:30am", isMajor: true, isRthBoundary: true },
  { etMins: 720, label: "12:00pm", isMajor: true },
  { etMins: 960, label: "4:00pm", isMajor: true, isRthBoundary: true },
  { etMins: 1140, label: "7:00pm", isMajor: true },
  { etMins: 1320, label: "10:00pm", isMajor: true },
] as const;

const ET_TIME_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

const ET_PARTS_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "numeric",
  minute: "2-digit",
  hour12: false,
});

/**
 * Projects an Eastern Time minute-of-day into pixel X space aligned with both
 * GaiaView's HTML5 Canvas (`CHART_PAD_LEFT = 24`) and GaiaCallPutBiasHud's SVG (`padLeft = 24`).
 */
export function xFromEtMins(
  etMins: number,
  viewStartMins: number,
  viewSpanMins: number,
  plotWidth: number,
  padLeft: number = GAIA_CHART_PAD_LEFT
): number {
  const safeSpan = Math.max(1, viewSpanMins);
  return padLeft + ((etMins - viewStartMins) / safeSpan) * plotWidth;
}

export function resolveBarEtMinutes(
  bar: {
    etMins?: number | null;
    timestamp?: number | string | null;
    time?: number | string | null;
    t?: number | string | null;
    timeLabel?: string | null;
    label?: string | null;
  },
  index: number,
  totalBars: number
): number {
  if (typeof bar.etMins === "number" && Number.isFinite(bar.etMins)) {
    return bar.etMins;
  }

  const rawTs = bar.timestamp ?? bar.t ?? bar.time;
  if (typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs > 1_000_000_000) {
    const ms = rawTs < 1e12 ? rawTs * 1000 : rawTs;
    const parts = ET_PARTS_FORMATTER.formatToParts(new Date(ms));
    const h = Number(parts.find((p) => p.type === "hour")?.value ?? NaN);
    const m = Number(parts.find((p) => p.type === "minute")?.value ?? NaN);
    const s = Number(parts.find((p) => p.type === "second")?.value ?? 0);
    if (Number.isFinite(h) && Number.isFinite(m)) {
      const normalizedH = h === 24 ? 0 : h;
      return normalizedH * 60 + m + s / 60;
    }
  }

  const rawStr =
    typeof rawTs === "string"
      ? rawTs
      : typeof bar.timeLabel === "string"
      ? bar.timeLabel
      : typeof bar.label === "string"
      ? bar.label
      : null;

  if (rawStr) {
    const timeMatch = rawStr.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?/i);
    if (timeMatch && !rawStr.includes("T")) {
      let h = parseInt(timeMatch[1], 10);
      const m = parseInt(timeMatch[2], 10);
      const s = timeMatch[3] ? parseInt(timeMatch[3], 10) : 0;
      const meridiem = timeMatch[4]?.toLowerCase();
      if (meridiem === "pm" && h < 12) h += 12;
      if (meridiem === "am" && h === 12) h = 0;
      return h * 60 + m + s / 60;
    }
    const parsedMs = Date.parse(rawStr);
    if (Number.isFinite(parsedMs)) {
      const parts = ET_PARTS_FORMATTER.formatToParts(new Date(parsedMs));
      const h = Number(parts.find((p) => p.type === "hour")?.value ?? NaN);
      const m = Number(parts.find((p) => p.type === "minute")?.value ?? NaN);
      const s = Number(parts.find((p) => p.type === "second")?.value ?? 0);
      if (Number.isFinite(h) && Number.isFinite(m)) {
        const normalizedH = h === 24 ? 0 : h;
        return normalizedH * 60 + m + s / 60;
      }
    }
  }

  const ratio = totalBars > 1 ? index / (totalBars - 1) : 0;
  return EXTENDED_SESSION_START_MINS + ratio * EXTENDED_SESSION_SPAN_MINS;
}

export function formatTimeEt(epochMs: number): {
  short: string;
  full: string;
  isMajor: boolean;
  isRthOpen: boolean;
} {
  const d = new Date(epochMs);
  const full = `${ET_TIME_FORMATTER.format(d)} ET`;
  const parts = ET_PARTS_FORMATTER.formatToParts(d);
  const hour24 = parseInt(parts.find((p) => p.type === "hour")?.value ?? "9", 10);
  const minute = parseInt(parts.find((p) => p.type === "minute")?.value ?? "30", 10);

  const ampm = hour24 >= 12 ? "pm" : "am";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;

  const isRthOpen = hour24 === 9 && minute === 30;
  const isMajor = minute === 0 || isRthOpen;

  const short = `${hour12}:${minute.toString().padStart(2, "0")}${ampm}`;
  return { short, full, isMajor, isRthOpen };
}
