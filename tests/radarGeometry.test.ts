import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  getRadarPoint,
  toPolygonPoints,
  type RadarFrame,
  type RadarPoint,
} from "../src/lib/radarGeometry.ts";

const FRAME: RadarFrame = { centerX: 150, centerY: 100, radius: 80 };
const AXES = [0, 1, 2, 3, 4, 5];

function assertClose(actual: number, expected: number, message?: string) {
  assert.ok(
    Math.abs(actual - expected) < 1e-9,
    `${message ?? "value"}: expected ${expected}, got ${actual}`
  );
}

function assertPoint(actual: RadarPoint, x: number, y: number) {
  assertClose(actual.x, x, "x");
  assertClose(actual.y, y, "y");
}

describe("radar geometry", () => {
  it("puts the first axis straight above the center", () => {
    assertPoint(getRadarPoint(0, 100, FRAME), 150, 20);
    assertPoint(getRadarPoint(0, 25, FRAME), 150, 80);
  });

  it("places the axes clockwise in 60-degree steps", () => {
    const side = 80 * Math.sin(Math.PI / 3);
    assertPoint(getRadarPoint(1, 100, FRAME), 150 + side, 60);
    assertPoint(getRadarPoint(2, 100, FRAME), 150 + side, 140);
    assertPoint(getRadarPoint(3, 100, FRAME), 150, 180);
    assertPoint(getRadarPoint(4, 100, FRAME), 150 - side, 140);
    assertPoint(getRadarPoint(5, 100, FRAME), 150 - side, 60);
  });

  it("maps 0 to the center and 100 to the full radius on every axis", () => {
    for (const axis of AXES) {
      assertPoint(getRadarPoint(axis, 0, FRAME), FRAME.centerX, FRAME.centerY);
      const outer = getRadarPoint(axis, 100, FRAME);
      assertClose(Math.hypot(outer.x - 150, outer.y - 100), 80, `axis ${axis}`);
    }
  });

  it("is symmetric: opposite axes cancel out and left mirrors right", () => {
    for (const axis of [0, 1, 2]) {
      const point = getRadarPoint(axis, 70, FRAME);
      const opposite = getRadarPoint(axis + 3, 70, FRAME);
      assertClose(point.x + opposite.x, 2 * FRAME.centerX);
      assertClose(point.y + opposite.y, 2 * FRAME.centerY);
    }
    for (const [right, left] of [[1, 5], [2, 4]]) {
      const rightPoint = getRadarPoint(right, 40, FRAME);
      const leftPoint = getRadarPoint(left, 40, FRAME);
      assertClose(rightPoint.x + leftPoint.x, 2 * FRAME.centerX);
      assertClose(rightPoint.y, leftPoint.y);
    }
  });

  it("builds an SVG points string in axis order, rounded to two decimals", () => {
    assert.equal(
      toPolygonPoints([100, 100, 50, 0, 50, 100], FRAME),
      "150,20 219.28,60 184.64,120 150,100 115.36,120 80.72,60"
    );
  });
});
