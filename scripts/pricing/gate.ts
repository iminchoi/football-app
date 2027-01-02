export interface TradeSample {
  matchId: string;
  value: number;
}

export type Verdict = "PASS" | "FAIL" | "INCONCLUSIVE";

export interface CheckResult {
  name: string;
  limit: number | null;
  samples: number;
  matches: number;
  mean: number;
  low: number;
  high: number;
  verdict: Verdict | null;
}

const RESAMPLES = 1000;
/** With fewer matches a check has no verdict to rely on. */
export const MIN_MATCHES = 30;

/** Mulberry32: a small seeded generator, so that every report can be repeated. */
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function judge(limit: number, matches: number, low: number, high: number): Verdict {
  if (matches < MIN_MATCHES) return "INCONCLUSIVE";
  if (low >= -limit && high <= limit) return "PASS";
  if (low > limit || high < -limit) return "FAIL";
  return "INCONCLUSIVE";
}

/**
 * Mean with a 95% percentile interval from 1,000 resamples of whole matches, because players
 * of one match win and lose together. The seed makes it repeatable.
 */
export function evaluateCheck(
  name: string,
  samples: readonly TradeSample[],
  limit: number | null,
  seed = 1
): CheckResult {
  const totals = new Map<string, { sum: number; count: number }>();
  for (const { matchId, value } of samples) {
    const total = totals.get(matchId);
    if (total) {
      total.sum += value;
      total.count += 1;
    } else {
      totals.set(matchId, { sum: value, count: 1 });
    }
  }
  const matches = totals.size;
  let [mean, low, high] = [0, 0, 0];

  if (matches > 0) {
    const sums = Float64Array.from(totals.values(), ({ sum }) => sum);
    const counts = Float64Array.from(totals.values(), ({ count }) => count);
    mean = sums.reduce((a, b) => a + b, 0) / samples.length;
    const rng = createRng(seed);
    const means = Float64Array.from({ length: RESAMPLES }, () => {
      let sum = 0;
      let count = 0;
      for (let i = 0; i < matches; i += 1) {
        const pick = Math.floor(rng() * matches);
        sum += sums[pick];
        count += counts[pick];
      }
      return sum / count;
    }).sort();
    low = means[Math.floor(0.025 * RESAMPLES)];
    high = means[Math.ceil(0.975 * RESAMPLES) - 1];
  }

  return {
    name,
    limit,
    samples: samples.length,
    matches,
    mean,
    low,
    high,
    verdict: limit === null ? null : judge(limit, matches, low, high),
  };
}

const formatPercent = (value: number) => `${value >= 0 ? "+" : ""}${(value * 100).toFixed(2)}%`;

export function formatChecks(results: readonly CheckResult[]): string {
  return [
    "| Check | Limit | Samples | Matches | Mean | Low | High | Verdict |",
    "| :-- | --: | --: | --: | --: | --: | --: | :-- |",
    ...results.map((result) => {
      const limit = result.limit === null ? "-" : `±${(result.limit * 100).toFixed(2)}%`;
      const numbers =
        result.samples === 0 ? ["-", "-", "-"] : [result.mean, result.low, result.high].map(formatPercent);
      const cells = [result.name, limit, result.samples, result.matches, ...numbers];
      return `| ${[...cells, result.verdict ?? "-"].join(" | ")} |`;
    }),
  ].join("\n");
}
