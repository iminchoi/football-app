/**
 * Request handler behind `GET /api/players/[id]/season-stats`, kept out of the route file
 * so node tests can run it. Reads only the snapshot stored by the radar refresh job and
 * never calls API-Football. Repository errors are thrown to the route.
 */
import { parseApiFootballPlayerNumericId } from "./playerProfile.ts";
import type { PlayerProfileErrorBody } from "./playerProfileService.ts";
import {
  RADAR_SUPPORTED_LEAGUES,
  getRadarAxisDefinition,
  roundToTwoDecimals,
  type RadarAxisKey,
  type RadarAxisResult,
  type RadarStatus,
} from "./radarPercentile.ts";
import {
  getDefaultPlayerSeasonStatsRepository,
  type PlayerSeasonStatsRecord,
  type PlayerSeasonStatsRepository,
} from "./repositories/playerSeasonStatsRepository.ts";
import { parsePlayerProfileIdParam } from "./validation/apiSchemas.ts";

/**
 * - `FOUND` / `NOT_FOUND`: whether a snapshot is stored for the player.
 * - `UNSUPPORTED`: not an `af-p-<digits>` player; the repository is not read.
 */
export type PlayerSeasonStatsStatus = "FOUND" | "NOT_FOUND" | "UNSUPPORTED";

export interface SeasonRadarAxisView {
  key: RadarAxisKey;
  label: string;
  /** Formatted value, e.g. "2.31", "84%", "3"; `null` when the axis has no value. */
  valueText: string | null;
  /** 0-100, higher is better; `null` when the axis has no value. */
  percentile: number | null;
}

export interface PlayerSeasonStatsView {
  leagueName: string;
  seasonLabel: string;
  teamName: string;
  appearances: number;
  minutes: number;
  goals: number;
  assists: number;
  rating: number | null;
  radarStatus: RadarStatus;
  radar: {
    poolLabel: string;
    canDrawHexagon: boolean;
    axes: SeasonRadarAxisView[];
  } | null;
  /** ISO 8601 time of the league refresh that produced the row. */
  updatedAt: string;
}

export interface PlayerSeasonStatsSuccessBody {
  success: true;
  playerId: string;
  status: PlayerSeasonStatsStatus;
  seasonStats: PlayerSeasonStatsView | null;
}

export interface PlayerSeasonStatsResponse {
  status: 200 | 400;
  body: PlayerSeasonStatsSuccessBody | PlayerProfileErrorBody;
}

function toAxisView({ key, value, percentile }: RadarAxisResult): SeasonRadarAxisView {
  const axis = getRadarAxisDefinition(key);
  return {
    key,
    label: axis.label,
    valueText: value === null ? null : axis.format(value),
    percentile,
  };
}

function toSeasonStatsView(record: PlayerSeasonStatsRecord): PlayerSeasonStatsView {
  const { stats, radar } = record;
  return {
    leagueName: record.leagueName,
    seasonLabel: record.seasonLabel,
    teamName: record.teamName,
    appearances: stats.appearances,
    minutes: stats.minutes,
    goals: stats.goals,
    assists: stats.assists,
    rating: stats.rating === null ? null : roundToTwoDecimals(stats.rating),
    radarStatus: record.radarStatus,
    radar: radar && {
      poolLabel: radar.poolLabel,
      canDrawHexagon: radar.canDrawHexagon,
      axes: radar.axes.map(toAxisView),
    },
    updatedAt: new Date(record.updatedAt).toISOString(),
  };
}

/** The canonical id of a supported league, or `undefined` for any other value. */
function toSupportedLeagueId(rawLeagueId: string | null): string | undefined {
  const leagueId = rawLeagueId?.trim().toLowerCase();
  return RADAR_SUPPORTED_LEAGUES.find((league) => league.canonicalLeagueId === leagueId)
    ?.canonicalLeagueId;
}

/**
 * `rawLeagueId` is the league of the match the player is shown in; it selects the row of a
 * player who moved between leagues.
 */
export async function handlePlayerSeasonStatsRequest(
  rawPlayerId: unknown,
  rawLeagueId: string | null,
  deps: { repo?: PlayerSeasonStatsRepository } = {}
): Promise<PlayerSeasonStatsResponse> {
  const parsed = parsePlayerProfileIdParam(rawPlayerId);
  if (!parsed.ok) {
    return {
      status: 400,
      body: {
        success: false,
        code: parsed.code,
        message: parsed.message,
        fieldErrors: parsed.fieldErrors,
      },
    };
  }
  const playerId = parsed.data;
  const respond = (
    status: PlayerSeasonStatsStatus,
    seasonStats: PlayerSeasonStatsView | null = null
  ): PlayerSeasonStatsResponse => ({
    status: 200,
    body: { success: true, playerId, status, seasonStats },
  });
  if (parseApiFootballPlayerNumericId(playerId) === null) return respond("UNSUPPORTED");

  const repo = deps.repo ?? getDefaultPlayerSeasonStatsRepository();
  const record = await repo.findLatestForPlayer(
    playerId,
    toSupportedLeagueId(rawLeagueId)
  );
  return record ? respond("FOUND", toSeasonStatsView(record)) : respond("NOT_FOUND");
}
