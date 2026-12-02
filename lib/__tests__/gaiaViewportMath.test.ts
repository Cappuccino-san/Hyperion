import test from "node:test";
import assert from "node:assert/strict";
import {
  GAIA_CHART_PAD_LEFT,
  GAIA_CHART_RIGHT_AXIS_WIDTH,
  GAIA_MIN_LABEL_SEP_PX,
} from "../../components/gaia/constants";
import {
  EXTENDED_SESSION_SPAN_MINS,
  RTH_CLOSE_MINS,
  RTH_OPEN_MINS,
  resolveBarEtMinutes,
  xFromEtMins,
} from "../../components/gaia/math/viewportProjection";
import {
  computeNicePriceTicks,
  resolveRightAxisLabelPositions,
} from "../../components/gaia/math/labelCollision";

test("HYP-404: Gaia viewport constants and xFromEtMins align 1:1 with padLeft=24 and 116px right axis", () => {
  assert.equal(GAIA_CHART_PAD_LEFT, 24);
  assert.equal(GAIA_CHART_RIGHT_AXIS_WIDTH, 116);
  assert.equal(GAIA_MIN_LABEL_SEP_PX, 15);
  assert.equal(RTH_OPEN_MINS, 570);
  assert.equal(RTH_CLOSE_MINS, 960);

  const canvasWidth = 1000;
  const plotWidth = canvasWidth - GAIA_CHART_PAD_LEFT - GAIA_CHART_RIGHT_AXIS_WIDTH; // 860

  // 24H bounds: 00:00 -> padLeft (24), 12:00 -> midpoint (454), 24:00 -> padLeft + plotWidth (884)
  assert.equal(xFromEtMins(0, 0, EXTENDED_SESSION_SPAN_MINS, plotWidth), 24);
  assert.equal(xFromEtMins(720, 0, EXTENDED_SESSION_SPAN_MINS, plotWidth), 24 + 430);
  assert.equal(xFromEtMins(1440, 0, EXTENDED_SESSION_SPAN_MINS, plotWidth), 24 + 860);

  // RTH bounds: 09:30 -> 24, 16:00 -> 884
  assert.equal(xFromEtMins(RTH_OPEN_MINS, RTH_OPEN_MINS, RTH_CLOSE_MINS - RTH_OPEN_MINS, plotWidth), 24);
  assert.equal(xFromEtMins(RTH_CLOSE_MINS, RTH_OPEN_MINS, RTH_CLOSE_MINS - RTH_OPEN_MINS, plotWidth), 884);

  // resolveBarEtMinutes parses epoch seconds, HH:MM am/pm strings, and numeric etMins
  assert.equal(resolveBarEtMinutes({ etMins: 605 }, 0, 10), 605);
  assert.equal(resolveBarEtMinutes({ timeLabel: "10:15 AM" }, 0, 10), 615);
  assert.equal(resolveBarEtMinutes({ timeLabel: "3:55 PM" }, 0, 10), 955);
  assert.equal(
    resolveBarEtMinutes({ timestamp: Math.floor(Date.parse("2026-12-01T14:35:00Z") / 1000) }, 0, 10),
    575
  );
});

test("HYP-404: computeNicePriceTicks & resolveRightAxisLabelPositions enforce >= 15px separation and spot pill reservation", () => {
  const ticks = computeNicePriceTicks(730, 745, 6);
  assert.ok(ticks.length >= 4 && ticks.length <= 12);
  assert.ok(ticks[0] >= 730 && ticks[ticks.length - 1] <= 745);

  const spotY = 200;
  const placed = resolveRightAxisLabelPositions({
    labels: [
      { id: "king", label: "KING 740", targetY: 201, priority: 3 },
      { id: "cw", label: "CALL WALL 740", targetY: 202, priority: 2 },
      { id: "zg", label: "ZERO G 739", targetY: 204, priority: 1 },
    ],
    minY: 20,
    maxY: 420,
    spotCenterY: spotY,
    minSepPx: GAIA_MIN_LABEL_SEP_PX,
  });

  assert.equal(placed.length, 3);
  for (const p of placed) {
    assert.ok(
      Math.abs(p.placedY - spotY) >= GAIA_MIN_LABEL_SEP_PX,
      `Label ${p.id} (${p.placedY}) collided with live spot band (${spotY})`
    );
  }
  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      assert.ok(
        Math.abs(placed[i].placedY - placed[j].placedY) >= GAIA_MIN_LABEL_SEP_PX,
        `Labels ${placed[i].id} and ${placed[j].id} violated 15px separation`
      );
    }
  }
});
