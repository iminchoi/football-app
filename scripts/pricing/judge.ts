/**
 * The final judgement of the pricing rules. It runs once: its report is the record, and the
 * judged seasons lose their value as an independent test once anyone has seen the result.
 */
import fs from "node:fs/promises";
import type { MatchPricingConfig } from "../../src/lib/matchPricingConfig.ts";
import type { ApiFootballRawFixtureItem } from "../../src/lib/providers/ApiFootballProvider.ts";
import { evaluateCheck, formatChecks, type CheckResult, type Verdict } from "./gate.ts";
import {
  CHECK_IDS,
  CHECK_LIMITS,
  replaySeason,
  type CheckSamples,
  type ReplayResult,
} from "./replay.ts";

export const JUDGE_EXIT_CODES: Record<Verdict, number> = { PASS: 0, FAIL: 1, INCONCLUSIVE: 2 };
/** Nothing was judged, so the command may run again. */
export const NOT_JUDGED_EXIT_CODE = 3;
const MAX_SKIPPED_SHARE = 0.02;

export function getOverallVerdict(results: readonly CheckResult[]): Verdict {
  if (results.some(({ verdict }) => verdict === "FAIL")) return "FAIL";
  const hasPassed = results.length > 0 && results.every(({ verdict }) => verdict === "PASS");
  return hasPassed ? "PASS" : "INCONCLUSIVE";
}

export const evaluateSamples = (samples: CheckSamples, isJudged: boolean): CheckResult[] =>
  CHECK_IDS.map((id) => evaluateCheck(id, samples[id], isJudged ? CHECK_LIMITS[id] : null));

const formatCounts = ({ replayed, skipped }: ReplayResult) =>
  `Replayed ${replayed} matches; skipped ${JSON.stringify(skipped)}.`;

export function formatSummary(replay: ReplayResult): string {
  const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
  const { startersMovingOver1Pct, medianAttackerReturn, attackersAboveBase } = replay.feel;
  return (
    `${formatCounts(replay)}\n` +
    `Starters ranging over 1%: ${percent(startersMovingOver1Pct)}. ` +
    `Median attacker: ${percent(medianAttackerReturn)}. ` +
    `Attackers above the base price: ${percent(attackersAboveBase)}.`
  );
}

function formatReport(
  replay: ReplayResult,
  results: readonly CheckResult[],
  seasons: readonly number[],
  config: MatchPricingConfig
): string {
  return `# Pricing backtest

Written by \`scripts/backtestPricing.ts judge\`, which runs only once. Verdict: **${getOverallVerdict(results)}**

Regular-season matches of seasons ${seasons.join(" and ")} (start years) in the eight leagues of \`RADAR_SUPPORTED_LEAGUES\`. The config below was fixed before; these seasons must not be used to change it and be judged again. The checks and limits are explained in the [design](superpowers/specs/2026-12-28-live-pricing-v3-design.md).

${formatSummary(replay)}

## Judged: both teams with at least 10 earlier matches

${formatChecks(results)}

## Early season: the other matches

${formatChecks(evaluateSamples(replay.early, false))}

## Neutral rates: all matches priced without team and player records

${formatChecks(evaluateSamples(replay.neutral, false))}

## Config

\`\`\`json
${JSON.stringify(config, null, 2)}
\`\`\`
`;
}

async function doesExist(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/** Judges the fixtures and writes the report, unless one exists or too many matches are unusable. */
export async function judgeOnce(input: {
  reportFile: string;
  seasons: readonly number[];
  loadFixtures: () => Promise<ApiFootballRawFixtureItem[]>;
  config: MatchPricingConfig;
}): Promise<{ exitCode: number; output: string }> {
  const { reportFile, seasons, loadFixtures, config } = input;
  if (await doesExist(reportFile)) {
    return {
      exitCode: NOT_JUDGED_EXIT_CODE,
      output: `${reportFile} already holds the judgement. It is never repeated.\n`,
    };
  }
  const replay = replaySeason(await loadFixtures(), config);
  const unusable = replay.skipped.lineup + replay.skipped.unsettled;
  if (replay.replayed === 0 || unusable / (replay.replayed + unusable) > MAX_SKIPPED_SHARE) {
    return {
      exitCode: NOT_JUDGED_EXIT_CODE,
      output: `Not judged: too few usable matches. ${formatCounts(replay)}\n`,
    };
  }
  const results = evaluateSamples(replay.main, true);
  const report = formatReport(replay, results, seasons, config);
  // Written before it is shown, and never over an existing report.
  await fs.writeFile(reportFile, report, { flag: "wx" });
  return { exitCode: JUDGE_EXIT_CODES[getOverallVerdict(results)], output: report };
}
