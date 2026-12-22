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
