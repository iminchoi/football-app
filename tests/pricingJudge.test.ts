import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { CheckResult, Verdict } from "../scripts/pricing/gate.ts";
import {
  getOverallVerdict,
  JUDGE_EXIT_CODES,
  judgeOnce,
  JUDGEMENTS,
  type Judgement,
} from "../scripts/pricing/judge.ts";
import { CHECK_IDS, CHECK_LIMITS } from "../scripts/pricing/replay.ts";
import { selectCollectSeasons } from "../scripts/pricing/seasonStore.ts";
import { MATCH_PRICING_CONFIG } from "../src/lib/matchPricingConfig.ts";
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
    players: [1, 2].map((teamId) => ({
      team: { id: teamId },
      players: GRIDS.map((_, index) => ({
        player: { id: teamId * 100 + index },
        statistics: [{ games: { minutes: 90 } }],
      })),
    })),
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
  const judge = (
    fixtures: ApiFootballRawFixtureItem[],
    judgement: Judgement = JUDGEMENTS.judge
  ) =>
    judgeOnce({
      ...judgement,
      reportFile,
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
    return new Map(
      rows.map((cells) => [cells[1], { limit: cells[2], samples: cells[3], verdict: cells[8] }])
    );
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

  describe("with one deciding check", () => {
    const extra = JUDGEMENTS["judge-extra"];
    /** Every match: a home player scores at minute 10, so holding the home team pays off. */
    const homeWins = (count: number) =>
      matches(count).map((item) => ({
        ...item,
        goals: { home: 1, away: 0 },
        score: { fulltime: { home: 1, away: 0 } },
        events: [
          { time: { elapsed: 10 }, team: { id: 1 }, player: { id: 110 }, type: "Goal", detail: "Normal Goal" },
        ],
      }));

    it("gives only that check a limit and a verdict", async () => {
      const { exitCode } = await judge(matches(12), extra);
      assert.equal(exitCode, 2);
      const main = readTable(await readReport(), "Judged");
      for (const id of CHECK_IDS) {
        const isDeciding = id === "buy-below-minus-10";
        assert.equal(main.get(id)?.verdict, isDeciding ? "INCONCLUSIVE" : "-", id);
        assert.equal(main.get(id)?.limit === "-", !isDeciding, id);
        assert.notEqual(main.get(id)?.samples, undefined, id);
      }
    });

    it("is not changed by another check far outside its limit", async () => {
      const fixtures = homeWins(60);
      assert.equal((await judge(fixtures)).exitCode, 1);
      const all = readTable(await readReport(), "Judged");
      const failed = CHECK_IDS.filter((id) => all.get(id)?.verdict === "FAIL");
      const passed = CHECK_IDS.filter((id) => all.get(id)?.verdict === "PASS");
      assert.ok(failed.length > 0 && passed.length > 0);

      for (const [id, expected] of [[passed[0], 0], [failed[0], 1]] as const) {
        await fs.rm(reportFile);
        const { exitCode } = await judge(fixtures, { ...extra, decidingChecks: [id] });
        assert.equal(exitCode, expected, id);
      }
    });

    it("names its command, all seven seasons, and its rules", async () => {
      await judge(matches(12), extra);
      const report = await readReport();
      assert.match(report, /`scripts\/backtestPricing\.ts judge-extra`/);
      assert.match(report, /seasons 2016, 2017, 2018, 2019, 2020, 2021 and 2022 /);
      assert.match(report, /Only `buy-below-minus-10` decides/);
      assert.match(report, /not judged again on more seasons or other leagues/);
    });

    it("shows only the counts when over 2% are skipped", async () => {
      const broken = matches(50).map((item, i) => (i < 2 ? withoutLineups(item) : item));
      const { exitCode, output } = await judge(broken, extra);
      assert.equal(exitCode, 3);
      assert.equal(
        output,
        'Not judged: too few usable matches. Replayed 48 matches; skipped {"lineup":2,"unsettled":0,"not-regular":0}.\n'
      );
      await assert.rejects(readReport(), { code: "ENOENT" });
    });
  });
});

describe("fixed judgements", () => {
  it("use separate seasons and reports", () => {
    const { judge, "judge-extra": extra } = JUDGEMENTS;
    assert.deepEqual(judge.seasons, [2024, 2025]);
    assert.deepEqual(judge.decidingChecks, CHECK_IDS);
    assert.equal(judge.reportFile, path.join("docs", "PRICING_BACKTEST.md"));
    assert.deepEqual(extra.seasons, [2016, 2017, 2018, 2019, 2020, 2021, 2022]);
    assert.deepEqual(extra.decidingChecks, ["buy-below-minus-10"]);
    assert.equal(extra.reportFile, path.join("docs", "PRICING_BACKTEST_EXTRA.md"));
    assert.equal(CHECK_LIMITS["buy-below-minus-10"], 0.01);
  });

  it("price with the config printed in docs/PRICING_BACKTEST.md", async () => {
    const report = await fs.readFile(
      new URL("../docs/PRICING_BACKTEST.md", import.meta.url),
      "utf8"
    );
    const block = report.match(/```json\n([\s\S]*?)\n```/)?.[1] ?? "";
    assert.deepEqual(MATCH_PRICING_CONFIG, JSON.parse(block));
  });
});

describe("selectCollectSeasons", () => {
  it("selects no extra season unless one is requested", () => {
    assert.deepEqual(selectCollectSeasons(undefined), [2023, 2024, 2025]);
    assert.deepEqual(selectCollectSeasons("2016"), [2016]);
    assert.deepEqual(selectCollectSeasons("2022"), [2022]);
    assert.deepEqual(selectCollectSeasons("2024"), [2024]);
    assert.equal(selectCollectSeasons("2015"), null);
    assert.equal(selectCollectSeasons("extra"), null);
  });
});

describe("backtestPricing.ts judge-extra", () => {
  const script = path.resolve("scripts/backtestPricing.ts");
  let directory = "";
  /** Runs in an empty directory, so no season file is found and no real report is touched. */
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script, ...args], {
      cwd: directory,
      env: { ...process.env, API_FOOTBALL_KEY: "" },
      encoding: "utf8",
    });

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "pricing-cli-"));
    await fs.mkdir(path.join(directory, "docs"));
  });
  afterEach(() => fs.rm(directory, { recursive: true, force: true }));

  it("stops at its own existing report before loading a season", async () => {
    await fs.writeFile(path.join(directory, "docs", "PRICING_BACKTEST_EXTRA.md"), "kept");
    const { status, stdout, stderr } = run("judge-extra");
    assert.equal(status, 3);
    assert.match(stdout, /PRICING_BACKTEST_EXTRA\.md already holds the judgement/);
    assert.equal(stderr, "");
  });

  it("is not stopped by the first report and needs the extra seasons", async () => {
    await fs.writeFile(path.join(directory, "docs", "PRICING_BACKTEST.md"), "kept");
    const { status, stderr } = run("judge-extra");
    assert.equal(status, 3);
    assert.match(stderr, /Not judged: Season \d+-2016 is incomplete/);
    assert.deepEqual(await fs.readdir(path.join(directory, "docs")), ["PRICING_BACKTEST.md"]);
  });

  it("takes no option that would narrow the seasons or leagues", () => {
    for (const option of ["--season=2016", "--league=39"]) {
      const { status, stderr } = run("judge-extra", option);
      assert.equal(status, 1);
      assert.match(stderr, /^Usage/);
    }
  });
});
