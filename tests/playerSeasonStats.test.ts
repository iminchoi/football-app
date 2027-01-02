import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { NextRequest } from "next/server.js";
import {
  handlePlayerSeasonStatsRequest,
  type PlayerSeasonStatsSuccessBody,
} from "../src/lib/playerSeasonStatsService.ts";
import type {
  PlayerRadarSnapshot,
  RadarAxisKey,
  RadarAxisResult,
  RadarRawStats,
} from "../src/lib/radarPercentile.ts";
import {
  MemoryPlayerSeasonStatsRepository,
  clearDefaultPlayerSeasonStatsRepositoryForTesting,
  getDefaultPlayerSeasonStatsRepository,
} from "../src/lib/repositories/playerSeasonStatsRepository.ts";

// `next` has no `exports` map, so Node needs the file extension that Next's bundler adds.
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    nextResolve(
      /^next\/(server|headers)$/.test(specifier) ? `${specifier}.js` : specifier,
      context
    ),
});

const NOW_MS = Date.UTC(2026, 11, 22, 3, 0, 0);
const PLAYER_ID = "af-p-7";

const EPL = { apiLeagueId: 39, canonicalLeagueId: "pl-2021", leagueName: "프리미어리그" };
const LA_LIGA = { apiLeagueId: 140, canonicalLeagueId: "pd", leagueName: "라리가" };

function rawStats(overrides: Partial<RadarRawStats> = {}): RadarRawStats {
  return {
    appearances: 12,
    minutes: 990,
    goals: 6,
    assists: 3,
    saves: 0,
    conceded: 0,
    shotsTotal: 30,
    shotsOn: 14,
    passesTotal: 300,
    passesKey: 18,
    tacklesTotal: 9,
    tacklesBlocks: 1,
    tacklesInterceptions: 4,
    duelsTotal: 100,
    duelsWon: 55,
    dribblesSuccess: 11,
    foulsDrawn: 13,
    foulsCommitted: 8,
    penaltySaved: 0,
    passAccuracyPct: 82,
    rating: 7.123456,
    ...overrides,
  };
}

const STRIKER_AXES: RadarAxisResult[] = [
  { key: "goalsPer90", value: 0.5454545, percentile: 91 },
  { key: "shotsPer90", value: 2.7272727, percentile: 74 },
  { key: "shotAccuracy", value: 46.6666666, percentile: 62 },
  { key: "duelWinRate", value: 55, percentile: 80 },
  { key: "keyPassesPer90", value: 1.6363636, percentile: 58 },
  { key: "assistsPer90", value: 0.2727272, percentile: 77 },
];

function snapshot(overrides: Partial<PlayerRadarSnapshot> = {}): PlayerRadarSnapshot {
  return {
    playerId: PLAYER_ID,
    externalPlayerId: 7,
    ...EPL,
    season: 2026,
    seasonLabel: "2026/27",
    playerName: "Player 7",
    teamName: "Arsenal",
    apiPosition: "Attacker",
    detailedPosition: "ST",
    profileKey: "ST",
    stats: rawStats(),
    radarStatus: "READY",
    radar: {
      poolLabel: "비교군: 프리미어리그 스트라이커 (31명)",
      poolSize: 31,
      axes: STRIKER_AXES,
      canDrawHexagon: true,
    },
    ...overrides,
  };
}

async function store(
  repo: MemoryPlayerSeasonStatsRepository,
  ...snapshots: PlayerRadarSnapshot[]
): Promise<void> {
  for (const row of snapshots) {
    await repo.replaceLeagueSeasonSnapshot({
      run: {
        apiLeagueId: row.apiLeagueId,
        canonicalLeagueId: row.canonicalLeagueId,
        leagueName: row.leagueName,
        season: row.season,
        seasonLabel: row.seasonLabel,
        playerCount: 1,
        qualifiedCount: 1,
        pagesFetched: 1,
        lineupFixturesCount: 0,
        lastRefreshedAt: NOW_MS,
      },
      snapshots: [row],
      newLineups: [],
    });
  }
}

async function repoWith(
  ...snapshots: PlayerRadarSnapshot[]
): Promise<MemoryPlayerSeasonStatsRepository> {
  const repo = new MemoryPlayerSeasonStatsRepository();
  repo.clear();
  await store(repo, ...snapshots);
  return repo;
}

async function successBody(
  rawPlayerId: string,
  repo: MemoryPlayerSeasonStatsRepository,
  rawLeagueId: string | null = null
): Promise<PlayerSeasonStatsSuccessBody> {
  const res = await handlePlayerSeasonStatsRequest(rawPlayerId, rawLeagueId, { repo });
  assert.equal(res.status, 200);
  assert.ok(res.body.success);
  return res.body;
}

let fetchCalls = 0;
const originalFetch = globalThis.fetch;
// The route resolves its repository from the environment; no test may reach a real database.
const ENV_KEYS = ["DATABASE_URL"] as const;
const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("unexpected fetch");
  }) as typeof fetch;
  clearDefaultPlayerSeasonStatsRepositoryForTesting();
});

afterEach(() => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.fetch = originalFetch;
  mock.restoreAll();
  assert.equal(fetchCalls, 0, "season stats must never call fetch");
});

describe("handlePlayerSeasonStatsRequest", () => {
  it("answers FOUND with the full view of a READY row", async () => {
    const repo = await repoWith(snapshot());
    assert.deepEqual(await successBody(PLAYER_ID, repo), {
      success: true,
      playerId: PLAYER_ID,
      status: "FOUND",
      seasonStats: {
        leagueName: "프리미어리그",
        seasonLabel: "2026/27",
        teamName: "Arsenal",
        appearances: 12,
        minutes: 990,
        goals: 6,
        assists: 3,
        rating: 7.12,
        radarStatus: "READY",
        radar: {
          poolLabel: "비교군: 프리미어리그 스트라이커 (31명)",
          canDrawHexagon: true,
          axes: [
            { key: "goalsPer90", label: "득점/90분", valueText: "0.55", percentile: 91 },
            { key: "shotsPer90", label: "슈팅/90분", valueText: "2.73", percentile: 74 },
            { key: "shotAccuracy", label: "유효슈팅률", valueText: "47%", percentile: 62 },
            { key: "duelWinRate", label: "경합 승률", valueText: "55%", percentile: 80 },
            { key: "keyPassesPer90", label: "키패스/90분", valueText: "1.64", percentile: 58 },
            { key: "assistsPer90", label: "도움/90분", valueText: "0.27", percentile: 77 },
          ],
        },
        updatedAt: new Date(NOW_MS).toISOString(),
      },
    });
  });

  it("keeps a missing axis of a PARTIAL row as null", async () => {
    const axes = STRIKER_AXES.map((axis) =>
      axis.key === "shotAccuracy" ? { ...axis, value: null, percentile: null } : axis
    );
    const repo = await repoWith(
      snapshot({
        radarStatus: "PARTIAL",
        stats: rawStats({ rating: null }),
        radar: { poolLabel: "비교군", poolSize: 31, axes, canDrawHexagon: false },
      })
    );
    const { seasonStats } = await successBody(PLAYER_ID, repo);
    assert.equal(seasonStats?.radarStatus, "PARTIAL");
    assert.equal(seasonStats?.rating, null);
    assert.equal(seasonStats?.radar?.canDrawHexagon, false);
    assert.deepEqual(seasonStats?.radar?.axes[2], {
      key: "shotAccuracy",
      label: "유효슈팅률",
      valueText: null,
      percentile: null,
    });
  });

  it("returns season totals without a radar below the minutes floor", async () => {
    const repo = await repoWith(
      snapshot({
        radarStatus: "INSUFFICIENT_MINUTES",
        stats: rawStats({ minutes: 120, appearances: 3 }),
        radar: null,
      })
    );
    const { status, seasonStats } = await successBody(PLAYER_ID, repo);
    assert.equal(status, "FOUND");
    assert.equal(seasonStats?.radarStatus, "INSUFFICIENT_MINUTES");
    assert.equal(seasonStats?.minutes, 120);
    assert.equal(seasonStats?.radar, null);
  });

  it("formats every axis", async () => {
    const cases: Array<[RadarAxisKey, number, string]> = [
      ["savesPer90", 3, "3.00"],
      ["saveRate", 71.5, "72%"],
      ["concededPer90", 1.234, "1.23"],
      ["passCompletion", 84, "84%"],
      ["penaltiesSaved", 3, "3"],
      ["averageRating", 6.987, "6.99"],
      ["tacklesPer90", 2.314, "2.31"],
      ["interceptionsPer90", 0, "0.00"],
      ["blocksPer90", 0.5, "0.50"],
      ["duelWinRate", 49.4, "49%"],
      ["foulsCommittedPer90", 1.1, "1.10"],
      ["tacklesInterceptionsPer90", 4.2, "4.20"],
      ["keyPassesPer90", 1.004, "1.00"],
      ["dribblesPer90", 2, "2.00"],
      ["assistsPer90", 0.333, "0.33"],
      ["passesPer90", 61.237, "61.24"],
      ["shotsPer90", 3.456, "3.46"],
      ["goalsPer90", 0.909, "0.91"],
      ["foulsDrawnPer90", 1.5, "1.50"],
      ["shotAccuracy", 33.3333, "33%"],
    ];
    const axes = cases.map(([key, value]) => ({ key, value, percentile: 50 }));
    const repo = await repoWith(
      snapshot({
        radar: { poolLabel: "비교군", poolSize: 31, axes, canDrawHexagon: true },
      })
    );
    const { seasonStats } = await successBody(PLAYER_ID, repo);
    assert.deepEqual(
      seasonStats?.radar?.axes.map((axis) => [axis.key, axis.valueText]),
      cases.map(([key, , text]) => [key, text])
    );
  });

  it("rounds the summary rating and the rating axis alike", async () => {
    const repo = await repoWith(
      snapshot({
        apiPosition: "Goalkeeper",
        detailedPosition: "GK",
        profileKey: "GK",
        stats: rawStats({ rating: 7.005 }),
        radar: {
          poolLabel: "비교군",
          poolSize: 31,
          axes: [{ key: "averageRating", value: 7.005, percentile: 50 }],
          canDrawHexagon: true,
        },
      })
    );
    const { seasonStats } = await successBody(PLAYER_ID, repo);
    assert.equal(seasonStats?.rating, 7.01);
    assert.equal(seasonStats?.radar?.axes[0].valueText, "7.01");
  });

  it("answers NOT_FOUND without a stored row", async () => {
    const body = await successBody(PLAYER_ID, await repoWith());
    assert.deepEqual(body, {
      success: true,
      playerId: PLAYER_ID,
      status: "NOT_FOUND",
      seasonStats: null,
    });
  });

  it("answers UNSUPPORTED for other ids without reading the repository", async () => {
    const repo = await repoWith(snapshot());
    const read = mock.method(repo, "findLatestForPlayer");
    for (const id of ["p-son", "af-p-Team-0"]) {
      assert.deepEqual(await successBody(id, repo), {
        success: true,
        playerId: id,
        status: "UNSUPPORTED",
        seasonStats: null,
      });
    }
    assert.equal(read.mock.callCount(), 0);
  });

  it("rejects a malformed id with the profile error shape", async () => {
    const repo = await repoWith();
    const read = mock.method(repo, "findLatestForPlayer");
    const res = await handlePlayerSeasonStatsRequest("bad id/../", null, { repo });
    assert.equal(res.status, 400);
    assert.ok(!res.body.success);
    assert.equal(res.body.code, "INVALID_INPUT");
    assert.equal(typeof res.body.message, "string");
    assert.equal(typeof res.body.fieldErrors.playerId, "string");
    assert.equal(read.mock.callCount(), 0);
  });

  it("picks a transferred player's row by a supported leagueId only", async () => {
    const repo = await repoWith(
      snapshot(),
      snapshot({ ...LA_LIGA, teamName: "Sevilla", stats: rawStats({ minutes: 500 }) })
    );
    const leagueFor = async (leagueId: string | null) =>
      (await successBody(PLAYER_ID, repo, leagueId)).seasonStats?.leagueName;

    assert.equal(await leagueFor("pd"), "라리가");
    assert.equal(await leagueFor("  PD "), "라리가");
    assert.equal(await leagueFor(null), "프리미어리그");

    const read = mock.method(repo, "findLatestForPlayer");
    for (const ignored of ["cl", "unknown", ""]) {
      assert.equal(await leagueFor(ignored), "프리미어리그");
    }
    assert.deepEqual(
      read.mock.calls.map((call) => call.arguments),
      [
        [PLAYER_ID, undefined],
        [PLAYER_ID, undefined],
        [PLAYER_ID, undefined],
      ]
    );
  });
});

describe("GET /api/players/[id]/season-stats", () => {
  async function get(id: string, query = "") {
    const { GET } = await import("../src/app/api/players/[id]/season-stats/route.ts");
    return GET(new NextRequest(`http://localhost/api/players/x/season-stats${query}`), {
      params: Promise.resolve({ id }),
    });
  }

  function defaultRepo(): MemoryPlayerSeasonStatsRepository {
    const repo = getDefaultPlayerSeasonStatsRepository("");
    assert.ok(repo instanceof MemoryPlayerSeasonStatsRepository);
    return repo;
  }

  it("serves the stored row of the requested league with no-store", async () => {
    await store(defaultRepo(), snapshot(), snapshot({ ...LA_LIGA, stats: rawStats({ minutes: 500 }) }));
    const res = await get(PLAYER_ID, "?leagueId=pd");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = (await res.json()) as PlayerSeasonStatsSuccessBody;
    assert.equal(body.seasonStats?.leagueName, "라리가");
  });

  it("answers 400 with no-store", async () => {
    const res = await get("bad id");
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("cache-control"), "no-store");
  });

  it("answers 500 without the error text and logs it", async () => {
    const failure = new Error("relation player_season_stats does not exist");
    mock.method(defaultRepo(), "findLatestForPlayer", async () => {
      throw failure;
    });
    const logged = mock.method(console, "error", () => {});
    const res = await get(PLAYER_ID);
    assert.equal(res.status, 500);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(await res.json(), {
      success: false,
      message: "시즌 기록을 불러오지 못했습니다.",
    });
    assert.equal(logged.mock.callCount(), 1);
    assert.equal(logged.mock.calls[0].arguments[1], failure);
  });
});
