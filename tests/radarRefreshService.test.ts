import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { NextRequest } from "next/server.js";
import {
  leagueRadarRuns,
  playerSeasonStats,
  seasonFixtureLineups,
} from "../src/db/schema.ts";
import {
  ApiFootballProvider,
  getApiFootballRemainingQuota,
  recordApiFootballRemainingQuota,
} from "../src/lib/providers/ApiFootballProvider.ts";
import {
  RADAR_SUPPORTED_LEAGUES,
  computeLeagueRadarSnapshots,
  type LeagueSeasonPlayer,
  type PlayerRadarSnapshot,
  type SeasonFixtureRecord,
} from "../src/lib/radarPercentile.ts";
import {
  refreshLeagueRadarStats,
  type RadarRefreshResult,
} from "../src/lib/radarRefreshService.ts";
import { MemoryFixtureCacheRepository } from "../src/lib/repositories/fixtureCacheRepository.ts";
import {
  MemoryPlayerSeasonStatsRepository,
  PostgresPlayerSeasonStatsRepository,
  clearDefaultPlayerSeasonStatsRepositoryForTesting,
  getDefaultPlayerSeasonStatsRepository,
  type LeagueSeasonSnapshotInput,
} from "../src/lib/repositories/playerSeasonStatsRepository.ts";
import { MemoryDrizzleDb } from "./support/memoryDrizzleDb.ts";

// `next` has no `exports` map, so Node needs the file extension that Next's bundler adds.
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    nextResolve(
      /^next\/(server|headers)$/.test(specifier) ? `${specifier}.js` : specifier,
      context
    ),
});

const TEST_KEY = "testkey_0123456789abcdef";
const NOW_MS = Date.UTC(2026, 11, 22, 3, 0, 0);
const HOUR_MS = 3_600_000;
const EPL = 39;

interface RawPlayerOptions {
  minutes?: number;
  position?: string;
  teamId?: number;
  teamName?: string;
  leagueId?: number;
}

/** One `/players?league=&season=` response item in the provider's shape. */
function rawPlayer(id: number, options: RawPlayerOptions = {}) {
  return {
    player: { id, name: `Player ${id}` },
    statistics: [
      {
        team: { id: options.teamId ?? 42, name: options.teamName ?? "Arsenal" },
        league: { id: options.leagueId ?? EPL, name: "Premier League", season: 2026 },
        games: {
          appearences: 10,
          lineups: 10,
          minutes: options.minutes ?? 900,
          position: options.position ?? "Defender",
          rating: "7.123456",
        },
        shots: { total: 10, on: 4 },
        goals: { total: 2, conceded: 0, assists: 1, saves: null },
        passes: { total: 400, key: 5, accuracy: 85 },
        tackles: { total: 20, blocks: 5, interceptions: 10 },
        duels: { total: 60, won: 33 },
        dribbles: { attempts: 9, success: 6, past: null },
        fouls: { drawn: 7, committed: 8 },
        penalty: { won: null, commited: null, scored: 0, missed: 0, saved: null },
      },
    ],
  };
}

const KICKOFF = "2026-09-12T14:00:00+00:00";

/** One team of a fixture's `players`: 90 minutes for each of `count` players. */
function rawPlayerStats(teamId: number, firstPlayerId: number, count = 11) {
  return {
    team: { id: teamId },
    players: Array.from({ length: count }, (_, i) => ({
      player: { id: firstPlayerId + i, name: `Player ${firstPlayerId + i}` },
      statistics: [{ games: { minutes: 90 }, goals: { total: null, assists: null } }],
    })),
  };
}

/** One `/fixtures?ids=` item whose first team lines up 4-3-3 with players `firstPlayerId`..`+10`. */
function rawFixture(id: number, firstPlayerId = 1, withGrid = true) {
  const grid = ["1:1", "2:4", "2:3", "2:2", "2:1", "3:3", "3:2", "3:1", "4:3", "4:2", "4:1"];
  const pos = ["G", "D", "D", "D", "D", "M", "M", "M", "F", "F", "F"];
  return {
    fixture: { id, date: KICKOFF, status: { short: "FT" } },
    league: { id: EPL, season: 2026, round: "Regular Season - 5" },
    teams: { home: { id: 42 }, away: { id: 43 } },
    goals: { home: 2, away: 1 },
    score: { fulltime: { home: 2, away: 1 } },
    players: [rawPlayerStats(42, firstPlayerId), rawPlayerStats(43, 700)],
    lineups: [
      {
        team: { id: 42, name: "Arsenal" },
        startXI: grid.map((cell, i) => ({
          player: {
            id: firstPlayerId + i,
            name: `Player ${firstPlayerId + i}`,
            pos: pos[i],
            grid: withGrid ? cell : null,
          },
        })),
        substitutes: [{ player: { id: 900, name: "Sub", pos: "M", grid: null } }],
      },
    ],
  };
}

interface UpstreamConfig {
  pages: unknown[][];
  fixtureIds: number[];
  /** Overrides the default response item of a fixture. */
  fixtures?: Record<number, unknown>;
  seasons?: unknown[];
  /** Overrides `seasons` for one requested league. */
  seasonsFor?: (apiLeagueId: number) => unknown[] | undefined;
  remaining?: (callIndex: number) => number;
  /** Request path fragment answered with HTTP 500. */
  failOn?: string;
  omitPaging?: boolean;
  /** Overrides the page count reported with a player page. */
  totalPagesAt?: (page: number) => number;
}

interface Upstream {
  calls: string[];
  fetchImpl: typeof fetch;
}

function createUpstream(config: UpstreamConfig): Upstream {
  const calls: string[] = [];
  const respond = (body: unknown, status: number, callIndex: number) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "x-ratelimit-requests-remaining": String(config.remaining?.(callIndex) ?? 7000),
      },
    });
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const path = `${url.pathname}${url.search}`;
    calls.push(path);
    const index = calls.length - 1;
    if (config.failOn && path.includes(config.failOn)) {
      return respond({ message: "secret upstream detail" }, 500, index);
    }
    const query = url.searchParams;
    if (url.pathname === "/leagues") {
      const seasons = config.seasonsFor?.(Number(query.get("id"))) ?? config.seasons ?? [
        { year: 2025, start: "2025-08-15", end: "2026-05-24", current: false },
        { year: 2026, start: "2026-08-21", end: "2027-05-30", current: true },
      ];
      return respond({ errors: [], response: [{ league: { id: EPL }, seasons }] }, 200, index);
    }
    if (url.pathname === "/players") {
      const page = Number(query.get("page"));
      return respond(
        {
          errors: [],
          ...(config.omitPaging
            ? {}
            : { paging: {
                  current: page,
                  total: config.totalPagesAt?.(page) ?? config.pages.length,
                },
              }),
          response: config.pages[page - 1] ?? [],
        },
        200,
        index
      );
    }
    if (url.pathname === "/fixtures" && query.has("ids")) {
      const ids = String(query.get("ids")).split("-").map(Number);
      const items = ids.map((id) => config.fixtures?.[id] ?? rawFixture(id));
      return respond({ errors: [], response: items }, 200, index);
    }
    if (url.pathname === "/fixtures") {
      return respond(
        {
          errors: [],
          response: config.fixtureIds.map((id) => ({
            fixture: { id, status: { short: "FT" } },
          })),
        },
        200,
        index
      );
    }
    return respond({ errors: [], response: [] }, 200, index);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function makeFetcher(upstream: Upstream) {
  return new ApiFootballProvider({
    apiKey: TEST_KEY,
    fetchImpl: upstream.fetchImpl,
    nowFn: () => NOW_MS,
    cacheRepo: new MemoryFixtureCacheRepository(),
  });
}

function refresh(
  upstream: Upstream,
  repo: MemoryPlayerSeasonStatsRepository | PostgresPlayerSeasonStatsRepository,
  apiLeagueId?: number
): Promise<RadarRefreshResult> {
  return refreshLeagueRadarStats(
    { apiLeagueId },
    { repo, fetcher: makeFetcher(upstream), nowFn: () => NOW_MS }
  );
}

function run(
  overrides: Partial<LeagueSeasonSnapshotInput["run"]> = {}
): LeagueSeasonSnapshotInput["run"] {
  return {
    apiLeagueId: EPL,
    canonicalLeagueId: "pl-2021",
    leagueName: "프리미어리그",
    season: 2026,
    seasonLabel: "2026/27",
    playerCount: 0,
    qualifiedCount: 0,
    pagesFetched: 1,
    lineupFixturesCount: 0,
    lastRefreshedAt: NOW_MS,
    ...overrides,
  };
}

function snapshot(
  externalPlayerId: number,
  overrides: Partial<PlayerRadarSnapshot> = {},
  minutes = 900
): PlayerRadarSnapshot {
  const player: LeagueSeasonPlayer = {
    externalPlayerId,
    playerName: `Player ${externalPlayerId}`,
    entries: [
      {
        teamId: 1,
        teamName: "Team",
        apiPosition: "Defender",
        appearances: 10,
        minutes,
        goals: 1,
        assists: 1,
        saves: null,
        conceded: null,
        shotsTotal: 5,
        shotsOn: 2,
        passesTotal: 300,
        passesKey: 3,
        tacklesTotal: 9,
        tacklesBlocks: 3,
        tacklesInterceptions: 4,
        duelsTotal: 30,
        duelsWon: 16,
        dribblesSuccess: 2,
        foulsDrawn: 3,
        foulsCommitted: 4,
        penaltySaved: null,
        passAccuracyPct: 81,
        rating: 6.987654,
      },
    ],
  };
  const [base] = computeLeagueRadarSnapshots({
    league: RADAR_SUPPORTED_LEAGUES[0],
    season: 2026,
    seasonLabel: "2026/27",
    players: [player],
    startsByPlayer: new Map(),
  });
  return { ...base, ...overrides };
}

async function assertNothingStored(repo: MemoryPlayerSeasonStatsRepository) {
  assert.deepEqual(await repo.listLeagueRadarRuns(), []);
  assert.deepEqual(await repo.listSeasonFixtureLineupIds(EPL, 2026), []);
  assert.equal(await repo.findLatestForPlayer("af-p-1"), null);
}

beforeEach(() => ApiFootballProvider.clearCachesForTesting());

describe("refreshLeagueRadarStats", () => {
  it("collects season, lineups, and every player page, then stores one snapshot", async () => {
    const upstream = createUpstream({
      pages: [[rawPlayer(1, { position: "Goalkeeper" }), rawPlayer(2)], [rawPlayer(3, { minutes: 90 })]],
      fixtureIds: [501, 502, 503],
      remaining: (i) => 7000 - i,
    });
    const repo = new MemoryPlayerSeasonStatsRepository();
    const result = await refresh(upstream, repo, EPL);

    assert.deepEqual(upstream.calls, [
      "/leagues?id=39",
      "/fixtures?league=39&season=2026&status=FT",
      "/fixtures?ids=501-502-503",
      "/players?league=39&season=2026&page=1",
      "/players?league=39&season=2026&page=2",
    ]);
    const expectedRun = run({
      playerCount: 3,
      qualifiedCount: 2,
      pagesFetched: 2,
      lineupFixturesCount: 3,
    });
    assert.deepEqual(result, {
      status: "REFRESHED",
      run: expectedRun,
      newLineupFixtures: 3,
      apiCalls: 5,
      failedLeagueIds: [],
    });
    assert.deepEqual(await repo.listLeagueRadarRuns(), [expectedRun]);
    assert.equal(getApiFootballRemainingQuota(NOW_MS), 6996);

    const rightBack = await repo.findLatestForPlayer("af-p-2");
    assert.equal(rightBack?.detailedPosition, "RB");
    assert.equal(rightBack?.profileKey, "FB");
    assert.equal(rightBack?.teamName, "Arsenal");
    assert.deepEqual(rightBack?.stats, {
      appearances: 10,
      minutes: 900,
      goals: 2,
      assists: 1,
      saves: 0,
      conceded: 0,
      shotsTotal: 10,
      shotsOn: 4,
      passesTotal: 400,
      passesKey: 5,
      tacklesTotal: 20,
      tacklesBlocks: 5,
      tacklesInterceptions: 10,
      duelsTotal: 60,
      duelsWon: 33,
      dribblesSuccess: 6,
      foulsDrawn: 7,
      foulsCommitted: 8,
      penaltySaved: 0,
      passAccuracyPct: 85,
      rating: 7.123456,
    });
    assert.equal(
      (await repo.findLatestForPlayer("af-p-3"))?.radarStatus,
      "INSUFFICIENT_MINUTES"
    );
  });

  for (const [step, failOn] of [
    ["a middle player page", "page=2"],
    ["a lineup batch", "ids="],
    ["the finished fixture list", "status=FT"],
  ]) {
    it(`stores nothing when ${step} fails`, async () => {
      const upstream = createUpstream({
        pages: [[rawPlayer(1)], [rawPlayer(2)], [rawPlayer(3)]],
        fixtureIds: [501],
        failOn,
      });
      const repo = new MemoryPlayerSeasonStatsRepository();
      await assert.rejects(refresh(upstream, repo, EPL), { code: "UPSTREAM_ERROR" });
      await assertNothingStored(repo);
    });
  }

  it("keeps the previous snapshot when a later refresh fails", async () => {
    const repo = new MemoryPlayerSeasonStatsRepository();
    const first = createUpstream({ pages: [[rawPlayer(1)]], fixtureIds: [501] });
    await refresh(first, repo, EPL);
    const broken = createUpstream({
      pages: [[rawPlayer(1, { minutes: 990 })], [rawPlayer(2)]],
      fixtureIds: [501, 502],
      failOn: "page=2",
    });
    await assert.rejects(refresh(broken, repo, EPL));
    assert.equal((await repo.findLatestForPlayer("af-p-1"))?.stats.minutes, 900);
    assert.deepEqual(await repo.listSeasonFixtureLineupIds(EPL, 2026), [501]);
  });

  it("makes no call when fewer than 1000 daily calls remain", async () => {
    recordApiFootballRemainingQuota("999", NOW_MS);
    const upstream = createUpstream({ pages: [[rawPlayer(1)]], fixtureIds: [501] });
    const repo = new MemoryPlayerSeasonStatsRepository();
    const result = await refresh(upstream, repo, EPL);
    assert.deepEqual(result, {
      status: "SKIPPED",
      reason: "QUOTA_FLOOR_REACHED",
      apiCalls: 0,
      failedLeagueIds: [],
    });
    assert.deepEqual(upstream.calls, []);
    await assertNothingStored(repo);
  });

  it("stops midway without storing anything when the quota drops below 1000", async () => {
    const upstream = createUpstream({
      pages: [[rawPlayer(1)], [rawPlayer(2)], [rawPlayer(3)]],
      fixtureIds: [501],
      remaining: (i) => 1003 - i,
    });
    const repo = new MemoryPlayerSeasonStatsRepository();
    const result = await refresh(upstream, repo, EPL);
    // The fifth response reports 999 remaining, so page 3 is never requested.
    assert.deepEqual(result, {
      status: "SKIPPED",
      reason: "QUOTA_FLOOR_REACHED",
      apiCalls: 5,
      failedLeagueIds: [],
    });
    assert.equal(upstream.calls.length, 5);
    await assertNothingStored(repo);
  });

  it("requests lineups only for finished fixtures that are not stored, 20 per call", async () => {
    const repo = new MemoryPlayerSeasonStatsRepository();
    const firstIds = Array.from({ length: 25 }, (_, i) => 501 + i);
    const first = createUpstream({ pages: [[rawPlayer(1)]], fixtureIds: firstIds });
    await refresh(first, repo, EPL);
    const batches = first.calls.filter((c) => c.includes("ids="));
    assert.deepEqual(
      batches.map((c) => c.split("ids=")[1].split("-").length),
      [20, 5]
    );

    const second = createUpstream({ pages: [[rawPlayer(1)]], fixtureIds: [...firstIds, 600] });
    const result = await refresh(second, repo, EPL);
    assert.deepEqual(
      second.calls.filter((c) => c.includes("ids=")),
      ["/fixtures?ids=600"]
    );
    assert.equal(result.status === "REFRESHED" && result.newLineupFixtures, 1);
    assert.equal((await repo.listSeasonFixtureLineupIds(EPL, 2026)).length, 26);
  });

  it("retries a finished fixture whose lineup was not published yet", async () => {
    const repo = new MemoryPlayerSeasonStatsRepository();
    const upstream = createUpstream({
      pages: [[rawPlayer(1)]],
      fixtureIds: [501, 502],
      fixtures: { 502: { fixture: { id: 502 }, lineups: [] } },
    });
    await refresh(upstream, repo, EPL);
    assert.deepEqual(await repo.listSeasonFixtureLineupIds(EPL, 2026), [501]);
  });

  it("stores the record of every new fixture with its lineup", async () => {
    const upstream = createUpstream({ pages: [[rawPlayer(1)]], fixtureIds: [501, 502] });
    const repo = new MemoryPlayerSeasonStatsRepository();
    await refresh(upstream, repo, EPL);
    const records = await repo.listSeasonFixtureRecords(EPL, 2026);
    assert.deepEqual(records.map(({ fixtureId }) => fixtureId), [501, 502]);
    assert.equal(records[0].kickoffMs, Date.parse(KICKOFF));
    assert.deepEqual(records[0].home, { teamId: 42, goals: 2 });
    assert.equal(records[0].players.length, 22);
  });

  describe("a stored fixture that lacks its record or lineup", () => {
    const starts = [{ externalPlayerId: 1, position: "CB" as const }];
    const storeOld = async (lineup: { starts: typeof starts; record?: SeasonFixtureRecord }) => {
      const repo = new MemoryPlayerSeasonStatsRepository();
      await repo.replaceLeagueSeasonSnapshot({
        run: run(),
        snapshots: [],
        newLineups: [{ fixtureId: 501, ...lineup }],
      });
      return repo;
    };
    const record: SeasonFixtureRecord = {
      fixtureId: 501,
      kickoffMs: 1,
      round: "Regular Season - 1",
      home: { teamId: 42, goals: 3 },
      away: { teamId: 43, goals: 0 },
      players: [],
    };
    const upstreamWith = (fixture?: object, pages = [[rawPlayer(1)]]) =>
      createUpstream({
        pages,
        fixtureIds: [501],
        ...(fixture ? { fixtures: { 501: { ...rawFixture(501), ...fixture } } } : {}),
      });
    const requested = (upstream: Upstream) => upstream.calls.some((call) => call.includes("ids="));

    it("is requested again until the record is stored", async () => {
      const repo = await storeOld({ starts });
      const first = upstreamWith();
      await refresh(first, repo, EPL);
      assert.equal(requested(first), true);
      assert.equal((await repo.listSeasonFixtureRecords(EPL, 2026)).length, 1);
      const second = upstreamWith();
      await refresh(second, repo, EPL);
      assert.equal(requested(second), false);
      assert.equal((await repo.listSeasonFixtureRecords(EPL, 2026)).length, 1);
    });

    it("counts its starts once", async () => {
      const repo = new MemoryPlayerSeasonStatsRepository();
      // Two starts are below the three a detailed position needs; counted twice they are not.
      const old = [501, 502].map((fixtureId) => ({
        fixtureId,
        starts: [{ externalPlayerId: 2, position: "RB" as const }],
      }));
      await repo.replaceLeagueSeasonSnapshot({ run: run(), snapshots: [], newLineups: old });
      const result = await refresh(
        createUpstream({ pages: [[rawPlayer(2)]], fixtureIds: [501, 502] }),
        repo,
        EPL
      );
      assert.equal(result.status === "REFRESHED" && result.run.lineupFixturesCount, 2);
      assert.equal((await repo.findLatestForPlayer("af-p-2"))?.detailedPosition, null);
    });

    it("keeps its lineup when the new response has none", async () => {
      const repo = await storeOld({ starts });
      const result = await refresh(upstreamWith({ lineups: [] }), repo, EPL);
      assert.equal(result.status === "REFRESHED" && result.run.lineupFixturesCount, 1);
      const [stored] = await repo.listSeasonFixtureLineups(EPL, 2026);
      assert.deepEqual(stored.starts, starts);
      assert.equal(stored.record?.home.goals, 2);
    });

    it("keeps its record when the new response has none", async () => {
      const repo = await storeOld({ starts: [], record });
      const upstream = upstreamWith({ players: [] });
      const result = await refresh(upstream, repo, EPL);
      assert.equal(requested(upstream), true);
      assert.equal(result.status === "REFRESHED" && result.run.lineupFixturesCount, 1);
      assert.deepEqual(await repo.listSeasonFixtureRecords(EPL, 2026), [record]);
    });

    it("stores a record without a lineup and does not count it as a lineup", async () => {
      const repo = new MemoryPlayerSeasonStatsRepository();
      const result = await refresh(upstreamWith({ lineups: [] }), repo, EPL);
      assert.equal(result.status === "REFRESHED" && result.run.lineupFixturesCount, 0);
      assert.equal((await repo.listSeasonFixtureRecords(EPL, 2026)).length, 1);
    });

    it("gets no record from a refresh that fails", async () => {
      const repo = await storeOld({ starts });
      const upstream = createUpstream({
        pages: [[rawPlayer(1)], [rawPlayer(2)]],
        fixtureIds: [501],
        failOn: "page=2",
      });
      await assert.rejects(refresh(upstream, repo, EPL));
      assert.deepEqual(await repo.listSeasonFixtureRecords(EPL, 2026), []);
    });
  });

  it("does not trust outfield positions of a lineup without a formation grid", async () => {
    const repo = new MemoryPlayerSeasonStatsRepository();
    const upstream = createUpstream({
      pages: [[rawPlayer(1, { position: "Goalkeeper" }), rawPlayer(2)]],
      fixtureIds: [501, 502, 503],
      fixtures: {
        501: rawFixture(501, 1, false),
        502: rawFixture(502, 1, false),
        503: rawFixture(503, 1, false),
      },
    });
    await refresh(upstream, repo, EPL);
    assert.equal((await repo.findLatestForPlayer("af-p-1"))?.detailedPosition, "GK");
    assert.equal((await repo.findLatestForPlayer("af-p-2"))?.detailedPosition, null);
  });

  it("counts a player repeated on two pages once and keeps entries of the league only", async () => {
    const repo = new MemoryPlayerSeasonStatsRepository();
    const moved = rawPlayer(1, { minutes: 500 });
    moved.statistics.push(
      ...rawPlayer(1, { minutes: 300, teamId: 50, teamName: "Leeds" }).statistics,
      ...rawPlayer(1, { minutes: 700, teamId: 42, leagueId: 48 }).statistics
    );
    const upstream = createUpstream({ pages: [[moved], [moved]], fixtureIds: [] });
    const result = await refresh(upstream, repo, EPL);
    assert.equal(result.status === "REFRESHED" && result.run.playerCount, 1);
    assert.equal((await repo.findLatestForPlayer("af-p-1"))?.stats.minutes, 800);
  });

  it("stores the apostrophe the provider sends as an HTML entity", async () => {
    const repo = new MemoryPlayerSeasonStatsRepository();
    const item = { ...rawPlayer(1), player: { id: 1, name: "D. O&apos;Shea" } };
    await refresh(createUpstream({ pages: [[item]], fixtureIds: [] }), repo, EPL);
    assert.equal((await repo.findLatestForPlayer("af-p-1"))?.playerName, "D. O'Shea");
  });

  it("rejects responses that would silently store an incomplete league", async () => {
    const cases: UpstreamConfig[] = [
      { pages: [[rawPlayer(1)]], fixtureIds: [501], omitPaging: true },
      { pages: [[]], fixtureIds: [501] },
      { pages: [[rawPlayer(1)]], fixtureIds: [501], seasons: [] },
    ];
    for (const config of cases) {
      const repo = new MemoryPlayerSeasonStatsRepository();
      await assert.rejects(refresh(createUpstream(config), repo, EPL), {
        code: "UPSTREAM_ERROR",
      });
      await assertNothingStored(repo);
    }
  });

  const threePages = () => [[rawPlayer(1)], [rawPlayer(2)], [rawPlayer(3)]];
  const brokenPaging: Array<[string, Partial<UpstreamConfig>, RegExp]> = [
    [
      "an empty middle page",
      { pages: [[rawPlayer(1)], [], [rawPlayer(3)]] },
      /EMPTY_PLAYERS_PAGE/,
    ],
    [
      "a page count that falls to 0",
      { totalPagesAt: (page) => (page === 2 ? 0 : 3) },
      /PLAYERS_PAGE_COUNT_SHRANK/,
    ],
    [
      "a shrinking page count",
      { totalPagesAt: (page) => (page === 2 ? 2 : 3) },
      /PLAYERS_PAGE_COUNT_SHRANK/,
    ],
  ];
  for (const [name, overrides, message] of brokenPaging) {
    it(`stores nothing after ${name}`, async () => {
      const upstream = createUpstream({ pages: threePages(), fixtureIds: [501], ...overrides });
      const repo = new MemoryPlayerSeasonStatsRepository();
      await assert.rejects(refresh(upstream, repo, EPL), {
        code: "UPSTREAM_ERROR",
        message,
      });
      await assertNothingStored(repo);
    });
  }

  const brokenFirstPage: Array<[string, Partial<UpstreamConfig>, RegExp]> = [
    [
      "a first page with items and a page count of 0",
      { totalPagesAt: () => 0 },
      /PLAYERS_PAGE_COUNT_BELOW_ITEMS/,
    ],
    [
      "an empty first page of several",
      { pages: [[], [rawPlayer(2)], [rawPlayer(3)]] },
      /EMPTY_PLAYERS_PAGE_1_/,
    ],
  ];
  for (const [name, overrides, message] of brokenFirstPage) {
    it(`stores nothing after ${name}`, async () => {
      const upstream = createUpstream({ pages: threePages(), fixtureIds: [501], ...overrides });
      const repo = new MemoryPlayerSeasonStatsRepository();
      await assert.rejects(refresh(upstream, repo, EPL), {
        code: "UPSTREAM_ERROR",
        message,
      });
      await assertNothingStored(repo);
    });
  }

  for (const totalPages of [0, 1]) {
    it(`stores an empty league for an empty first page of ${totalPages} before any fixture`, async () => {
      const upstream = createUpstream({
        pages: [[]],
        fixtureIds: [],
        totalPagesAt: () => totalPages,
      });
      const repo = new MemoryPlayerSeasonStatsRepository();
      const result = await refresh(upstream, repo, EPL);
      assert.equal(result.status === "REFRESHED" && result.run.playerCount, 0);
      assert.equal((await repo.listLeagueRadarRuns()).length, 1);
    });
  }

  const invalidPageCounts: Array<[number, unknown[][]]> = [
    [1.5, threePages()],
    [-1, [[]]],
  ];
  for (const [total, pages] of invalidPageCounts) {
    it(`stores nothing for a page count of ${total}`, async () => {
      const upstream = createUpstream({
        pages,
        fixtureIds: [],
        totalPagesAt: () => total,
      });
      const repo = new MemoryPlayerSeasonStatsRepository();
      await assert.rejects(refresh(upstream, repo, EPL), {
        code: "UPSTREAM_ERROR",
        message: /PLAYERS_PAGING_INVALID/,
      });
      await assertNothingStored(repo);
    });
  }

  it("reads the pages added by a growing page count", async () => {
    const upstream = createUpstream({
      pages: threePages(),
      fixtureIds: [],
      totalPagesAt: (page) => (page === 1 ? 2 : 3),
    });
    const repo = new MemoryPlayerSeasonStatsRepository();
    const result = await refresh(upstream, repo, EPL);
    assert.equal(result.status === "REFRESHED" && result.run.pagesFetched, 3);
    assert.equal(result.status === "REFRESHED" && result.run.playerCount, 3);
  });

  it("accepts a last page whose items all normalize to nothing", async () => {
    const upstream = createUpstream({
      pages: [[rawPlayer(1)], [rawPlayer(2, { leagueId: 48 })]],
      fixtureIds: [501],
    });
    const repo = new MemoryPlayerSeasonStatsRepository();
    const result = await refresh(upstream, repo, EPL);
    assert.equal(result.status === "REFRESHED" && result.run.pagesFetched, 2);
    assert.equal(result.status === "REFRESHED" && result.run.playerCount, 1);
  });
});

describe("league selection", () => {
  async function repoWithAges(agesInHours: ReadonlyArray<number | null>) {
    const repo = new MemoryPlayerSeasonStatsRepository();
    for (const [i, age] of agesInHours.entries()) {
      if (age === null) continue;
      const league = RADAR_SUPPORTED_LEAGUES[i];
      await repo.replaceLeagueSeasonSnapshot({
        run: run({ ...league, lastRefreshedAt: NOW_MS - age * HOUR_MS }),
        snapshots: [],
        newLineups: [],
      });
    }
    return repo;
  }

  async function firstLeagueRequested(repo: MemoryPlayerSeasonStatsRepository) {
    const upstream = createUpstream({ pages: [[]], fixtureIds: [] });
    const result = await refresh(upstream, repo);
    assert.equal(upstream.calls.filter((c) => c.startsWith("/leagues")).length <= 1, true);
    return { result, call: upstream.calls[0] };
  }

  it("starts with a league that was never refreshed", async () => {
    const repo = await repoWithAges([90, 80, null, 70, null, 60, 50, 40]);
    assert.equal((await firstLeagueRequested(repo)).call, "/leagues?id=78");
  });

  it("otherwise picks only the oldest league that is at least 24 hours old", async () => {
    const repo = await repoWithAges([24, 30, 23, 26, 1, 2, 3, 4]);
    assert.equal((await firstLeagueRequested(repo)).call, "/leagues?id=140");
  });

  it("starts with a league whose stored run has no refresh time", async () => {
    const db = new MemoryDrizzleDb([playerSeasonStats, leagueRadarRuns, seasonFixtureLineups]);
    const attemptedAt = new Date(NOW_MS - HOUR_MS);
    for (const [index, league] of RADAR_SUPPORTED_LEAGUES.entries()) {
      const { lastRefreshedAt: _lastRefreshedAt, ...row } = run({ ...league });
      db.seed(leagueRadarRuns, [
        {
          ...row,
          lastAttemptedAt: attemptedAt,
          lastRefreshedAt: index === 3 ? null : new Date(NOW_MS - 30 * HOUR_MS),
        },
      ]);
    }
    const repo = new PostgresPlayerSeasonStatsRepository(db.asDb());
    const { apiLeagueId } = RADAR_SUPPORTED_LEAGUES[3];
    const stored = async () =>
      (await repo.listLeagueRadarRuns()).find((item) => item.apiLeagueId === apiLeagueId);
    assert.equal((await stored())?.lastRefreshedAt, null);

    const upstream = createUpstream({ pages: [[]], fixtureIds: [] });
    assert.equal((await refresh(upstream, repo)).status, "REFRESHED");
    assert.equal(upstream.calls[0], `/leagues?id=${apiLeagueId}`);
    assert.equal((await stored())?.lastRefreshedAt, NOW_MS);
    const row = db.rows(leagueRadarRuns).find((item) => item.apiLeagueId === apiLeagueId);
    assert.deepEqual(row?.lastAttemptedAt, attemptedAt, "a column that only the database uses");
  });

  it("makes no call when every league is fresher than 24 hours", async () => {
    const repo = await repoWithAges([23.9, 1, 1, 1, 1, 1, 1, 1]);
    const { result, call } = await firstLeagueRequested(repo);
    assert.deepEqual(result, {
      status: "SKIPPED",
      reason: "NO_LEAGUE_DUE",
      apiCalls: 0,
      failedLeagueIds: [],
    });
    assert.equal(call, undefined);
  });

  it("refreshes an explicitly requested league regardless of its age", async () => {
    const repo = await repoWithAges([1, 1, 1, 1, 1, 1, 1, 1]);
    const upstream = createUpstream({ pages: [[rawPlayer(1)]], fixtureIds: [] });
    assert.equal((await refresh(upstream, repo, EPL)).status, "REFRESHED");
  });
});

describe("league failure isolation", () => {
  const LALIGA = 140;
  const originalConsoleError = console.error;
  let logged: unknown[][] = [];

  beforeEach(() => {
    logged = [];
    console.error = (...args: unknown[]) => void logged.push(args);
  });

  afterEach(() => {
    console.error = originalConsoleError;
  });

  const leagueCalls = (upstream: Upstream) =>
    upstream.calls.filter((c) => c.startsWith("/leagues"));

  it("refreshes the next due league when the most overdue one fails", async () => {
    const upstream = createUpstream({
      pages: [[rawPlayer(1, { leagueId: LALIGA })]],
      fixtureIds: [],
      failOn: "/fixtures?league=39&",
    });
    const repo = new MemoryPlayerSeasonStatsRepository();
    const result = await refresh(upstream, repo);
    assert.equal(result.status, "REFRESHED");
    assert.equal(result.status === "REFRESHED" && result.run.apiLeagueId, LALIGA);
    assert.deepEqual(result.failedLeagueIds, [EPL]);
    // One answered call for the failed league, three for the refreshed one.
    assert.equal(result.apiCalls, 4);
    assert.deepEqual(leagueCalls(upstream), ["/leagues?id=39", "/leagues?id=140"]);
    assert.deepEqual(
      (await repo.listLeagueRadarRuns()).map((r) => r.apiLeagueId),
      [LALIGA]
    );
    assert.equal(logged.length, 1);
    assert.match(String(logged[0][0]), /39/);
    assert.match(String(logged[0][1]), /API_FOOTBALL_HTTP_500/);
  });

  it("throws the first error when every due league failed", async () => {
    const upstream = createUpstream({ pages: [[rawPlayer(1)]], fixtureIds: [], seasons: [] });
    const repo = new MemoryPlayerSeasonStatsRepository();
    await assert.rejects(refresh(upstream, repo), { message: /LEAGUE_39_HAS_NO/ });
    assert.equal(leagueCalls(upstream).length, RADAR_SUPPORTED_LEAGUES.length);
    assert.equal(logged.length, RADAR_SUPPORTED_LEAGUES.length);
    await assertNothingStored(repo);
  });

  it("stops at the quota floor and reports the leagues that failed before it", async () => {
    const upstream = createUpstream({
      pages: [[rawPlayer(1)]],
      fixtureIds: [],
      failOn: "/fixtures?league=39&",
      remaining: (i) => (i === 0 ? 7000 : 999),
    });
    const repo = new MemoryPlayerSeasonStatsRepository();
    assert.deepEqual(await refresh(upstream, repo), {
      status: "SKIPPED",
      reason: "QUOTA_FLOOR_REACHED",
      apiCalls: 1,
      failedLeagueIds: [EPL],
    });
    assert.equal(upstream.calls.length, 2);
    await assertNothingStored(repo);
  });

  /** Repository whose snapshot write rejects with `failFor`'s error, when it gives one. */
  function repoFailingWrites(failFor: (apiLeagueId: number) => Error | undefined) {
    const repo = new MemoryPlayerSeasonStatsRepository();
    const store = repo.replaceLeagueSeasonSnapshot.bind(repo);
    repo.replaceLeagueSeasonSnapshot = async (input) => {
      const failure = failFor(input.run.apiLeagueId);
      if (failure) throw failure;
      await store(input);
    };
    return repo;
  }

  it("refreshes the next due league when one league cannot be stored", async () => {
    const upstream = createUpstream({ pages: [[rawPlayer(1)]], fixtureIds: [] });
    const failure = new Error("unwritable league data");
    const repo = repoFailingWrites((id) => (id === EPL ? failure : undefined));
    const result = await refresh(upstream, repo);
    assert.equal(result.status === "REFRESHED" && result.run.apiLeagueId, LALIGA);
    assert.deepEqual(result.failedLeagueIds, [EPL]);
    assert.equal(result.apiCalls, 6);
    assert.equal(logged.length, 1);
    assert.equal(logged[0][1], failure);
  });

  it("throws the first write error when no due league can be stored", async () => {
    const upstream = createUpstream({ pages: [[rawPlayer(1)]], fixtureIds: [] });
    const repo = repoFailingWrites((id) => new Error(`write failed for ${id}`));
    await assert.rejects(refresh(upstream, repo), { message: "write failed for 39" });
    assert.equal(leagueCalls(upstream).length, RADAR_SUPPORTED_LEAGUES.length);
    assert.equal(logged.length, RADAR_SUPPORTED_LEAGUES.length);
  });

  it("throws the original write error of an explicitly requested league", async () => {
    const upstream = createUpstream({ pages: [[rawPlayer(1)]], fixtureIds: [] });
    const failure = new Error("unwritable league data");
    const repo = repoFailingWrites(() => failure);
    await assert.rejects(refresh(upstream, repo, EPL), (err) => err === failure);
    assert.deepEqual(leagueCalls(upstream), ["/leagues?id=39"]);
  });

  for (const [method, leaguesTried] of [
    ["listLeagueRadarRuns", 0],
    ["listSeasonFixtureLineups", 1],
  ] as const) {
    it(`ends the run when ${method} fails`, async () => {
      const upstream = createUpstream({ pages: [[rawPlayer(1)]], fixtureIds: [] });
      const repo = new MemoryPlayerSeasonStatsRepository();
      const failure = new Error("repository unavailable");
      repo[method] = async () => {
        throw failure;
      };
      await assert.rejects(refresh(upstream, repo), (err) => err === failure);
      assert.equal(leagueCalls(upstream).length, leaguesTried);
      assert.deepEqual(logged, []);
    });
  }

  it("fails only the league whose season year is not a positive integer", async () => {
    const upstream = createUpstream({
      pages: [[rawPlayer(1)]],
      fixtureIds: [],
      seasonsFor: (id) =>
        id === EPL
          ? [{ year: "2026/27", start: "2026-08-21", end: "2027-05-30", current: true }]
          : undefined,
    });
    const repo = new MemoryPlayerSeasonStatsRepository();
    const result = await refresh(upstream, repo);
    assert.equal(result.status === "REFRESHED" && result.run.apiLeagueId, LALIGA);
    assert.deepEqual(result.failedLeagueIds, [EPL]);
    assert.match(String(logged[0]?.[1]), /LEAGUE_39_HAS_NO_CURRENT_SEASON/);
  });

  it("throws the failure of an explicitly requested league", async () => {
    const upstream = createUpstream({
      pages: [[rawPlayer(1)]],
      fixtureIds: [],
      failOn: "/fixtures?league=39&",
    });
    const repo = new MemoryPlayerSeasonStatsRepository();
    await assert.rejects(refresh(upstream, repo, EPL), { code: "UPSTREAM_ERROR" });
    assert.deepEqual(leagueCalls(upstream), ["/leagues?id=39"]);
    await assertNothingStored(repo);
  });
});

for (const [kind, createRepo] of [
  ["memory", () => new MemoryPlayerSeasonStatsRepository()],
  [
    "postgres",
    () =>
      new PostgresPlayerSeasonStatsRepository(
        new MemoryDrizzleDb([playerSeasonStats, leagueRadarRuns, seasonFixtureLineups]).asDb()
      ),
  ],
] as const) {
  describe(`${kind} player season stats repository`, () => {
    it("replaces the league season and leaves other seasons alone", async () => {
      const repo = createRepo();
      await repo.replaceLeagueSeasonSnapshot({
        run: run({ season: 2025, seasonLabel: "2025/26" }),
        snapshots: [snapshot(1, { season: 2025, seasonLabel: "2025/26" })],
        newLineups: [],
      });
      await repo.replaceLeagueSeasonSnapshot({
        run: run(),
        snapshots: [snapshot(1), snapshot(2)],
        newLineups: [{ fixtureId: 501, starts: [{ externalPlayerId: 1, position: "CB" }] }],
      });
      await repo.replaceLeagueSeasonSnapshot({
        run: run({ playerCount: 1, lastRefreshedAt: NOW_MS + HOUR_MS }),
        snapshots: [snapshot(2, { teamName: "New Club" })],
        newLineups: [
          { fixtureId: 501, starts: [{ externalPlayerId: 1, position: "LB" }] },
          { fixtureId: 502, starts: [] },
        ],
      });

      assert.equal((await repo.findLatestForPlayer("af-p-1"))?.season, 2025);
      const kept = await repo.findLatestForPlayer("af-p-2");
      assert.equal(kept?.teamName, "New Club");
      assert.equal(kept?.computedAt, NOW_MS + HOUR_MS);
      assert.deepEqual(await repo.listLeagueRadarRuns(), [
        run({ playerCount: 1, lastRefreshedAt: NOW_MS + HOUR_MS }),
      ]);
      assert.deepEqual(
        (await repo.listSeasonFixtureLineupIds(EPL, 2026)).sort(),
        [501, 502]
      );
      const lineups = await repo.listSeasonFixtureLineups(EPL, 2026);
      assert.deepEqual(lineups.find((l) => l.fixtureId === 501)?.starts, [
        { externalPlayerId: 1, position: "LB" },
      ]);
      assert.deepEqual(await repo.listSeasonFixtureLineupIds(EPL, 2025), []);
    });

    it("returns the records of one league season unchanged", async () => {
      const record: SeasonFixtureRecord = {
        fixtureId: 501,
        kickoffMs: Date.parse(KICKOFF),
        round: "Regular Season - 5",
        home: { teamId: 42, goals: 2 },
        away: { teamId: 43, goals: 0 },
        players: [{ id: 7, minutes: 63, goals: 2, assists: 0 }],
      };
      const repo = createRepo();
      const starts = [{ externalPlayerId: 1, position: "CB" as const }];
      await repo.replaceLeagueSeasonSnapshot({
        run: run(),
        snapshots: [],
        newLineups: [{ fixtureId: 501, starts, record }, { fixtureId: 502, starts }],
      });
      await repo.replaceLeagueSeasonSnapshot({
        run: run({ season: 2025 }),
        snapshots: [],
        newLineups: [{ fixtureId: 401, starts, record: { ...record, fixtureId: 401 } }],
      });
      assert.deepEqual(await repo.listSeasonFixtureRecords(EPL, 2026), [record]);
      const lineups = await repo.listSeasonFixtureLineups(EPL, 2026);
      assert.deepEqual(lineups, [{ fixtureId: 501, starts, record }, { fixtureId: 502, starts }]);
    });

    it("returns the stored radar and totals unchanged", async () => {
      const repo = createRepo();
      const original = snapshot(1);
      await repo.replaceLeagueSeasonSnapshot({
        run: run(),
        snapshots: [original],
        newLineups: [],
      });
      assert.deepEqual(await repo.findLatestForPlayer("af-p-1"), {
        ...original,
        computedAt: NOW_MS,
        updatedAt: NOW_MS,
      });
    });

    it("prefers the player's current league, then the latest season with most minutes", async () => {
      const repo = createRepo();
      const [epl, laliga, , , , , , championship] = RADAR_SUPPORTED_LEAGUES;
      const rows = [
        { league: epl, season: 2025, minutes: 2000 },
        { league: epl, season: 2026, minutes: 200 },
        { league: laliga, season: 2026, minutes: 1200 },
        { league: championship, season: 2025, minutes: 3000 },
      ];
      for (const { league, season, minutes } of rows) {
        await repo.replaceLeagueSeasonSnapshot({
          run: run({ ...league, season }),
          snapshots: [snapshot(7, { ...league, season }, minutes)],
          newLineups: [],
        });
      }
      const pick = async (preferred?: string) => {
        const found = await repo.findLatestForPlayer("af-p-7", preferred);
        return [found?.canonicalLeagueId, found?.season];
      };
      assert.deepEqual(await pick("pl-2021"), ["pl-2021", 2026]);
      assert.deepEqual(await pick("elc"), ["elc", 2025]);
      assert.deepEqual(await pick(), ["pd", 2026]);
      assert.deepEqual(await pick("bl1"), ["pd", 2026]);
      assert.equal(await repo.findLatestForPlayer("af-p-404"), null);
    });
  });
}

describe("postgres snapshot transaction", () => {
  it("stores the rating column with two decimals", async () => {
    const db = new MemoryDrizzleDb([playerSeasonStats, leagueRadarRuns, seasonFixtureLineups]);
    await new PostgresPlayerSeasonStatsRepository(db.asDb()).replaceLeagueSeasonSnapshot({
      run: run(),
      snapshots: [snapshot(1)],
      newLineups: [],
    });
    assert.equal(db.rows(playerSeasonStats)[0].rating, 6.99);
  });

  it("rolls back lineups and player rows when the last write fails", async () => {
    // `league_radar_runs` is not registered, so its upsert throws after the other writes.
    const db = new MemoryDrizzleDb([playerSeasonStats, seasonFixtureLineups]);
    const repo = new PostgresPlayerSeasonStatsRepository(db.asDb());
    await assert.rejects(
      repo.replaceLeagueSeasonSnapshot({
        run: run(),
        snapshots: [snapshot(1)],
        newLineups: [{ fixtureId: 501, starts: [] }],
      })
    );
    assert.equal(db.stats.transactions, 1);
    assert.equal(db.stats.rollbacks, 1);
    assert.deepEqual(db.rows(playerSeasonStats), []);
    assert.deepEqual(db.rows(seasonFixtureLineups), []);
  });
});

describe("GET /api/cron/radar-refresh", () => {
  const ENV_KEYS = ["CRON_SECRET", "API_FOOTBALL_KEY", "DATABASE_URL"] as const;
  const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  let logged: unknown[][] = [];

  beforeEach(() => {
    process.env.CRON_SECRET = "cron-secret-for-tests";
    process.env.API_FOOTBALL_KEY = TEST_KEY;
    delete process.env.DATABASE_URL;
    clearDefaultPlayerSeasonStatsRepositoryForTesting();
    logged = [];
    console.error = (...args: unknown[]) => void logged.push(args);
  });

  afterEach(() => {
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
  });

  async function call(query = "", authorization: string | null = "Bearer cron-secret-for-tests") {
    const { GET } = await import("../src/app/api/cron/radar-refresh/route.ts");
    const response = await GET(
      new NextRequest(`http://localhost/api/cron/radar-refresh${query}`, {
        headers: authorization ? { authorization } : {},
      })
    );
    assert.equal(response.headers.get("cache-control"), "no-store");
    return { status: response.status, body: await response.json() };
  }

  it("answers 401 without the secret, before reading the query", async () => {
    const upstream = createUpstream({ pages: [[rawPlayer(1)]], fixtureIds: [] });
    globalThis.fetch = upstream.fetchImpl;
    assert.equal((await call("?league=abc", null)).status, 401);
    assert.equal((await call("", "Bearer wrong")).status, 401);
    delete process.env.CRON_SECRET;
    assert.equal((await call("", "Bearer ")).status, 401);
    assert.equal((await call()).status, 401);
    assert.deepEqual(upstream.calls, []);
  });

  it("answers 400 for a league outside the supported eight", async () => {
    const upstream = createUpstream({ pages: [[rawPlayer(1)]], fixtureIds: [] });
    globalThis.fetch = upstream.fetchImpl;
    for (const query of ["?league=2", "?league=abc", "?league=", "?league=39.0", "?league=-39"]) {
      const { status, body } = await call(query);
      assert.equal(status, 400, query);
      assert.equal(body.code, "INVALID_INPUT");
    }
    assert.deepEqual(upstream.calls, []);
  });

  it("refreshes the requested league and reports the run", async () => {
    const upstream = createUpstream({ pages: [[rawPlayer(1)]], fixtureIds: [501] });
    globalThis.fetch = upstream.fetchImpl;
    const { status, body } = await call("?league=39");
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert.equal(body.status, "REFRESHED");
    assert.equal(body.run.playerCount, 1);
    const stored = await getDefaultPlayerSeasonStatsRepository().findLatestForPlayer("af-p-1");
    assert.equal(stored?.playerName, "Player 1");
  });

  it("answers 500 without the upstream error text and logs it", async () => {
    const upstream = createUpstream({ pages: [], fixtureIds: [], failOn: "/leagues" });
    globalThis.fetch = upstream.fetchImpl;
    const { status, body } = await call();
    assert.equal(status, 500);
    assert.deepEqual(body, {
      success: false,
      message: "시즌 기록 갱신 중 오류가 발생했습니다.",
    });
    assert.match(String(logged[0]?.[1]), /API_FOOTBALL_HTTP_500/);
  });
});

describe("two refreshes of one league and season", () => {
  it("store one after the other", async () => {
    const db = new MemoryDrizzleDb([playerSeasonStats, leagueRadarRuns, seasonFixtureLineups]);
    const repo = new PostgresPlayerSeasonStatsRepository(db.asDb());
    const store = (season: number, ids: number[]) =>
      repo.replaceLeagueSeasonSnapshot({
        run: run({ season, playerCount: ids.length }),
        snapshots: ids.map((id) => snapshot(id, { season })),
        newLineups: [],
      });
    await Promise.all([store(2026, [1, 2]), store(2026, [2, 3]), store(2025, [4])]);
    const [first, second, other] = db.stats.advisoryLocks;
    assert.equal(db.stats.advisoryLocks.length, 3);
    assert.equal(first, second);
    assert.notEqual(first, other);
    const stored = db.rows(playerSeasonStats).filter((row) => row.season === 2026);
    assert.deepEqual(stored.map((row) => row.externalPlayerId), [2, 3]);
  });
});
