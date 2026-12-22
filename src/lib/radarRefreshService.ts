/**
 * Refresh of one league's season statistics and radar percentiles
 * (`docs/RADAR_PERCENTILE_RULES.md`, section 7). Everything is collected in memory
 * first and stored in one transaction, so a failed or quota-stopped run stores nothing.
 */
import type { ApiServiceResponse } from "./auth/apiAuthService.ts";
import {
  API_FOOTBALL_BATCH_IDS_LIMIT,
  ApiFootballError,
  ApiFootballProvider,
} from "./providers/ApiFootballProvider.ts";
import { isAuthorizedCronRequest } from "./push/pushApiService.ts";
import {
  RADAR_MIN_MINUTES,
  RADAR_REFRESH_INTERVAL_HOURS,
  RADAR_SUPPORTED_LEAGUES,
  computeLeagueRadarSnapshots,
  resolveSeasonLabel,
  type FixtureLineupStarts,
  type LeagueSeasonPlayer,
  type RadarLeague,
} from "./radarPercentile.ts";
import {
  getDefaultPlayerSeasonStatsRepository,
  type LeagueRadarRun,
  type PlayerSeasonStatsRepository,
} from "./repositories/playerSeasonStatsRepository.ts";
import type { DetailedPosition } from "../types/index.ts";

const REFRESH_INTERVAL_MS = RADAR_REFRESH_INTERVAL_HOURS * 3_600_000;

/** Provider surface used here; every call rejects below `RADAR_MIN_REMAINING_QUOTA`. */
export type RadarStatsFetcher = Pick<
  ApiFootballProvider,
  | "fetchLeagueSeasonMeta"
  | "fetchLeaguePlayersPage"
  | "fetchFinishedLeagueFixtureIds"
  | "fetchFixtureLineupStartsBatch"
>;

export interface RadarRefreshDeps {
  repo?: PlayerSeasonStatsRepository;
  fetcher?: RadarStatsFetcher;
  nowFn?: () => number;
}

/** `apiCalls` counts the provider calls that were answered. */
export type RadarRefreshResult =
  | {
      status: "REFRESHED";
      run: LeagueRadarRun;
      newLineupFixtures: number;
      apiCalls: number;
    }
  | {
      status: "SKIPPED";
      reason: "NO_LEAGUE_DUE" | "QUOTA_FLOOR_REACHED";
      apiCalls: number;
    };

export function findRadarLeague(apiLeagueId: number): RadarLeague | undefined {
  return RADAR_SUPPORTED_LEAGUES.find((league) => league.apiLeagueId === apiLeagueId);
}

/** The never-refreshed or oldest league that is at least `RADAR_REFRESH_INTERVAL_HOURS` old. */
function selectDueLeague(
  runs: readonly LeagueRadarRun[],
  nowMs: number
): RadarLeague | undefined {
  const refreshedAt = new Map(runs.map((run) => [run.apiLeagueId, run.lastRefreshedAt]));
  const ageOf = (league: RadarLeague) =>
    nowMs - (refreshedAt.get(league.apiLeagueId) ?? Number.NEGATIVE_INFINITY);
  return RADAR_SUPPORTED_LEAGUES.filter((league) => ageOf(league) >= REFRESH_INTERVAL_MS)
    .reduce<RadarLeague | undefined>(
      (oldest, league) => (!oldest || ageOf(league) > ageOf(oldest) ? league : oldest),
      undefined
    );
}

/**
 * One item per player. Paging can shift while pages are read, which repeats a player
 * on the next page, so an entry for a club already seen is ignored.
 */
function mergeRepeatedPlayers(
  players: readonly LeagueSeasonPlayer[]
): LeagueSeasonPlayer[] {
  const byId = new Map<number, LeagueSeasonPlayer>();
  for (const player of players) {
    const seen = byId.get(player.externalPlayerId);
    if (!seen) {
      byId.set(player.externalPlayerId, player);
      continue;
    }
    const seenTeams = new Set(seen.entries.map((entry) => entry.teamId));
    byId.set(player.externalPlayerId, {
      ...seen,
      entries: [
        ...seen.entries,
        ...player.entries.filter((entry) => !seenTeams.has(entry.teamId)),
      ],
    });
  }
  return [...byId.values()];
}

function groupStartsByPlayer(
  lineups: readonly FixtureLineupStarts[]
): Map<number, DetailedPosition[]> {
  const byPlayer = new Map<number, DetailedPosition[]>();
  for (const { starts } of lineups) {
    for (const { externalPlayerId, position } of starts) {
      const positions = byPlayer.get(externalPlayerId);
      if (positions) positions.push(position);
      else byPlayer.set(externalPlayerId, [position]);
    }
  }
  return byPlayer;
}

/**
 * Refresh `apiLeagueId`, or the one league most overdue when it is omitted. Storage and
 * provider errors are thrown; reaching the quota floor is a normal stop.
 */
export async function refreshLeagueRadarStats(
  options: { apiLeagueId?: number } = {},
  deps: RadarRefreshDeps = {}
): Promise<RadarRefreshResult> {
  const nowMs = (deps.nowFn ?? Date.now)();
  const repo = deps.repo ?? getDefaultPlayerSeasonStatsRepository();

  const league =
    options.apiLeagueId === undefined
      ? selectDueLeague(await repo.listLeagueRadarRuns(), nowMs)
      : findRadarLeague(options.apiLeagueId);
  if (!league) {
    if (options.apiLeagueId !== undefined) {
      throw new RangeError(`Unsupported radar league: ${options.apiLeagueId}`);
    }
    return { status: "SKIPPED", reason: "NO_LEAGUE_DUE", apiCalls: 0 };
  }

  const fetcher = deps.fetcher ?? new ApiFootballProvider();
  let apiCalls = 0;
  const counted = async <T>(call: Promise<T>): Promise<T> => {
    const result = await call;
    apiCalls += 1;
    return result;
  };

  try {
    const { apiLeagueId } = league;
    const meta = await counted(fetcher.fetchLeagueSeasonMeta(apiLeagueId));
    const season = meta.year;

    const finishedIds = await counted(
      fetcher.fetchFinishedLeagueFixtureIds(apiLeagueId, season)
    );
    const storedLineups = await repo.listSeasonFixtureLineups(apiLeagueId, season);
    const storedIds = new Set(storedLineups.map((lineup) => lineup.fixtureId));
    const missingIds = finishedIds.filter((id) => !storedIds.has(id));
    const newLineups: FixtureLineupStarts[] = [];
    for (let i = 0; i < missingIds.length; i += API_FOOTBALL_BATCH_IDS_LIMIT) {
      const batch = await counted(
        fetcher.fetchFixtureLineupStartsBatch(
          missingIds.slice(i, i + API_FOOTBALL_BATCH_IDS_LIMIT)
        )
      );
      // A fixture without a published lineup stays unstored, so the next refresh retries it.
      newLineups.push(...batch.filter((lineup) => lineup.starts.length > 0));
    }

    const collected: LeagueSeasonPlayer[] = [];
    let pagesFetched = 0;
    let totalPages = 1;
    while (pagesFetched < totalPages) {
      const page = await counted(
        fetcher.fetchLeaguePlayersPage(apiLeagueId, season, pagesFetched + 1)
      );
      collected.push(...page.players);
      totalPages = page.totalPages;
      pagesFetched += 1;
    }
    if (collected.length === 0 && finishedIds.length > 0) {
      throw new ApiFootballError(
        "UPSTREAM_ERROR",
        "API-Football 시즌 기록 응답이 올바르지 않습니다.",
        `API_FOOTBALL_SEASON_DATA:NO_PLAYERS_FOR_LEAGUE_${apiLeagueId}`
      );
    }

    const lineups = [...storedLineups, ...newLineups];
    const seasonLabel = resolveSeasonLabel(meta.start, meta.end, season);
    const snapshots = computeLeagueRadarSnapshots({
      league,
      season,
      seasonLabel,
      players: mergeRepeatedPlayers(collected),
      startsByPlayer: groupStartsByPlayer(lineups),
    });
    const run: LeagueRadarRun = {
      ...league,
      season,
      seasonLabel,
      playerCount: snapshots.length,
      qualifiedCount: snapshots.filter((s) => s.stats.minutes >= RADAR_MIN_MINUTES).length,
      pagesFetched,
      lineupFixturesCount: lineups.length,
      lastRefreshedAt: nowMs,
    };
    await repo.replaceLeagueSeasonSnapshot({ run, snapshots, newLineups });
    return { status: "REFRESHED", run, newLineupFixtures: newLineups.length, apiCalls };
  } catch (err) {
    if (err instanceof ApiFootballError && err.code === "QUOTA_FLOOR_REACHED") {
      return { status: "SKIPPED", reason: "QUOTA_FLOOR_REACHED", apiCalls };
    }
    throw err;
  }
}

/** Handler behind `/api/cron/radar-refresh`: secret (401), then `league` (400), then the refresh. */
export async function handleRadarRefreshCronRequest(params: {
  authorizationHeader: string | null | undefined;
  cronSecret: string | undefined;
  /** Raw `league` query value; `null` when absent. */
  leagueParam: string | null;
  refresh?: (options: { apiLeagueId?: number }) => Promise<RadarRefreshResult>;
}): Promise<ApiServiceResponse> {
  const secret = (params.cronSecret ?? "").trim();
  if (!secret || !isAuthorizedCronRequest(params.authorizationHeader, secret)) {
    return {
      status: 401,
      body: {
        success: false,
        code: "UNAUTHORIZED",
        message: "인증되지 않은 요청입니다.",
      },
    };
  }
  const { leagueParam } = params;
  const league =
    leagueParam !== null && /^\d+$/.test(leagueParam)
      ? findRadarLeague(Number(leagueParam))
      : undefined;
  if (leagueParam !== null && !league) {
    return {
      status: 400,
      body: {
        success: false,
        code: "INVALID_INPUT",
        message: "지원하지 않는 리그입니다.",
        fieldErrors: { league: "지원하는 리그 번호를 입력해 주세요." },
      },
    };
  }
  const result = await (params.refresh ?? refreshLeagueRadarStats)({
    apiLeagueId: league?.apiLeagueId,
  });
  return { status: 200, body: { success: true, ...result } };
}
