/**
 * Backtest of the v3 pricing rules on finished league seasons.
 *
 * node --experimental-strip-types scripts/backtestPricing.ts collect [--league=39] [--season=2023]
 * node --experimental-strip-types scripts/backtestPricing.ts tune    # prints the measured config
 * node --experimental-strip-types scripts/backtestPricing.ts check   # prints the checks
 * node --experimental-strip-types scripts/backtestPricing.ts judge   # once: writes docs/PRICING_BACKTEST.md
 * node --experimental-strip-types scripts/backtestPricing.ts judge-extra   # once: writes docs/PRICING_BACKTEST_EXTRA.md
 *
 * `tune` and `check` read only the tuning season, `judge` only the two newer ones, `judge-extra`
 * only the seven older ones, of all leagues. `collect` loads an older one only with `--season`.
 * Both judgements exit with 0 for PASS, 1 for FAIL, 2 for INCONCLUSIVE, and 3 when nothing was judged.
 */
import fs from "node:fs";
import { parseArgs } from "node:util";
import {
  ApiFootballProvider,
  getApiFootballRemainingQuota,
} from "../src/lib/providers/ApiFootballProvider.ts";
import { RADAR_SUPPORTED_LEAGUES } from "../src/lib/radarPercentile.ts";
import { MATCH_PRICING_CONFIG } from "../src/lib/matchPricingConfig.ts";
import { formatChecks } from "./pricing/gate.ts";
import {
  evaluateSamples,
  formatSummary,
  getOverallVerdict,
  judgeOnce,
  JUDGEMENTS,
  NOT_JUDGED_EXIT_CODE,
  type Judgement,
} from "./pricing/judge.ts";
import { CHECK_IDS, replaySeason } from "./pricing/replay.ts";
import {
  BACKTEST_SEASONS,
  collectSeason,
  loadSeason,
  selectCollectSeasons,
} from "./pricing/seasonStore.ts";
import { estimateConfig } from "./pricing/tune.ts";

const USAGE =
  "Usage: backtestPricing.ts collect [--league=<API-Football league id>] [--season=<start year>]\n" +
  "       backtestPricing.ts tune | check | judge | judge-extra\n";
const LEAGUES = RADAR_SUPPORTED_LEAGUES.map(({ apiLeagueId }) => apiLeagueId);

/** The requested league alone, or all of them without a request; null when it is unknown. */
function selectLeagues(requested: string | undefined): readonly number[] | null {
  if (requested === undefined) return LEAGUES;
  return LEAGUES.includes(Number(requested)) ? [Number(requested)] : null;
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

const loadSeasons = (seasons: readonly number[]) =>
  Promise.all(seasons.flatMap((season) => LEAGUES.map((league) => loadSeason(league, season))));

async function tune(): Promise<number> {
  const config = estimateConfig(await loadSeasons([BACKTEST_SEASONS.tune]), MATCH_PRICING_CONFIG);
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
  const replay = replaySeason((await loadSeasons([BACKTEST_SEASONS.tune])).flat());
  const results = evaluateSamples(replay.main, CHECK_IDS);
  process.stdout.write(`${formatChecks(results)}\n\n${formatSummary(replay)}\n`);
  return getOverallVerdict(results) === "FAIL" ? 1 : 0;
}

async function judge(judgement: Judgement): Promise<number> {
  try {
    const { exitCode, output } = await judgeOnce({
      ...judgement,
      loadFixtures: async () => (await loadSeasons(judgement.seasons)).flat(),
      config: MATCH_PRICING_CONFIG,
    });
    process.stdout.write(output);
    return exitCode;
  } catch (err) {
    process.stderr.write(`Not judged: ${err instanceof Error ? err.message : String(err)}\n`);
    return NOT_JUDGED_EXIT_CODE;
  }
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { league: { type: "string" }, season: { type: "string" } },
  });
  const leagues = selectLeagues(values.league);
  const seasons = selectCollectSeasons(values.season);
  const [command] = positionals;
  if (positionals.length === 1 && command === "collect" && leagues && seasons) {
    return collect(leagues, seasons);
  }
  if (positionals.length === 1 && Object.keys(values).length === 0) {
    if (command === "tune") return tune();
    if (command === "check") return check();
    if (command === "judge" || command === "judge-extra") return judge(JUDGEMENTS[command]);
  }
  process.stderr.write(USAGE);
  return 1;
}

process.exitCode = await main();
