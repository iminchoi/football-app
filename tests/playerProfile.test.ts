import test from "node:test";
import assert from "node:assert/strict";
import {
  PLAYER_PROFILE_DAILY_CALL_LIMIT,
  PLAYER_PROFILE_MIN_REMAINING_QUOTA,
  PLAYER_PROFILE_NOT_FOUND_TTL_DAYS,
  PLAYER_PROFILE_TTL_DAYS,
  buildPlayerProfileRecord,
  computeAgeKst,
  parseApiFootballPlayerNumericId,
  parseHeightCm,
  resolveNationalityLabel,
} from "../src/lib/playerProfile.ts";
import {
  ApiFootballProvider,
  extractPlayerProfileFields,
  getApiFootballRemainingQuota,
} from "../src/lib/providers/ApiFootballProvider.ts";
import { MemoryFixtureCacheRepository } from "../src/lib/repositories/fixtureCacheRepository.ts";
import { MemoryPlayerProfileRepository } from "../src/lib/repositories/playerProfileRepository.ts";
import {
  clearPlayerProfileInFlightForTesting,
  handlePlayerProfileRequest,
  type PlayerProfileSuccessBody,
} from "../src/lib/playerProfileService.ts";
import { parsePlayerProfileIdParam } from "../src/lib/validation/apiSchemas.ts";

const DAY_MS = 86_400_000;
const TEST_KEY = "testkey_0123456789abcdef";
const NOW_MS = Date.UTC(2026, 11, 16, 3, 0, 0);

/** Response shape observed from `/players/profiles?player=276` (position present but unused). */
function profilePayload(overrides: Record<string, unknown> = {}) {
  return {
    get: "players/profiles",
    errors: [],
    results: 1,
    response: [
      {
        player: {
          id: 276,
          name: "Neymar",
          age: 34,
          birth: { date: "1992-02-05", place: "Mogi das Cruzes", country: "Brazil" },
          nationality: "Brazil",
          height: "175",
          weight: "68",
          number: 10,
          position: "Goalkeeper",
          ...overrides,
        },
      },
    ],
  };
}

interface MockFetchState {
  calls: string[];
  fetchImpl: typeof fetch;
}

function mockFetch(
  body: unknown,
  remaining: string | null = "5000",
  delayMs = 0
): MockFetchState {
  const state: MockFetchState = {
    calls: [],
    fetchImpl: (async (input: string | URL | Request) => {
      state.calls.push(String(input));
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (remaining !== null) headers["x-ratelimit-requests-remaining"] = remaining;
      return new Response(JSON.stringify(body), { status: 200, headers });
    }) as typeof fetch,
  };
  return state;
}

function makeProvider(fetchImpl: typeof fetch, nowMs = NOW_MS, apiKey = TEST_KEY) {
  return new ApiFootballProvider({
    apiKey,
    fetchImpl,
    nowFn: () => nowMs,
    cacheRepo: new MemoryFixtureCacheRepository(),
  });
}

function resetGlobals(): void {
  ApiFootballProvider.clearCachesForTesting();
  clearPlayerProfileInFlightForTesting();
}

function successBody(body: unknown): PlayerProfileSuccessBody {
  const b = body as PlayerProfileSuccessBody;
  assert.equal(b.success, true);
  return b;
}

test("parseApiFootballPlayerNumericId accepts only af-p-<digits>", () => {
  assert.equal(parseApiFootballPlayerNumericId("af-p-276"), 276);
  assert.equal(parseApiFootballPlayerNumericId("p-son"), null);
  assert.equal(parseApiFootballPlayerNumericId("af-p-Team-0"), null);
  assert.equal(parseApiFootballPlayerNumericId("af-p-0"), null);
  assert.equal(parseApiFootballPlayerNumericId("af-p-12x"), null);
});

test("parseHeightCm reads observed and unit-suffixed formats", () => {
  assert.equal(parseHeightCm("175"), 175);
  assert.equal(parseHeightCm("182 cm"), 182);
  assert.equal(parseHeightCm("182cm"), 182);
  assert.equal(parseHeightCm(""), null);
  assert.equal(parseHeightCm(null), null);
  assert.equal(parseHeightCm("6'1\""), null);
  assert.equal(parseHeightCm("999"), null);
  assert.equal(parseHeightCm("100"), null);
});

test("computeAgeKst counts completed years on the Seoul calendar date", () => {
  // 2026-06-14 15:30 UTC is 2026-06-15 00:30 KST: birthday reached in Seoul only.
  const kstBirthday = new Date(Date.UTC(2026, 5, 14, 15, 30));
  assert.equal(computeAgeKst("2000-06-15", kstBirthday), 26);
  // 14:59 UTC is still 2026-06-14 23:59 KST: day before the birthday.
  assert.equal(computeAgeKst("2000-06-15", new Date(Date.UTC(2026, 5, 14, 14, 59))), 25);
  // After the birthday.
  assert.equal(computeAgeKst("2000-06-15", new Date(Date.UTC(2026, 8, 1))), 26);
});

test("computeAgeKst handles Feb 29 birthdays and rejects invalid dates", () => {
  const feb28Kst = new Date(Date.UTC(2027, 1, 28, 0, 0));
  const mar1Kst = new Date(Date.UTC(2027, 2, 1, 0, 0));
  assert.equal(computeAgeKst("2004-02-29", feb28Kst), 22);
  assert.equal(computeAgeKst("2004-02-29", mar1Kst), 23);
  assert.equal(computeAgeKst("2004-02-29", new Date(Date.UTC(2028, 1, 29, 0, 0))), 24);
  assert.equal(computeAgeKst("2003-02-29"), null);
  assert.equal(computeAgeKst("2000-13-01"), null);
  assert.equal(computeAgeKst("not-a-date"), null);
  assert.equal(computeAgeKst("1850-01-01"), null);
  assert.equal(computeAgeKst("2030-01-01", new Date(NOW_MS)), null);
  assert.equal(computeAgeKst(null), null);
});

test("resolveNationalityLabel localizes known countries and keeps unknown English names", () => {
  assert.equal(resolveNationalityLabel("Brazil"), "브라질");
  assert.equal(resolveNationalityLabel("Korea Republic"), "대한민국");
  assert.equal(resolveNationalityLabel("South-Korea"), "대한민국");
  assert.equal(resolveNationalityLabel("  Saudi   Arabia "), "사우디아라비아");
  assert.equal(resolveNationalityLabel("Curaçao"), "Curaçao");
  assert.equal(resolveNationalityLabel(""), null);
  assert.equal(resolveNationalityLabel(null), null);
});

test("extractPlayerProfileFields ignores position and handles empty responses", () => {
  const fields = extractPlayerProfileFields(profilePayload().response);
  assert.deepEqual(fields, {
    heightCm: 175,
    birthDate: "1992-02-05",
    nationality: "Brazil",
  });
  assert.equal("position" in (fields ?? {}), false);
  assert.equal(extractPlayerProfileFields([]), null);
});

test("fetchPlayerProfile calls /players/profiles and records the remaining-quota header", async () => {
  resetGlobals();
  const mock = mockFetch(profilePayload(), "71");
  const result = await makeProvider(mock.fetchImpl).fetchPlayerProfile(276);
  assert.deepEqual(result, {
    status: "FOUND",
    fields: { heightCm: 175, birthDate: "1992-02-05", nationality: "Brazil" },
  });
  assert.equal(mock.calls.length, 1);
  assert.ok(mock.calls[0].endsWith("/players/profiles?player=276"));
  assert.equal(getApiFootballRemainingQuota(NOW_MS), 71);
  // A new UTC day forgets yesterday's remaining count.
  assert.equal(getApiFootballRemainingQuota(NOW_MS + DAY_MS), null);
});

test("fetchPlayerProfile returns NOT_FOUND for an empty response", async () => {
  resetGlobals();
  const mock = mockFetch({ errors: [], results: 0, response: [] });
  const result = await makeProvider(mock.fetchImpl).fetchPlayerProfile(999999);
  assert.deepEqual(result, { status: "NOT_FOUND" });
});

test("fetchPlayerProfile stops below 1000 remaining calls", async () => {
  resetGlobals();
  // A fixture-style call reports 999 remaining calls.
  const low = mockFetch(profilePayload(), "999");
  const provider = makeProvider(low.fetchImpl);
  await provider.fetchPlayerProfile(276);
  assert.equal(low.calls.length, 1);
  const second = await provider.fetchPlayerProfile(277);
  assert.deepEqual(second, { status: "SKIPPED", reason: "LOW_REMAINING_QUOTA" });
  assert.equal(low.calls.length, 1);
});

test("fetchPlayerProfile still calls with exactly 1000 remaining calls", async () => {
  resetGlobals();
  const mock = mockFetch(profilePayload(), "1000");
  const provider = makeProvider(mock.fetchImpl);
  await provider.fetchPlayerProfile(276);
  const second = await provider.fetchPlayerProfile(277);
  assert.equal(second.status, "FOUND");
  assert.equal(mock.calls.length, 2);
});

test("fetchPlayerProfile enforces the daily cap from stored rows and in-process attempts", async () => {
  resetGlobals();
  const mock = mockFetch(profilePayload());
  const provider = makeProvider(mock.fetchImpl);
  const blocked = await provider.fetchPlayerProfile(276, {
    persistedFetchesToday: PLAYER_PROFILE_DAILY_CALL_LIMIT,
  });
  assert.deepEqual(blocked, { status: "SKIPPED", reason: "DAILY_LIMIT" });
  assert.equal(mock.calls.length, 0);

  for (let i = 0; i < PLAYER_PROFILE_DAILY_CALL_LIMIT; i += 1) {
    await provider.fetchPlayerProfile(1000 + i, { persistedFetchesToday: 0 });
  }
  assert.equal(mock.calls.length, PLAYER_PROFILE_DAILY_CALL_LIMIT);
  const capped = await provider.fetchPlayerProfile(2000, { persistedFetchesToday: 0 });
  assert.deepEqual(capped, { status: "SKIPPED", reason: "DAILY_LIMIT" });
  assert.equal(mock.calls.length, PLAYER_PROFILE_DAILY_CALL_LIMIT);

  // The cap resets on the next UTC day.
  const nextDay = await makeProvider(mock.fetchImpl, NOW_MS + DAY_MS).fetchPlayerProfile(2000);
  assert.equal(nextDay.status, "FOUND");
});

test("profile limits follow the Pro plan", () => {
  assert.equal(PLAYER_PROFILE_MIN_REMAINING_QUOTA, 1000);
  assert.equal(PLAYER_PROFILE_DAILY_CALL_LIMIT, 1000);
});

test("fetchPlayerProfile skips without an API key", async () => {
  resetGlobals();
  const mock = mockFetch(profilePayload());
  const result = await makeProvider(mock.fetchImpl, NOW_MS, "").fetchPlayerProfile(276);
  assert.deepEqual(result, { status: "SKIPPED", reason: "NOT_CONFIGURED" });
  assert.equal(mock.calls.length, 0);
});

test("MemoryPlayerProfileRepository counts fetches since a day start", async () => {
  const repo = new MemoryPlayerProfileRepository();
  const dayStart = Date.UTC(2026, 11, 16);
  for (const [id, at] of [
    [1, dayStart - 1],
    [2, dayStart],
    [3, dayStart + 5000],
  ] as const) {
    await repo.saveProfile(
      buildPlayerProfileRecord({
        playerId: `af-p-${id}`,
        externalPlayerId: id,
        fields: null,
        fetchedAtMs: at,
      })
    );
  }
  assert.equal(await repo.countFetchedSince(dayStart), 2);
});

test("parsePlayerProfileIdParam rejects malformed ids", () => {
  assert.equal(parsePlayerProfileIdParam("af-p-276").ok, true);
  assert.equal(parsePlayerProfileIdParam("p-son").ok, true);
  assert.equal(parsePlayerProfileIdParam("").ok, false);
  assert.equal(parsePlayerProfileIdParam("a b").ok, false);
  assert.equal(parsePlayerProfileIdParam("x".repeat(129)).ok, false);
  assert.equal(parsePlayerProfileIdParam(42).ok, false);
});

test("handler returns 400 for an invalid id", async () => {
  resetGlobals();
  const mock = mockFetch(profilePayload());
  const res = await handlePlayerProfileRequest("bad id/../", {
    repo: new MemoryPlayerProfileRepository(),
    fetcher: makeProvider(mock.fetchImpl),
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.success, false);
  assert.equal(mock.calls.length, 0);
});

test("handler answers UNSUPPORTED for curated and non-numeric ids without calling upstream", async () => {
  resetGlobals();
  const mock = mockFetch(profilePayload());
  for (const id of ["p-son", "af-p-Team-0"]) {
    const res = await handlePlayerProfileRequest(id, {
      repo: new MemoryPlayerProfileRepository(),
      fetcher: makeProvider(mock.fetchImpl),
    });
    assert.equal(res.status, 200);
    const body = successBody(res.body);
    assert.equal(body.status, "UNSUPPORTED");
    assert.equal(body.profile, null);
  }
  assert.equal(mock.calls.length, 0);
});

test("handler falls back softly without an API key", async () => {
  resetGlobals();
  const mock = mockFetch(profilePayload());
  const res = await handlePlayerProfileRequest("af-p-276", {
    repo: new MemoryPlayerProfileRepository(),
    fetcher: makeProvider(mock.fetchImpl, NOW_MS, ""),
  });
  assert.equal(res.status, 200);
  const body = successBody(res.body);
  assert.equal(body.status, "UNAVAILABLE");
  assert.equal(body.reason, "NOT_CONFIGURED");
  assert.equal(body.profile, null);
  assert.equal(mock.calls.length, 0);
});

test("handler stores a found profile for 180 days and serves it from cache", async () => {
  resetGlobals();
  const repo = new MemoryPlayerProfileRepository();
  const mock = mockFetch(profilePayload());
  let nowMs = NOW_MS;
  const deps = {
    repo,
    fetcher: makeProvider(mock.fetchImpl),
    nowFn: () => nowMs,
  };

  const first = successBody((await handlePlayerProfileRequest("af-p-276", deps)).body);
  assert.equal(first.status, "FOUND");
  assert.equal(first.source, "upstream");
  assert.deepEqual(first.profile, {
    heightCm: 175,
    birthDate: "1992-02-05",
    ageKst: 34,
    nationality: "Brazil",
    nationalityLabel: "브라질",
  });
  const stored = await repo.getProfile("af-p-276");
  assert.equal(stored?.expiresAt, NOW_MS + PLAYER_PROFILE_TTL_DAYS * DAY_MS);

  nowMs = NOW_MS + (PLAYER_PROFILE_TTL_DAYS - 1) * DAY_MS;
  const cached = successBody((await handlePlayerProfileRequest("af-p-276", deps)).body);
  assert.equal(cached.source, "cache");
  assert.equal(mock.calls.length, 1);

  nowMs = NOW_MS + PLAYER_PROFILE_TTL_DAYS * DAY_MS + 1;
  const refetched = successBody((await handlePlayerProfileRequest("af-p-276", deps)).body);
  assert.equal(refetched.source, "upstream");
  assert.equal(mock.calls.length, 2);
});

test("handler negative-caches a missing profile for 30 days, then retries", async () => {
  resetGlobals();
  const repo = new MemoryPlayerProfileRepository();
  const mock = mockFetch({ errors: [], results: 0, response: [] });
  let nowMs = NOW_MS;
  const deps = { repo, fetcher: makeProvider(mock.fetchImpl), nowFn: () => nowMs };

  const first = successBody((await handlePlayerProfileRequest("af-p-555", deps)).body);
  assert.equal(first.status, "NOT_FOUND");
  assert.equal(first.profile, null);
  const stored = await repo.getProfile("af-p-555");
  assert.equal(stored?.notFound, true);
  assert.equal(stored?.expiresAt, NOW_MS + PLAYER_PROFILE_NOT_FOUND_TTL_DAYS * DAY_MS);

  nowMs = NOW_MS + (PLAYER_PROFILE_NOT_FOUND_TTL_DAYS - 1) * DAY_MS;
  const cached = successBody((await handlePlayerProfileRequest("af-p-555", deps)).body);
  assert.equal(cached.status, "NOT_FOUND");
  assert.equal(cached.source, "cache");
  assert.equal(mock.calls.length, 1);

  nowMs = NOW_MS + PLAYER_PROFILE_NOT_FOUND_TTL_DAYS * DAY_MS + 1;
  await handlePlayerProfileRequest("af-p-555", deps);
  assert.equal(mock.calls.length, 2);
});

test("handler merges concurrent requests for one player into a single upstream call", async () => {
  resetGlobals();
  const repo = new MemoryPlayerProfileRepository();
  const mock = mockFetch(profilePayload(), "5000", 20);
  const deps = { repo, fetcher: makeProvider(mock.fetchImpl) };
  const results = await Promise.all(
    Array.from({ length: 5 }, () => handlePlayerProfileRequest("af-p-276", deps))
  );
  assert.equal(mock.calls.length, 1);
  for (const res of results) {
    assert.equal(successBody(res.body).status, "FOUND");
  }
});

test("handler serves an expired profile when the refetch is blocked", async () => {
  resetGlobals();
  const repo = new MemoryPlayerProfileRepository();
  await repo.saveProfile(
    buildPlayerProfileRecord({
      playerId: "af-p-276",
      externalPlayerId: 276,
      fields: { heightCm: 175, birthDate: "1992-02-05", nationality: "Brazil" },
      fetchedAtMs: NOW_MS - (PLAYER_PROFILE_TTL_DAYS + 1) * DAY_MS,
    })
  );
  const mock = mockFetch(profilePayload());
  const res = await handlePlayerProfileRequest("af-p-276", {
    repo,
    fetcher: makeProvider(mock.fetchImpl, NOW_MS, ""),
    nowFn: () => NOW_MS,
  });
  const body = successBody(res.body);
  assert.equal(body.status, "FOUND");
  assert.equal(body.source, "cache");
  assert.equal(body.profile?.heightCm, 175);
});

test("handler treats upstream errors as unavailable", async () => {
  resetGlobals();
  const failing = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  const res = await handlePlayerProfileRequest("af-p-276", {
    repo: new MemoryPlayerProfileRepository(),
    fetcher: makeProvider(failing),
  });
  const body = successBody(res.body);
  assert.equal(body.status, "UNAVAILABLE");
  assert.equal(body.reason, "UPSTREAM_ERROR");
});
