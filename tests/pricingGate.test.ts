import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createRng,
  evaluateCheck,
  formatChecks,
  type TradeSample,
} from "../scripts/pricing/gate.ts";

/** One sample per match, alternating around the mean. */
const samples = (matches: number, mean: number, spread = 0.001): TradeSample[] =>
  Array.from({ length: matches }, (_, index) => ({
    matchId: `m-${index}`,
    value: mean + (index % 2 === 0 ? spread : -spread),
  }));

describe("evaluateCheck", () => {
  it("passes when the interval lies inside the limit", () => {
    const result = evaluateCheck("inside", samples(400, 0.001), 0.003);
    assert.equal(result.verdict, "PASS");
    assert.equal(result.samples, 400);
    assert.equal(result.matches, 400);
    assert.ok(Math.abs(result.mean - 0.001) < 1e-12);
    assert.ok(result.low < result.mean && result.mean < result.high);
  });

  it("fails when the interval lies wholly outside on either side", () => {
    assert.equal(evaluateCheck("above", samples(400, 0.01), 0.003).verdict, "FAIL");
    assert.equal(evaluateCheck("below", samples(400, -0.01), 0.003).verdict, "FAIL");
  });

  it("is inconclusive when the interval crosses the limit", () => {
    assert.equal(evaluateCheck("crossing", samples(400, 0.003), 0.003).verdict, "INCONCLUSIVE");
    assert.equal(evaluateCheck("wide", samples(400, 0, 0.2), 0.003).verdict, "INCONCLUSIVE");
  });

  it("is inconclusive without samples", () => {
    const result = evaluateCheck("empty", [], 0.003);
    assert.equal(result.verdict, "INCONCLUSIVE");
    assert.deepEqual([result.samples, result.matches], [0, 0]);
  });

  it("is inconclusive below 30 matches", () => {
    assert.equal(evaluateCheck("few", samples(29, 0, 0), 0.003).verdict, "INCONCLUSIVE");
    assert.equal(evaluateCheck("enough", samples(30, 0, 0), 0.003).verdict, "PASS");
    const manySamples = Array.from({ length: 290 }, (_, i) => ({ matchId: `${i % 29}`, value: 0 }));
    assert.equal(evaluateCheck("one per match", manySamples, 0.003).verdict, "INCONCLUSIVE");
  });

  it("gives no verdict without a limit", () => {
    assert.equal(evaluateCheck("report", samples(400, 0.1), null).verdict, null);
    assert.equal(evaluateCheck("report few", samples(5, 0.1), null).verdict, null);
    assert.equal(evaluateCheck("report empty", [], null).verdict, null);
  });

  it("repeats the interval for the same seed", () => {
    const rng = createRng(3);
    const values = samples(100, 0).map((sample) => ({ ...sample, value: rng() - 0.5 }));
    assert.deepEqual(evaluateCheck("a", values, 0.003, 7), evaluateCheck("a", values, 0.003, 7));
    assert.notEqual(
      evaluateCheck("a", values, 0.003, 7).low,
      evaluateCheck("a", values, 0.003, 8).low
    );
  });

  it("resamples whole matches", () => {
    const rng = createRng(1);
    const values = Array.from({ length: 40 }, () => rng() - 0.5);
    const clustered = values.flatMap((value, match) =>
      Array.from({ length: 10 }, () => ({ matchId: `m-${match}`, value }))
    );
    const independent = clustered.map(({ value }, index) => ({ matchId: `m-${index}`, value }));
    const width = (list: TradeSample[]) => {
      const { low, high } = evaluateCheck("width", list, null);
      return high - low;
    };
    assert.ok(width(clustered) > 2 * width(independent));
  });
});

describe("formatChecks", () => {
  it("prints a Markdown table in percent with two decimals", () => {
    const table = formatChecks([
      {
        name: "ST",
        limit: 0.003,
        samples: 1200,
        matches: 600,
        mean: 0.00123,
        low: -0.0005,
        high: 0.00296,
        verdict: "PASS",
      },
      { name: "early", limit: null, samples: 0, matches: 0, mean: 0, low: 0, high: 0, verdict: null },
    ]);
    const lines = table.split("\n");
    assert.equal(lines.length, 4);
    assert.match(lines[2], /ST .*0\.30%.*1200.*600.*\+0\.12%.*-0\.05%.*\+0\.30%.*PASS/);
    assert.match(lines[3], /early .*\| - \|/);
  });
});
