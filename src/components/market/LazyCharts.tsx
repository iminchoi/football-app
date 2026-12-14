"use client";

/**
 * Code-split entry points for the chart and player-detail views.
 *
 * recharts and lightweight-charts are needed only once a player is selected or a
 * modal opens, so they load in separate chunks instead of the first page bundle.
 * Import these wrappers instead of the underlying components.
 */
import React, { Suspense, lazy, useState } from "react";
import type { ComponentProps } from "react";
import type MatchTimelineChartComponent from "./MatchTimelineChart";
import type FullScreenCandleChartModalComponent from "./FullScreenCandleChartModal";
import type PlayerDetailModalComponent from "../PlayerDetailModal";

const MatchTimelineChartChunk = lazy(() => import("./MatchTimelineChart"));
const FullScreenCandleChartModalChunk = lazy(
  () => import("./FullScreenCandleChartModal")
);
const PlayerDetailModalChunk = lazy(() => import("../PlayerDetailModal"));

type MatchTimelineChartProps = ComponentProps<typeof MatchTimelineChartComponent>;
type FullScreenCandleChartModalProps = ComponentProps<
  typeof FullScreenCandleChartModalComponent
>;
type PlayerDetailModalProps = ComponentProps<typeof PlayerDetailModalComponent>;

/**
 * Latches to true on the first open so a modal loads its chunk only when opened
 * and then stays mounted, keeping its internal state (e.g. timeframe) across reopens.
 */
function useOpenedOnce(isOpen: boolean): boolean {
  const [hasOpened, setHasOpened] = useState(isOpen);
  if (isOpen && !hasOpened) setHasOpened(true);
  return hasOpened || isOpen;
}

export function LazyMatchTimelineChart(props: MatchTimelineChartProps) {
  // The placeholder reserves the chart's rendered height (compact 386px in the
  // 1440px formation dock, full 485px in the 375px trade sheet, demo LIVE state)
  // so the order form below does not jump when the chunk arrives.
  const fallback = (
    <div
      aria-hidden
      className={`border border-[#D5DDE5] bg-[#F6F8F7] ${
        props.compact ? "h-[386px] rounded-xl" : "h-[485px] rounded-2xl"
      }`}
    />
  );
  return (
    <Suspense fallback={fallback}>
      <MatchTimelineChartChunk {...props} />
    </Suspense>
  );
}

export function LazyFullScreenCandleChartModal(
  props: FullScreenCandleChartModalProps
) {
  const shouldMount = useOpenedOnce(props.isOpen);
  if (!shouldMount) return null;
  return (
    <Suspense fallback={null}>
      <FullScreenCandleChartModalChunk {...props} />
    </Suspense>
  );
}

export function LazyPlayerDetailModal(props: PlayerDetailModalProps) {
  const shouldMount = useOpenedOnce(props.isOpen);
  if (!shouldMount) return null;
  return (
    <Suspense fallback={null}>
      <PlayerDetailModalChunk {...props} />
    </Suspense>
  );
}
