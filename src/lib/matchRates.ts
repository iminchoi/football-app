import type { ApiLineupPlayer } from "../types/index.ts";
import { MATCH_PRICING_CONFIG, type MatchPricingConfig } from "./matchPricingConfig.ts";

export interface TeamTotals {
  matches: number;
  scored: number;
  conceded: number;
}

export interface LeagueTotals {
  matches: number;
  homeGoals: number;
  awayGoals: number;
}

export interface OnPitchShare {
  goalShare: number;
  assistShare: number;
}

/**
 * Id under which a lineup entry's rates are stored: `af-p-<number>` for every form of an
 * API-Football id. `externalId` stands in for a missing or blank id.
 */
export function toRateId(entry: Pick<ApiLineupPlayer, "id" | "externalId">): string | undefined {
  return [entry.id, entry.externalId]
    .map((id) => String(id ?? "").trim())
    .find((id) => id !== "")
    ?.replace(/^(?:api-p-|af-p-)?(\d+)$/, "af-p-$1");
}

/** Expected goals of both teams from their league record, before kickoff. */
export function computeTeamGoals(
  home: TeamTotals,
  away: TeamTotals,
  league: LeagueTotals,
  config: MatchPricingConfig = MATCH_PRICING_CONFIG
): { home: number; away: number } {
  const leagueGoals = league.homeGoals + league.awayGoals;
  if (league.matches < config.minLeagueMatches || leagueGoals <= 0) {
    return { home: config.neutralTeamGoals, away: config.neutralTeamGoals };
  }
  const averageGoals = leagueGoals / (2 * league.matches);
  const strength = (goals: number, matches: number) =>
    (goals / averageGoals + config.shrinkage.team) / (matches + config.shrinkage.team);
  const { min, max } = config.teamGoalsRange;
  const clamp = (goals: number) => Math.min(max, Math.max(min, goals));

  return {
    home: clamp(
      (league.homeGoals / league.matches) *
        strength(home.scored, home.matches) *
        strength(away.conceded, away.matches)
    ),
    away: clamp(
      (league.awayGoals / league.matches) *
        strength(away.scored, away.matches) *
        strength(home.conceded, home.matches)
    ),
  };
}

/** Goals or assists per 90 minutes, pulled towards the position rate for short records. */
export function computePlayerRate(
  count: number,
  minutes: number,
  positionRate: number,
  config: MatchPricingConfig = MATCH_PRICING_CONFIG
): number {
  const prior = config.shrinkage.player;
  return (count + prior * positionRate) / (minutes / 90 + prior);
}

/** Splits a team's goals and assists over the players now on the pitch. */
export function computeOnPitchShares(
  players: readonly { id: string; goalRate: number; assistRate: number }[],
  config: MatchPricingConfig = MATCH_PRICING_CONFIG
): Map<string, OnPitchShare> {
  const goalSum = players.reduce((sum, player) => sum + player.goalRate, 0);
  const assistSum = players.reduce((sum, player) => sum + player.assistRate, 0);
  const { scored, assisted } = config.playerShareOfGoals;
  const split = (rate: number, sum: number) => (sum > 0 ? rate / sum : 1 / players.length);

  return new Map(
    players.map((player) => [
      player.id,
      {
        goalShare: scored * split(player.goalRate, goalSum),
        assistShare: assisted * split(player.assistRate, assistSum),
      },
    ])
  );
}
