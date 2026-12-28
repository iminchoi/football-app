/**
 * Replays finished league matches through the production pricer. The rates of a match come
 * only from matches that had ended before its kickoff.
 */
import {
  createMatchPricer,
  type MatchPricer,
  type MinuteReturn,
  type PricingClock,
} from "../../src/lib/matchPricing.ts";
import {
  getPositionRates,
  getPricingPositionGroup,
  MATCH_PRICING_CONFIG,
  type MatchPricingConfig,
  type PricingPositionGroup,
} from "../../src/lib/matchPricingConfig.ts";
import {
  computeOnPitchShares,
  computePlayerRate,
  computeTeamGoals,
  type LeagueTotals,
  type TeamTotals,
} from "../../src/lib/matchRates.ts";
import {
  normalizeApiFootballFixture,
  type ApiFootballRawFixtureItem,
} from "../../src/lib/providers/ApiFootballProvider.ts";
import { parseApiFootballTimeline } from "../../src/lib/providers/apiFootballTimeline.ts";
import {
  getPositionLine,
  normalizeDetailedPosition,
  type ApiLineupPlayer,
  type FixtureRates,
  type Match,
} from "../../src/types/index.ts";
import type { TradeSample } from "./gate.ts";

const POSITION_LIMIT = 0.003;
const WINDOW_LIMIT = 0.002;
const WIDE_LIMIT = 0.01;
/** Every check with the largest mean return that counts as fair. */
export const CHECK_LIMITS = {
  "hold-ST": POSITION_LIMIT,
  "hold-AM": POSITION_LIMIT,
  "hold-CM": POSITION_LIMIT,
  "hold-DF-GK": POSITION_LIMIT,
  substitutes: POSITION_LIMIT,
  "44-HT-back": WINDOW_LIMIT,
  "44-HT-front": WINDOW_LIMIT,
  "73-77-back": WINDOW_LIMIT,
  "73-77-front": WINDOW_LIMIT,
  "90-FT-back": WINDOW_LIMIT,
  "90-FT-front": WINDOW_LIMIT,
  "after-opponent-red": WIDE_LIMIT,
  "buy-below-minus-10": WIDE_LIMIT,
  "hold-above-plus-10": WIDE_LIMIT,
  "strong-attack": WIDE_LIMIT,
  "strong-defense": WIDE_LIMIT,
  "weak-attack": WIDE_LIMIT,
  "weak-defense": WIDE_LIMIT,
  "expected-over-0.5": WIDE_LIMIT,
  booked: WIDE_LIMIT,
} as const;
export type CheckId = keyof typeof CHECK_LIMITS;
export const CHECK_IDS = Object.keys(CHECK_LIMITS) as CheckId[];
export type CheckSamples = Record<CheckId, TradeSample[]>;
export type SkipReason = "lineup" | "unsettled" | "not-regular";

export interface PreparedFixture {
  /** With parsed events and scores, without `pricingRates`. */
  match: Match;
  rates: FixtureRates;
  /** Both teams have at least `MIN_EARLIER_MATCHES` counted matches. */
  hasHistory: boolean;
}

export interface ReplayResult {
  /** Matches with `hasHistory`. */
  main: CheckSamples;
  early: CheckSamples;
  /** All matches with neutral rates; strong and weak teams are still grouped by the match's own rates. */
  neutral: CheckSamples;
  /** Starters of the main group; NaN without any. The first and last are shares. */
  feel: { startersMovingOver1Pct: number; medianAttackerReturn: number; attackersAboveBase: number };
  replayed: number;
  skipped: Record<SkipReason, number>;
}

const MIN_EARLIER_MATCHES = 10;
/** A match counts as ended this long after its kickoff. */
const MATCH_LENGTH_MS = 3 * 3_600_000;
const REGULAR_ROUND = /^Regular Season - \d+$/;
const STRONG_RATIO = 1.8;
const LIKELY_SCORER_GOALS = 0.5;
const EXTREME_RETURN = 0.1;
/** High enough that rounding prices to 10 does not matter. */
const BASE_PRICE = 1_000_000;
const FULL_TIME: PricingClock = { phase: "FT", minute: 90 };

const HOLD_CHECK: Record<PricingPositionGroup, CheckId> = {
  ST: "hold-ST",
  AM: "hold-AM",
  CM: "hold-CM",
  DF: "hold-DF-GK",
  GK: "hold-DF-GK",
};

interface PlayerTotals {
  goals: number;
  assists: number;
  minutes: number;
}

/** Record of one league season so far. */
class SeasonTotals {
  readonly league: LeagueTotals = { matches: 0, homeGoals: 0, awayGoals: 0 };
  private readonly teams = new Map<number, TeamTotals>();
  private readonly players = new Map<string, PlayerTotals>();

  team(id: number | undefined): TeamTotals {
    const total = id === undefined ? undefined : this.teams.get(id);
    return total ?? { matches: 0, scored: 0, conceded: 0 };
  }

  player(id: string): PlayerTotals {
    return this.players.get(id) ?? { goals: 0, assists: 0, minutes: 0 };
  }

  add(item: ApiFootballRawFixtureItem) {
    const home = item.score?.fulltime?.home;
    const away = item.score?.fulltime?.away;
    if (typeof home === "number" && typeof away === "number") {
      this.league.matches += 1;
      this.league.homeGoals += home;
      this.league.awayGoals += away;
      this.addTeam(item.teams?.home?.id, home, away);
      this.addTeam(item.teams?.away?.id, away, home);
    }
    for (const { player, statistics } of (item.players ?? []).flatMap((team) => team.players ?? [])) {
      const stat = statistics?.[0];
      const minutes = stat?.games?.minutes;
      if (typeof player?.id !== "number" || typeof minutes !== "number") continue;
      const id = `af-p-${player.id}`;
      const total = this.player(id);
      this.players.set(id, {
        goals: total.goals + (stat?.goals?.total ?? 0),
        assists: total.assists + (stat?.goals?.assists ?? 0),
        minutes: total.minutes + minutes,
      });
    }
  }

  private addTeam(id: number | undefined, scored: number, conceded: number) {
    if (id === undefined) return;
    const total = this.team(id);
    this.teams.set(id, {
      matches: total.matches + 1,
      scored: total.scored + scored,
      conceded: total.conceded + conceded,
    });
  }
}

function getKickoffMs(item: ApiFootballRawFixtureItem): number {
  const kickoffMs = Date.parse(item.fixture?.date ?? "");
  if (Number.isNaN(kickoffMs)) throw new Error(`Fixture ${item.fixture?.id} has no kickoff date`);
  return kickoffMs;
}

/** Starters and bench once each; a player listed twice counts as a starter. */
function listPlayers(match: Match) {
  const players = new Map<
    string,
    { id: string; entry: ApiLineupPlayer; isHome: boolean; isStarter: boolean }
  >();
  for (const isStarter of [true, false]) {
    for (const team of [match.homeTeam, match.awayTeam]) {
      for (const entry of (isStarter ? team.lineup : team.bench) ?? []) {
        const id = String(entry.id);
        if (players.has(id)) continue;
        players.set(id, { id, entry, isHome: team === match.homeTeam, isStarter });
      }
    }
  }
  return [...players.values()];
}

function computeRates(
  match: Match,
  item: ApiFootballRawFixtureItem,
  totals: SeasonTotals,
  config: MatchPricingConfig
): FixtureRates {
  const { home, away } = item.teams ?? {};
  return {
    version: config.version,
    teamGoals: computeTeamGoals(totals.team(home?.id), totals.team(away?.id), totals.league, config),
    players: Object.fromEntries(
      listPlayers(match).map(({ id, entry }) => {
        const { goals, assists, minutes } = totals.player(id);
        const position = getPositionRates(entry, config);
        return [
          id,
          {
            goalRate: computePlayerRate(goals, minutes, position.goals, config),
            assistRate: computePlayerRate(assists, minutes, position.assists, config),
          },
        ];
      })
    ),
  };
}

/**
 * Regular-season matches in kickoff order with the rates known at their kickoff. A skipped
 * match still counts for later rates, as production reads the season's records; a play-off
 * does not.
 */
export function prepareFixtures(
  fixtures: readonly ApiFootballRawFixtureItem[],
  config: MatchPricingConfig = MATCH_PRICING_CONFIG
): { prepared: PreparedFixture[]; skipped: Record<SkipReason, number> } {
  const skipped: Record<SkipReason, number> = { lineup: 0, unsettled: 0, "not-regular": 0 };
  const prepared: PreparedFixture[] = [];
  const seasons = new Map<string, SeasonTotals>();
  const seasonOf = (item: ApiFootballRawFixtureItem) => {
    const key = `${item.league?.id}-${item.league?.season}`;
    const season = seasons.get(key) ?? new SeasonTotals();
    seasons.set(key, season);
    return season;
  };

  const regular = fixtures
    .filter((item) => REGULAR_ROUND.test(item.league?.round ?? ""))
    .map((item) => ({ item, kickoffMs: getKickoffMs(item) }))
    .sort((a, b) => a.kickoffMs - b.kickoffMs);
  skipped["not-regular"] = fixtures.length - regular.length;

  let counted = 0;
  for (const { item, kickoffMs } of regular) {
    for (; regular[counted].kickoffMs + MATCH_LENGTH_MS <= kickoffMs; counted += 1) {
      seasonOf(regular[counted].item).add(regular[counted].item);
    }
    const base = normalizeApiFootballFixture(item);
    if (base.homeTeam.lineup?.length !== 11 || base.awayTeam.lineup?.length !== 11) {
      skipped.lineup += 1;
      continue;
    }
    const { events, scoringTimeline, regularScore, isSettled } = parseApiFootballTimeline(item);
    if (!isSettled) {
      skipped.unsettled += 1;
      continue;
    }
    const match: Match = {
      ...base,
      homeTeam: { ...base.homeTeam, score: regularScore.home },
      awayTeam: { ...base.awayTeam, score: regularScore.away },
      events,
      scoringTimeline,
    };
    const totals = seasonOf(item);
    prepared.push({
      match,
      rates: computeRates(match, item, totals, config),
      hasHistory: [item.teams?.home?.id, item.teams?.away?.id].every(
        (id) => totals.team(id).matches >= MIN_EARLIER_MATCHES
      ),
    });
  }
  return { prepared, skipped };
}

export interface ReplayPlayer {
  id: string;
  entry: ApiLineupPlayer;
  isHome: boolean;
  isStarter: boolean;
  /** Goalkeeper or defender. */
  isBack: boolean;
  /** Null for a player without a real detailed position. */
  group: PricingPositionGroup | null;
  /** Slot of the entry, -1 for starters. */
  entrySlot: number;
  /** Slot of the substitution or red card, Infinity for a player who finished the match. */
  exitSlot: number;
  redSlot?: number;
  bookedSlot?: number;
}

type FindSlot = (minute: number, stoppageMinute?: number) => number;

/** The slots of a finished match and who played in them. */
export interface MatchTrace {
  timing: MinuteReturn[];
  halfTimeSlot: number;
  findSlot: FindSlot;
  players: ReplayPlayer[];
}

/**
 * Everyone who played. Entries and exits come from the match events, not from the pricer, so
 * that a pricer that loses one shows up in the results.
 */
function listParticipants(match: Match, findSlot: FindSlot): ReplayPlayer[] {
  return listPlayers(match).flatMap(({ id, entry, isHome, isStarter }): ReplayPlayer[] => {
    const slotsOf = (type: "SUB_IN" | "SUB_OUT" | "YELLOW_CARD" | "RED_CARD") =>
      (match.events ?? [])
        .filter((event) => event.playerId === id && event.type === type)
        .map((event) => findSlot(event.minute, event.extraMinute))
        .sort((a, b) => a - b);
    const entrySlot = isStarter ? -1 : slotsOf("SUB_IN")[0];
    if (entrySlot === undefined) return [];
    const isLater = (slot: number) => slot >= entrySlot;
    const leftSlot = slotsOf("SUB_OUT").find(isLater) ?? Infinity;
    const [bookedSlot, secondYellow = Infinity] = slotsOf("YELLOW_CARD").filter(isLater);
    const red = Math.min(slotsOf("RED_CARD").find(isLater) ?? Infinity, secondYellow);
    const isSentOff = red !== Infinity && red <= leftSlot;
    const exitSlot = Math.min(leftSlot, red);
    const line = getPositionLine(normalizeDetailedPosition(entry.position));
    return [
      {
        id,
        entry,
        isHome,
        isStarter,
        isBack: line === "DF" || line === "GK",
        group: isStarter && entry.grid ? getPricingPositionGroup(entry.position ?? "") : null,
        entrySlot,
        exitSlot,
        ...(isSentOff ? { redSlot: red } : {}),
        ...(bookedSlot !== undefined && bookedSlot <= exitSlot ? { bookedSlot } : {}),
      },
    ];
  });
}

const BLANK_PLAYER = { id: "", name: "", position: "CM" } as const;

export function traceMatch(
  match: Match,
  config: MatchPricingConfig,
  pricer: MatchPricer = createMatchPricer(match, { clock: FULL_TIME }, config)
): MatchTrace {
  // Every player has the same slots.
  const timing = pricer.price(BLANK_PLAYER, BASE_PRICE).minuteReturns;
  const slots = new Map<string, number>();
  timing.forEach(({ phase, minute, stoppageMinute = 0 }, index) => {
    if (phase !== "HT") slots.set(`${minute}+${stoppageMinute}`, index);
  });
  const findSlot: FindSlot = (minute, stoppageMinute = 0) => {
    const key = `${minute}+${minute === 45 || minute === 90 ? stoppageMinute : 0}`;
    const slot = slots.get(key);
    if (slot === undefined) throw new Error(`${match.id} has no slot ${key}`);
    return slot;
  };
  return {
    timing,
    halfTimeSlot: timing.findIndex(({ phase }) => phase === "HT"),
    findSlot,
    players: listParticipants(match, findSlot),
  };
}

/** The side and slot of the first red card, or null when there is none or both teams share it. */
export function findFirstRed(players: readonly ReplayPlayer[]): { isHome: boolean; slot: number } | null {
  const firstOf = (isHome: boolean) =>
    Math.min(...players.map((p) => (p.isHome === isHome ? (p.redSlot ?? Infinity) : Infinity)));
  const [home, away] = [firstOf(true), firstOf(false)];
  return home === away ? null : { isHome: home < away, slot: Math.min(home, away) };
}

/** Expected goals of each starter at kickoff. */
function getExpectedGoals(players: readonly ReplayPlayer[], rates: FixtureRates, config: MatchPricingConfig) {
  const expected = new Map<string, number>();
  for (const isHome of [true, false]) {
    const starters = players.filter((player) => player.isStarter && player.isHome === isHome);
    const shares = computeOnPitchShares(
      starters.map(({ id }) => ({ id, ...rates.players[id] })),
      config
    );
    const teamGoals = isHome ? rates.teamGoals.home : rates.teamGoals.away;
    for (const [id, { goalShare }] of shares) expected.set(id, teamGoals * goalShare);
  }
  return expected;
}

interface StarterResult {
  range: number;
  final: number;
  isAttacker: boolean;
}

function collectTrades(
  { match, rates }: PreparedFixture,
  pricingRates: FixtureRates | undefined,
  samples: CheckSamples,
  config: MatchPricingConfig
): StarterResult[] {
  const pricer = createMatchPricer(
    { ...match, pricingRates },
    { clock: FULL_TIME },
    config
  );
  const { timing, halfTimeSlot, findSlot, players } = traceMatch(match, config, pricer);
  const firstRed = findFirstRed(players);
  const expectedGoals = getExpectedGoals(players, rates, config);
  const windows = [
    { name: "44-HT", buy: findSlot(44), sell: halfTimeSlot },
    { name: "73-77", buy: findSlot(73), sell: findSlot(77) },
    { name: "90-FT", buy: findSlot(90), sell: timing.length - 1 },
  ] as const;
  const extremeSlots = [findSlot(30), halfTimeSlot, findSlot(60)];
  const starters: StarterResult[] = [];

  for (const player of players) {
    const { minuteReturns: returns, currentPrice: final } = pricer.price(
      {
        id: player.id,
        name: player.entry.name,
        position: normalizeDetailedPosition(player.entry.position),
      },
      BASE_PRICE
    );
    const add = (check: CheckId, buyPrice: number, sellPrice = final) =>
      samples[check].push({ matchId: match.id, value: (sellPrice - buyPrice) / buyPrice });
    /** On the pitch at the end of the slot. */
    const isPlayingAfter = (slot: number) => player.entrySlot <= slot && slot < player.exitSlot;

    for (const { name, buy, sell } of windows) {
      if (!isPlayingAfter(buy)) continue;
      add(`${name}-${player.isBack ? "back" : "front"}`, returns[buy].price, returns[sell].price);
    }
    for (const slot of extremeSlots) {
      if (!isPlayingAfter(slot)) continue;
      if (returns[slot].value <= -EXTREME_RETURN) add("buy-below-minus-10", returns[slot].price);
      if (returns[slot].value >= EXTREME_RETURN) add("hold-above-plus-10", returns[slot].price);
    }
    if (firstRed && firstRed.isHome !== player.isHome && isPlayingAfter(firstRed.slot)) {
      add("after-opponent-red", returns[firstRed.slot].price);
    }
    if (player.bookedSlot !== undefined && isPlayingAfter(player.bookedSlot)) {
      add("booked", returns[player.bookedSlot].price);
    }
    if (!player.isStarter) {
      if (isPlayingAfter(player.entrySlot)) add("substitutes", returns[player.entrySlot].price);
      continue;
    }

    if ((expectedGoals.get(player.id) ?? 0) > LIKELY_SCORER_GOALS) {
      add("expected-over-0.5", BASE_PRICE);
    }
    const isAttacker = player.group === "ST" || player.group === "AM";
    if (player.group) {
      add(HOLD_CHECK[player.group], BASE_PRICE);
      const { home, away } = rates.teamGoals;
      const ratio = player.isHome ? home / away : away / home;
      const strength =
        ratio >= STRONG_RATIO ? "strong" : ratio <= 1 / STRONG_RATIO ? "weak" : undefined;
      if (strength && isAttacker) add(`${strength}-attack`, BASE_PRICE);
      if (strength && player.isBack) add(`${strength}-defense`, BASE_PRICE);
    }
    let [low, high] = [0, 0];
    for (const { value } of returns) {
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
    starters.push({ range: high - low, final: final / BASE_PRICE - 1, isAttacker });
  }
  return starters;
}

const createSamples = (): CheckSamples =>
  Object.fromEntries(CHECK_IDS.map((id) => [id, []])) as unknown as CheckSamples;

function median(values: readonly number[]): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function describeFeel(starters: readonly StarterResult[]): ReplayResult["feel"] {
  const attackers = starters.filter(({ isAttacker }) => isAttacker).map(({ final }) => final);
  return {
    startersMovingOver1Pct: starters.filter(({ range }) => range > 0.01).length / starters.length,
    medianAttackerReturn: median(attackers),
    attackersAboveBase: attackers.filter((final) => final > 0).length / attackers.length,
  };
}

/** Prices every regular-season match and collects the trades of each check, as fractions. */
export function replaySeason(
  fixtures: readonly ApiFootballRawFixtureItem[],
  config: MatchPricingConfig = MATCH_PRICING_CONFIG
): ReplayResult {
  const { prepared, skipped } = prepareFixtures(fixtures, config);
  const [main, early, neutral] = [createSamples(), createSamples(), createSamples()];
  const mainStarters: StarterResult[] = [];
  for (const fixture of prepared) {
    const starters = collectTrades(
      fixture,
      fixture.rates,
      fixture.hasHistory ? main : early,
      config
    );
    if (fixture.hasHistory) mainStarters.push(...starters);
    collectTrades(fixture, undefined, neutral, config);
  }
  return {
    main,
    early,
    neutral,
    feel: describeFeel(mainStarters),
    replayed: prepared.length,
    skipped,
  };
}
