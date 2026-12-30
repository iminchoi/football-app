"use client";

import React, { useEffect, useMemo, useState } from "react";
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
  clampToPriceLimit,
  doesPlayerBelongToMatch,
} from "@/store/useTradeStore";
import {
  EVENT_TYPE_META,
  calculateDiffFromOpen,
  derivePlayerMarketData,
  extractInitialMatchEvents,
  seededNoise,
  type LastMatchReviewData,
} from "@/lib/priceEngine";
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
import {
  ChartEventMarker,
  ChartEventType,
  Match,
  Player,
  PricePoint,
} from "@/types";

type ChartViewMode = "MATCH_TIMELINE" | "OVERALL_MARKET";
type OverallPeriod = "1M" | "1D" | "1W" | "1M_MONTH";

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

interface OverallPoint {
  timeLabel: string;
  price: number;
  changePct: number;
}

const OVERALL_PERIOD_TABS: {
  key: OverallPeriod;
  label: string;
  desc: string;
}[] = [
  { key: "1M", label: "1분", desc: "최근 20분 분봉 추이" },
  { key: "1D", label: "일", desc: "최근 14일 일별 종가 추이" },
  { key: "1W", label: "주", desc: "최근 12주 주간 시세 흐름" },
  { key: "1M_MONTH", label: "월", desc: "최근 6개월 시즌 월간 추이" },
];

export const EVENT_PIN_CONFIG: Record<
  ChartEventType,
  {
    icon: string;
    shortTitle: string;
    fill: string;
    stroke: string;
    ring: string;
    chipBg: string;
    chipText: string;
    chipBorder: string;
  }
> = {
  ...EVENT_TYPE_META,
  SUB_OUT: {
    icon: "🔄",
    shortTitle: "교체 아웃",
    fill: "#A8B2BC",
    stroke: "#cbd5e1",
    ring: "rgba(168, 178, 188, 0.22)",
    chipBg: "bg-slate-100",
    chipText: "text-slate-700",
    chipBorder: "border-slate-300",
  },
  SUB_IN: {
    icon: "🔄",
    shortTitle: "교체 투입",
    fill: "#00985F",
    stroke: "#a7f3d0",
    ring: "rgba(0, 152, 95, 0.22)",
    chipBg: "bg-[#ECFDF5]",
    chipText: "text-[#007A4D]",
    chipBorder: "border-[#6EE7B7]",
  },
  SUB: {
    icon: "🔄",
    shortTitle: "교체",
    fill: "#A8B2BC",
    stroke: "#cbd5e1",
    ring: "rgba(168, 178, 188, 0.22)",
    chipBg: "bg-slate-100",
    chipText: "text-slate-700",
    chipBorder: "border-slate-300",
  },
};

function buildOverallSeries(
  player: Player,
  period: OverallPeriod,
  effectiveCurrentPrice?: number
): OverallPoint[] {
  const basePrice = roundToTen(
    player.basePrice ?? player.initialPrice ?? player.currentPrice
  );
  const currentPrice = roundToTen(
    effectiveCurrentPrice ?? player.currentPrice
  );

  if (period === "1M") {
    const count = 16;
    const points: OverallPoint[] = [];
    const now = new Date();
    let cursor = basePrice;
    for (let i = 0; i < count; i++) {
      const t = new Date(now.getTime() - (count - 1 - i) * 2 * 60 * 1000);
      const label = `${String(t.getHours()).padStart(2, "0")}:${String(
        t.getMinutes()
      ).padStart(2, "0")}`;
      if (i === count - 1) {
        points.push({
          timeLabel: label,
          price: currentPrice,
          changePct: Number(
            (((currentPrice - basePrice) / basePrice) * 100).toFixed(2)
          ),
        });
      } else {
        const n = seededNoise(`${player.id}-1M`, i);
        const drift =
          ((currentPrice - basePrice) / count) * (0.65 + n * 0.7);
        const wave = (n - 0.48) * basePrice * 0.028;
        cursor = clampToPriceLimit(cursor + drift + wave, basePrice);
        points.push({
          timeLabel: label,
          price: cursor,
          changePct: Number(
            (((cursor - basePrice) / basePrice) * 100).toFixed(2)
          ),
        });
      }
    }
    return points;
  }

  if (period === "1D") {
    const count = 14;
    const points: OverallPoint[] = [];
    const now = new Date();
    let cursor = clampToPriceLimit(
      basePrice * (0.94 + seededNoise(player.id, 101) * 0.08),
      basePrice
    );
    for (let i = 0; i < count; i++) {
      const d = new Date(now);
      d.setDate(now.getDate() - (count - 1 - i));
      const label = `${String(d.getMonth() + 1).padStart(2, "0")}.${String(
        d.getDate()
      ).padStart(2, "0")}`;
      if (i === count - 1) {
        points.push({
          timeLabel: label,
          price: currentPrice,
          changePct: Number(
            (((currentPrice - basePrice) / basePrice) * 100).toFixed(2)
          ),
        });
      } else {
        const n = seededNoise(`${player.id}-1D`, i);
        const step = (n - 0.47) * basePrice * 0.045;
        cursor = clampToPriceLimit(cursor + step, basePrice);
        points.push({
          timeLabel: label,
          price: cursor,
          changePct: Number(
            (((cursor - basePrice) / basePrice) * 100).toFixed(2)
          ),
        });
      }
    }
    return points;
  }

  if (period === "1W") {
    const count = 12;
    const points: OverallPoint[] = [];
    const now = new Date();
    let cursor = clampToPriceLimit(
      basePrice * (0.9 + seededNoise(player.id, 202) * 0.12),
      basePrice
    );
    for (let i = 0; i < count; i++) {
      const d = new Date(now);
      d.setDate(now.getDate() - (count - 1 - i) * 7);
      const label = `${String(d.getMonth() + 1).padStart(2, "0")}.${String(
        d.getDate()
      ).padStart(2, "0")}`;
      if (i === count - 1) {
        points.push({
          timeLabel: label,
          price: currentPrice,
          changePct: Number(
            (((currentPrice - basePrice) / basePrice) * 100).toFixed(2)
          ),
        });
      } else {
        const n = seededNoise(`${player.id}-1W`, i);
        const step = (n - 0.46) * basePrice * 0.06;
        cursor = clampToPriceLimit(cursor + step, basePrice);
        points.push({
          timeLabel: label,
          price: cursor,
          changePct: Number(
            (((cursor - basePrice) / basePrice) * 100).toFixed(2)
          ),
        });
      }
    }
    return points;
  }

  const months = ["11월", "12월", "1월", "2월", "3월", "4월"];
  let cursor = clampToPriceLimit(
    basePrice * (0.88 + seededNoise(player.id, 303) * 0.14),
    basePrice
  );
  return months.map((mLabel, idx) => {
    if (idx === months.length - 1) {
      return {
        timeLabel: mLabel,
        price: currentPrice,
        changePct: Number(
          (((currentPrice - basePrice) / basePrice) * 100).toFixed(2)
        ),
      };
    }
    const n = seededNoise(`${player.id}-MONTH`, idx);
    cursor = clampToPriceLimit(
      cursor + (n - 0.45) * basePrice * 0.075,
      basePrice
    );
    return {
      timeLabel: mLabel,
      price: cursor,
      changePct: Number(
        (((cursor - basePrice) / basePrice) * 100).toFixed(2)
      ),
    };
  });
}

function formatXAxisTick(min: number): string {
  if (min === 0) return "0'(킥오프)";
  if (min === 45) return "45'(HT)";
  if (min === 90) return "90'(FT)";
  if (min > 90) return `90+${min - 90}'`;
  return `${min}'`;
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

  const [viewMode, setViewMode] = useState<ChartViewMode>("MATCH_TIMELINE");
  const [preMatchMode, setPreMatchMode] = useState<"PRE" | "LAST_FT">("PRE");
  const [overallPeriod, setOverallPeriod] = useState<OverallPeriod>("1D");
  const [selectedEventMinute, setSelectedEventMinute] = useState<number | null>(
    null
  );
  const { containerRef: timelineChartRef, isReady: isTimelineChartReady } =
    useVisibleChartContainer();
  const { containerRef: overallChartRef, isReady: isOverallChartReady } =
    useVisibleChartContainer();

  useEffect(() => {
    // Every newly selected player opens on the match timeline so the chart
    // source never carries over from the previously selected player.
    setViewMode("MATCH_TIMELINE");
    setPreMatchMode("PRE");
    setSelectedEventMinute(null);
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

  const matchStatus: "LIVE" | "FT" | "UPCOMING" = matchClock.status;

  const basePrice = roundToTen(
    player.basePrice ?? player.initialPrice ?? player.currentPrice
  );
  const rawOpenPrice =
    matchStatus === "UPCOMING"
      ? basePrice
      : roundToTen(player.openPrice ?? player.priceHistory[0]?.price ?? basePrice);

  // Derive SSOT timeline & metrics from player.events and openPrice (forced empty on PRE)
  const ssotData = useMemo(() => {
    const events =
      matchStatus === "UPCOMING"
        ? []
        : extractInitialMatchEvents(
            {
              ...player,
              openPrice: rawOpenPrice,
              basePrice,
            },
            matchStatus
          );
    const endMin =
      matchClock.isFinished
        ? matchClock.minute
        : matchClock.isUpcoming
        ? 0
        : matchClock.minute;
    return derivePlayerMarketData({
      playerId: player.id,
      openPrice: rawOpenPrice,
      basePrice,
      events,
      currentMinute: endMin,
      matchStatus,
    });
  }, [
    player,
    rawOpenPrice,
    basePrice,
    matchStatus,
    matchClock.isFinished,
    matchClock.isUpcoming,
    matchClock.minute,
  ]);

  // Do not synthesize fabricated past-match events on the chart.
  const lastMatchReview = useMemo<LastMatchReviewData | null>(() => null, []);

  const isViewingLastMatch = matchStatus === "UPCOMING" && preMatchMode === "LAST_FT" && Boolean(lastMatchReview);

  const hasSimulatedEvents = useMemo(() => {
    if (matchStatus === "UPCOMING" && !isViewingLastMatch) return false;
    if (playerMatch?.providerMode === "SIMULATED_EVENTS") return true;
    if ((player.events ?? []).some((e) => e.source === "SIMULATED")) return true;
    if ((playerMatch?.events ?? []).some((e) => e.source === "SIMULATED")) {
      return true;
    }
    return ssotData.events.some((e) => e.source === "SIMULATED");
  }, [
    isViewingLastMatch,
    matchStatus,
    player.events,
    playerMatch?.events,
    playerMatch?.providerMode,
    ssotData.events,
  ]);

  const quote = resolvePlayerQuote(player, matchStatus);
  const openPrice = isViewingLastMatch && lastMatchReview
    ? lastMatchReview.openPrice
    : quote.openPrice;
  const closePrice = isViewingLastMatch && lastMatchReview
    ? lastMatchReview.marketData.currentPrice
    : quote.currentPrice;
  const highPrice = isViewingLastMatch && lastMatchReview
    ? lastMatchReview.marketData.highPrice
    : matchStatus === "UPCOMING"
    ? quote.highPrice
    : player.highPrice ?? ssotData.highPrice;
  const lowPrice = isViewingLastMatch && lastMatchReview
    ? lastMatchReview.marketData.lowPrice
    : matchStatus === "UPCOMING"
    ? quote.lowPrice
    : player.lowPrice ?? ssotData.lowPrice;
  const timelineData: PricePoint[] = isViewingLastMatch && lastMatchReview
    ? lastMatchReview.marketData.priceHistory
    : ssotData.priceHistory;
  const canonicalEvents = isViewingLastMatch && lastMatchReview
    ? lastMatchReview.events
    : matchStatus === "UPCOMING"
    ? []
    : player.events ?? ssotData.events;

  const eventPoints = useMemo(
    () =>
      timelineData.filter(
        (pt): pt is PricePoint & { event: ChartEventMarker } =>
          Boolean(pt.event)
      ),
    [timelineData]
  );

  const activeEventPoint = useMemo(() => {
    if (eventPoints.length === 0) return null;
    if (selectedEventMinute !== null) {
      const found = eventPoints.find((p) => p.minute === selectedEventMinute);
      if (found) return found;
    }
    return eventPoints[eventPoints.length - 1];
  }, [eventPoints, selectedEventMinute]);

  const diffFromOpen = calculateDiffFromOpen(closePrice, openPrice);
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

  const maxTimelineMinute = useMemo(() => {
    const lastMin = timelineData[timelineData.length - 1]?.minute ?? 90;
    return Math.max(90, lastMin);
  }, [timelineData]);

  const overallSeries = useMemo(
    () =>
      viewMode === "OVERALL_MARKET"
        ? buildOverallSeries(player, overallPeriod, quote.currentPrice)
        : [],
    [viewMode, player, overallPeriod, quote.currentPrice]
  );

  const matchTabLabel = matchClock.chartLabel;
  const playerDisplayName = formatPlayerDisplayName(player, "full");

  // Unified PitchTrade Light Palette: Up = #00985F, Down = #E11D48, Flat = #64748B
  const strokeColor = isUpFromOpen
    ? "#00985F"
    : isDownFromOpen
    ? "#E11D48"
    : "#64748B";
  const gradientId = `matchAreaGrad-${player.id}`;
  const overallGradientId = `overallAreaGrad-${player.id}`;

  const isPreWaiting = matchStatus === "UPCOMING" && !isViewingLastMatch;
  const hasScheduledMatch = Boolean(playerMatch || activeMatchContext);

  return (
    <div
      className={`border border-[#D5DDE5] bg-[#F6F8F7] ${
        compact ? "rounded-xl p-2.5" : "rounded-2xl p-3"
      }`}
    >
      {/* 1. Compact 1-Row Header: [당일 경기 | 전체 시세] + [↗ 확대] */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="grid flex-1 grid-cols-2 gap-1 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] p-1">
          <button
            type="button"
            onClick={() => setViewMode("MATCH_TIMELINE")}
            className={`flex items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-[12px] font-extrabold transition ${
              viewMode === "MATCH_TIMELINE"
                ? "bg-[#FFFFFF] text-[#0F172A] shadow-sm ring-1 ring-[#D5DDE5]"
                : "text-[#475569] hover:text-[#0F172A]"
            }`}
          >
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
            <span className="truncate">{matchTabLabel}</span>
          </button>

          <button
            type="button"
            onClick={() => setViewMode("OVERALL_MARKET")}
            className={`flex items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[12px] font-extrabold transition ${
              viewMode === "OVERALL_MARKET"
                ? "bg-[#FFFFFF] text-[#0F172A] shadow-sm ring-1 ring-[#D5DDE5]"
                : "text-[#475569] hover:text-[#0F172A]"
            }`}
          >
            <span>전체 시세</span>
          </button>
        </div>

        {onOpenFullScreenCandle && (
          <button
            type="button"
            onClick={onOpenFullScreenCandle}
            title="캔들 차트 크게 보기"
            className="inline-flex h-[36px] shrink-0 items-center gap-1 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-2.5 text-[12px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:text-[#007A4D] active:scale-95"
          >
            <Maximize2 className="h-3.5 w-3.5" />
            <span>확대</span>
          </button>
        )}
      </div>

      {/* 2. Slim 1-Line Match Subheader + Simulation Source Badge + Optional PRE/LAST_FT Toggle */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 px-0.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <p className="truncate text-[12px] font-bold text-[#475569]">
            {isViewingLastMatch && lastMatchReview ? (
              <span className="text-[#0F172A]">{lastMatchReview.matchLabel}</span>
            ) : playerMatch ? (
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
            <span className="shrink-0 rounded-md border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[11px] font-extrabold text-amber-900">
              시뮬레이션 이벤트 포함
            </span>
          )}
        </div>

        {/* PRE: the last finished match opens from the kickoff placeholder; this returns to today */}
        {isViewingLastMatch && viewMode === "MATCH_TIMELINE" && (
          <button
            type="button"
            onClick={() => {
              setPreMatchMode("PRE");
              setSelectedEventMinute(null);
            }}
            className="shrink-0 rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] px-2 py-1 text-[12px] font-extrabold text-[#007A4D] transition hover:border-[#00985F]"
          >
            ← 오늘 경기로
          </button>
        )}
      </div>

      {/* 3. Main Chart Area */}
      {viewMode === "MATCH_TIMELINE" ? (
        <>
          <div
            className={`relative mt-2 flex w-full flex-col rounded-xl bg-[#FFFFFF] border border-[#D5DDE5] ${
              compact ? "pt-2 pr-1.5 pb-1 pl-1" : "rounded-2xl pt-2.5 pr-2 pb-1.5 pl-1"
            }`}
          >
            {!isPreWaiting && (
              <div className="flex flex-wrap items-center gap-2.5 px-3 pb-1 text-[12px] font-bold text-[#475569] tabular-nums">
                <span className="inline-flex items-center gap-1">
                  <span className="inline-block h-0.5 w-3 border-t-2 border-dashed border-[#00985F]" />
                  {isViewingLastMatch ? "직전 종가" : "현재가"} ({closePrice.toLocaleString()}P)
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
                  className={`relative z-10 inline-flex items-center gap-1.5 rounded-full border border-[#D5DDE5] bg-[#FFFFFF]/95 font-bold text-[#0F172A] shadow-sm backdrop-blur-sm ${
                    compact ? "px-3 py-1 text-[11px]" : "px-3.5 py-2 text-[12px]"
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
                {lastMatchReview && (
                  <button
                    type="button"
                    onClick={() => setPreMatchMode("LAST_FT")}
                    className={`relative z-10 inline-flex items-center gap-1.5 rounded-full border border-[#6EE7B7] bg-[#ECFDF5] font-extrabold text-[#007A4D] transition hover:bg-[#00985F] hover:text-white active:scale-95 ${
                      compact ? "mt-2 px-3 py-1 text-[11px]" : "mt-3 px-3.5 py-1.5 text-[12px]"
                    }`}
                  >
                    <span>📊 지난 경기 시세 차트 바로 보기 →</span>
                  </button>
                )}
              </div>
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
                    data={timelineData}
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
                      stroke="#f1f5f9"
                      vertical={false}
                    />

                    <XAxis
                      dataKey="minute"
                      type="number"
                      domain={[0, maxTimelineMinute]}
                      ticks={[0, 15, 30, 45, 60, 75, 90]}
                      tickFormatter={formatXAxisTick}
                      tick={{ fontSize: 10, fill: "#64748b", fontWeight: 700 }}
                      axisLine={{ stroke: "#e2e8f0" }}
                      tickLine={false}
                    />

                    <YAxis
                      domain={yDomain}
                      orientation="right"
                      width={52}
                      tickFormatter={(v: number) => `${v.toLocaleString()}`}
                      tick={{ fontSize: 10, fill: "#94a3b8", fontWeight: 600 }}
                      axisLine={false}
                      tickLine={false}
                    />

                    <ReferenceLine
                      x={45}
                      stroke="#f59e0b"
                      strokeDasharray="4 4"
                      strokeWidth={1.2}
                      label={{
                        value: "HT 45'",
                        position: "insideTop",
                        fill: "#d97706",
                        fontSize: 10,
                        fontWeight: 800,
                      }}
                    />

                    <ReferenceLine
                      y={openPrice}
                      stroke="#94a3b8"
                      strokeDasharray="4 3"
                      strokeWidth={1.1}
                      label={{
                        value: `시가 ${openPrice.toLocaleString()}P`,
                        position: "insideBottomLeft",
                        fill: "#64748b",
                        fontSize: 10,
                        fontWeight: 800,
                      }}
                    />

                    {/* Current Price Brand Green Dashed Reference Line */}
                    <ReferenceLine
                      y={closePrice}
                      stroke="#00985F"
                      strokeDasharray="5 3"
                      strokeWidth={1.3}
                    />

                    {activeEventPoint && (
                      <ReferenceLine
                        x={activeEventPoint.minute}
                        stroke={
                          EVENT_PIN_CONFIG[activeEventPoint.event.type]?.fill ??
                          "#00985F"
                        }
                        strokeDasharray="2 2"
                        strokeWidth={1.5}
                      />
                    )}

                    <Tooltip
                      content={({ active, payload }) => {
                        if (!active || !payload || payload.length === 0) {
                          return null;
                        }
                        const pt = payload[0].payload as PricePoint;
                        const diff = pt.price - openPrice;
                        const pct =
                          openPrice > 0
                            ? ((diff / openPrice) * 100).toFixed(2)
                            : "0.00";
                        const up = diff > 0;
                        const down = diff < 0;
                        const ev = pt.event;
                        const pinCfg = ev ? EVENT_PIN_CONFIG[ev.type] : null;

                        return (
                          <div className="rounded-xl border border-[#D5DDE5] bg-[#FFFFFF]/95 px-3 py-2 text-[#0F172A] shadow-lg backdrop-blur-sm">
                            <div className="flex items-center justify-between gap-3 text-[12px] font-bold text-[#475569]">
                              <span>
                                ⏱️{" "}
                                {pt.minute === 0
                                  ? "0' (킥오프 시가)"
                                  : pt.minute === 45
                                  ? "45' (하프타임)"
                                  : pt.minute === 90
                                  ? "90' (정규시간 종료)"
                                  : `${pt.timeLabel ?? `${pt.minute}'`} 경과`}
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
                        payload?: PricePoint;
                      }) => {
                        const { cx, cy, index, payload } = dotProps;
                        if (
                          typeof cx !== "number" ||
                          typeof cy !== "number" ||
                          !payload
                        ) {
                          return <g key={`empty-${index}`} />;
                        }

                        const isLast = index === timelineData.length - 1;
                        const ev = payload.event;

                        if (ev) {
                          const cfg =
                            EVENT_PIN_CONFIG[ev.type] ?? EVENT_PIN_CONFIG.GOAL;
                          const isSelected =
                            activeEventPoint?.minute === payload.minute;

                          return (
                            <g
                              key={`ev-pin-${payload.minute}-${index}`}
                              className="cursor-pointer"
                              onClick={() =>
                                setSelectedEventMinute(payload.minute)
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
                                x={cx - 14}
                                y={Math.max(2, cy - 26)}
                                width={28}
                                height={13}
                                rx={4}
                                fill="#0f172a"
                                opacity={0.9}
                              />
                              <text
                                x={cx}
                                y={Math.max(11, cy - 17)}
                                textAnchor="middle"
                                fill="#ffffff"
                                fontSize={8.5}
                                fontWeight={800}
                                fontFamily="monospace"
                              >
                                {payload.minute > 90
                                  ? `90+${payload.minute - 90}'`
                                  : `${payload.minute}'`}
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
                                    : "rgba(100, 116, 139, 0.22)"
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

                        if (payload.minute === 0 || payload.minute === 45) {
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
          {(!compact || canonicalEvents.length > 0) && (
            <div className="mt-2">
              <MatchEventTimeline
                events={canonicalEvents}
                selectedMinute={activeEventPoint?.minute ?? null}
                onSelectEvent={(ev) => setSelectedEventMinute(ev.minute)}
                variant="CHIPS"
                title="경기 이벤트"
                subtitle=""
              />
            </div>
          )}
        </>
      ) : (
        /* Tab 2: [📈 전체 시세] (1분 / 일 / 주 / 월) */
        <div className="mt-2.5">
          <div className="flex items-center justify-between gap-1 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] p-1">
            {OVERALL_PERIOD_TABS.map((tab) => {
              const active = overallPeriod === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setOverallPeriod(tab.key)}
                  className={`flex-1 rounded-lg py-1.5 text-[12px] font-extrabold transition ${
                    active
                      ? "bg-[#FFFFFF] text-[#0F172A] shadow-sm"
                      : "text-[#475569] hover:text-[#0F172A]"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div className="mt-1.5 flex items-center justify-between px-1 text-[12px] font-semibold text-[#475569]">
            <span>
              {
                OVERALL_PERIOD_TABS.find((t) => t.key === overallPeriod)
                  ?.desc
              }
            </span>
            <span className="font-mono font-extrabold text-[#0F172A] tabular-nums">
              기준가 {basePrice.toLocaleString()}P
            </span>
          </div>

          <div
            ref={overallChartRef}
            className={`mt-1.5 w-full min-w-0 rounded-2xl bg-[#FFFFFF] border border-[#D5DDE5] pt-3 pr-2 pb-1.5 pl-1 ${
              compact ? "h-[164px]" : "h-60"
            }`}
          >
            {isOverallChartReady && (
            <ResponsiveContainer
              width="100%"
              height="100%"
              minWidth={0}
              minHeight={compact ? 148 : 180}
            >
              <AreaChart
                data={overallSeries}
                margin={{ top: 12, right: 14, left: 0, bottom: 4 }}
              >
                <defs>
                  <linearGradient
                    id={overallGradientId}
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="1"
                  >
                    <stop
                      offset="0%"
                      stopColor={strokeColor}
                      stopOpacity={0.3}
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
                  stroke="#E2E8F0"
                  vertical={false}
                />
                <XAxis
                  dataKey="timeLabel"
                  tick={{ fontSize: 11, fill: "#475569", fontWeight: 700 }}
                  axisLine={{ stroke: "#D5DDE5" }}
                  tickLine={false}
                />
                <YAxis
                  domain={["auto", "auto"]}
                  orientation="right"
                  width={54}
                  tickFormatter={(v: number) => `${v.toLocaleString()}`}
                  tick={{ fontSize: 11, fill: "#475569", fontWeight: 700 }}
                  axisLine={false}
                  tickLine={false}
                />
                <ReferenceLine
                  y={closePrice}
                  stroke="#00985F"
                  strokeDasharray="4 3"
                />
                <Tooltip
                  content={({ active, payload }) => {
                    if (!active || !payload || payload.length === 0)
                      return null;
                    const pt = payload[0].payload as OverallPoint;
                    return (
                      <div className="rounded-xl border border-[#D5DDE5] bg-[#FFFFFF]/95 px-3 py-2 text-[12px] text-[#0F172A] shadow-lg backdrop-blur-sm">
                        <div className="font-bold text-[#475569]">
                          {pt.timeLabel}
                        </div>
                        <div className="mt-0.5 font-mono text-[14px] font-black tabular-nums">
                          {pt.price.toLocaleString()} P (
                          <span
                            className={
                              pt.changePct > 0
                                ? "text-[#007A4D]"
                                : pt.changePct < 0
                                ? "text-[#BE123C]"
                                : "text-[#475569]"
                            }
                          >
                            {pt.changePct >= 0 ? "+" : ""}
                            {pt.changePct}%
                          </span>
                          )
                        </div>
                      </div>
                    );
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="price"
                  stroke={strokeColor}
                  strokeWidth={2.5}
                  fill={`url(#${overallGradientId})`}
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
            )}
          </div>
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
