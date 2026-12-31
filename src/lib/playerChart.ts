/**
 * What the charts of a player draw. Real matches show the stored minute prices and nothing
 * else; the series of demo matches comes from `priceEngine.ts`.
 */
import { buildCandles } from "./matchMarket.ts";
import { isApiBackedMatch, isApiBackedMatchId } from "./matchSync.ts";
import { isListablePlayerId } from "./playerListing.ts";
import {
  deriveCandlesFromEvents,
  derivePlayerMarketData,
  extractInitialMatchEvents,
  formatMinuteLabel,
  roundToTen,
  toChartEventMarker,
} from "./priceEngine.ts";
import type {
  CandleData,
  CandleMinutes,
  Match,
  MatchEvent,
  MatchStatus,
  Player,
  PricePoint,
} from "../types/index.ts";

export type ChartPoint = PricePoint & { slot: number };

export interface PlayerChart {
  /** Empty while only the last price of a real match is known. */
  points: ChartPoint[];
  events: MatchEvent[];
}

export interface PlayerChartInput {
  player: Player;
  match: Match | undefined;
  /** Trading status and minute of the match. */
  status: MatchStatus;
  minute: number;
}

export interface ChartAxis {
  ticks: { slot: number; label: string }[];
  halfTimeSlot: number;
  endSlot: number;
}

const HALF_MINUTES = 45;

/** The prices come from a real match, which is not at hand while only the portfolio knows the player. */
const isPricedByUnknownMatch = ({ player, match }: PlayerChartInput) =>
  match === undefined &&
  ([player.pricedMatchId, player.matchId].some((id) => id !== undefined && isApiBackedMatchId(id)) ||
    // A holding restored from the ledger names no match (`resolveHoldingPlayer`).
    (player.matchId === "unknown" && isListablePlayerId(player.id)));

const isPricedByMatch = (input: PlayerChartInput) =>
  input.match !== undefined ? isApiBackedMatch(input.match) : isPricedByUnknownMatch(input);

function toDemoSeries({ player, status, minute }: PlayerChartInput) {
  const basePrice = roundToTen(player.basePrice ?? player.initialPrice ?? player.currentPrice);
  const openPrice = roundToTen(player.openPrice ?? player.priceHistory[0]?.price ?? basePrice);
  return {
    playerId: player.id,
    openPrice,
    basePrice,
    events: extractInitialMatchEvents({ ...player, openPrice, basePrice }, status),
    currentMinute: minute,
    matchStatus: status,
  };
}

export function resolvePlayerChart(input: PlayerChartInput): PlayerChart {
  const { player, status } = input;
  // Without the match, the status is not that of the match behind the stored prices.
  if (status === "UPCOMING" && !isPricedByUnknownMatch(input)) {
    const price = roundToTen(player.basePrice ?? player.initialPrice ?? player.currentPrice);
    return {
      points: [
        { slot: 0, minute: 0, timeLabel: formatMinuteLabel(0), price, changePercentFromOpen: 0 },
      ],
      events: [],
    };
  }
  const derived = isPricedByMatch(input)
    ? undefined
    : derivePlayerMarketData(toDemoSeries(input));
  const history = derived?.priceHistory ?? player.priceHistory;
  return {
    points: history.map((point) => ({ ...point, slot: point.slot ?? point.minute })),
    events: player.events ?? derived?.events ?? [],
  };
}

/** Quarter-hour ticks. While the first half runs, half-time is expected right after its last minute. */
export function buildChartAxis(points: readonly ChartPoint[]): ChartAxis {
  const last = points.at(-1);
  const lastSlot = last?.slot ?? 0;
  const halfTimeSlot =
    points.find(({ timeLabel }) => timeLabel === "HT")?.slot ??
    // Demo matches have no point for half-time.
    ((last?.minute ?? 0) > HALF_MINUTES ? HALF_MINUTES : Math.max(HALF_MINUTES, lastSlot) + 1);
  const toTick = (minute: number) => ({
    slot: minute < HALF_MINUTES ? minute : halfTimeSlot + minute - HALF_MINUTES,
    label: minute === HALF_MINUTES ? "HT" : formatMinuteLabel(minute),
  });
  return {
    ticks: [0, 15, 30, 45, 60, 75, 90].map(toTick),
    halfTimeSlot,
    endSlot: Math.max(lastSlot, halfTimeSlot + HALF_MINUTES),
  };
}

export function findEventSlot(points: readonly ChartPoint[], event: MatchEvent): number {
  const label = formatMinuteLabel(event.minute, event.extraMinute);
  return points.find(({ timeLabel }) => timeLabel === label)?.slot ?? event.minute;
}

/** The candle in which `event` happened, or -1 without candles. */
export function findCandleIndex(
  candles: readonly CandleData[],
  points: readonly ChartPoint[],
  event: MatchEvent
): number {
  const marked = candles.findIndex(({ matchEvent }) => matchEvent?.id === event.id);
  if (marked !== -1) return marked;
  const slot = findEventSlot(points, event);
  return candles.findLastIndex((candle) => (candle.slot ?? candle.minute ?? 0) <= slot);
}

/** Marks each candle with its strongest event. */
function withEvents(candles: CandleData[], { points, events }: PlayerChart): CandleData[] {
  const strongest = new Map<number, MatchEvent>();
  for (const event of events) {
    const index = findCandleIndex(candles, points, event);
    const known = strongest.get(index);
    if (!known || Math.abs(event.priceImpactPercent) > Math.abs(known.priceImpactPercent)) {
      strongest.set(index, event);
    }
  }
  return candles.map((candle, index) => {
    const matchEvent = strongest.get(index);
    return matchEvent
      ? { ...candle, matchEvent, event: toChartEventMarker(matchEvent) }
      : candle;
  });
}

/** One flat candle for each point, for a chart that draws the closes as a line. */
export function toLineCandles(chart: PlayerChart): CandleData[] {
  return withEvents(
    chart.points.map(({ slot, minute, timeLabel, price }, index) => ({
      index,
      slot,
      minute,
      label: timeLabel ?? formatMinuteLabel(minute),
      open: price,
      high: price,
      low: price,
      close: price,
      volume: 0,
    })),
    chart
  );
}

export function buildPlayerCandles(input: PlayerChartInput, minutes: CandleMinutes): CandleData[] {
  if (input.status !== "UPCOMING" && !isPricedByMatch(input)) {
    return deriveCandlesFromEvents({ ...toDemoSeries(input), minutes });
  }
  const chart = resolvePlayerChart(input);
  return withEvents(buildCandles(chart.points, minutes), chart);
}
