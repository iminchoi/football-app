import {
  RADAR_AXIS_COUNT,
  getRadarPoint,
  toPolygonPoints,
  type RadarFrame,
} from "@/lib/radarGeometry";

export interface RadarChartAxis {
  key: string;
  label: string;
  /** 0-100, higher is better. */
  percentile: number;
}

/**
 * The view box is narrower than the modal content at 375px, so the SVG is never scaled
 * down there and 12-unit text stays at 12px or more.
 */
const VIEW_WIDTH = 288;
const VIEW_HEIGHT = 196;
/** The radius leaves 73 units beside the hexagon; five Korean letters and a space need up to 64. */
const FRAME: RadarFrame = { centerX: VIEW_WIDTH / 2, centerY: 98, radius: 72 };
/** Labels sit on a slightly larger hexagon than the outer ring. */
const LABEL_FRAME: RadarFrame = { ...FRAME, radius: FRAME.radius + 10 };

const RING_PERCENTILES = [25, 50, 75, 100];
const AXIS_INDEXES = Array.from({ length: RADAR_AXIS_COUNT }, (_, index) => index);
const PER_90_SUFFIX = "/90분";

/**
 * The top and bottom labels have the full width and stay on one line. Side labels have
 * only the space beside the hexagon, so the "/90분" part moves to a second line.
 */
function AxisLabel({ label, axisIndex }: { label: string; axisIndex: number }) {
  const { x, y } = getRadarPoint(axisIndex, 100, LABEL_FRAME);
  const isTop = axisIndex === 0;
  const isBottom = axisIndex === RADAR_AXIS_COUNT / 2;
  const className = "fill-[#475569] text-[12px] font-semibold";

  if (isTop || isBottom) {
    return (
      <text x={x} y={y} dy={isTop ? 0 : "0.75em"} textAnchor="middle" className={className}>
        {label}
      </text>
    );
  }

  const isSplit = label.endsWith(PER_90_SUFFIX);
  return (
    <text
      x={x}
      y={y}
      dy={isSplit ? "-0.25em" : "0.35em"}
      textAnchor={axisIndex < RADAR_AXIS_COUNT / 2 ? "start" : "end"}
      className={className}
    >
      {isSplit ? label.slice(0, -PER_90_SUFFIX.length) : label}
      {isSplit && (
        <tspan x={x} dy="1.2em">
          {PER_90_SUFFIX}
        </tspan>
      )}
    </text>
  );
}

/** Hexagon of six percentiles. Drawn in neutral ink because green and red mean price. */
export default function SeasonRadarChart({
  title,
  axes,
}: {
  title: string;
  /** Exactly `RADAR_AXIS_COUNT` axes; the first one points up. */
  axes: readonly RadarChartAxis[];
}) {
  const summary = axes
    .map(({ label, percentile }) => `${label} 백분위 ${percentile}`)
    .join(", ");

  return (
    <svg
      viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
      role="img"
      aria-label={`${title}: ${summary}`}
      className="mx-auto block w-full max-w-xs"
    >
      <g className="fill-none stroke-[#D5DDE5]">
        {RING_PERCENTILES.map((percentile) => (
          <polygon
            key={percentile}
            points={toPolygonPoints(AXIS_INDEXES.map(() => percentile), FRAME)}
          />
        ))}
        {AXIS_INDEXES.map((axisIndex) => {
          const { x, y } = getRadarPoint(axisIndex, 100, FRAME);
          return (
            <line key={axisIndex} x1={FRAME.centerX} y1={FRAME.centerY} x2={x} y2={y} />
          );
        })}
      </g>
      <polygon
        points={toPolygonPoints(axes.map((axis) => axis.percentile), FRAME)}
        strokeWidth={2}
        strokeLinejoin="round"
        className="fill-[#475569]/[0.16] stroke-[#0F172A]"
      />
      {axes.map((axis, axisIndex) => (
        <AxisLabel key={axis.key} label={axis.label} axisIndex={axisIndex} />
      ))}
    </svg>
  );
}
