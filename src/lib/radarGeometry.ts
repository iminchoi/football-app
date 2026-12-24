/** Point math of the six-axis radar in SVG coordinates (y grows downwards). */

export const RADAR_AXIS_COUNT = 6;

export interface RadarFrame {
  centerX: number;
  centerY: number;
  /** Distance from the center to percentile 100. */
  radius: number;
}

export interface RadarPoint {
  x: number;
  y: number;
}

/** Point of a percentile (0-100) on an axis; axis 0 points up and the rest follow clockwise. */
export function getRadarPoint(
  axisIndex: number,
  percentile: number,
  { centerX, centerY, radius }: RadarFrame
): RadarPoint {
  const angle = (axisIndex * 2 * Math.PI) / RADAR_AXIS_COUNT;
  const distance = (percentile / 100) * radius;
  return {
    x: centerX + distance * Math.sin(angle),
    y: centerY - distance * Math.cos(angle),
  };
}

const round = (value: number) => Math.round(value * 100) / 100;

/** `points` attribute of the polygon through one percentile per axis, in axis order. */
export function toPolygonPoints(
  percentiles: readonly number[],
  frame: RadarFrame
): string {
  return percentiles
    .map((percentile, axisIndex) => {
      const { x, y } = getRadarPoint(axisIndex, percentile, frame);
      return `${round(x)},${round(y)}`;
    })
    .join(" ");
}
