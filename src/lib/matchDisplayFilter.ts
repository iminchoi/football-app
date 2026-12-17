import type { Match } from "../types/index.ts";
import { isSupportedCompetitionId } from "./competitions.ts";

/**
 * Which matches the app lists. Only the 14 supported major competitions in
 * `src/lib/competitions.ts` are shown; providers label any other league
 * `af-league-<id>`.
 */
export function isSupportedLeagueId(leagueId: string | undefined | null): boolean {
  return isSupportedCompetitionId(leagueId);
}

/**
 * True when the match should be listed:
 * - its league is supported, and
 * - it is not a LIVE/FT match whose detail was fetched yet came back without any
 *   lineup. Upcoming matches are always kept (lineups are published about 45
 *   minutes before kickoff), and matches whose detail has not been fetched yet
 *   are kept because their lineups are simply unknown.
 */
export function isDisplayableMatch(match: Match): boolean {
  if (!isSupportedLeagueId(match.leagueId)) return false;
  if (match.status === "UPCOMING") return true;
  if (match.detailFetched !== true) return true;
  const hasLineup =
    (match.homeTeam?.lineup?.length ?? 0) > 0 || (match.awayTeam?.lineup?.length ?? 0) > 0;
  return hasLineup && match.usesDummyLineup !== true;
}

export function filterDisplayableMatches(matches: readonly Match[]): Match[] {
  return matches.filter(isDisplayableMatch);
}
