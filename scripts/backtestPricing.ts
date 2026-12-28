/**
 * Backtest of the v3 pricing rules on finished league seasons.
 *
 * node --experimental-strip-types scripts/backtestPricing.ts collect [--league=39] [--season=2023]
 */
import fs from "node:fs";
import { parseArgs } from "node:util";
import {
  ApiFootballProvider,
  getApiFootballRemainingQuota,
} from "../src/lib/providers/ApiFootballProvider.ts";
import { RADAR_SUPPORTED_LEAGUES } from "../src/lib/radarPercentile.ts";
import { BACKTEST_SEASONS, collectSeason } from "./pricing/seasonStore.ts";

const USAGE =
  "Usage: backtestPricing.ts collect [--league=<API-Football league id>] [--season=<start year>]\n";

/** The requested value alone, or all of them without a request; null when it is unknown. */
function select(all: readonly number[], requested: string | undefined): readonly number[] | null {
  if (requested === undefined) return all;
  return all.includes(Number(requested)) ? [Number(requested)] : null;
}

async function collect(leagues: readonly number[], seasons: readonly number[]): Promise<number> {
  for (const file of [".env.local", ".env"]) {
    if (fs.existsSync(file)) process.loadEnvFile(file);
  }
  const apiKey = (process.env.API_FOOTBALL_KEY ?? "").trim();
  if (!ApiFootballProvider.isConfigured(apiKey)) {
    process.stderr.write("API_FOOTBALL_KEY is missing or invalid.\n");
    return 1;
  }
  for (const season of seasons) {
    for (const league of leagues) {
      try {
        const { fixtures, calls } = await collectSeason(league, season, { apiKey });
        const remaining = getApiFootballRemainingQuota(Date.now()) ?? "unknown";
        process.stdout.write(
          `${league}-${season} complete: fixtures=${fixtures} calls=${calls} remaining_daily_quota=${remaining}\n`
        );
      } catch (err) {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
    }
  }
  return 0;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { league: { type: "string" }, season: { type: "string" } },
  });
  const leagues = select(
    RADAR_SUPPORTED_LEAGUES.map(({ apiLeagueId }) => apiLeagueId),
    values.league
  );
  const seasons = select([BACKTEST_SEASONS.tune, ...BACKTEST_SEASONS.judge], values.season);
  if (positionals.length !== 1 || positionals[0] !== "collect" || !leagues || !seasons) {
    process.stderr.write(USAGE);
    return 1;
  }
  return collect(leagues, seasons);
}

process.exitCode = await main();
