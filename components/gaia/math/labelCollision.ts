import { GAIA_MIN_LABEL_SEP_PX } from "@/components/gaia/constants";

export function computeNicePriceTicks(
  min: number,
  max: number,
  targetCount = 5
): number[] {
  const span = max - min;
  if (span <= 0) return [min];
  const rawStep = span / Math.max(1, targetCount - 1);
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const normalized = rawStep / magnitude;
  let niceStepNorm = 1;
  if (normalized > 1.2 && normalized <= 2.2) niceStepNorm = 2;
  else if (normalized > 2.2 && normalized <= 3.8) niceStepNorm = 2.5;
  else if (normalized > 3.8 && normalized <= 7.0) niceStepNorm = 5;
  else if (normalized > 7.0) niceStepNorm = 10;
  const niceStep = niceStepNorm * magnitude;

  const firstTick = Math.ceil((min - 0.0001) / niceStep) * niceStep;
  const ticks: number[] = [];
  for (let t = firstTick; t <= max + niceStep * 0.001; t += niceStep) {
    ticks.push(Number(t.toFixed(2)));
  }
  if (ticks.length >= 3) return ticks;
  const step = span / 4;
  return [0, 1, 2, 3, 4]
    .map((i) => Number((max - i * step).toFixed(2)))
    .reverse();
}

export interface RightAxisLabelInput {
  id: string;
  label: string;
  targetY: number;
  priority?: number;
}

export interface PlacedRightAxisLabel extends RightAxisLabelInput {
  placedY: number;
}

/**
 * Pure right-gutter label de-collision solver enforcing `>= minSepPx` (default 15px)
 * vertical separation while optionally reserving a live spot pill band (`spotCenterY`).
 */
export function resolveRightAxisLabelPositions(params: {
  labels: RightAxisLabelInput[];
  minY: number;
  maxY: number;
  spotCenterY?: number | null;
  minSepPx?: number;
}): PlacedRightAxisLabel[] {
  const {
    labels,
    minY,
    maxY,
    spotCenterY,
    minSepPx = GAIA_MIN_LABEL_SEP_PX,
  } = params;

  const occupiedY: number[] = [];
  if (typeof spotCenterY === "number" && Number.isFinite(spotCenterY)) {
    occupiedY.push(spotCenterY);
  }

  const ordered = [...labels].sort(
    (a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.targetY - b.targetY
  );

  const placed: PlacedRightAxisLabel[] = [];
  for (const item of ordered) {
    const clampedBase = Math.max(minY, Math.min(maxY, item.targetY));
    let candidate = clampedBase;
    const collides = (y: number) => occupiedY.some((oy) => Math.abs(y - oy) < minSepPx);

    if (collides(candidate)) {
      let found = false;
      for (let step = 1; step <= 24; step++) {
        const offset = step * minSepPx;
        const down = clampedBase + offset;
        const up = clampedBase - offset;
        if (down <= maxY && !collides(down)) {
          candidate = down;
          found = true;
          break;
        }
        if (up >= minY && !collides(up)) {
          candidate = up;
          found = true;
          break;
        }
      }
      if (!found) {
        candidate = clampedBase;
      }
    }

    occupiedY.push(candidate);
    placed.push({ ...item, placedY: candidate });
  }

  return placed;
}
