"use client";

import React, { useEffect, useId, useMemo, useState } from "react";
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  ReferenceLine,
  Tooltip,
} from "recharts";
import { Maximize2 } from "lucide-react";
import {
  useTradeStore,
  roundToTen,
  doesPlayerBelongToMatch,
} from "@/store/useTradeStore";
import { resolveTradingStatus } from "@/lib/matchMarket";
import {
  buildChartAxis,
  findEventSlot,
  resolvePlayerChart,
  type ChartPoint,
} from "@/lib/playerChart";
import { EVENT_TYPE_META, calculateDiffFromOpen } from "@/lib/priceEngine";
import { resolvePlayerQuote } from "@/lib/playerQuote";
import {
  formatDisplayLeagueMeta,
  resolveActiveTodayMatches,
  resolveMatchClock,
  resolveMatchForPlayerView,
  resolveMatchScore,
} from "@/lib/matchSync";
import { formatPlayerDisplayName } from "@/lib/playerDisplayName";
import { getTeamCode } from "@/lib/teamCode";
import MatchEventTimeline from "@/components/MatchEventTimeline";
import { Match, Player } from "@/types";

interface MatchTimelineChartProps {
  player: Player;
  /** Optional footer action (e.g. "즉시 주문" button) */
  footerAction?: React.ReactNode;
  /** Callback to open the dedicated FullScreenCandleChartModal */
  onOpenFullScreenCandle?: () => void;
  /** Compact density for side-by-side formation dock so chart + order form fit above the fold on 13" laptops */
  compact?: boolean;
  /**
   * Fixture to chart instead of resolving one from today's pool, for a finished
   * match outside the live market (`player` is then its display snapshot).
   */
  fixedMatch?: Match;
}

function useVisibleChartContainer(): {
  containerRef: (node: HTMLDivElement | null) => void;
  isReady: boolean;
} {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const [isReady, setIsReady] = useState(false);

  useEffect(() => {
    if (!node) {
      setIsReady(false);
      return;
    }
    const update = () => {
      const rect = node.getBoundingClientRect();
      setIsReady(rect.width > 0 && rect.height > 0);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);

  return { containerRef: setNode, isReady };
}

export default function MatchTimelineChart({
  player,
  footerAction,
  onOpenFullScreenCandle,
  compact = false,
  fixedMatch,
}: MatchTimelineChartProps) {
  const matches = useTradeStore((s) => s.matches);
  const todayMatches = useTradeStore((s) => s.todayMatches);
  const hasFetchedTodayMatches = useTradeStore((s) => s.hasFetchedTodayMatches);
  const activeTodayMatches = useMemo(
    () =>
      resolveActiveTodayMatches(matches, todayMatches, hasFetchedTodayMatches),
    [matches, todayMatches, hasFetchedTodayMatches]
  );
  const storeActiveMatchContext = useTradeStore((s) => s.activeMatchContext);
  const activeMatchContext = fixedMatch ? null : storeActiveMatchContext;

  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const { containerRef: timelineChartRef, isReady: isTimelineChartReady } =
    useVisibleChartContainer();

  useEffect(() => {
    setSelectedEventId(null);
  }, [player.id]);

  // Resolve canonical live match from active today pool + activeMatchContext (single source of truth)
  const playerMatch: Match | undefined = useMemo(
    () =>
      fixedMatch ??
      resolveMatchForPlayerView({
        player,
        storeMatches: activeTodayMatches,
        activeMatchContext,
        belongsToMatch: doesPlayerBelongToMatch,
      }),
    [fixedMatch, activeMatchContext, activeTodayMatches, player]
  );

  const matchClock = useMemo(
    () => resolveMatchClock(playerMatch, activeMatchContext),
    [playerMatch, activeMatchContext]
  );

  const matchScore = useMemo(
    () => resolveMatchScore(playerMatch, activeMatchContext),
    [playerMatch, activeMatchContext]
  );

  const tradingStatus = playerMatch
    ? resolveTradingStatus(playerMatch)
    : matchClock.status;
  const { points, events } = useMemo(
    () =>
      resolvePlayerChart({
        player,
        match: playerMatch,
        status: tradingStatus,
        minute: matchClock.minute,
      }),
    [player, playerMatch, tradingStatus, matchClock.minute]
  );
  const axis = useMemo(() => buildChartAxis(points), [points]);

  const isPreWaiting = tradingStatus === "UPCOMING";
  const hasSimulatedEvents =
    !isPreWaiting &&
    (playerMatch?.providerMode === "SIMULATED_EVENTS" ||
      [...events, ...(playerMatch?.events ?? [])].some(
        ({ source }) => source === "SIMULATED"
      ));

  const { basePrice, openPrice, currentPrice, highPrice, lowPrice } =
    resolvePlayerQuote(player, tradingStatus);

  const activeEvent =
    events.find(({ id }) => id === selectedEventId) ?? events.at(-1) ?? null;
  const activeSlot = activeEvent ? findEventSlot(points, activeEvent) : null;

  const diffFromOpen = calculateDiffFromOpen(currentPrice, openPrice);
  const isUpFromOpen = diffFromOpen > 0;
  const isDownFromOpen = diffFromOpen < 0;

  const yDomain: [number, number] = useMemo(() => {
    const spread = Math.max(highPrice - lowPrice, roundToTen(openPrice * 0.06), 300);
    const minVal = Math.max(
      roundToTen(basePrice * 0.68),
      roundToTen(lowPrice - spread * 0.32)
    );
    const maxVal = Math.min(
      roundToTen(basePrice * 1.32),
      roundToTen(highPrice + spread * 0.38)
    );
    return [minVal, Math.max(minVal + 200, maxVal)];
  }, [highPrice, lowPrice, openPrice, basePrice]);

  const playerDisplayName = formatPlayerDisplayName(player, "full");

  // Unified PitchTrade Light Palette: Up = #00985F, Down = #E11D48, Flat = #475569
  const strokeColor = isUpFromOpen
    ? "#00985F"
    : isDownFromOpen
    ? "#E11D48"
    : "#475569";
  // Two charts of one player can be on the page, and `url(#…)` takes the first element with
  // the id. `useId` has characters that such a reference cannot hold.
  const gradientId = `matchAreaGrad-${useId().replace(/\W/g, "")}`;
  const hasScheduledMatch = Boolean(playerMatch || activeMatchContext);

  return (
    <div
      className={`border border-[#D5DDE5] bg-[#F6F8F7] ${
        compact ? "rounded-xl p-2.5" : "rounded-2xl p-3"
      }`}
    >
      {/* 1. Match clock + [↗ 확대] */}
      <div className="flex items-center justify-between gap-1.5">
        <span className="flex min-w-0 items-center gap-1.5 px-0.5 text-[12px] font-extrabold text-[#0F172A]">
          {matchClock.isLive && (
            <span className="relative flex h-2 w-2 shrink-0">
              {!matchClock.isHalfTime && (
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#00985F] opacity-75" />
              )}
              <span
                className={`relative inline-flex h-2 w-2 rounded-full ${
                  matchClock.isHalfTime ? "bg-amber-500" : "bg-[#00985F]"
                }`}
              />
            </span>
          )}
          <span className="truncate">{matchClock.chartLabel}</span>
        </span>

        {onOpenFullScreenCandle && (
          <button
            type="button"
            onClick={onOpenFullScreenCandle}
            title="차트 크게 보기"
            className="inline-flex h-[36px] shrink-0 items-center gap-1 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-2.5 text-[12px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:text-[#007A4D] active:scale-95"
          >
            <Maximize2 className="h-3.5 w-3.5" />
            <span>확대</span>
          </button>
        )}
      </div>

      {/* 2. Slim 1-Line Match Subheader + Simulation Source Badge */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 px-0.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <p className="truncate text-[12px] font-bold text-[#475569]">
            {playerMatch ? (
              <>
                <span>
                  {
                    formatDisplayLeagueMeta(
                      playerMatch.leagueId,
                      playerMatch.leagueName,
                      playerMatch.leagueCountry
                    ).leagueName
                  }
                </span>
                <span className="mx-1 text-[#CBD5E1]">·</span>
                <span className="font-mono font-black text-[#0F172A] tabular-nums">
                  {getTeamCode(playerMatch.homeTeam)} {matchScore.display}{" "}
                  {getTeamCode(playerMatch.awayTeam)}
                </span>
              </>
            ) : activeMatchContext ? (
              <>
                <span>{activeMatchContext.competition}</span>
                <span className="mx-1 text-[#CBD5E1]">·</span>
                <span className="font-mono font-black text-[#0F172A] tabular-nums">
                  {activeMatchContext.homeTeam} {matchScore.display}{" "}
                  {activeMatchContext.awayTeam}
                </span>
              </>
            ) : (
              <span>{playerDisplayName} · 매치 타임라인 시세</span>
            )}
          </p>
          {playerMatch?.isScoreSettling && (
            <span className="shrink-0 whitespace-nowrap rounded-md border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[12px] font-extrabold text-amber-900">
              득점 확인 중
            </span>
          )}
          {hasSimulatedEvents && (
            <span className="shrink-0 rounded-md border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[12px] font-extrabold text-amber-900">
              시뮬레이션 이벤트 포함
            </span>
          )}
        </div>
      </div>

      {/* 3. Main Chart Area */}
      <div
        className={`relative mt-2 flex w-full flex-col rounded-xl bg-[#FFFFFF] border border-[#D5DDE5] ${
          compact ? "pt-2 pr-1.5 pb-1 pl-1" : "rounded-2xl pt-2.5 pr-2 pb-1.5 pl-1"
        }`}
      >
        {!isPreWaiting && (
          <div className="flex flex-wrap items-center gap-2.5 px-3 pb-1 text-[12px] font-bold text-[#475569] tabular-nums">
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-0.5 w-3 border-t-2 border-dashed border-[#00985F]" />
              {tradingStatus === "FT" ? "종가" : "현재가"} ({currentPrice.toLocaleString()}P)
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-2.5 w-0.5 border-l-2 border-dashed border-amber-500" />
              45&apos; HT
            </span>
          </div>
        )}

        {isPreWaiting ? (
          <div
            className={`relative flex flex-col items-center justify-center px-3 text-center ${
              compact ? "h-[118px]" : "h-[216px]"
            }`}
          >
            <div className="pointer-events-none absolute inset-x-4 top-1/2 -translate-y-1/2 border-t border-dashed border-[#CBD5E1]" />
            <div
              className={`relative z-10 inline-flex items-center gap-1.5 rounded-full border border-[#D5DDE5] bg-[#FFFFFF]/95 text-[12px] font-bold text-[#0F172A] shadow-sm backdrop-blur-sm ${
                compact ? "px-3 py-1" : "px-3.5 py-2"
              }`}
            >
              <span>
                {hasScheduledMatch
                  ? "⏱ KICK-OFF 대기 · 시작 후 실시간 시세 반영"
                  : "경기 일정 없음 · 기준가 거래 가능"}
              </span>
            </div>
            <p className="relative z-10 mt-1.5 font-sans tabular-nums text-[12px] font-semibold text-[#475569]">
              기준 시가{" "}
              <strong className="font-black text-[#0F172A]">
                {openPrice.toLocaleString()}P
              </strong>{" "}
              · {hasScheduledMatch ? "장전 주문 가능" : "기준가 주문 가능"}
            </p>
          </div>
        ) : points.length === 0 ? (
          <p
            className={`flex items-center justify-center px-3 text-center text-[12px] font-bold text-[#475569] ${
              compact ? "h-[118px]" : "h-[216px]"
            }`}
          >
            시세 확인 중 · 위 가격은 마지막으로 확인된 시세입니다
          </p>
        ) : (
          <div
            ref={timelineChartRef}
            className={`w-full min-w-0 ${compact ? "h-[164px]" : "h-[216px]"}`}
          >
            {isTimelineChartReady && (
            <ResponsiveContainer
              width="100%"
              height="100%"
              minWidth={0}
              minHeight={compact ? 148 : 180}
            >
              <AreaChart
                data={points}
                margin={{ top: 22, right: 16, left: 0, bottom: 6 }}
              >
                <defs>
                  <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                    <stop
                      offset="0%"
                      stopColor={strokeColor}
                      stopOpacity={0.34}
                    />
                    <stop
                      offset="65%"
                      stopColor={strokeColor}
                      stopOpacity={0.1}
                    />
                    <stop
                      offset="100%"
                      stopColor={strokeColor}
                      stopOpacity={0.0}
                    />
                  </linearGradient>
                </defs>

                <CartesianGrid
                  strokeDasharray="3 3"
                  stroke="#EFF4F2"
                  vertical={false}
                />

                <XAxis
                  dataKey="slot"
                  type="number"
                  domain={[0, axis.endSlot]}
                  ticks={axis.ticks.map(({ slot }) => slot)}
                  tickFormatter={(slot: number) =>
                    axis.ticks.find((tick) => tick.slot === slot)?.label ?? ""
                  }
                  tick={{ fontSize: 12, fill: "#475569", fontWeight: 700 }}
                  axisLine={{ stroke: "#D5DDE5" }}
                  tickLine={false}
                />

                <YAxis
                  domain={yDomain}
                  orientation="right"
                  width={52}
                  tickFormatter={(v: number) => `${v.toLocaleString()}`}
                  tick={{ fontSize: 12, fill: "#475569", fontWeight: 600 }}
                  axisLine={false}
                  tickLine={false}
                />

                <ReferenceLine
                  x={axis.halfTimeSlot}
                  stroke="#f59e0b"
                  strokeDasharray="4 4"
                  strokeWidth={1.2}
                  label={{
                    value: "HT 45'",
                    position: "insideTop",
                    fill: "#d97706",
                    fontSize: 12,
                    fontWeight: 800,
                  }}
                />

                <ReferenceLine
                  y={openPrice}
                  stroke="#475569"
                  strokeDasharray="4 3"
                  strokeWidth={1.1}
                  label={{
                    value: `시가 ${openPrice.toLocaleString()}P`,
                    position: "insideBottomLeft",
                    fill: "#475569",
                    fontSize: 12,
                    fontWeight: 800,
                  }}
                />

                {/* Current Price Brand Green Dashed Reference Line */}
                <ReferenceLine
                  y={currentPrice}
                  stroke="#00985F"
                  strokeDasharray="5 3"
                  strokeWidth={1.3}
                />

                {activeEvent && activeSlot !== null && (
                  <ReferenceLine
                    x={activeSlot}
                    stroke={EVENT_TYPE_META[activeEvent.type]?.fill ?? "#00985F"}
                    strokeDasharray="2 2"
                    strokeWidth={1.5}
                  />
                )}

                <Tooltip
                  content={({ active, payload }) => {
                    if (!active || !payload || payload.length === 0) {
                      return null;
                    }
                    const pt = payload[0].payload as ChartPoint;
                    const diff = pt.price - openPrice;
                    const pct =
                      openPrice > 0
                        ? ((diff / openPrice) * 100).toFixed(2)
                        : "0.00";
                    const up = diff > 0;
                    const down = diff < 0;
                    const ev = pt.event;
                    const pinCfg = ev ? EVENT_TYPE_META[ev.type] : null;

                    return (
                      <div className="rounded-xl border border-[#D5DDE5] bg-[#FFFFFF]/95 px-3 py-2 text-[#0F172A] shadow-lg backdrop-blur-sm">
                        <div className="flex items-center justify-between gap-3 text-[12px] font-bold text-[#475569]">
                          <span>
                            ⏱️{" "}
                            {pt.slot === 0
                              ? "0' (킥오프 시가)"
                              : pt.slot === axis.halfTimeSlot
                              ? "하프타임"
                              : `${pt.timeLabel} 경과`}
                          </span>
                          <span
                            className={`font-mono font-black tabular-nums ${
                              up
                                ? "text-[#007A4D]"
                                : down
                                ? "text-[#BE123C]"
                                : "text-[#475569]"
                            }`}
                          >
                            시가대비 {up ? "+" : ""}
                            {pct}%
                          </span>
                        </div>
                        <div className="mt-0.5 font-mono text-[15px] font-black text-[#0F172A] tabular-nums">
                          {pt.price.toLocaleString()} P
                        </div>
                        {ev && pinCfg && (
                          <div className="mt-1.5 flex items-center gap-1.5 rounded-lg border border-[#6EE7B7] bg-[#ECFDF5] px-2 py-1 text-[12px] font-extrabold text-[#007A4D]">
                            <span>{pinCfg.icon}</span>
                            <span>{ev.label}</span>
                          </div>
                        )}
                      </div>
                    );
                  }}
                />

                <Area
                  type="monotone"
                  dataKey="price"
                  stroke={strokeColor}
                  strokeWidth={2.75}
                  fill={`url(#${gradientId})`}
                  isAnimationActive={false}
                  dot={(dotProps: {
                    cx?: number;
                    cy?: number;
                    index?: number;
                    payload?: ChartPoint;
                  }) => {
                    const { cx, cy, index, payload } = dotProps;
                    if (
                      typeof cx !== "number" ||
                      typeof cy !== "number" ||
                      !payload
                    ) {
                      return <g key={`empty-${index}`} />;
                    }

                    const isLast = index === points.length - 1;
                    const ev = payload.event;

                    if (ev) {
                      const cfg =
                        EVENT_TYPE_META[ev.type] ?? EVENT_TYPE_META.GOAL;
                      const isSelected = activeSlot === payload.slot;
                      // 7.5px for each character of the 12px monospace label.
                      const labelWidth = (payload.timeLabel?.length ?? 0) * 7.5 + 6;

                      return (
                        <g
                          key={`ev-pin-${payload.slot}`}
                          className="cursor-pointer"
                          onClick={() =>
                            setSelectedEventId(
                              events.find(
                                (item) => findEventSlot(points, item) === payload.slot
                              )?.id ?? null
                            )
                          }
                        >
                          <circle
                            cx={cx}
                            cy={cy}
                            r={isSelected ? 15 : 12}
                            fill={cfg.ring}
                          />
                          <circle
                            cx={cx}
                            cy={cy}
                            r={isSelected ? 11 : 9.5}
                            fill={cfg.fill}
                            stroke={cfg.stroke}
                            strokeWidth={isSelected ? 2.5 : 2}
                          />
                          <text
                            x={cx}
                            y={cy + 3.5}
                            textAnchor="middle"
                            fontSize={isSelected ? 11 : 10}
                          >
                            {cfg.icon}
                          </text>
                          <rect
                            x={cx - labelWidth / 2}
                            y={Math.max(0, cy - 29)}
                            width={labelWidth}
                            height={16}
                            rx={4}
                            fill="#0f172a"
                            opacity={0.9}
                          />
                          <text
                            x={cx}
                            y={Math.max(12, cy - 17)}
                            textAnchor="middle"
                            fill="#ffffff"
                            fontSize={12}
                            fontWeight={800}
                            fontFamily="monospace"
                          >
                            {payload.timeLabel}
                          </text>
                        </g>
                      );
                    }

                    if (isLast) {
                      return (
                        <g key={`last-dot-${index}`}>
                          <circle
                            cx={cx}
                            cy={cy}
                            r={7}
                            fill={
                              isUpFromOpen
                                ? "rgba(0, 152, 95, 0.22)"
                                : isDownFromOpen
                                ? "rgba(225, 29, 72, 0.22)"
                                : "rgba(71, 85, 105, 0.22)"
                            }
                          />
                          <circle
                            cx={cx}
                            cy={cy}
                            r={4}
                            fill={strokeColor}
                            stroke="#ffffff"
                            strokeWidth={2}
                          />
                        </g>
                      );
                    }

                    if (payload.slot === 0 || payload.slot === axis.halfTimeSlot) {
                      return (
                        <circle
                          key={`anchor-dot-${index}`}
                          cx={cx}
                          cy={cy}
                          r={3}
                          fill="#ffffff"
                          stroke={strokeColor}
                          strokeWidth={1.75}
                        />
                      );
                    }

                    return <g key={`dot-${index}`} />;
                  }}
                  activeDot={{
                    r: 5,
                    fill: strokeColor,
                    stroke: "#ffffff",
                    strokeWidth: 2,
                  }}
                />
              </AreaChart>
            </ResponsiveContainer>
            )}
          </div>
        )}
      </div>

      {/* 4. Shared SSOT Match Event Timeline Chips (Single Slim Row; hidden when empty in compact dock) */}
      {(!compact || events.length > 0) && (
        <div className="mt-2">
          <MatchEventTimeline
            events={events}
            selectedEventId={activeEvent?.id ?? null}
            onSelectEvent={({ id }) => setSelectedEventId(id)}
            variant="CHIPS"
            title="경기 이벤트"
            subtitle=""
          />
        </div>
      )}

      {/* Optional Footer (Latest Event Feed + Quick Order Action) */}
      {(!compact || Boolean(footerAction)) && (
        <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[#D5DDE5] pt-2.5 text-[12px]">
          <span className="truncate font-semibold text-[#475569]">
            {player.lastEvent.text}
          </span>
          {footerAction}
        </div>
      )}
    </div>
  );
}
