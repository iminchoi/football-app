/**
 * Backtest of the v3 pricing rules on finished league seasons.
 *
 * node --experimental-strip-types scripts/backtestPricing.ts collect [--league=39] [--season=2023]
 * node --experimental-strip-types scripts/backtestPricing.ts tune    # prints the measured config
 * node --experimental-strip-types scripts/backtestPricing.ts check   # prints the checks
 *
 * `tune` and `check` read only the tuning season, of all leagues.
 */
import fs from "node:fs";
import { parseArgs } from "node:util";
import {
  ApiFootballProvider,
  getApiFootballRemainingQuota,
} from "../src/lib/providers/ApiFootballProvider.ts";
import { RADAR_SUPPORTED_LEAGUES } from "../src/lib/radarPercentile.ts";
import { MATCH_PRICING_CONFIG } from "../src/lib/matchPricingConfig.ts";
import { evaluateCheck, formatChecks } from "./pricing/gate.ts";
import { CHECK_IDS, CHECK_LIMITS, replaySeason } from "./pricing/replay.ts";
import { BACKTEST_SEASONS, collectSeason, loadSeason } from "./pricing/seasonStore.ts";
import { estimateConfig } from "./pricing/tune.ts";

const USAGE =
  "Usage: backtestPricing.ts collect [--league=<API-Football league id>] [--season=<start year>]\n" +
  "       backtestPricing.ts tune | check\n";
const LEAGUES = RADAR_SUPPORTED_LEAGUES.map(({ apiLeagueId }) => apiLeagueId);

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

const loadTuningSeason = () =>
  Promise.all(LEAGUES.map((league) => loadSeason(league, BACKTEST_SEASONS.tune)));

async function tune(): Promise<number> {
  const config = estimateConfig(await loadTuningSeason(), MATCH_PRICING_CONFIG);
  const { firstHalf, firstHalfStoppage, secondHalf, secondHalfStoppage } = config.goalTiming;
  const round = (_key: string, value: unknown) =>
    typeof value === "number" ? Number(value.toPrecision(3)) : value;
  const rounded = JSON.stringify(config, round, 2);
  // Four decimals, because the shares have to add up to 1.
  const timing = [firstHalf, firstHalfStoppage, secondHalf, secondHalfStoppage]
    .map((share) => share.toFixed(4))
    .join(" + ");
  process.stdout.write(`${rounded}\nGoal timing: ${timing}\n`);
  return 0;
}

/** Fails when a check fails; the tuning season itself proves nothing about other seasons. */
async function check(): Promise<number> {
  const { main: samples, feel, replayed, skipped } = replaySeason((await loadTuningSeason()).flat());
  const results = CHECK_IDS.map((id) => evaluateCheck(id, samples[id], CHECK_LIMITS[id]));
  const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
  process.stdout.write(
    `${formatChecks(results)}\n\n` +
      `Replayed ${replayed} matches; skipped ${JSON.stringify(skipped)}.\n` +
      `Starters ranging over 1%: ${percent(feel.startersMovingOver1Pct)}. ` +
      `Median attacker: ${percent(feel.medianAttackerReturn)}. ` +
      `Attackers above the base price: ${percent(feel.attackersAboveBase)}.\n`
  );
  return results.some(({ verdict }) => verdict === "FAIL") ? 1 : 0;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { league: { type: "string" }, season: { type: "string" } },
  });
  const leagues = select(LEAGUES, values.league);
  const seasons = select([BACKTEST_SEASONS.tune, ...BACKTEST_SEASONS.judge], values.season);
  const [command] = positionals;
  if (positionals.length === 1 && command === "collect" && leagues && seasons) {
    return collect(leagues, seasons);
  }
  if (positionals.length === 1 && Object.keys(values).length === 0) {
    if (command === "tune") return tune();
    if (command === "check") return check();
  }
  process.stderr.write(USAGE);
  return 1;
}

process.exitCode = await main();
