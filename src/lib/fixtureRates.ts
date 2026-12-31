/**
 * Expected scoring of one league fixture from the earlier records of its season. The app and
 * the backtest (`scripts/pricing/replay.ts`) use the same functions.
 */
import type { ApiLineupPlayer, FixtureRates, Match } from "../types/index.ts";
import {
  getPositionRates,
  MATCH_PRICING_CONFIG,
  type MatchPricingConfig,
} from "./matchPricingConfig.ts";
import { computePlayerRate, computeTeamGoals } from "./matchRates.ts";
import {
  normalizeApiFootballFixture,
  type ApiFootballRawFixtureItem,
} from "./providers/ApiFootballProvider.ts";
import { RADAR_SUPPORTED_LEAGUES, type SeasonFixtureRecord } from "./radarPercentile.ts";
import { isRegularRound, MATCH_LENGTH_MS, SeasonTotals } from "./seasonTotals.ts";

/** What pricing needs to know about a fixture, fixed once before or during the match. */
export interface FixturePricingInputs {
  fixtureId: number;
  apiLeagueId: number;
  season: number;
  /** Counted league matches of the season before this one. */
  homeMatches: number;
  awayMatches: number;
  /** `rates.version` is the pricing version the inputs belong to. */
  rates: FixtureRates;
  computedAtMs: number;
}

/** Before full time, with a kickoff that stands. */
const PRICED_STATUSES: readonly (string | undefined)[] = ["NS", "1H", "HT", "2H"];

export interface FixturePlayer {
  id: string;
  entry: ApiLineupPlayer;
  isHome: boolean;
  isStarter: boolean;
}

/**
 * Starters and bench once each; a player listed twice counts as a starter. Entries without any
 * id are left out, because rates are stored by id; they are priced with position rates.
 */
export function listFixturePlayers(match: Match): FixturePlayer[] {
  const players = new Map<string, FixturePlayer>();
  for (const isStarter of [true, false]) {
    for (const team of [match.homeTeam, match.awayTeam]) {
      for (const entry of (isStarter ? team.lineup : team.bench) ?? []) {
        const knownId = entry.id ?? entry.externalId;
        if (knownId === undefined) continue;
        const id = String(knownId);
        if (players.has(id)) continue;
        players.set(id, { id, entry, isHome: team === match.homeTeam, isStarter });
      }
    }
  }
  return [...players.values()];
}

export const hasFullLineups = ({ homeTeam, awayTeam }: Match): boolean =>
  homeTeam.lineup?.length === 11 && awayTeam.lineup?.length === 11;

export function computeFixtureRates(
  match: Match,
  teamIds: { home: number; away: number },
  totals: SeasonTotals,
  config: MatchPricingConfig = MATCH_PRICING_CONFIG
): FixtureRates {
  return {
    version: config.version,
    teamGoals: computeTeamGoals(
      totals.team(teamIds.home),
      totals.team(teamIds.away),
      totals.league,
      config
    ),
    players: Object.fromEntries(
      listFixturePlayers(match).map(({ id, entry }) => {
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

/** The provider sends null for a missing number, and 0 for an unknown id. */
const isKnown = (value: number | null | undefined): value is number =>
  typeof value === "number" && value > 0;

/**
 * Inputs of a supported league's regular fixture with both lineups, or null when it is not
 * one or lacks a part. `records` are those of the fixture's own league and season; only
 * matches that had ended before this kickoff count.
 */
export function buildFixturePricingInputs(
  item: ApiFootballRawFixtureItem,
  records: readonly SeasonFixtureRecord[],
  nowMs: number
): FixturePricingInputs | null {
  const fixtureId = item.fixture?.id;
  const kickoffMs = Date.parse(item.fixture?.date ?? "");
  const { id: apiLeagueId, season, round } = item.league ?? {};
  const home = item.teams?.home?.id;
  const away = item.teams?.away?.id;
  if (
    !isKnown(fixtureId) ||
    Number.isNaN(kickoffMs) ||
    !isKnown(apiLeagueId) ||
    !isKnown(season) ||
    !isKnown(home) ||
    !isKnown(away) ||
    home === away ||
    !isRegularRound(round) ||
    !RADAR_SUPPORTED_LEAGUES.some((league) => league.apiLeagueId === apiLeagueId) ||
    !PRICED_STATUSES.includes(item.fixture?.status?.short)
  ) {
    return null;
  }
  const match = normalizeApiFootballFixture(item);
  if (!hasFullLineups(match)) return null;

  const totals = new SeasonTotals();
  for (const record of records) {
    const hadEnded = record.kickoffMs + MATCH_LENGTH_MS <= kickoffMs;
    if (hadEnded && isRegularRound(record.round)) totals.add(record);
  }
  return {
    fixtureId,
    apiLeagueId,
    season,
    homeMatches: totals.team(home).matches,
    awayMatches: totals.team(away).matches,
    rates: computeFixtureRates(match, { home, away }, totals),
    computedAtMs: nowMs,
  };
}
