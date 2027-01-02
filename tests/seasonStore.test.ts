import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { collectSeason, loadSeason, type SeasonStoreDeps } from "../scripts/pricing/seasonStore.ts";
import { clearApiFootballQuotaStateForTesting } from "../src/lib/providers/ApiFootballProvider.ts";

const API_KEY = "test-key-0123456789";
const LEAGUE = 39;
const SEASON = 2023;

let rootDir: string;
let urls: URL[];

beforeEach(async () => {
  clearApiFootballQuotaStateForTesting();
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "season-store-"));
  urls = [];
});
afterEach(() => fs.rm(rootDir, { recursive: true, force: true }));

function rawFixture(id: number) {
  return {
    fixture: { id, date: "2023-08-11T19:00:00+00:00", status: { short: "FT", elapsed: 90 } },
    league: { id: LEAGUE, season: SEASON, round: "Regular Season - 1" },
    teams: { home: { id: 1, name: "Home" }, away: { id: 2, name: "Away" } },
    goals: { home: 1, away: 0 },
    score: { fulltime: { home: 1, away: 0 } },
    events: [{ time: { elapsed: 45, extra: 2 }, type: "Goal", detail: "Normal Goal" }],
    lineups: [{ team: { id: 1 }, startXI: [] }],
    statistics: [{ team: { id: 1 }, statistics: [{ type: "Fouls", value: 9 }] }],
    players: [
      {
        team: { id: 1, name: "Home" },
        players: [
          {
            player: { id: 9, name: "Name", photo: "https://example.test/9.png" },
            statistics: [
              {
                games: { minutes: 90, position: "F", rating: "7.1", substitute: false },
                goals: { total: 1, assists: null, conceded: 0 },
                shots: { total: 3 },
              },
            ],
          },
        ],
      },
    ],
  };
}

interface FakeApi {
  fixtures?: number;
  remaining?: number;
  /** Overrides the answer to the n-th call, counted from 1. */
  answer?: (call: number, url: URL) => Response | undefined;
}

function deps({ fixtures = 45, remaining = 7000, answer }: FakeApi = {}): SeasonStoreDeps {
  const ids = Array.from({ length: fixtures }, (_, index) => 1000 + index);
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    urls.push(url);
    assert.equal(new Headers(init?.headers).get("x-apisports-key"), API_KEY);
    assert.ok(init?.signal, "every call has a timeout");
    const custom = answer?.(urls.length, url);
    if (custom) return custom;
    const requested = url.searchParams.get("ids")?.split("-").map(Number) ?? ids;
    return Response.json(
      { errors: [], response: requested.map(rawFixture) },
      { headers: { "x-ratelimit-requests-remaining": String(remaining) } }
    );
  };
  return { fetchImpl, rootDir, apiKey: API_KEY, sleep: async () => {} };
}

const seasonFiles = async () =>
  (await fs.readdir(path.join(rootDir, `${LEAGUE}-${SEASON}`)).catch(() => [])).sort();

describe("collectSeason", () => {
  it("downloads the list once and the details in batches of 20", async () => {
    assert.deepEqual(await collectSeason(LEAGUE, SEASON, deps()), { fixtures: 45, calls: 4 });
    assert.equal(urls[0].host, "v3.football.api-sports.io");
    assert.equal(urls[0].pathname, "/fixtures");
    assert.equal(urls[0].searchParams.get("status"), "FT");
    assert.equal(urls[0].searchParams.get("league"), "39");
    assert.equal(urls[0].searchParams.get("season"), "2023");
    assert.deepEqual(
      urls.slice(1).map((url) => url.searchParams.get("ids")?.split("-").length),
      [20, 20, 5]
    );
    assert.deepEqual(await seasonFiles(), [
      "batch-1.json",
      "batch-2.json",
      "batch-3.json",
      "list.json",
    ]);
  });

  it("makes no call for a complete season", async () => {
    await collectSeason(LEAGUE, SEASON, deps());
    urls = [];
    assert.deepEqual(await collectSeason(LEAGUE, SEASON, deps()), { fixtures: 45, calls: 0 });
    assert.equal(urls.length, 0);
  });

  it("resumes with the batch that failed", async () => {
    const failing = deps({
      answer: (call) => (call === 3 ? new Response("no", { status: 403 }) : undefined),
    });
    await assert.rejects(collectSeason(LEAGUE, SEASON, failing), /HTTP_403/);
    assert.deepEqual(await seasonFiles(), ["batch-1.json", "list.json"]);
    urls = [];
    assert.deepEqual(await collectSeason(LEAGUE, SEASON, deps()), { fixtures: 45, calls: 2 });
    assert.match(urls[0].searchParams.get("ids") ?? "", /^1020-/);
  });

  it("throws on API errors and stores nothing", async () => {
    const plan = deps({
      answer: () => Response.json({ errors: { plan: "season not available" }, response: [] }),
    });
    await assert.rejects(collectSeason(LEAGUE, SEASON, plan), /season not available/);
    assert.deepEqual(await seasonFiles(), []);
  });

  it("throws on errors in a batch and stores no batch", async () => {
    const limited = deps({
      answer: (call) =>
        call === 2 ? Response.json({ errors: ["limit reached"], response: [] }) : undefined,
    });
    await assert.rejects(collectSeason(LEAGUE, SEASON, limited), /limit reached/);
    assert.deepEqual(await seasonFiles(), ["list.json"]);
  });

  it("downloads a stored batch again when its fixtures do not match the list", async () => {
    await collectSeason(LEAGUE, SEASON, deps());
    const directory = path.join(rootDir, "39-2023");
    // Batch 2 gets the right number of fixtures with the wrong ids.
    await fs.copyFile(path.join(directory, "batch-1.json"), path.join(directory, "batch-2.json"));
    await fs.writeFile(path.join(directory, "batch-1.json"), "[]");
    assert.deepEqual(await collectSeason(LEAGUE, SEASON, deps()), { fixtures: 45, calls: 2 });
    assert.equal((await loadSeason(LEAGUE, SEASON, rootDir)).length, 45);
  });

  it("throws on a season without finished fixtures", async () => {
    await assert.rejects(collectSeason(LEAGUE, SEASON, deps({ fixtures: 0 })), /39-2023/);
    assert.deepEqual(await seasonFiles(), []);
  });

  it("stops before the next call below 2,000 remaining calls", async () => {
    await assert.rejects(collectSeason(LEAGUE, SEASON, deps({ remaining: 1999 })), /1999/);
    assert.equal(urls.length, 1);
    assert.deepEqual(await seasonFiles(), ["list.json"]);
  });

  it("makes no call for the next season or a retry once the quota is low", async () => {
    await assert.rejects(collectSeason(LEAGUE, SEASON, deps({ remaining: 0 })), /with 0 daily/);
    urls = [];
    await assert.rejects(collectSeason(LEAGUE, 2024, deps()), /with 0 daily/);
    assert.equal(urls.length, 0);

    clearApiFootballQuotaStateForTesting();
    const failing = deps({
      answer: () =>
        new Response("", { status: 502, headers: { "x-ratelimit-requests-remaining": "1999" } }),
    });
    await assert.rejects(collectSeason(LEAGUE, 2024, failing), /1999/);
    assert.equal(urls.length, 1);
  });

  it("continues at exactly 2,000 remaining calls", async () => {
    assert.equal((await collectSeason(LEAGUE, SEASON, deps({ remaining: 2000 }))).calls, 4);
  });

  it("names a fixture missing from its batch", async () => {
    const missing = deps({
      answer: (call) =>
        call === 2
          ? Response.json({ errors: [], response: [rawFixture(1000)] })
          : undefined,
    });
    await assert.rejects(collectSeason(LEAGUE, SEASON, missing), /1001/);
    assert.deepEqual(await seasonFiles(), ["list.json"]);
  });

  it("retries server errors twice", async () => {
    const twice = deps({
      answer: (call) => (call <= 2 ? new Response("", { status: 502 }) : undefined),
    });
    assert.deepEqual(await collectSeason(LEAGUE, SEASON, twice), { fixtures: 45, calls: 6 });

    const other = deps({ answer: () => new Response("", { status: 502 }) });
    urls = [];
    await assert.rejects(collectSeason(LEAGUE, 2024, other), /HTTP_502/);
    assert.equal(urls.length, 3);
  });

  it("retries a timeout twice, also while the body is read", async () => {
    const timeoutError = () => new DOMException("timed out", "TimeoutError");
    const beforeHeaders = () => {
      throw timeoutError();
    };
    const duringBody = () =>
      new Response(new ReadableStream({ start: (stream) => stream.error(timeoutError()) }));
    for (const [season, answer] of [
      [2023, beforeHeaders],
      [2024, duringBody],
    ] as const) {
      const twice = deps({ answer: (call) => (call <= 2 ? answer() : undefined) });
      urls = [];
      assert.equal((await collectSeason(LEAGUE, season, twice)).calls, 6);
      urls = [];
      await assert.rejects(collectSeason(40, season, deps({ answer })), { name: "TimeoutError" });
      assert.equal(urls.length, 3);
    }
  });

  it("does not retry other failures", async () => {
    const network = () => {
      throw new TypeError("fetch failed");
    };
    for (const answer of [network, () => new Response("", { status: 429 })]) {
      urls = [];
      await assert.rejects(collectSeason(LEAGUE, SEASON, deps({ answer })));
      assert.equal(urls.length, 1);
    }
  });

  it("waits before every call to stay within four per second", async () => {
    const log: string[] = [];
    const api = deps({
      answer: (call) => {
        log.push("call");
        return call === 1 ? new Response("", { status: 502 }) : undefined;
      },
    });
    await collectSeason(LEAGUE, SEASON, {
      ...api,
      sleep: async (ms) => void log.push(ms >= 250 ? "wait" : "short wait"),
    });
    assert.deepEqual(log, Array.from({ length: 5 }, () => ["wait", "call"]).flat());
  });
});

describe("loadSeason", () => {
  it("returns every fixture with only the fields the backtest needs", async () => {
    await collectSeason(LEAGUE, SEASON, deps());
    const fixtures = await loadSeason(LEAGUE, SEASON, rootDir);
    assert.deepEqual(
      fixtures.map((item) => item.fixture?.id),
      Array.from({ length: 45 }, (_, index) => 1000 + index)
    );
    const { fixture, league, teams, goals, score, events, lineups } = rawFixture(1000);
    assert.deepEqual(fixtures[0], {
      fixture,
      league,
      teams,
      goals,
      score,
      events,
      lineups,
      players: [
        {
          team: { id: 1 },
          players: [
            {
              player: { id: 9 },
              statistics: [
                { games: { minutes: 90, position: "F" }, goals: { total: 1, assists: null } },
              ],
            },
          ],
        },
      ],
    });
  });

  it("throws for a missing or incomplete season", async () => {
    await assert.rejects(loadSeason(LEAGUE, SEASON, rootDir), /39-2023/);
    await collectSeason(LEAGUE, SEASON, deps());
    await fs.rm(path.join(rootDir, "39-2023", "batch-2.json"));
    await assert.rejects(loadSeason(LEAGUE, SEASON, rootDir), /batch-2/);
  });

  it("throws when stored fixtures do not match the list", async () => {
    await collectSeason(LEAGUE, SEASON, deps());
    const directory = path.join(rootDir, "39-2023");
    await fs.writeFile(path.join(directory, "batch-1.json"), "[]");
    await assert.rejects(loadSeason(LEAGUE, SEASON, rootDir), /batch-1/);
    await fs.copyFile(path.join(directory, "batch-2.json"), path.join(directory, "batch-1.json"));
    await assert.rejects(loadSeason(LEAGUE, SEASON, rootDir), /batch-1/);
    await fs.writeFile(path.join(directory, "list.json"), JSON.stringify({ fixtureIds: [] }));
    await assert.rejects(loadSeason(LEAGUE, SEASON, rootDir), /list\.json/);
  });
});
