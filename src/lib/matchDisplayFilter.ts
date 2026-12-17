import type { Match } from "../types/index.ts";
import { normalizeFollowLeagueId } from "./follow.ts";

/**
 * Which matches the app lists. Only the supported major competitions are shown
 * (top-five leagues, UCL, Eredivisie, Primeira Liga, Championship, and national
 * team competitions); providers label any other league `af-league-<id>`.
 */
const SUPPORTED_LEAGUE_IDS: ReadonlySet<string> = new Set([
  "pl-2021",
  "pd",
  "bl1",
  "sa",
  "fl1",
  "cl",
  "ded",
  "ppl",
  "elc",
  "wc",
  "ec",
  "nl",
  "ca",
  "amatch",
]);

/**
 * Aliases beyond `normalizeFollowLeagueId` (which already maps the demo ids
 * `epl`, `ucl`, `serie`): football-data.org labels the Nations League `UNL`.
 */
const EXTRA_LEAGUE_ALIASES: Readonly<Record<string, string>> = {
  unl: "nl",
};

export function isSupportedLeagueId(leagueId: string | undefined | null): boolean {
  if (!leagueId) return false;
  const normalized = normalizeFollowLeagueId(leagueId);
  return SUPPORTED_LEAGUE_IDS.has(EXTRA_LEAGUE_ALIASES[normalized] ?? normalized);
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
