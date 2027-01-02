import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ApiFootballError,
  ApiFootballProvider,
} from "../src/lib/providers/index.ts";
import {
  attachListingsAndPricingRates,
  loadMatchesForDate,
} from "../src/lib/matches/loadMatchesForDate.ts";
import { MATCH_PRICING_CONFIG } from "../src/lib/matchPricingConfig.ts";
import {
  clearDefaultFixturePricingInputsRepositoryForTesting,
  getDefaultFixturePricingInputsRepository,
} from "../src/lib/repositories/fixturePricingInputsRepository.ts";
import {
  clearDefaultPlayerListingRepositoryForTesting,
  getDefaultPlayerListingRepository,
} from "../src/lib/repositories/playerListingRepository.ts";
import type { Match } from "../src/types/index.ts";

const SECRET = "SECRET_INTERNAL_STACK_DETAIL";
const FAKE_KEY = "testkey0123456789abcdef";
/** Five days ago: dates far from today are refused. */
const DATE = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
const ENV_KEYS = ["API_FOOTBALL_KEY", "FOOTBALL_DATA_API_KEY", "DATABASE_URL"] as const;

describe("loadMatchesForDate fallback messages", () => {
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const originalFetchMatches = ApiFootballProvider.prototype.fetchMatchesForDate;
  const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  let logged: unknown[][] = [];

  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
    logged = [];
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    // No test here may reach the network.
    globalThis.fetch = () => Promise.reject(new Error(SECRET));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
    ApiFootballProvider.prototype.fetchMatchesForDate = originalFetchMatches;
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("hides an unexpected API-Football exception and logs it on the server", async () => {
    process.env.API_FOOTBALL_KEY = FAKE_KEY;
    const failure = new Error(SECRET);
    ApiFootballProvider.prototype.fetchMatchesForDate = () => Promise.reject(failure);

    const payload = await loadMatchesForDate(DATE);

    assert.equal(payload.source, "MOCK_FALLBACK");
    assert.equal(
      payload.message,
      "실시간 경기 데이터 조회에 실패해 기본 경기를 표시합니다."
    );
    assert.doesNotMatch(JSON.stringify(payload), new RegExp(SECRET));
    assert.deepEqual(logged, [["[loadMatchesForDate] API-Football error", failure]]);
  });

  it("keeps the user-facing message of an ApiFootballError", async () => {
    process.env.API_FOOTBALL_KEY = FAKE_KEY;
    ApiFootballProvider.prototype.fetchMatchesForDate = () =>
      Promise.reject(
        new ApiFootballError("RATE_LIMIT", "호출 한도에 도달했습니다.", SECRET)
      );

    const payload = await loadMatchesForDate(DATE);

    assert.match(payload.message ?? "", /호출 한도에 도달했습니다\./);
    assert.doesNotMatch(JSON.stringify(payload), new RegExp(SECRET));
  });

  it("loads the previous day after midnight only while something in it can change", async (t) => {
    process.env.API_FOOTBALL_KEY = FAKE_KEY;
    // 01:00 in Korea.
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 26, 16) });
    const calls: [string, boolean][] = [];
    ApiFootballProvider.prototype.fetchMatchesForDate = async (date, options) => {
      calls.push([date, options?.onlyWhileActive === true]);
      return { matches: [], fromCache: true, staleFallback: false };
    };
    await loadMatchesForDate("2026-12-27");
    assert.deepEqual(calls, [
      ["2026-12-27", false],
      ["2026-12-26", true],
    ]);
  });

  it("asks a provider only for the 60 days before and 30 days after today", async (t) => {
    // 01:00 on 2026-12-27 in Korea.
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 26, 16) });
    const sources = { API_FOOTBALL_KEY: "API_FOOTBALL", FOOTBALL_DATA_API_KEY: "FOOTBALL_DATA_API" };
    for (const [key, source] of Object.entries(sources)) {
      for (const name of ENV_KEYS) delete process.env[name];
      process.env[key] = FAKE_KEY;
      let calls = 0;
      ApiFootballProvider.prototype.fetchMatchesForDate = async () => {
        calls += 1;
        return { matches: [], fromCache: true, staleFallback: false };
      };
      globalThis.fetch = async () => {
        calls += 1;
        return Response.json({ matches: [] });
      };
      for (const date of ["0001-01-01", "2026-10-27", "2027-01-27", "9999-12-31"]) {
        const payload = await loadMatchesForDate(date);
        assert.equal(payload.source, source, date);
        assert.deepEqual(payload.matches, []);
        assert.equal(payload.message, "경기 일정은 60일 전부터 30일 뒤까지만 볼 수 있습니다.");
      }
      assert.equal(calls, 0, key);
      for (const date of ["2026-10-28", "2027-01-26"]) {
        calls = 0;
        assert.doesNotMatch((await loadMatchesForDate(date)).message ?? "", /뒤까지만/, date);
        assert.ok(calls > 0, date);
      }
    }
  });

  it("hides a football-data.org network exception and logs it on the server", async () => {
    process.env.FOOTBALL_DATA_API_KEY = FAKE_KEY;

    const payload = await loadMatchesForDate(DATE);

    assert.equal(payload.source, "NETWORK_FALLBACK");
    assert.equal(
      payload.message,
      "API 연동 중 네트워크 예외가 발생해 데모 경기를 표시합니다."
    );
    assert.doesNotMatch(JSON.stringify(payload), new RegExp(SECRET));
    assert.equal(logged.length, 1);
    assert.equal(logged[0][0], "[loadMatchesForDate] football-data error");
  });
});

describe("loadMatchesForDate payload", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

  afterEach(() => {
    globalThis.fetch = originalFetch;
    ApiFootballProvider.clearCachesForTesting();
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const SERVER_ONLY = [
    "unsettled",
    "haltedAtMs",
    "detailFetchedAtMs",
    "providerStatus",
    "ignoredGoalIds",
  ];

  /** The list of a day with one match at 90+2' whose events hold one goal of the home team. */
  async function loadMatch(homeGoals: number) {
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.API_FOOTBALL_KEY = FAKE_KEY;
    ApiFootballProvider.clearCachesForTesting();
    const HOME = { id: 42, name: "Arsenal" };
    const player = { id: 1001, name: "Player 1001", number: 9, pos: "F", grid: "4:1" };
    const item = {
      fixture: {
        id: 7001,
        date: `${DATE}T12:00:00+00:00`,
        status: { short: "2H", elapsed: 90, extra: 2 },
      },
      league: { id: 39, name: "Premier League", country: "England" },
      teams: { home: HOME, away: { id: 40, name: "Liverpool" } },
      goals: { home: homeGoals, away: 0 },
      score: { fulltime: { home: null, away: null } },
      lineups: [{ team: HOME, formation: "4-3-3", startXI: [{ player }], substitutes: [] }],
      events: [
        {
          time: { elapsed: 20, extra: null },
          team: HOME,
          player: { id: player.id, name: player.name },
          assist: { id: null, name: null },
          type: "Goal",
          detail: "Normal Goal",
        },
      ],
    };
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ errors: [], response: [item] }), { status: 200 });

    const startedAt = Date.now();
    const { matches } = await loadMatchesForDate(DATE);
    assert.equal(matches.length, 1);
    const [match] = matches;
    assert.equal(match.homeTeam.score, homeGoals);
    assert.ok(match.dataAgeMs !== undefined && match.dataAgeMs >= 0);
    assert.ok(match.dataAgeMs <= Date.now() - startedAt);
    const body = JSON.stringify(matches);
    for (const key of SERVER_ONLY) assert.equal(body.includes(`"${key}"`), false, key);
    return match;
  }

  it("sends the facts and the stoppage time, but no server-only field", async () => {
    const match = await loadMatch(1);
    assert.equal(match.isScoreSettling, undefined);
    assert.equal(match.pricingFacts?.scoringTimeline.length, 1);
    assert.deepEqual(match.pricingFacts?.clock, { phase: "2H", minute: 90, stoppageMinute: 2 });
    assert.deepEqual(match.stoppagePlayed, { secondHalf: 2 });
  });

  it("sends the waiting state while no event explains a goal of the score", async () => {
    assert.equal((await loadMatch(2)).isScoreSettling, true);
  });
});

describe("attachListingsAndPricingRates", () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;

  beforeEach(() => {
    delete process.env.DATABASE_URL;
    clearDefaultPlayerListingRepositoryForTesting();
    clearDefaultFixturePricingInputsRepositoryForTesting();
  });

  afterEach(() => {
    clearDefaultPlayerListingRepositoryForTesting();
    clearDefaultFixturePricingInputsRepositoryForTesting();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  it("merges listed lineup base prices with stored pricingRates and clears stale rates when missing", async () => {
    const pricingRepo = getDefaultFixturePricingInputsRepository();
    const storedRates = {
      version: MATCH_PRICING_CONFIG.version,
      teamGoals: { home: 1.85, away: 1.1 },
      players: { "af-p-1001": { goalRate: 0.55, assistRate: 0.25 } },
    };
    await pricingRepo.insertIfAbsent({
      fixtureId: 7101,
      apiLeagueId: 39,
      season: 2026,
      homeMatches: 12,
      awayMatches: 12,
      rates: storedRates,
      computedAtMs: Date.now(),
    });

    const baseMatch = (id: string, playerId: string, staleRate?: typeof storedRates): Match => ({
      id,
      leagueId: "pl-2021",
      leagueName: "프리미어리그",
      leagueCountry: "잉글랜드",
      status: "LIVE",
      minute: 35,
      kickoffTime: "21:00",
      utcDate: "2026-12-14T12:00:00Z",
      highlightText: "전반 35'",
      ...(staleRate ? { pricingRates: staleRate } : {}),
      homeTeam: {
        id: "t-home",
        name: "Arsenal",
        shortName: "ARS",
        color: "#EF0107",
        score: 0,
        lineup: [{ id: playerId, name: "Bukayo Saka", position: "RW", shirtNumber: 7 }],
        bench: [],
      },
      awayTeam: {
        id: "t-away",
        name: "Chelsea",
        shortName: "CHE",
        color: "#034694",
        score: 0,
        lineup: [],
        bench: [],
      },
    });

    const [withRates, withoutRates] = await attachListingsAndPricingRates([
      baseMatch("af-7101", "af-p-1001"),
      baseMatch("af-7102", "af-p-1002", storedRates),
    ]);

    const listingRepo = getDefaultPlayerListingRepository();
    const expectedPrice1 = (await listingRepo.getListing("af-p-1001"))?.basePrice;
    const expectedPrice2 = (await listingRepo.getListing("af-p-1002"))?.basePrice;

    assert.ok(expectedPrice1 && expectedPrice1 > 0);
    assert.ok(expectedPrice2 && expectedPrice2 > 0);
    assert.equal(withRates.homeTeam.lineup?.[0]?.basePrice, expectedPrice1);
    assert.deepEqual(withRates.pricingRates, storedRates);
    assert.equal(withoutRates.homeTeam.lineup?.[0]?.basePrice, expectedPrice2);
    assert.equal(withoutRates.pricingRates, undefined);
  });
});
