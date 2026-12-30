import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ApiFootballError,
  ApiFootballProvider,
} from "../src/lib/providers/index.ts";
import { loadMatchesForDate } from "../src/lib/matches/loadMatchesForDate.ts";

const SECRET = "SECRET_INTERNAL_STACK_DETAIL";
const FAKE_KEY = "testkey0123456789abcdef";
const DATE = "2026-12-20";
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

  it("sends the waiting state and the data age, but no server-only field", async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.API_FOOTBALL_KEY = FAKE_KEY;
    ApiFootballProvider.clearCachesForTesting();
    const HOME = { id: 42, name: "Arsenal" };
    const player = { id: 1001, name: "Player 1001", number: 9, pos: "F", grid: "4:1" };
    const item = {
      fixture: {
        id: 7001,
        date: `${DATE}T12:00:00+00:00`,
        status: { short: "2H", elapsed: 60, extra: null },
      },
      league: { id: 39, name: "Premier League", country: "England" },
      teams: { home: HOME, away: { id: 40, name: "Liverpool" } },
      // The score has a goal that no event explains.
      goals: { home: 1, away: 0 },
      score: { fulltime: { home: null, away: null } },
      lineups: [{ team: HOME, formation: "4-3-3", startXI: [{ player }], substitutes: [] }],
      events: [],
    };
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ errors: [], response: [item] }), { status: 200 });

    const startedAt = Date.now();
    const { matches } = await loadMatchesForDate(DATE);
    assert.equal(matches.length, 1);
    const [match] = matches;
    assert.equal(match.homeTeam.score, 1);
    assert.equal(match.isScoreSettling, true);
    assert.ok(match.dataAgeMs !== undefined && match.dataAgeMs >= 0);
    assert.ok(match.dataAgeMs <= Date.now() - startedAt);
    const body = JSON.stringify(matches);
    for (const key of [
      "pricingFacts",
      "unsettled",
      "haltedAtMs",
      "stoppagePlayed",
      "detailFetchedAtMs",
      "providerStatus",
    ]) {
      assert.equal(body.includes(`"${key}"`), false, key);
    }
  });
});
