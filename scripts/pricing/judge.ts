/**
 * The final judgements of the pricing rules. Each runs once: its report is the record, and the
 * judged seasons lose their value as an independent test once anyone has seen the result.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { MatchPricingConfig } from "../../src/lib/matchPricingConfig.ts";
import type { ApiFootballRawFixtureItem } from "../../src/lib/providers/ApiFootballProvider.ts";
import { evaluateCheck, formatChecks, type CheckResult, type Verdict } from "./gate.ts";
import {
  CHECK_IDS,
  CHECK_LIMITS,
  replaySeason,
  type CheckId,
  type CheckSamples,
  type ReplayResult,
} from "./replay.ts";
import { BACKTEST_SEASONS } from "./seasonStore.ts";

export const JUDGE_EXIT_CODES: Record<Verdict, number> = { PASS: 0, FAIL: 1, INCONCLUSIVE: 2 };
/** Nothing was judged, so the command may run again. */
export const NOT_JUDGED_EXIT_CODE = 3;
const MAX_SKIPPED_SHARE = 0.02;

export interface Judgement {
  reportFile: string;
  seasons: readonly number[];
  /** Only these get a verdict; the others are printed without one. */
  decidingChecks: readonly CheckId[];
  /** Command of `scripts/backtestPricing.ts`, named in the report. */
  command: string;
  /** Rules of this judgement, printed below its seasons. */
  method: string;
}

/** Everything that was fixed before the matches were priced. */
export const JUDGEMENTS = {
  judge: {
    reportFile: path.join("docs", "PRICING_BACKTEST.md"),
    seasons: BACKTEST_SEASONS.judge,
    decidingChecks: CHECK_IDS,
    command: "judge",
    method:
      "The config below was fixed before; these seasons must not be used to change it and be judged again.",
  },
  "judge-extra": {
    reportFile: path.join("docs", "PRICING_BACKTEST_EXTRA.md"),
    seasons: BACKTEST_SEASONS.extra,
    decidingChecks: ["buy-below-minus-10"],
    command: "judge-extra",
    method:
      "Only `buy-below-minus-10` decides, because [seasons 2024 and 2025](PRICING_BACKTEST.md) had too few such trades for a verdict; their samples are not added here. The config is the one printed there. Whatever the verdict, this check is not judged again on more seasons or other leagues with the same config. The other checks are shown without a verdict: these seasons had shorter stoppage time and mostly three substitutions, so the config, measured on season 2023, fits them less well. That also limits the deciding check.",
  },
} as const satisfies Record<string, Judgement>;

export function getOverallVerdict(results: readonly CheckResult[]): Verdict {
  if (results.some(({ verdict }) => verdict === "FAIL")) return "FAIL";
  const hasPassed = results.length > 0 && results.every(({ verdict }) => verdict === "PASS");
  return hasPassed ? "PASS" : "INCONCLUSIVE";
}

/** All checks in order; only the deciding ones have a limit and a verdict. */
export const evaluateSamples = (
  samples: CheckSamples,
  decidingChecks: readonly CheckId[]
): CheckResult[] =>
  CHECK_IDS.map((id) =>
    evaluateCheck(id, samples[id], decidingChecks.includes(id) ? CHECK_LIMITS[id] : null)
  );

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
  verdict: Verdict,
  { seasons, command, method }: Judgement,
  config: MatchPricingConfig
): string {
  const seasonList = new Intl.ListFormat("en-GB").format(seasons.map(String));
  return `# Pricing backtest

Written by \`scripts/backtestPricing.ts ${command}\`, which runs only once. Verdict: **${verdict}**

Regular-season matches of seasons ${seasonList} (start years) in the eight leagues of \`RADAR_SUPPORTED_LEAGUES\`. ${method} The checks and limits are explained in the [design](superpowers/specs/2026-12-28-live-pricing-v3-design.md).

${formatSummary(replay)}

## Judged: both teams with at least 10 earlier matches

${formatChecks(results)}

## Early season: the other matches

${formatChecks(evaluateSamples(replay.early, []))}

## Neutral rates: all matches priced without team and player records

${formatChecks(evaluateSamples(replay.neutral, []))}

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
export async function judgeOnce(
  input: Judgement & {
    loadFixtures: () => Promise<ApiFootballRawFixtureItem[]>;
    config: MatchPricingConfig;
  }
): Promise<{ exitCode: number; output: string }> {
  const { reportFile, decidingChecks, loadFixtures, config } = input;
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
  const results = evaluateSamples(replay.main, decidingChecks);
  const verdict = getOverallVerdict(results.filter((_, i) => decidingChecks.includes(CHECK_IDS[i])));
  const report = formatReport(replay, results, verdict, input, config);
  // Written before it is shown, and never over an existing report.
  await fs.writeFile(reportFile, report, { flag: "wx" });
  return { exitCode: JUDGE_EXIT_CODES[verdict], output: report };
}
