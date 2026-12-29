import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { CheckResult, Verdict } from "../scripts/pricing/gate.ts";
import { getOverallVerdict, JUDGE_EXIT_CODES, judgeOnce } from "../scripts/pricing/judge.ts";
import { CHECK_IDS } from "../scripts/pricing/replay.ts";
import type { ApiFootballRawFixtureItem } from "../src/lib/providers/ApiFootballProvider.ts";
import { REFERENCE_CONFIG } from "./support/matchPricingFixture.ts";

const GRIDS = ["1:1", "2:2", "2:3", "2:1", "2:4", "3:2", "3:1", "3:3", "4:2", "4:1", "4:3"];
const LINES = ["G", "D", "D", "D", "D", "M", "M", "M", "F", "F", "F"];
const WEEK_MS = 7 * 24 * 3_600_000;

/** A goalless match in week `id` between the same two teams. */
function rawMatch(id: number, round = `Regular Season - ${id}`): ApiFootballRawFixtureItem {
  const lineup = (teamId: number) => ({
    team: { id: teamId, name: `Secretteam ${teamId}` },
    startXI: GRIDS.map((grid, index) => ({
      player: {
        id: teamId * 100 + index,
        name: `Secretplayer ${index}`,
        pos: LINES[index],
        grid,
      },
    })),
    substitutes: [],
  });
  return {
    fixture: {
      id: 770_000 + id,
      date: new Date(Date.UTC(2024, 7, 1) + id * WEEK_MS).toISOString(),
      status: { short: "FT", elapsed: 90 },
    },
    league: { id: 39, season: 2024, round },
    teams: { home: { id: 1, name: "Secretteam 1" }, away: { id: 2, name: "Secretteam 2" } },
    goals: { home: 0, away: 0 },
    score: { fulltime: { home: 0, away: 0 } },
    lineups: [lineup(1), lineup(2)],
    events: [],
    players: [],
  };
}
const matches = (count: number) => Array.from({ length: count }, (_, index) => rawMatch(index + 1));
const withoutLineups = (item: ApiFootballRawFixtureItem) => ({ ...item, lineups: [] });

const result = (verdict: Verdict | null): CheckResult => ({
  name: "check",
  limit: 0.01,
  samples: 1,
  matches: 1,
  mean: 0,
  low: 0,
  high: 0,
  verdict,
});

describe("getOverallVerdict", () => {
  it("fails with any failed check, whatever the others say", () => {
    const verdict = getOverallVerdict([result("PASS"), result("INCONCLUSIVE"), result("FAIL")]);
    assert.equal(verdict, "FAIL");
    assert.equal(JUDGE_EXIT_CODES[verdict], 1);
  });

  it("is inconclusive with an inconclusive check and no failed one", () => {
    const verdict = getOverallVerdict([result("INCONCLUSIVE"), result("PASS")]);
    assert.equal(verdict, "INCONCLUSIVE");
    assert.equal(JUDGE_EXIT_CODES[verdict], 2);
  });

  it("passes only when every check passes", () => {
    const verdict = getOverallVerdict([result("PASS"), result("PASS")]);
    assert.equal(verdict, "PASS");
    assert.equal(JUDGE_EXIT_CODES[verdict], 0);
    assert.equal(getOverallVerdict([result("PASS"), result(null)]), "INCONCLUSIVE");
    assert.equal(getOverallVerdict([]), "INCONCLUSIVE");
  });
});

describe("judgeOnce", () => {
  let directory = "";
  let reportFile = "";
  let loads = 0;
  const judge = (fixtures: ApiFootballRawFixtureItem[]) =>
    judgeOnce({
      reportFile,
      seasons: [2024, 2025],
      loadFixtures: async () => {
        loads += 1;
        return fixtures;
      },
      config: REFERENCE_CONFIG,
    });
  const readReport = () => fs.readFile(reportFile, "utf8");
  /** Rows of the table below a heading, by check. */
  const readTable = (report: string, heading: string) => {
    const section = report.split(`\n## ${heading}`)[1]?.split("\n## ")[0] ?? "";
    const rows = section
      .split("\n")
      .filter((line) => line.startsWith("| "))
      .map((line) => line.split("|").map((cell) => cell.trim()));
    return new Map(rows.map((cells) => [cells[1], { samples: cells[3], verdict: cells[8] }]));
  };

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "pricing-judge-"));
    reportFile = path.join(directory, "report.md");
    loads = 0;
  });
  afterEach(() => fs.rm(directory, { recursive: true, force: true }));

  it("writes every check with a verdict, and the other groups without one", async () => {
    // 12 matches of which 2 have 10 earlier ones: too few for any verdict.
    const { exitCode, output } = await judge([...matches(12), rawMatch(13, "Relegation Round")]);
    assert.equal(exitCode, 2);
    const report = await readReport();
    assert.ok(output.includes(report));
    assert.match(report, /Verdict: \*\*INCONCLUSIVE\*\*/);
    assert.match(report, /2024/);
    assert.match(report, /2025/);
    assert.match(report, /Replayed 12 matches; skipped {"lineup":0,"unsettled":0,"not-regular":1}/);
    assert.match(report, /Starters ranging over 1%: \d+\.\d%/);
    assert.ok(report.includes(JSON.stringify(REFERENCE_CONFIG, null, 2)));

    const main = readTable(report, "Judged");
    const early = readTable(report, "Early season");
    const neutral = readTable(report, "Neutral rates");
    for (const id of CHECK_IDS) {
      assert.equal(main.get(id)?.verdict, "INCONCLUSIVE", id);
      assert.equal(early.get(id)?.verdict, "-", id);
      assert.equal(neutral.get(id)?.verdict, "-", id);
    }
    assert.equal(main.get("hold-ST")?.samples, "4");
    assert.equal(early.get("hold-ST")?.samples, "20");
    assert.equal(neutral.get("hold-ST")?.samples, "24");
  });

  it("holds no player, team, or match names or ids", async () => {
    await judge(matches(12));
    assert.doesNotMatch(await readReport(), /secret|7700|af-/i);
  });

  it("refuses to run again and reads no match", async () => {
    await judge(matches(12));
    const first = await readReport();
    loads = 0;
    const { exitCode, output } = await judge(matches(20));
    assert.equal(exitCode, 3);
    assert.match(output, /already/);
    assert.doesNotMatch(output, /hold-ST/);
    assert.equal(loads, 0);
    assert.equal(await readReport(), first);
  });

  it("stops without a result or a report when over 2% are skipped", async () => {
    const broken = [...matches(50).map((item, i) => (i < 2 ? withoutLineups(item) : item))];
    const { exitCode, output } = await judge(broken);
    assert.equal(exitCode, 3);
    assert.match(output, /"lineup":2/);
    assert.doesNotMatch(output, /hold-ST|Verdict|%\. /);
    await assert.rejects(readReport(), { code: "ENOENT" });
  });

  it("goes on with exactly 2% skipped and does not count play-offs", async () => {
    const playOffs = Array.from({ length: 10 }, (_, i) => rawMatch(60 + i, "Promotion Play-offs"));
    const fixtures = matches(50).map((item, i) => (i === 0 ? withoutLineups(item) : item));
    assert.notEqual((await judge([...fixtures, ...playOffs])).exitCode, 3);
    await readReport();
  });

  it("stops without any match to judge", async () => {
    assert.equal((await judge([])).exitCode, 3);
    await assert.rejects(readReport(), { code: "ENOENT" });
  });
});
