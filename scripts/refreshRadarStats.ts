/**
 * Refresh season statistics and radar percentiles from API-Football
 * (rules: `docs/RADAR_PERCENTILE_RULES.md`). `/api/cron/radar-refresh` does the same on
 * a schedule; use this for the first load or a manual refresh.
 *
 * Usage (needs `API_FOOTBALL_KEY` and `DIRECT_URL` or `DATABASE_URL` in `.env.local`):
 *   node --experimental-strip-types scripts/refreshRadarStats.ts --league=39   # one league, whatever its age
 *   node --experimental-strip-types scripts/refreshRadarStats.ts --next        # one due league, most overdue first
 *   node --experimental-strip-types scripts/refreshRadarStats.ts --all         # all eight leagues in turn
 *
 * The first Premier League load took 38 calls. Each league is stored on its own: with
 * `--all`, a failed league is reported and the next one still runs, while reaching the
 * daily quota floor ends the run.
 */
import fs from "node:fs";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../src/db/schema.ts";
import {
  ApiFootballProvider,
  getApiFootballRemainingQuota,
} from "../src/lib/providers/ApiFootballProvider.ts";
import { RADAR_SUPPORTED_LEAGUES } from "../src/lib/radarPercentile.ts";
import {
  findRadarLeague,
  refreshLeagueRadarStats,
  type RadarRefreshResult,
} from "../src/lib/radarRefreshService.ts";
import { MemoryFixtureCacheRepository } from "../src/lib/repositories/fixtureCacheRepository.ts";
import { PostgresPlayerSeasonStatsRepository } from "../src/lib/repositories/playerSeasonStatsRepository.ts";

const USAGE = "Usage: refreshRadarStats.ts --league=<API-Football id> | --next | --all\n";

/**
 * Leagues to refresh in order; `undefined` stands for one run over the due leagues, tried
 * most overdue first until one succeeds.
 */
function parseTargets(args: readonly string[]): Array<number | undefined> | null {
  if (args.length !== 1) return null;
  const [arg] = args;
  if (arg === "--next") return [undefined];
  if (arg === "--all") return RADAR_SUPPORTED_LEAGUES.map((l) => l.apiLeagueId);
  const id = /^--league=(\d+)$/.exec(arg)?.[1];
  const league = id === undefined ? undefined : findRadarLeague(Number(id));
  return league ? [league.apiLeagueId] : null;
}

function describeResult(result: RadarRefreshResult): string {
  const quota = getApiFootballRemainingQuota(Date.now()) ?? "unknown";
  const failed =
    result.failedLeagueIds.length > 0
      ? ` failed_leagues=${result.failedLeagueIds.join(",")}`
      : "";
  const usage = `calls=${result.apiCalls} remaining_daily_quota=${quota}${failed}`;
  if (result.status === "SKIPPED") return `SKIPPED ${result.reason} ${usage}`;
  const { run } = result;
  return (
    `REFRESHED ${run.leagueName} ${run.seasonLabel} players=${run.playerCount} ` +
    `qualified=${run.qualifiedCount} pages=${run.pagesFetched} ` +
    `lineup_fixtures=${run.lineupFixturesCount} (new=${result.newLineupFixtures}) ${usage}`
  );
}

async function main(): Promise<number> {
  const targets = parseTargets(process.argv.slice(2));
  if (!targets) {
    process.stderr.write(USAGE);
    return 1;
  }
  for (const file of [".env.local", ".env"]) {
    if (fs.existsSync(file)) process.loadEnvFile(file);
  }
  const connectionString = (
    process.env.DIRECT_URL ??
    process.env.DATABASE_URL ??
    ""
  ).trim();
  if (!connectionString) {
    process.stderr.write("DATABASE_URL / DIRECT_URL is not set.\n");
    return 1;
  }

  const sql = postgres(connectionString, { prepare: false, max_pipeline: 1, max: 1 });
  const deps = {
    repo: new PostgresPlayerSeasonStatsRepository(drizzle(sql, { schema })),
    // The fixture cache is not used here; an in-memory one avoids a second connection pool.
    fetcher: new ApiFootballProvider({ cacheRepo: new MemoryFixtureCacheRepository() }),
  };
  let failures = 0;
  try {
    for (const apiLeagueId of targets) {
      try {
        const result = await refreshLeagueRadarStats({ apiLeagueId }, deps);
        process.stdout.write(`${describeResult(result)}\n`);
        if (result.status === "SKIPPED" && result.reason === "QUOTA_FLOOR_REACHED") break;
      } catch (err) {
        failures += 1;
        console.error(`League ${apiLeagueId ?? "(next)"} failed:`, err);
      }
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
  return failures > 0 ? 1 : 0;
}

process.exitCode = await main();
