import {
  createMatchMarket,
  toLastEvent,
  toPlayerPriceFields,
  type MatchMarket,
} from "../../lib/matchMarket.ts";
import { roundToTen } from "../../lib/priceEngine.ts";
import type {
  ApiLineupPlayer,
  Match,
  MatchEvent,
  PersistedPlayerPrice,
  Player,
} from "../../types/index.ts";

const EMPTY_STATS: Player["stats"] = {
  rating: 7.0,
  goals: 0,
  assists: 0,
  shotsOnTarget: 0,
  keyPasses: 0,
};

const PROVIDER_STATS = [
  "rating",
  "minutesPlayed",
  "shotsTotal",
  "shotsOnTarget",
  "passesTotal",
  "passAccuracy",
  "keyPasses",
  "tackles",
  "interceptions",
  "blocks",
  "dribblesAttempted",
  "dribblesSuccess",
  "duelsTotal",
  "duelsWon",
  "saves",
  "goalsConceded",
] as const;

/** Price fields of a player at the base price, without a match behind it. */
export function toBasePriceFields(basePrice: number) {
  return {
    openPrice: basePrice,
    currentPrice: basePrice,
    previousPrice: basePrice,
    highPrice: basePrice,
    lowPrice: basePrice,
    closePrice: undefined,
    isPriceFinal: false,
    volume: 0,
    events: [] as MatchEvent[],
    priceHistory: [
      { slot: 0, minute: 0, timeLabel: "0'", price: basePrice, changePercentFromOpen: 0 },
    ],
    subInMinute: undefined,
    subOutMinute: undefined,
    lastEvent: toLastEvent([]),
  };
}

/** The provider's statistics; goals, assists, and cards come from the events until it sends them. */
function toMatchStats(entry: ApiLineupPlayer, events: readonly MatchEvent[]) {
  const count = (type: MatchEvent["type"]) =>
    events.filter((event) => event.type === type).length;
  const yellowCards = entry.yellowCards || count("YELLOW_CARD") || undefined;
  const redCards = entry.redCards || count("RED_CARD") || undefined;
  const stats: Player["stats"] = {
    ...EMPTY_STATS,
    goals: entry.goals ?? count("GOAL"),
    assists: entry.assists ?? count("ASSIST"),
    yellowCards,
    redCards,
  };
  for (const key of PROVIDER_STATS) {
    const value = entry[key];
    if (value !== undefined) stats[key] = value;
  }
  return { stats, yellowCards, redCards };
}

/** Compares plain data; a missing field equals an undefined one. */
export function isEqualData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const key in left) if (!isEqualData(left[key], right[key])) return false;
  for (const key in right) if (!(key in left) && right[key] !== undefined) return false;
  return true;
}

/** What is stored of a real match's price: the series and events are derived from the match. */
function toStoredPrice(player: Player): PersistedPlayerPrice {
  return {
    matchId: player.pricedMatchId,
    openPrice: player.openPrice,
    closePrice: player.closePrice,
    currentPrice: player.currentPrice,
    previousPrice: player.previousPrice,
    highPrice: player.highPrice,
    lowPrice: player.lowPrice,
    isPriceFinal: player.isPriceFinal,
    volume: 0,
    priceHistory: [],
  };
}

function restorePrices(basePrice: number, saved: PersistedPlayerPrice) {
  const { currentPrice, previousPrice, highPrice, lowPrice, closePrice, isPriceFinal } = saved;
  return {
    ...toBasePriceFields(basePrice),
    currentPrice,
    previousPrice,
    highPrice,
    lowPrice,
    closePrice,
    isPriceFinal,
    // Not known yet; the base price is no point of this match's chart.
    priceHistory: [],
  };
}

/**
 * Prices the players of real matches at `nowMs`. What depends on the match is derived from it
 * every time, so a corrected match corrects the player too. A match that cannot be priced now
 * leaves its last price in place. Without a lineup `entry` the statistics stay as they are.
 * Returns the same objects when nothing changed.
 */
export function createRealMatchPricing(nowMs: number) {
  const markets = new Map<Match, MatchMarket | null>();
  return (
    player: Player,
    match: Match,
    saved: PersistedPlayerPrice | undefined,
    entry?: ApiLineupPlayer
  ): { player: Player; saved: PersistedPlayerPrice } => {
    let market = markets.get(match);
    if (market === undefined) {
      market = createMatchMarket(match, { nowMs });
      markets.set(match, market);
    }
    const basePrice = roundToTen(player.basePrice ?? player.initialPrice ?? player.currentPrice);
    const prices = market
      ? toPlayerPriceFields(market.quote(player, basePrice))
      : player.pricedMatchId === match.id
        ? undefined
        : saved?.matchId === match.id
          ? restorePrices(basePrice, saved)
          : toBasePriceFields(basePrice);
    const next: Player = {
      ...player,
      basePrice,
      initialPrice: basePrice,
      ...prices,
      ...(entry ? toMatchStats(entry, prices?.events ?? player.events ?? []) : {}),
      lastMajorEventAt: match.haltedAtMs,
      pricedMatchId: match.id,
    };
    if (saved?.matchId === match.id && isEqualData(next, player)) return { player, saved };
    return { player: next, saved: toStoredPrice(next) };
  };
}

/** A player without a match today: the base price, and nothing left of an earlier match. */
export function toPlayerWithoutMatch(player: Player): Player {
  const basePrice = roundToTen(player.basePrice ?? player.initialPrice ?? player.currentPrice);
  const { stats } = player;
  if (
    player.pricedMatchId === undefined &&
    player.currentPrice === basePrice &&
    player.openPrice === basePrice &&
    player.closePrice === undefined &&
    !player.volume &&
    !player.events?.length &&
    !stats?.goals &&
    !stats?.assists &&
    !stats?.shotsOnTarget &&
    !stats?.keyPasses
  ) {
    return player;
  }
  return {
    ...player,
    ...toBasePriceFields(basePrice),
    lastEvent: { text: "경기 일정 없음 · 기준가", sentiment: "neutral", minute: 0 },
    yellowCards: 0,
    redCards: 0,
    lastMajorEventAt: undefined,
    pricedMatchId: undefined,
    stats: { ...EMPTY_STATS },
  };
}
