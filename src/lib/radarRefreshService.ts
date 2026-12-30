/**
 * Refresh of one league's season statistics and radar percentiles
 * (`docs/RADAR_PERCENTILE_RULES.md`, section 7). Everything is collected in memory
 * first and stored in one transaction, so a failed or quota-stopped league stores nothing.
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

/**
 * `apiCalls` counts the provider calls that returned a usable answer, over every league tried.
 * `failedLeagueIds` lists the leagues that failed before the run ended.
 */
export type RadarRefreshResult = {
  apiCalls: number;
  failedLeagueIds: number[];
} & (
  | {
      status: "REFRESHED";
      run: LeagueRadarRun;
      newLineupFixtures: number;
    }
  | {
      status: "SKIPPED";
      reason: "NO_LEAGUE_DUE" | "QUOTA_FLOOR_REACHED";
    }
);

/**
 * Storage read failure; it would recur for every league, so it ends the run. A failed
 * snapshot write is not one: it can depend on a single league's data.
 */
class RepositoryReadFailure extends Error {}

function fromRepositoryRead<T>(read: Promise<T>): Promise<T> {
  return read.catch((cause: unknown) => {
    throw new RepositoryReadFailure("Radar repository read failed", { cause });
  });
}

export function findRadarLeague(apiLeagueId: number): RadarLeague | undefined {
  return RADAR_SUPPORTED_LEAGUES.find((league) => league.apiLeagueId === apiLeagueId);
}

/**
 * Leagues never refreshed or at least `RADAR_REFRESH_INTERVAL_HOURS` old, most overdue
 * first; ties keep `RADAR_SUPPORTED_LEAGUES` order.
 */
function listDueLeagues(
  runs: readonly LeagueRadarRun[],
  nowMs: number
): RadarLeague[] {
  const refreshedAt = new Map(runs.map((run) => [run.apiLeagueId, run.lastRefreshedAt]));
  const lastOf = (league: RadarLeague) => refreshedAt.get(league.apiLeagueId) ?? 0;
  return RADAR_SUPPORTED_LEAGUES.filter(
    (league) => nowMs - lastOf(league) >= REFRESH_INTERVAL_MS
  ).sort((a, b) => lastOf(a) - lastOf(b));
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

function unusableLeagueData(detail: string): ApiFootballError {
  return new ApiFootballError(
    "UPSTREAM_ERROR",
    "API-Football 시즌 기록 응답이 올바르지 않습니다.",
    `API_FOOTBALL_SEASON_DATA:${detail}`
  );
}

/** One entry per fixture; a part missing from the new response keeps its stored value. */
function mergeLineups(
  stored: readonly FixtureLineupStarts[],
  fetched: readonly FixtureLineupStarts[]
): FixtureLineupStarts[] {
  const byFixture = new Map(stored.map((lineup) => [lineup.fixtureId, lineup]));
  for (const { fixtureId, starts, record } of fetched) {
    const earlier = byFixture.get(fixtureId);
    const known = record ?? earlier?.record;
    byFixture.set(fixtureId, {
      fixtureId,
      starts: starts.length > 0 ? starts : (earlier?.starts ?? []),
      ...(known ? { record: known } : {}),
    });
  }
  return [...byFixture.values()];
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

/** Collect one league and store its snapshot. `counted` tallies answered provider calls. */
async function collectAndStoreLeague(
  league: RadarLeague,
  repo: PlayerSeasonStatsRepository,
  fetcher: RadarStatsFetcher,
  counted: <T>(call: Promise<T>) => Promise<T>,
  nowMs: number
): Promise<{ run: LeagueRadarRun; newLineupFixtures: number }> {
  const { apiLeagueId } = league;
  const meta = await counted(fetcher.fetchLeagueSeasonMeta(apiLeagueId));
  const season = meta.year;

  const finishedIds = await counted(
    fetcher.fetchFinishedLeagueFixtureIds(apiLeagueId, season)
  );
  const storedLineups = await fromRepositoryRead(
    repo.listSeasonFixtureLineups(apiLeagueId, season)
  );
  const completeIds = new Set(
    storedLineups
      .filter(({ starts, record }) => starts.length > 0 && record)
      .map(({ fixtureId }) => fixtureId)
  );
  const missingIds = finishedIds.filter((id) => !completeIds.has(id));
  const fetched: FixtureLineupStarts[] = [];
  for (let i = 0; i < missingIds.length; i += API_FOOTBALL_BATCH_IDS_LIMIT) {
    const batch = await counted(
      fetcher.fetchFixtureLineupStartsBatch(
        missingIds.slice(i, i + API_FOOTBALL_BATCH_IDS_LIMIT)
      )
    );
    // The next refresh asks again for a fixture that still lacks its lineup or record.
    fetched.push(...batch.filter(({ starts, record }) => starts.length > 0 || record));
  }

  const collected: LeagueSeasonPlayer[] = [];
  let pagesFetched = 0;
  let totalPages = 1;
  while (pagesFetched < totalPages) {
    const page = await counted(
      fetcher.fetchLeaguePlayersPage(apiLeagueId, season, pagesFetched + 1)
    );
    // Any of these would store a partial league as a complete one.
    const isFirst = pagesFetched === 0;
    if (page.itemCount === 0 && (!isFirst || page.totalPages > 1)) {
      throw unusableLeagueData(`EMPTY_PLAYERS_PAGE_${page.page}_FOR_LEAGUE_${apiLeagueId}`);
    }
    if (isFirst && page.itemCount > 0 && page.totalPages < 1) {
      throw unusableLeagueData(`PLAYERS_PAGE_COUNT_BELOW_ITEMS_FOR_LEAGUE_${apiLeagueId}`);
    }
    if (!isFirst && page.totalPages < totalPages) {
      throw unusableLeagueData(`PLAYERS_PAGE_COUNT_SHRANK_FOR_LEAGUE_${apiLeagueId}`);
    }
    collected.push(...page.players);
    totalPages = page.totalPages;
    pagesFetched += 1;
  }
  if (collected.length === 0 && finishedIds.length > 0) {
    throw unusableLeagueData(`NO_PLAYERS_FOR_LEAGUE_${apiLeagueId}`);
  }

  const merged = mergeLineups(storedLineups, fetched);
  const fetchedIds = new Set(fetched.map(({ fixtureId }) => fixtureId));
  const newLineups = merged.filter(({ fixtureId }) => fetchedIds.has(fixtureId));
  const seasonLabel = resolveSeasonLabel(meta.start, meta.end, season);
  const snapshots = computeLeagueRadarSnapshots({
    league,
    season,
    seasonLabel,
    players: mergeRepeatedPlayers(collected),
    startsByPlayer: groupStartsByPlayer(merged),
  });
  const run: LeagueRadarRun = {
    ...league,
    season,
    seasonLabel,
    playerCount: snapshots.length,
    qualifiedCount: snapshots.filter((s) => s.stats.minutes >= RADAR_MIN_MINUTES).length,
    pagesFetched,
    lineupFixturesCount: merged.filter(({ starts }) => starts.length > 0).length,
    lastRefreshedAt: nowMs,
  };
  await repo.replaceLeagueSeasonSnapshot({ run, snapshots, newLineups });
  return { run, newLineupFixtures: newLineups.length };
}

/**
 * Refresh `apiLeagueId`, or when it is omitted the most overdue league that succeeds:
 * a league that fails to be collected or stored is logged and the next due one is tried.
 * Storage read errors, the error of a requested league, and the first error when every due
 * league failed are thrown; reaching the quota floor is a normal stop.
 */
export async function refreshLeagueRadarStats(
  options: { apiLeagueId?: number } = {},
  deps: RadarRefreshDeps = {}
): Promise<RadarRefreshResult> {
  const nowMs = (deps.nowFn ?? Date.now)();
  const repo = deps.repo ?? getDefaultPlayerSeasonStatsRepository();

  let leagues: RadarLeague[];
  if (options.apiLeagueId === undefined) {
    leagues = listDueLeagues(await repo.listLeagueRadarRuns(), nowMs);
  } else {
    const requested = findRadarLeague(options.apiLeagueId);
    if (!requested) {
      throw new RangeError(`Unsupported radar league: ${options.apiLeagueId}`);
    }
    leagues = [requested];
  }

  const failedLeagueIds: number[] = [];
  let apiCalls = 0;
  if (leagues.length === 0) {
    return { status: "SKIPPED", reason: "NO_LEAGUE_DUE", apiCalls, failedLeagueIds };
  }

  const fetcher = deps.fetcher ?? new ApiFootballProvider();
  const counted = async <T>(call: Promise<T>): Promise<T> => {
    const result = await call;
    apiCalls += 1;
    return result;
  };

  let firstError: unknown;
  for (const league of leagues) {
    try {
      const stored = await collectAndStoreLeague(league, repo, fetcher, counted, nowMs);
      return { status: "REFRESHED", ...stored, apiCalls, failedLeagueIds };
    } catch (err) {
      if (err instanceof RepositoryReadFailure) throw err.cause;
      if (err instanceof ApiFootballError && err.code === "QUOTA_FLOOR_REACHED") {
        return { status: "SKIPPED", reason: "QUOTA_FLOOR_REACHED", apiCalls, failedLeagueIds };
      }
      if (options.apiLeagueId !== undefined) throw err;
      console.error(`[radar-refresh] League ${league.apiLeagueId} failed`, err);
      firstError ??= err;
      failedLeagueIds.push(league.apiLeagueId);
    }
  }
  throw firstError;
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
