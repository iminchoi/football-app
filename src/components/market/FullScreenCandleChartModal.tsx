"use client";

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { X, Star } from "lucide-react";
import ModalPortal from "@/components/ModalPortal";
import {
  AreaSeries,
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  IChartApi,
  ISeriesApi,
  ISeriesMarkersPluginApi,
  LineStyle,
  LineType,
  SeriesMarker,
  Time,
  UTCTimestamp,
  createChart,
  createSeriesMarkers,
} from "lightweight-charts";
import { useTradeStore, doesPlayerBelongToMatch } from "@/store/useTradeStore";
import { requestLogin } from "@/lib/auth/loginRequest";
import { isRegularTimeOver, resolveTradingStatus } from "@/lib/matchMarket";
import { resolveOrderBlocks } from "@/lib/orderAvailability";
import {
  buildPlayerCandles,
  findCandleIndex,
  resolvePlayerChart,
  toLineCandles,
  type PlayerChartInput,
} from "@/lib/playerChart";
import { EVENT_TYPE_META, formatMinuteLabel } from "@/lib/priceEngine";
import { resolvePlayerQuote } from "@/lib/playerQuote";
import {
  resolveActiveTodayMatches,
  resolveMatchClock,
  resolveMatchForPlayerView,
  resolveMatchScore,
} from "@/lib/matchSync";
import { formatPlayerDisplayName } from "@/lib/playerDisplayName";
import { getTeamCode } from "@/lib/teamCode";
import { getPositionFullLabel } from "@/lib/positionLabel";
import {
  CandleData,
  CandleMinutes,
  ListedEventType,
  Match,
  MatchEvent,
  Player,
  TradeType,
} from "@/types";

type ChartDisplayMode = "CANDLE" | "LINE";

interface FullScreenCandleChartModalProps {
  player: Player | null;
  isOpen: boolean;
  onClose: () => void;
  onSelectTrade?: (player: Player, type: TradeType) => void;
  /** Fixture to chart instead of today's pool (finished past match; `player` is its snapshot). */
  fixedMatch?: Match;
}

const COLOR_SURFACE = "#FFFFFF";
const COLOR_MINT_SURFACE = "#EFF4F2";
const COLOR_BORDER = "#D5DDE5";
const COLOR_GRID = "#EFF4F2";
const COLOR_UP = "#00985F";
const COLOR_DOWN = "#E11D48";
const COLOR_TEXT = "#0F172A";
const COLOR_MUTED = "#475569";
const BASE_TIMESTAMP_SEC = 1700000000;

const ORDER_BUTTONS: readonly { side: TradeType; name: string; className: string }[] = [
  { side: "BUY", name: "매수", className: "bg-[#00985F] hover:bg-[#007A4D]" },
  { side: "SELL", name: "매도", className: "bg-[#E11D48] hover:bg-[#BE123C]" },
];

const CANDLE_LENGTHS: readonly CandleMinutes[] = [1, 3, 15];

function getEventMarkerText({ type, minute, extraMinute }: MatchEvent): string {
  return `${EVENT_TYPE_META[type]?.icon ?? "•"} ${formatMinuteLabel(minute, extraMinute)}`;
}

function getEventChipLabel(type: ListedEventType): string {
  const map: Partial<Record<ListedEventType, string>> = {
    GOAL: "GOAL",
    ASSIST: "ASSIST",
    YELLOW_CARD: "CARD",
    RED_CARD: "RED",
    SAVE: "SAVE",
    CONCEDED: "GOAL AG",
    DEFENSIVE_ACTION: "DEF",
    KEY_PLAY: "KEY",
    BIG_CHANCE_MISS: "MISS",
    SUB_OUT: "SUB",
    SUB_IN: "SUB",
    SUB: "SUB",
  };
  return map[type] ?? EVENT_TYPE_META[type]?.shortTitle ?? type;
}

/** The chart caches its labels by time, so a time always stands for the same minute. */
function toChartTime({ slot, minute, index }: CandleData): UTCTimestamp {
  return (BASE_TIMESTAMP_SEC + (slot ?? minute ?? index) * 60) as UTCTimestamp;
}

interface CrosshairHudProps {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => CandleData | null;
  chartMode: ChartDisplayMode;
}

function getServerHoveredCandleSnapshot(): CandleData | null {
  return null;
}

const CrosshairHud = React.memo(function CrosshairHud({
  subscribe,
  getSnapshot,
  chartMode,
}: CrosshairHudProps) {
  const hoveredCandle = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getServerHoveredCandleSnapshot
  );

  if (!hoveredCandle) return null;

  return (
    <div className="pointer-events-none absolute top-2 left-2.5 right-2.5 z-10 flex items-center justify-between gap-2 rounded-lg border border-[#D5DDE5] bg-[#FFFFFF]/95 px-2.5 py-1 font-sans tabular-nums text-[12px] text-[#475569] shadow-sm backdrop-blur-sm">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 whitespace-nowrap">
        <span className="font-bold text-[#0F172A]">
          {hoveredCandle.label}
        </span>
        {chartMode === "CANDLE" ? (
          <>
            <span>
              시{" "}
              <strong className="text-[#0F172A]">
                {hoveredCandle.open.toLocaleString()}
              </strong>
            </span>
            <span>
              고{" "}
              <strong className="text-[#0F172A]">
                {hoveredCandle.high.toLocaleString()}
              </strong>
            </span>
            <span>
              저{" "}
              <strong className="text-[#0F172A]">
                {hoveredCandle.low.toLocaleString()}
              </strong>
            </span>
            <span>
              종{" "}
              <strong
                className={
                  hoveredCandle.close > hoveredCandle.open
                    ? "text-[#007A4D]"
                    : hoveredCandle.close < hoveredCandle.open
                    ? "text-[#BE123C]"
                    : "text-[#0F172A]"
                }
              >
                {hoveredCandle.close.toLocaleString()}
              </strong>
            </span>
            {hoveredCandle.volume > 0 && (
              <span>
                량{" "}
                <strong className="text-[#0F172A]">
                  {hoveredCandle.volume.toLocaleString()}
                </strong>
              </span>
            )}
          </>
        ) : (
          <span>
            가격{" "}
            <strong className="text-[#0F172A]">
              {hoveredCandle.close.toLocaleString()}P
            </strong>
          </span>
        )}
      </div>
      {hoveredCandle.matchEvent && (
        <span className="shrink-0 font-semibold text-[#007A4D]">
          {getEventMarkerText(hoveredCandle.matchEvent)}
        </span>
      )}
    </div>
  );
});

export default function FullScreenCandleChartModal({
  player: initialPlayer,
  isOpen,
  onClose,
  onSelectTrade,
  fixedMatch,
}: FullScreenCandleChartModalProps) {
  const players = useTradeStore((s) => s.players);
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
  const watchlist = useTradeStore((s) => s.watchlist);
  const isSignedIn = useTradeStore((s) => s.user !== null);
  const toggleWatchlist = useTradeStore((s) => s.toggleWatchlist);

  // Always subscribe to live player from store so ticks update candles in real
  // time; a fixed past fixture keeps its display snapshot instead.
  const player = useMemo(
    () =>
      initialPlayer
        ? fixedMatch
          ? initialPlayer
          : players.find((p) => p.id === initialPlayer.id) ?? initialPlayer
        : null,
    [players, initialPlayer, fixedMatch]
  );

  const [candleMinutes, setCandleMinutes] = useState<CandleMinutes>(3);
  const [chartMode, setChartMode] = useState<ChartDisplayMode>("LINE");
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);

  const hoveredCandleRef = useRef<CandleData | null>(null);
  const crosshairListenersRef = useRef<Set<() => void>>(new Set());
  const selectedCandleIndexRef = useRef<number | null>(null);

  const notifyHoveredCandle = useCallback((next: CandleData | null) => {
    if (hoveredCandleRef.current === next) return;
    hoveredCandleRef.current = next;
    crosshairListenersRef.current.forEach((listener) => listener());
  }, []);

  const subscribeHoveredCandle = useCallback((listener: () => void) => {
    crosshairListenersRef.current.add(listener);
    return () => {
      crosshairListenersRef.current.delete(listener);
    };
  }, []);

  const getHoveredCandleSnapshot = useCallback(
    () => hoveredCandleRef.current,
    []
  );

  useEffect(() => {
    selectedCandleIndexRef.current = null;
    setSelectedEventId(null);
    notifyHoveredCandle(null);
  }, [isOpen, player?.id, notifyHoveredCandle]);

  const chartContainerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const goalHighlightSeriesRef = useRef<ISeriesApi<"Histogram", Time> | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick", Time> | null>(null);
  const areaSeriesRef = useRef<ISeriesApi<"Area", Time> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<"Histogram", Time> | null>(null);
  const candleMarkersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const areaMarkersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const timeToCandleRef = useRef<Map<number, CandleData>>(new Map());
  const balancedRangeRef = useRef<{ minValue: number; maxValue: number } | null>(
    null
  );
  const prevViewKeyRef = useRef<string>("");

  const playerMatch: Match | undefined = useMemo(() => {
    if (!isOpen || !player) return undefined;
    if (fixedMatch) return fixedMatch;
    return resolveMatchForPlayerView({
      player,
      storeMatches: activeTodayMatches,
      activeMatchContext,
      belongsToMatch: doesPlayerBelongToMatch,
    });
  }, [isOpen, fixedMatch, activeMatchContext, activeTodayMatches, player]);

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
  const currentMinute = matchClock.minute;

  const chartInput = useMemo<PlayerChartInput | null>(
    () =>
      isOpen && player
        ? {
            player,
            match: playerMatch,
            status: tradingStatus,
            minute: currentMinute,
          }
        : null,
    [isOpen, player, playerMatch, tradingStatus, currentMinute]
  );
  const chart = useMemo(
    () => (chartInput ? resolvePlayerChart(chartInput) : null),
    [chartInput]
  );
  const candles = useMemo(() => {
    if (!chartInput || !chart) return [];
    return chartMode === "LINE"
      ? toLineCandles(chart)
      : buildPlayerCandles(chartInput, candleMinutes);
  }, [chartInput, chart, chartMode, candleMinutes]);

  const quote = player ? resolvePlayerQuote(player, tradingStatus) : null;
  const isUpOverall = (quote?.diff ?? 0) > 0;
  const isDownOverall = (quote?.diff ?? 0) < 0;

  // Initialize lightweight-charts instance on Soft Ivory Green white canvas
  useEffect(() => {
    if (!isOpen) return;
    const container = chartContainerRef.current;
    if (!container) return;

    const chart = createChart(container, {
      width: container.clientWidth || 420,
      height: container.clientHeight || 340,
      layout: {
        background: { type: ColorType.Solid, color: COLOR_SURFACE },
        textColor: COLOR_MUTED,
        fontFamily:
          "var(--font-sans), ui-sans-serif, system-ui, -apple-system, sans-serif",
        fontSize: 12,
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: COLOR_GRID, style: LineStyle.Dashed },
        horzLines: { color: COLOR_GRID, style: LineStyle.Dashed },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: "rgba(15, 23, 42, 0.22)",
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: COLOR_TEXT,
        },
        horzLine: {
          color: "rgba(15, 23, 42, 0.22)",
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: COLOR_TEXT,
        },
      },
      rightPriceScale: {
        autoScale: true,
        borderColor: COLOR_BORDER,
        scaleMargins: { top: 0.16, bottom: 0.24 },
      },
      timeScale: {
        borderColor: COLOR_BORDER,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 2,
        barSpacing: 12,
        // A whole match with stoppage time fits on a phone.
        minBarSpacing: 1,
        tickMarkFormatter: (time: Time) => {
          if (typeof time === "number") {
            const c = timeToCandleRef.current.get(time);
            if (c) return c.label;
          }
          return "";
        },
      },
      localization: {
        priceFormatter: (price: number) => Math.round(price).toLocaleString(),
        timeFormatter: (time: Time) => {
          if (typeof time === "number") {
            const c = timeToCandleRef.current.get(time);
            if (c) return c.label;
          }
          return "";
        },
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: false,
      },
      handleScale: {
        axisPressedMouseMove: true,
        mouseWheel: true,
        pinch: true,
      },
    });

    // Subtle vertical highlight column behind GOAL candles
    const goalHighlightSeries = chart.addSeries(HistogramSeries, {
      priceScaleId: "goal-bg",
      base: 0,
      lastValueVisible: false,
      priceLineVisible: false,
      autoscaleInfoProvider: () => ({
        priceRange: { minValue: 0, maxValue: 1 },
      }),
    });
    goalHighlightSeries.priceScale().applyOptions({
      scaleMargins: { top: 0, bottom: 0 },
      visible: false,
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: COLOR_UP,
      downColor: COLOR_DOWN,
      borderVisible: false,
      wickUpColor: COLOR_UP,
      wickDownColor: COLOR_DOWN,
      priceFormat: {
        type: "price",
        precision: 0,
        minMove: 10,
      },
      autoscaleInfoProvider: (baseImpl: () => { priceRange: { minValue: number; maxValue: number } } | null) => {
        const res = baseImpl();
        const balanced = balancedRangeRef.current;
        if (!res || !balanced) return res;
        return {
          priceRange: {
            minValue: Math.min(res.priceRange.minValue, balanced.minValue),
            maxValue: Math.max(res.priceRange.maxValue, balanced.maxValue),
          },
        };
      },
    });

    const areaSeries = chart.addSeries(AreaSeries, {
      lineColor: COLOR_UP,
      topColor: "rgba(0, 152, 95, 0.22)",
      bottomColor: "rgba(0, 152, 95, 0.01)",
      lineWidth: 2,
      lineType: LineType.Simple,
      crosshairMarkerVisible: true,
      crosshairMarkerRadius: 4,
      visible: false,
      priceFormat: {
        type: "price",
        precision: 0,
        minMove: 10,
      },
      autoscaleInfoProvider: (baseImpl: () => { priceRange: { minValue: number; maxValue: number } } | null) => {
        const res = baseImpl();
        const balanced = balancedRangeRef.current;
        if (!res || !balanced) return res;
        return {
          priceRange: {
            minValue: Math.min(res.priceRange.minValue, balanced.minValue),
            maxValue: Math.max(res.priceRange.maxValue, balanced.maxValue),
          },
        };
      },
    });

    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: "volume" },
      priceScaleId: "",
      lastValueVisible: false,
      priceLineVisible: false,
    });
    volumeSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.82, bottom: 0 },
    });

    const candleMarkers = createSeriesMarkers(candleSeries, []);
    const areaMarkers = createSeriesMarkers(areaSeries, []);

    chart.subscribeCrosshairMove((param) => {
      if (!param.point || param.time === undefined || typeof param.time !== "number") {
        notifyHoveredCandle(null);
        return;
      }
      const matched = timeToCandleRef.current.get(param.time) ?? null;
      notifyHoveredCandle(matched);
      if (
        selectedCandleIndexRef.current !== null &&
        matched?.index !== selectedCandleIndexRef.current
      ) {
        selectedCandleIndexRef.current = null;
        setSelectedEventId(null);
      }
    });

    chartRef.current = chart;
    goalHighlightSeriesRef.current = goalHighlightSeries;
    candleSeriesRef.current = candleSeries;
    areaSeriesRef.current = areaSeries;
    volumeSeriesRef.current = volumeSeries;
    candleMarkersRef.current = candleMarkers;
    areaMarkersRef.current = areaMarkers;

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          chart.applyOptions({
            width: Math.round(width),
            height: Math.round(height),
          });
        }
      }
    });
    resizeObserver.observe(container);

    return () => {
      resizeObserver.disconnect();
      candleMarkers.detach();
      areaMarkers.detach();
      chart.remove();
      chartRef.current = null;
      // The next chart starts without a view, also for the same player.
      prevViewKeyRef.current = "";
      goalHighlightSeriesRef.current = null;
      candleSeriesRef.current = null;
      areaSeriesRef.current = null;
      volumeSeriesRef.current = null;
      candleMarkersRef.current = null;
      areaMarkersRef.current = null;
      notifyHoveredCandle(null);
    };
  }, [isOpen, notifyHoveredCandle]);

  // Sync data & chart mode (CANDLE vs LINE)
  useEffect(() => {
    if (!isOpen) return;
    const goalSeries = goalHighlightSeriesRef.current;
    const candleSeries = candleSeriesRef.current;
    const areaSeries = areaSeriesRef.current;
    const volumeSeries = volumeSeriesRef.current;
    const candleMarkers = candleMarkersRef.current;
    const areaMarkers = areaMarkersRef.current;
    const chart = chartRef.current;

    if (
      !goalSeries ||
      !candleSeries ||
      !areaSeries ||
      !volumeSeries ||
      !candleMarkers ||
      !areaMarkers ||
      !chart
    ) {
      return;
    }

    const nextMap = new Map<number, CandleData>();
    const candleData: Array<{
      time: UTCTimestamp;
      open: number;
      high: number;
      low: number;
      close: number;
    }> = [];
    const areaData: Array<{ time: UTCTimestamp; value: number }> = [];
    const goalHighlightData: Array<{
      time: UTCTimestamp;
      value: number;
      color: string;
    }> = [];
    const volumeData: Array<{
      time: UTCTimestamp;
      value: number;
      color: string;
    }> = [];
    const markers: SeriesMarker<Time>[] = [];

    let minLow = candles.length > 0 ? candles[0].low : 0;
    let maxHigh = candles.length > 0 ? candles[0].high : 0;
    let maxSingleSpan = candles.length > 0 ? candles[0].high - candles[0].low : 0;

    for (let idx = 0; idx < candles.length; idx++) {
      const c = candles[idx];
      const t = toChartTime(c);
      nextMap.set(t, c);

      candleData.push({
        time: t,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      });
      areaData.push({ time: t, value: c.close });

      const isGoal = c.event?.type === "GOAL";
      goalHighlightData.push({
        time: t,
        value: isGoal ? 1 : 0,
        color: isGoal ? COLOR_MINT_SURFACE : "transparent",
      });

      const isUp = c.close >= c.open;
      volumeData.push({
        time: t,
        value: c.volume,
        color: isUp ? "rgba(0, 152, 95, 0.25)" : "rgba(225, 29, 72, 0.25)",
      });

      if (c.matchEvent) {
        const isNegative = c.matchEvent.priceImpactPercent < 0;
        markers.push({
          time: t,
          position: isNegative ? "belowBar" : "aboveBar",
          color: isNegative ? COLOR_DOWN : COLOR_UP,
          shape: isNegative ? "arrowUp" : "arrowDown",
          text: getEventMarkerText(c.matchEvent),
        });
      }

      if (c.low < minLow) minLow = c.low;
      if (c.high > maxHigh) maxHigh = c.high;
      const span = c.high - c.low;
      if (span > maxSingleSpan) maxSingleSpan = span;
    }

    const lineAccent = isDownOverall ? COLOR_DOWN : COLOR_UP;
    const areaTop = isDownOverall
      ? "rgba(225, 29, 72, 0.22)"
      : "rgba(0, 152, 95, 0.22)";
    const areaBottom = isDownOverall
      ? "rgba(225, 29, 72, 0.01)"
      : "rgba(0, 152, 95, 0.01)";

    // Balance Y-axis scale with generous breathing room so single-event spikes look well-proportioned
    if (candles.length > 0) {
      const totalSpan = Math.max(120, maxHigh - minLow);
      if (maxSingleSpan > totalSpan * 0.45) {
        const targetSpan = maxSingleSpan / 0.45;
        const extra = targetSpan - totalSpan;
        balancedRangeRef.current = {
          minValue: Math.max(100, Math.round(minLow - extra * 0.55)),
          maxValue: Math.round(maxHigh + extra * 0.45),
        };
      } else {
        const pad = Math.max(50, Math.round(totalSpan * 0.14));
        balancedRangeRef.current = {
          minValue: Math.max(100, minLow - pad),
          maxValue: maxHigh + pad,
        };
      }
    } else {
      balancedRangeRef.current = null;
    }

    timeToCandleRef.current = nextMap;
    goalSeries.setData(goalHighlightData);
    candleSeries.setData(candleData);
    areaSeries.setData(areaData);
    volumeSeries.setData(volumeData);

    const isCandleMode = chartMode === "CANDLE";
    candleSeries.applyOptions({ visible: isCandleMode });
    volumeSeries.applyOptions({
      visible: isCandleMode && candles.some(({ volume }) => volume > 0),
    });
    areaSeries.applyOptions({
      visible: !isCandleMode,
      lineColor: lineAccent,
      topColor: areaTop,
      bottomColor: areaBottom,
    });

    candleMarkers.setMarkers(isCandleMode ? markers : []);
    areaMarkers.setMarkers(!isCandleMode ? markers : []);

    const viewKey = `${player?.id ?? ""}:${chartMode}:${candleMinutes}`;
    if (prevViewKeyRef.current !== viewKey) {
      prevViewKeyRef.current = viewKey;
      selectedCandleIndexRef.current = null;
      setSelectedEventId(null);
      notifyHoveredCandle(null);
      chart.timeScale().fitContent();
    }
  }, [
    isOpen,
    candles,
    player?.id,
    candleMinutes,
    chartMode,
    isDownOverall,
    notifyHoveredCandle,
  ]);

  if (!isOpen || !player || !quote || !chart) return null;

  const isWatched = isSignedIn && watchlist.includes(player.id);
  const isPreWaiting = tradingStatus === "UPCOMING";
  // Trading closes at the end of regular time, while the match itself may go on.
  const isExtraTime = playerMatch !== undefined && isRegularTimeOver(playerMatch);
  const isHalfTime = matchClock.isHalfTime && !isExtraTime;
  const orderBlocks = resolveOrderBlocks({
    match: playerMatch,
    status: tradingStatus,
    basePrice: quote.basePrice,
    currentPrice: quote.currentPrice,
    isPriceFinal: player.isPriceFinal,
  });
  const orderNotices = [
    ...new Set([orderBlocks.BUY, orderBlocks.SELL].flatMap((block) => block?.notice ?? [])),
  ];

  const progressPct =
    tradingStatus === "FT"
      ? 100
      : isPreWaiting
      ? 0
      : Math.min(100, Math.max(0, Math.round((currentMinute / 90) * 100)));

  const focusEventCandle = (event: MatchEvent) => {
    const idx = findCandleIndex(candles, chart.points, event);
    if (idx < 0) return;
    selectedCandleIndexRef.current = idx;
    setSelectedEventId(event.id);
    notifyHoveredCandle(candles[idx]);
    const halfSpan = Math.max(4, Math.floor(candles.length * 0.25));
    chartRef.current?.timeScale().setVisibleLogicalRange({
      from: Math.max(-1, idx - halfSpan),
      to: Math.min(candles.length + 1, idx + halfSpan),
    });
  };

  return (
    <ModalPortal onClose={onClose}>
      <div
        className="fixed inset-0 z-[85] flex flex-col bg-[#F6F8F7] animate-fadeIn"
        onClick={(e) => {
          // Clicks on the canvas beside the centered 480px column close the modal.
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div className="mx-auto flex h-full w-full max-w-[480px] flex-col bg-[#F6F8F7] text-[#0F172A] overflow-hidden">
          {/* Tier 1: Slim Header Bar */}
          <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-3.5 pb-1.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <button
                type="button"
                onClick={onClose}
                aria-label="닫기"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[#D5DDE5] bg-[#FFFFFF] text-[#475569] transition hover:text-[#0F172A]"
              >
                <X className="h-4 w-4" />
              </button>

              <div className="flex min-w-0 items-center gap-1.5">
                <h2 className="truncate text-base font-bold tracking-[-0.02em] text-[#0F172A]">
                  {formatPlayerDisplayName(player, "full")}
                </h2>
                <span className="shrink-0 rounded-md border border-[#D5DDE5] bg-[#EFF4F2] px-1.5 py-0.5 text-xs font-semibold text-[#475569]">
                  {getPositionFullLabel(player.position)}
                </span>
                <span className="shrink-0 font-sans tabular-nums text-xs font-semibold text-[#0F172A]">
                  ★{player.stats.rating.toFixed(1)}
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={() => {
                if (!isSignedIn) {
                  requestLogin();
                  return;
                }
                toggleWatchlist(player.id);
              }}
              aria-label={isWatched ? "관심선수 해제" : "관심선수 등록"}
              className={`flex h-8 shrink-0 items-center gap-1 rounded-full border px-2.5 text-xs font-semibold transition active:scale-95 ${
                isWatched
                  ? "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
                  : "border-[#D5DDE5] bg-[#FFFFFF] text-[#475569] hover:text-[#0F172A]"
              }`}
            >
              <span>관심</span>
              <Star
                className={`h-3.5 w-3.5 ${
                  isWatched ? "fill-[#00985F] text-[#00985F]" : ""
                }`}
              />
            </button>
          </div>

          {/* Tier 2: Core Price & Change Badge */}
          <div className="flex shrink-0 items-baseline gap-2.5 px-4 pb-2.5">
            <span
              className={`font-sans tabular-nums text-[28px] font-extrabold leading-none tracking-[-0.03em] ${
                isUpOverall
                  ? "text-[#007A4D]"
                  : isDownOverall
                  ? "text-[#BE123C]"
                  : "text-[#0F172A]"
              }`}
            >
              {quote.currentPrice.toLocaleString()} P
            </span>
            <span
              className={`inline-flex items-center rounded-full border px-2.5 py-0.5 font-sans tabular-nums text-xs font-bold tracking-[-0.02em] ${
                isUpOverall
                  ? "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
                  : isDownOverall
                  ? "border-[#FDA4AF] bg-[#FFF1F2] text-[#BE123C]"
                  : "border-[#CBD5E1] bg-[#EFF4F2] text-[#475569]"
              }`}
            >
              {quote.changePct > 0 ? "+" : ""}
              {quote.changePct.toFixed(2)}% ({quote.diff > 0 ? "+" : ""}
              {quote.diff.toLocaleString()}P)
            </span>
          </div>

          {/* Tier 3: [라인 | 캔들] Mode Switcher + Candle Length */}
          <div className="flex shrink-0 items-center justify-between gap-2 px-4 pb-2.5">
            <div className="inline-flex rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] p-0.5 text-xs font-semibold">
              {(
                [
                  { key: "LINE", label: "라인" },
                  { key: "CANDLE", label: "캔들" },
                ] as { key: ChartDisplayMode; label: string }[]
              ).map((mode) => (
                <button
                  key={mode.key}
                  type="button"
                  onClick={() => setChartMode(mode.key)}
                  className={`rounded-md px-2.5 py-1 transition ${
                    chartMode === mode.key
                      ? "bg-[#ECFDF5] text-[#007A4D]"
                      : "text-[#475569] hover:text-[#0F172A]"
                  }`}
                >
                  {mode.label}
                </button>
              ))}
            </div>

            {chartMode === "CANDLE" && (
              <div className="inline-flex rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] p-0.5 text-xs font-semibold">
                {CANDLE_LENGTHS.map((minutes) => (
                  <button
                    key={minutes}
                    type="button"
                    onClick={() => setCandleMinutes(minutes)}
                    className={`rounded-md px-2.5 py-1 transition ${
                      candleMinutes === minutes
                        ? "bg-[#ECFDF5] text-[#007A4D]"
                        : "text-[#475569] hover:text-[#0F172A]"
                    }`}
                  >
                    {minutes}분
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Summary once trading has closed */}
          {tradingStatus === "FT" && (
            <div className="mx-4 mb-2 flex shrink-0 items-center justify-between gap-2 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-3 py-2 font-sans tabular-nums text-xs">
              <div className="flex items-center gap-1">
                <span className="text-[#475569]">
                  {isExtraTime ? "정규시간 종가" : "최종 종가"}
                </span>
                <strong className="font-bold text-[#0F172A]">
                  {quote.currentPrice.toLocaleString()}P
                </strong>
              </div>
              <span className="text-[#D5DDE5]">|</span>
              <div className="flex items-center gap-1">
                <span className="text-[#475569]">최고</span>
                <strong className="font-semibold text-[#007A4D]">
                  {quote.highPrice.toLocaleString()}
                </strong>
              </div>
              <span className="text-[#D5DDE5]">|</span>
              <div className="flex items-center gap-1">
                <span className="text-[#475569]">최저</span>
                <strong className="font-semibold text-[#BE123C]">
                  {quote.lowPrice.toLocaleString()}
                </strong>
              </div>
              <span className="text-[#D5DDE5]">|</span>
              <div className="flex items-center gap-1">
                <span className="text-[#475569]">변동</span>
                <strong
                  className={`font-bold ${
                    quote.changePct > 0
                      ? "text-[#007A4D]"
                      : quote.changePct < 0
                      ? "text-[#BE123C]"
                      : "text-[#0F172A]"
                  }`}
                >
                  {quote.changePct > 0 ? "+" : ""}
                  {quote.changePct.toFixed(1)}%
                </strong>
              </div>
            </div>
          )}

          {/* White Main Chart Surface + Floating 1-Line Crosshair HUD */}
          <div className="chart-surface-contain relative mx-4 flex-1 min-h-0 overflow-hidden rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF]">
            <CrosshairHud
              subscribe={subscribeHoveredCandle}
              getSnapshot={getHoveredCandleSnapshot}
              chartMode={chartMode}
            />

            {isPreWaiting && (
              <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center bg-[#FFFFFF]/70 px-4 text-center backdrop-blur-[1px]">
                <div className="pointer-events-none absolute inset-x-6 top-1/2 -translate-y-1/2 border-t border-dashed border-[#CBD5E1]" />
                <div className="relative z-10 inline-flex items-center gap-1.5 rounded-full border border-[#D5DDE5] bg-[#FFFFFF]/95 px-3.5 py-2 text-xs font-semibold text-[#0F172A] shadow-sm">
                  <span>⏱ KICK-OFF 대기 · 경기 시작 후 실시간 시세 및 이벤트 반영</span>
                </div>
                <p className="relative z-10 mt-2 font-sans tabular-nums text-xs font-medium text-[#475569]">
                  기준 시가{" "}
                  <strong className="font-bold text-[#0F172A]">
                    {quote.openPrice.toLocaleString()} P
                  </strong>{" "}
                  · 장전 매수/매도 주문 가능
                </p>
              </div>
            )}

            {!isPreWaiting && candles.length === 0 && (
              <p className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-[#FFFFFF] px-4 text-center text-xs font-semibold text-[#475569]">
                {chart.points.length === 0
                  ? "시세 확인 중 · 위 가격은 마지막으로 확인된 시세입니다"
                  : "첫 캔들은 1분 뒤에 표시됩니다"}
              </p>
            )}

            <div ref={chartContainerRef} className="h-full w-full" />
          </div>

          {/* PitchTrade Signature: MATCH TIMELINE Progress Bar + Event Chips */}
          <div className="shrink-0 px-4 pt-2.5 pb-1.5">
            <div className="rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-3 py-2">
              <div className="flex items-center justify-between gap-2 mb-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-bold uppercase tracking-[0.04em] text-[#475569]">
                    MATCH TIMELINE
                  </span>
                  {isPreWaiting ? (
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-[#CBD5E1] bg-[#EFF4F2] px-2.5 py-0.5 font-sans text-xs font-bold text-[#0F172A]">
                      <span>PRE</span>
                      <span className="text-[#475569] font-semibold">KICK-OFF 예정</span>
                    </span>
                  ) : isExtraTime ? (
                    <span className="inline-flex items-center whitespace-nowrap rounded-full border border-[#CBD5E1] bg-[#EFF4F2] px-2.5 py-0.5 font-sans text-xs font-bold text-[#0F172A]">
                      {matchClock.chartLabel}
                    </span>
                  ) : isHalfTime ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-500 px-2.5 py-0.5 font-sans tabular-nums text-xs font-bold text-white">
                      HT 45&apos;
                    </span>
                  ) : matchClock.isLive ? (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-[#00985F] px-2.5 py-0.5 font-sans tabular-nums text-xs font-bold text-white">
                      <span className="relative flex h-1.5 w-1.5">
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-white opacity-75" />
                        <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-white" />
                      </span>
                      {matchClock.chartLabel}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full border border-[#CBD5E1] bg-[#EFF4F2] px-2.5 py-0.5 font-sans text-xs font-bold text-[#0F172A]">
                      FULL TIME
                    </span>
                  )}
                  {(playerMatch || activeMatchContext) && (
                    <span className="font-mono text-xs font-extrabold text-[#0F172A] tabular-nums">
                      {playerMatch
                        ? getTeamCode(playerMatch.homeTeam)
                        : activeMatchContext &&
                          getTeamCode({ name: activeMatchContext.homeTeam, shortName: activeMatchContext.homeTeam })}{" "}
                      {matchScore.display}{" "}
                      {playerMatch
                        ? getTeamCode(playerMatch.awayTeam)
                        : activeMatchContext &&
                          getTeamCode({ name: activeMatchContext.awayTeam, shortName: activeMatchContext.awayTeam })}
                    </span>
                  )}
                </div>
                <span className="font-sans tabular-nums text-xs font-semibold text-[#475569]">
                  0&apos; —{" "}
                  <span
                    className={
                      isHalfTime
                        ? "rounded bg-amber-500/15 px-1 py-0.5 font-bold text-amber-700"
                        : ""
                    }
                  >
                    HT 45&apos;
                  </span>{" "}
                  — 90&apos;
                </span>
              </div>

              <div className="relative h-2 w-full rounded-full bg-[#EFF4F2]">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    isHalfTime ? "bg-amber-500" : "bg-[#00985F]"
                  }`}
                  style={{ width: `${progressPct}%` }}
                />
                {/* Center HT 45' tick mark */}
                <span
                  className={`absolute top-1/2 left-1/2 h-3 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full ${
                    isHalfTime ? "bg-amber-500" : "bg-[#CBD5E1]"
                  }`}
                />
                {/* Event marker dots along the 0'-90' timeline track */}
                {chart.events.map((ev) => {
                  const posPct = Math.min(98, Math.max(2, (ev.minute / 90) * 100));
                  const isNeg = ev.priceImpactPercent < 0;
                  const dotColor =
                    ev.type === "YELLOW_CARD"
                      ? "bg-amber-400"
                      : isNeg
                      ? "bg-[#E11D48]"
                      : "bg-[#00985F]";
                  return (
                    <button
                      key={`track-pin-${ev.id}`}
                      type="button"
                      onClick={() => focusEventCandle(ev)}
                      title={`${formatMinuteLabel(ev.minute, ev.extraMinute)} ${getEventChipLabel(ev.type)}`}
                      className={`absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-sm transition hover:scale-125 ${dotColor}`}
                      style={{ left: `${posPct}%` }}
                    />
                  );
                })}
              </div>

              {chart.events.length > 0 && (
                <div className="mt-2 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
                  {chart.events.map((ev) => {
                    const cfg = EVENT_TYPE_META[ev.type] ?? EVENT_TYPE_META.GOAL;
                    const isSelected = selectedEventId === ev.id;
                    const impact = ev.priceImpactPercent;

                    return (
                      <button
                        key={ev.id}
                        type="button"
                        onClick={() => focusEventCandle(ev)}
                        className={`flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-semibold transition ${
                          isSelected
                            ? "border-[#6EE7B7] bg-[#ECFDF5] text-[#0F172A]"
                            : "border-[#D5DDE5] bg-[#F6F8F7] text-[#0F172A] hover:border-[#6EE7B7]"
                        }`}
                      >
                        <span>{cfg.icon}</span>
                        <span className="font-sans tabular-nums text-[#475569]">
                          {formatMinuteLabel(ev.minute, ev.extraMinute)}
                        </span>
                        <span>{getEventChipLabel(ev.type)}</span>
                        <span
                          className={`font-sans tabular-nums text-xs font-bold ${
                            impact > 0
                              ? "text-[#007A4D]"
                              : impact < 0
                              ? "text-[#BE123C]"
                              : "text-[#475569]"
                          }`}
                        >
                          {impact > 0 ? "+" : ""}
                          {impact.toFixed(1)}%
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Bottom Safe-Area Action Bar: Direct Buy / Sell Trigger */}
          <div className="shrink-0 bg-[#F6F8F7] px-4 pt-1.5 pb-[calc(1.25rem+env(safe-area-inset-bottom))]">
            {orderNotices.map((notice) => (
              <p
                key={notice}
                className="pb-1.5 text-center text-[12px] font-semibold text-[#475569]"
              >
                {notice}
              </p>
            ))}
            <div className="grid grid-cols-2 gap-2.5">
              {ORDER_BUTTONS.map(({ side, name, className }) => {
                const isBlocked = orderBlocks[side] !== null;
                return (
                  <button
                    key={side}
                    type="button"
                    disabled={isBlocked}
                    onClick={() => {
                      onClose();
                      onSelectTrade?.(player, side);
                    }}
                    className={`flex h-12 items-center justify-center rounded-xl text-sm font-semibold transition ${
                      isBlocked
                        ? "cursor-not-allowed border border-[#D5DDE5] bg-[#EFF4F2] text-[#475569]"
                        : `text-white active:scale-[0.98] ${className}`
                    }`}
                  >
                    {isBlocked ? `${name} 불가` : `${name} 주문하기`}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
