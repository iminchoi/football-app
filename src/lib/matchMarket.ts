/**
 * Prices of real matches for every screen, the order check, and the rankings. This module
 * alone decides which goals, which minute, and which side count, so that all of them agree;
 * the pricing rules are in `matchPricing.ts`.
 */
import {
  createMatchPricer,
  hasTwoFullLineups,
  type MatchPlayerPrice,
  type MinuteReturn,
  type PricedEvent,
} from "./matchPricing.ts";
import { canonicalizeTeamKey, resolveMatchClock } from "./matchSync.ts";
import {
  calculateChangePercentFromOpen,
  EVENT_TYPE_META,
  formatMinuteLabel,
  roundToTen,
  toChartEventMarker,
} from "./priceEngine.ts";
import type {
  CandleData,
  Match,
  MatchEvent,
  MatchStatus,
  Player,
  PricePoint,
  PricingClock,
  TeamInfo,
} from "../types/index.ts";

export type MarketPlayer = Pick<Player, "id" | "name" | "position"> &
  Partial<
    Pick<Player, "englishName" | "nationalTeam" | "teamId" | "teamName" | "teamShort">
  >;

export interface PlayerMarket {
  /** The base price. */
  openPrice: number;
  currentPrice: number;
  /** One minute before `currentPrice`. */
  previousPrice: number;
  highPrice: number;
  lowPrice: number;
  /** Present once regular time is over. */
  closePrice?: number;
  /** The player has left the pitch: the price no longer changes. */
  isPriceFinal: boolean;
  onPitch: boolean;
  events: MatchEvent[];
  /** Kickoff, then one point per minute, stoppage time and half-time included. */
  priceHistory: PricePoint[];
}

export interface MatchMarket {
  clock: PricingClock;
  quote(player: MarketPlayer, basePrice: number): PlayerMarket;
}

const MINUTE_MS = 60_000;
const FULL_TIME: PricingClock = { phase: "FT", minute: 90 };
const EXTRA_TIME_STATUSES: readonly string[] = ["ET", "BT", "P"];

/** Extra time or a shootout: the match goes on, but prices and trading have ended. */
export function isRegularTimeOver(match: Match): boolean {
  return (
    resolveMatchClock(match).isLive &&
    (match.pricingFacts?.clock.phase === "FT" ||
      EXTRA_TIME_STATUSES.includes(match.rawStatus ?? ""))
  );
}

/** Status for orders and quotes: trading closes with regular time, not with the match. */
export function resolveTradingStatus(match: Match): MatchStatus {
  return isRegularTimeOver(match) ? "FT" : resolveMatchClock(match).status;
}

/**
 * Clock of the prices at `nowMs`, or null for a live match without settled facts. It moves on
 * from the time at which the data was true, but only while the provider's clock is known to run.
 */
export function resolvePricingClock(match: Match, nowMs: number): PricingClock | null {
  const { isUpcoming, isFinished } = resolveMatchClock(match);
  if (isUpcoming) return { phase: "PRE", minute: 0 };
  const settled = match.pricingFacts?.clock;
  if (!settled) return isFinished ? FULL_TIME : null;

  const { phase, minute, stoppageMinute } = settled;
  const dataAtMs = match.dataAtMs ?? match.detailFetchedAtMs;
  if (
    dataAtMs === undefined ||
    (phase !== "1H" && phase !== "2H") ||
    match.rawStatus?.toUpperCase() !== phase ||
    stoppageMinute !== undefined ||
    match.unsettled !== undefined ||
    match.isScoreSettling
  ) {
    return settled;
  }
  const elapsed = Math.max(0, Math.floor((nowMs - dataAtMs) / MINUTE_MS));
  return { phase, minute: Math.min(phase === "1H" ? 45 : 90, minute + elapsed) };
}

/**
 * `clock`, moved to the start of the second half once `match` has settled events of it: the
 * provider can list them while its clock still stands in the first half or at half-time.
 */
function toReachedHalf(
  clock: PricingClock | null,
  { pricingFacts }: Match,
  asOfMs = Infinity
): PricingClock | null {
  if (!pricingFacts || (clock?.phase !== "1H" && clock?.phase !== "HT")) return clock;
  const isReached = [...pricingFacts.scoringTimeline, ...pricingFacts.events].some(
    ({ minute, detectedAt = 0 }) => minute > 45 && detectedAt <= asOfMs
  );
  return isReached ? { phase: "2H", minute: 45 } : clock;
}

/** Finds the side of a player's club or national team, unless neither or both play. */
function createSideFinder({ homeTeam, awayTeam }: Match) {
  const toTeam = ({ name }: TeamInfo, key: string) => ({ name, key });
  const home = toTeam(homeTeam, canonicalizeTeamKey(homeTeam));
  const away = toTeam(awayTeam, canonicalizeTeamKey(awayTeam));
  return (player: MarketPlayer): "HOME" | "AWAY" | undefined => {
    const clubKey = canonicalizeTeamKey({
      id: player.teamId ?? "",
      name: player.teamName ?? "",
      shortName: player.teamShort ?? "",
    });
    const nation = player.nationalTeam?.trim() ?? "";
    const nationKey = canonicalizeTeamKey({ id: "", name: nation, shortName: "" });
    const isTeamOf = ({ name, key }: typeof home) =>
      (key !== "UNKNOWN" && (key === clubKey || key === nationKey)) || nation === name;
    const isHome = isTeamOf(home);
    if (isHome === isTeamOf(away)) return undefined;
    return isHome ? "HOME" : "AWAY";
  };
}

const toLabel = ({ phase, minute, stoppageMinute }: MinuteReturn) =>
  phase === "HT" ? "HT" : formatMinuteLabel(minute, stoppageMinute);

function toMatchEvents(events: readonly PricedEvent[], matchId: string, playerId: string) {
  const counts = new Map<string, number>();
  return events
    .filter(({ type, impact }) => impact !== 0 || type === "SUB_IN" || type === "SUB_OUT")
    .map(({ type, minute, stoppageMinute, impact }): MatchEvent => {
      const key = `${matchId}-${playerId}-${type}-${minute}+${stoppageMinute ?? 0}`;
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return {
        id: count === 1 ? key : `${key}-${count}`,
        playerId,
        minute,
        ...(stoppageMinute !== undefined ? { extraMinute: stoppageMinute } : {}),
        type,
        description: EVENT_TYPE_META[type].defaultDescription,
        priceImpactPercent: Number((impact * 100).toFixed(2)),
        source: "REAL",
      };
    });
}

/** The event with the largest effect; the first one of equal effects. */
const strongest = <T>(items: readonly T[], impactOf: (item: T) => number): T | undefined =>
  items.reduce<T | undefined>(
    (best, item) =>
      best === undefined || Math.abs(impactOf(item)) > Math.abs(impactOf(best)) ? item : best,
    undefined
  );

function toPlayerMarket(
  price: MatchPlayerPrice,
  basePrice: number,
  context: { matchId: string; playerId: string; isClosed: boolean }
): PlayerMarket {
  const openPrice = roundToTen(basePrice);
  const events = toMatchEvents(price.events, context.matchId, context.playerId);
  const priceHistory: PricePoint[] = [
    { slot: 0, minute: 0, timeLabel: formatMinuteLabel(0), price: openPrice, changePercentFromOpen: 0 },
  ];
  price.minuteReturns.forEach((entry, index) => {
    const marked =
      entry.phase === "HT"
        ? undefined
        : strongest(
            events.filter(
              ({ minute, extraMinute }) =>
                minute === entry.minute && extraMinute === entry.stoppageMinute
            ),
            ({ priceImpactPercent }) => priceImpactPercent
          );
    priceHistory.push({
      slot: index + 1,
      minute: entry.minute,
      timeLabel: toLabel(entry),
      price: entry.price,
      changePercentFromOpen: calculateChangePercentFromOpen(entry.price, openPrice),
      ...(marked ? { event: toChartEventMarker(marked) } : {}),
    });
  });
  const prices = priceHistory.map((point) => point.price);
  return {
    openPrice,
    currentPrice: price.currentPrice,
    previousPrice: prices.at(-2) ?? openPrice,
    highPrice: Math.max(...prices),
    lowPrice: Math.min(...prices),
    ...(context.isClosed ? { closePrice: price.currentPrice } : {}),
    isPriceFinal: price.isFinal,
    onPitch: price.onPitch,
    events,
    priceHistory,
  };
}

/** False while a match with both lineups lacks its rates or, as long as it runs, settled facts. */
export function hasPricingData(match: Match): boolean {
  const { isUpcoming, isFinished } = resolveMatchClock(match);
  if (isUpcoming || !hasTwoFullLineups(match)) return true;
  return !match.areRatesUnknown && (isFinished || match.pricingFacts !== undefined);
}

/**
 * Prices of a real match at `nowMs`, or null when it cannot be priced now: the caller then
 * keeps the price it has. `clock` asks for another minute and leaves out what happened after
 * it, `asOfMs` leaves out what was detected later.
 */
export function createMatchMarket(
  match: Match,
  options: { nowMs: number; asOfMs?: number; clock?: PricingClock }
): MatchMarket | null {
  if (!hasPricingData(match)) return null;
  const { isUpcoming, phase, minute } = resolveMatchClock(match);
  const facts = match.pricingFacts;
  // Without lineups the price is the base price at any minute, also without settled facts.
  const clock = (!isUpcoming && options.clock) ||
    toReachedHalf(resolvePricingClock(match, options.nowMs), match, options.asOfMs) || {
      phase,
      minute,
    };
  const priced = facts
    ? { ...match, scoringTimeline: facts.scoringTimeline, events: facts.events }
    : match;
  // Trading is open again after the halt, so a settled goal must count before the clock shows it.
  const includeAhead = options.clock === undefined;
  const pricer = createMatchPricer(priced, { clock, asOfMs: options.asOfMs, includeAhead });
  const findSide = createSideFinder(match);
  const isClosed = options.clock
    ? clock.phase === "FT"
    : resolveTradingStatus(match) === "FT";
  return {
    clock,
    quote: (player, basePrice) =>
      toPlayerMarket(
        pricer.price(
          {
            id: player.id,
            name: player.name,
            englishName: player.englishName,
            position: player.position,
            side: findSide(player),
          },
          basePrice
        ),
        basePrice,
        { matchId: match.id, playerId: player.id, isClosed }
      ),
  };
}

export function toLastEvent(events: readonly MatchEvent[]): Player["lastEvent"] {
  const last = events.at(-1);
  if (!last) return { text: "아직 시세에 반영된 이벤트가 없습니다", sentiment: "neutral", minute: 0 };
  const { icon, defaultDescription } = EVENT_TYPE_META[last.type];
  return {
    text: `${icon} ${formatMinuteLabel(last.minute, last.extraMinute)} ${defaultDescription}`,
    sentiment:
      last.priceImpactPercent > 0
        ? "positive"
        : last.priceImpactPercent < 0
          ? "negative"
          : "neutral",
    minute: last.minute,
  };
}

/** The market as fields of `Player`. The trading volume of a real match is not known. */
export function toPlayerPriceFields(market: PlayerMarket) {
  const { events } = market;
  const subMinute = (type: "SUB_IN" | "SUB_OUT") =>
    events.find((event) => event.type === type)?.minute;
  return {
    openPrice: market.openPrice,
    currentPrice: market.currentPrice,
    previousPrice: market.previousPrice,
    highPrice: market.highPrice,
    lowPrice: market.lowPrice,
    closePrice: market.closePrice,
    isPriceFinal: market.isPriceFinal,
    volume: 0,
    events,
    priceHistory: market.priceHistory,
    subInMinute: subMinute("SUB_IN"),
    subOutMinute: subMinute("SUB_OUT"),
    lastEvent: toLastEvent(events),
  };
}

/**
 * Candles of `minutes` minutes from the points of a price history. Each half starts a new
 * candle; half-time belongs to the last one of the first half, unless candles last one minute.
 * A candle opens at the close before it, and every value is a price that was shown.
 */
export function buildCandles(points: readonly PricePoint[], minutes: number): CandleData[] {
  const candles: CandleData[] = [];
  let group: PricePoint[] = [];
  let open = points[0]?.price;
  const close = () => {
    if (group.length === 0) return;
    const prices = [open, ...group.map(({ price }) => price)];
    const event = strongest(
      group.flatMap((point) => (point.event ? [point.event] : [])),
      ({ impactPercent }) => impactPercent
    );
    candles.push({
      index: candles.length,
      slot: group[0].slot,
      minute: group[0].minute,
      label: group[0].timeLabel ?? formatMinuteLabel(group[0].minute),
      open,
      high: Math.max(...prices),
      low: Math.min(...prices),
      close: prices[prices.length - 1],
      volume: 0,
      ...(event ? { event } : {}),
    });
    open = prices[prices.length - 1];
    group = [];
  };
  let isAfterHalfTime = false;
  for (const point of points.slice(1)) {
    const isHalfTime = point.timeLabel === "HT";
    if (isAfterHalfTime || (group.length >= minutes && !(isHalfTime && minutes > 1))) close();
    group.push(point);
    isAfterHalfTime = isHalfTime;
  }
  close();
  return candles;
}
