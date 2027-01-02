import test, { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getTableName } from "drizzle-orm";
import {
  getDb,
  isDatabaseConfigured,
} from "../src/db/index.ts";
import {
  fixturesCache,
  holdings,
  ledgerEntries,
  squadComments,
  squadPosts,
  squadSlots,
  users,
} from "../src/db/schema.ts";
import {
  MemoryFixtureCacheRepository,
  PostgresFixtureCacheRepository,
  dateCacheKey,
  deriveDateMatchesStatus,
  deriveSingleFixtureStatus,
  fixtureDetailCacheKey,
  getDateListExpiryMs,
  getDefaultFixtureCacheRepository,
  type FixtureCacheRepository,
} from "../src/lib/repositories/fixtureCacheRepository.ts";
import {
  ApiFootballProvider,
  CACHE_TTL_MS,
  type ApiFootballRawFixtureItem,
} from "../src/lib/providers/index.ts";
import { getLiveRefreshMs } from "../src/lib/providers/refreshPlan.ts";
import type { Match } from "../src/types/index.ts";
import { referenceMatch } from "./support/matchPricingFixture.ts";
import { MemoryDrizzleDb } from "./support/memoryDrizzleDb.ts";

const LIVE_REFRESH_MS = getLiveRefreshMs(null)!;

function createFullFtFixturePayload(fixtureId: number): ApiFootballRawFixtureItem {
  return {
    fixture: {
      id: fixtureId,
      date: "2026-11-22T15:00:00+00:00",
      status: { short: "FT", elapsed: 90 },
    },
    league: { id: 39, name: "Premier League", country: "England" },
    teams: {
      home: { id: 42, name: "Arsenal" },
      away: { id: 40, name: "Liverpool" },
    },
    goals: { home: 2, away: 1 },
    lineups: [
      {
        team: { id: 42, name: "Arsenal" },
        coach: { id: 10, name: "Mikel Arteta" },
        formation: "4-3-3",
        startXI: [
          { player: { id: 1001, name: "David Raya", number: 22, pos: "G", grid: "1:1" } },
          { player: { id: 1002, name: "Bukayo Saka", number: 7, pos: "F", grid: "4:3" } },
          { player: { id: 1003, name: "Martin Odegaard", number: 8, pos: "M", grid: "3:3" } },
        ],
        substitutes: [
          { player: { id: 1004, name: "Leandro Trossard", number: 19, pos: "F", grid: null } },
        ],
      },
      {
        team: { id: 40, name: "Liverpool" },
        coach: { id: 20, name: "Arne Slot" },
        formation: "4-2-3-1",
        startXI: [
          { player: { id: 2001, name: "Alisson Becker", number: 1, pos: "G", grid: "1:1" } },
          { player: { id: 2002, name: "Mohamed Salah", number: 11, pos: "F", grid: "4:3" } },
        ],
        substitutes: [
          { player: { id: 2003, name: "Cody Gakpo", number: 18, pos: "F", grid: null } },
        ],
      },
    ],
    events: [
      {
        time: { elapsed: 31, extra: null },
        team: { id: 42, name: "Arsenal" },
        player: { id: 1002, name: "Bukayo Saka" },
        assist: { id: 1003, name: "Martin Odegaard" },
        type: "Goal",
        detail: "Normal Goal",
      },
      {
        time: { elapsed: 74, extra: null },
        team: { id: 42, name: "Arsenal" },
        player: { id: 1002, name: "Bukayo Saka" },
        assist: { id: 1004, name: "Leandro Trossard" },
        type: "subst",
        detail: "Substitution 1",
      },
    ],
    players: [
      {
        team: { id: 42, name: "Arsenal" },
        players: [
          {
            player: { id: 1001, name: "David Raya" },
            statistics: [
              {
                games: { minutes: 90, rating: "7.9", captain: false },
                goals: { saves: 5 },
                passes: { total: 34, accuracy: "29" },
              },
            ],
          },
          {
            player: { id: 1003, name: "Martin Odegaard" },
            statistics: [
              {
                games: { minutes: 90, rating: "8.4", captain: true },
                goals: { assists: 1 },
                passes: { total: 68, key: 4, accuracy: "62" },
              },
            ],
          },
        ],
      },
    ],
  };
}

test("1. Unset DATABASE_URL safely falls back to in-memory cache repository without DB connection errors", async () => {
  assert.equal(isDatabaseConfigured(undefined), false);
  assert.equal(isDatabaseConfigured(""), false);
  assert.equal(isDatabaseConfigured("   "), false);
  assert.equal(isDatabaseConfigured("https://example.com"), false);
  assert.equal(
    isDatabaseConfigured("postgresql://user:pass@aws-0.pooler.supabase.com:6543/postgres"),
    true
  );

  assert.equal(getDb(undefined), null);
  assert.equal(getDb(""), null);

  const fallbackRepo = getDefaultFixtureCacheRepository(undefined);
  assert.equal(fallbackRepo.kind, "memory");

  // Confirm ApiFootballProvider works cleanly with default repository when DATABASE_URL is absent
  const prevDbUrl = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  ApiFootballProvider.clearCachesForTesting();
  try {
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      fetchCalls += 1;
      const url = String(input);
      if (url.includes("/fixtures?date=")) {
        return new Response(
          JSON.stringify({
            errors: [],
            response: [createFullFtFixturePayload(1558001)],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ errors: [], response: [] }), {
        status: 200,
      });
    };

    const provider = new ApiFootballProvider({
      apiKey: "valid-api_key-1234567890",
      fetchImpl: mockFetch,
    });

    const first = await provider.getMatchesByDate("2026-11-22");
    assert.equal(first.fromCache, false);
    assert.equal(first.matches.length, 1);
    assert.equal(fetchCalls, 1);

    const second = await provider.getMatchesByDate("2026-11-22");
    assert.equal(second.fromCache, true);
    assert.equal(fetchCalls, 1);
  } finally {
    ApiFootballProvider.clearCachesForTesting();
    if (prevDbUrl !== undefined) {
      process.env.DATABASE_URL = prevDbUrl;
    }
  }
});

test("2. DB cache hit serves permanently retained FT fixture (lineups, events, stats) with 0 external API calls even after memory clear and 30 days", async () => {
  ApiFootballProvider.clearCachesForTesting();
  const persistentDbRepo = new MemoryFixtureCacheRepository();
  let nowMs = 1_750_000_000_000;
  let fetchCalls = 0;

  const mockFetchInitial: typeof fetch = async (input) => {
    fetchCalls += 1;
    const url = String(input);
    if (url.includes("/fixtures?date=2026-11-22")) {
      return new Response(
        JSON.stringify({
          errors: [],
          response: [
            {
              fixture: {
                id: 1558001,
                date: "2026-11-22T15:00:00+00:00",
                status: { short: "FT", elapsed: 90 },
              },
              league: { id: 39, name: "Premier League", country: "England" },
              teams: {
                home: { id: 42, name: "Arsenal" },
                away: { id: 40, name: "Liverpool" },
              },
              goals: { home: 2, away: 1 },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.includes("/fixtures?id=1558001")) {
      return new Response(
        JSON.stringify({
          errors: [],
          response: [createFullFtFixturePayload(1558001)],
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ errors: [], response: [] }), {
      status: 200,
    });
  };

  const coldProvider1 = new ApiFootballProvider({
    apiKey: "valid-api_key-1234567890",
    fetchImpl: mockFetchInitial,
    nowFn: () => nowMs,
    cacheRepo: persistentDbRepo,
  });

  // Step 1: Initial cold fetch hits upstream (date + single detail) and persists permanently to DB cache
  const initial = await coldProvider1.getMatchesByDate("2026-11-22");
  assert.equal(initial.fromCache, false);
  assert.equal(initial.matches.length, 1);
  assert.equal(fetchCalls, 2);

  // Verify permanent FT retention (`expiresAtMs === null`) in DB repository for both date list & single fixture
  const savedDate = await persistentDbRepo.getMatchesByDate("2026-11-22", nowMs);
  assert.ok(savedDate);
  assert.equal(savedDate?.status, "FT");
  assert.equal(savedDate?.expiresAtMs, null);

  const savedFixture = await persistentDbRepo.getFixtureDetail(1558001, nowMs);
  assert.ok(savedFixture);
  assert.equal(savedFixture?.status, "FT");
  assert.equal(savedFixture?.expiresAtMs, null);

  // Step 2: Simulate server cold restart (clear all static memory caches) + jump 30 days ahead
  ApiFootballProvider.clearCachesForTesting();
  nowMs += 30 * 24 * 60 * 60 * 1000;

  let unexpectedExternalCalls = 0;
  const forbiddenFetch: typeof fetch = async () => {
    unexpectedExternalCalls += 1;
    throw new Error("External API must NOT be called for permanently cached FT fixture");
  };

  const restartedProvider = new ApiFootballProvider({
    apiKey: "valid-api_key-1234567890",
    fetchImpl: forbiddenFetch,
    nowFn: () => nowMs,
    cacheRepo: persistentDbRepo,
  });

  // Step 3: Both date lookup and single-fixture detail hit DB cache with 0 external calls
  const fromDbDate = await restartedProvider.getMatchesByDate("2026-11-22");
  assert.equal(fromDbDate.fromCache, true);
  assert.equal(fromDbDate.staleFallback, false);
  assert.equal(unexpectedExternalCalls, 0);

  const match = fromDbDate.matches[0];
  assert.equal(match.status, "FT");
  assert.equal(match.homeManager, "Mikel Arteta");
  assert.equal(match.homeTeam.lineup?.length, 3);
  assert.equal(match.homeTeam.bench?.length, 1);
  assert.equal(match.events?.length, 4); // GOAL + ASSIST + SUB_OUT + SUB_IN
  assert.ok(match.events?.every((e) => e.source === "REAL"));

  const odegaard = match.homeTeam.lineup?.find((p) => p.id === "af-p-1003");
  assert.equal(odegaard?.passesTotal, 68);
  assert.equal(odegaard?.keyPasses, 4);
  assert.equal(odegaard?.passAccuracy, 62);
  assert.equal(odegaard?.rating, 8.4);
  assert.equal(odegaard?.isCaptain, true);

  const raya = match.homeTeam.lineup?.find((p) => p.id === "af-p-1001");
  assert.equal(raya?.saves, 5);

  // Clear memory again and verify fetchFixtureDetail also serves from DB cache with 0 external calls
  ApiFootballProvider.clearCachesForTesting();
  const fromDbDetail = await restartedProvider.fetchFixtureDetail(1558001);
  assert.equal(fromDbDetail.fromCache, true);
  assert.equal(fromDbDetail.match?.id, "af-1558001");
  assert.equal(fromDbDetail.match?.homeTeam.lineup?.length, 3);
  assert.equal(unexpectedExternalCalls, 0);

  ApiFootballProvider.clearCachesForTesting();
});

test("2b. A finished detail without a known score is requested again", async () => {
  ApiFootballProvider.clearCachesForTesting();
  const cacheRepo = new MemoryFixtureCacheRepository();
  const complete = createFullFtFixturePayload(1558002);
  let nowMs = 1_750_000_000_000;
  let response: object = { ...complete, goals: { home: null, away: null }, score: undefined };
  const provider = new ApiFootballProvider({
    apiKey: "valid-api_key-1234567890",
    fetchImpl: async () => new Response(JSON.stringify({ errors: [], response: [response] })),
    nowFn: () => nowMs,
    cacheRepo,
  });
  await provider.fetchFixtureDetail(1558002);
  const first = await cacheRepo.getStaleFixtureDetail(1558002);
  assert.equal(first?.match.status, "FT");
  assert.notEqual(first?.expiresAtMs, null);
  // Date lists and final rankings wait for a detail with this mark.
  assert.equal(first?.match.detailFetched, false);

  response = complete;
  nowMs += 30 * 60_000;
  const { match, fromCache } = await provider.fetchFixtureDetail(1558002);
  assert.equal(fromCache, false);
  assert.equal(match?.homeTeam.score, 2);
  const last = await cacheRepo.getStaleFixtureDetail(1558002);
  assert.deepEqual([last?.expiresAtMs, last?.match.detailFetched], [null, true]);
  ApiFootballProvider.clearCachesForTesting();
});

test("3. LIVE/PRE caches expire by TTL, trigger re-fetch, reuse already-FT DB details, and upgrade to permanent retention upon FT", async () => {
  ApiFootballProvider.clearCachesForTesting();
  const dbRepo = new MemoryFixtureCacheRepository();
  let nowMs = Date.UTC(2026, 10, 24, 13);
  let phase: "LIVE" | "FT" = "LIVE";
  const requestedUrls: string[] = [];

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    requestedUrls.push(url);

    if (url.includes("/fixtures?date=2026-11-24")) {
      return new Response(
        JSON.stringify({
          errors: [],
          response: [
            {
              fixture: {
                id: 9001,
                date: "2026-11-24T12:30:00+00:00",
                status: { short: "FT", elapsed: 90 },
              },
              league: { id: 39, name: "Premier League", country: "England" },
              teams: {
                home: { id: 42, name: "Arsenal" },
                away: { id: 40, name: "Liverpool" },
              },
              goals: { home: 2, away: 1 },
            },
            {
              fixture: {
                id: 9002,
                date: "2026-11-24T15:00:00+00:00",
                status:
                  phase === "LIVE"
                    ? { short: "1H", elapsed: 28 }
                    : { short: "FT", elapsed: 90 },
              },
              league: { id: 39, name: "Premier League", country: "England" },
              teams: {
                home: { id: 50, name: "Manchester City" },
                away: { id: 49, name: "Chelsea" },
              },
              goals: phase === "LIVE" ? { home: 1, away: 0 } : { home: 3, away: 1 },
            },
          ],
        }),
        { status: 200 }
      );
    }

    if (url.includes("/fixtures?ids=")) {
      const idsPart = url.split("ids=")[1]?.split("&")[0] ?? "";
      const ids = idsPart.split("-").map(Number);
      return new Response(
        JSON.stringify({
          errors: [],
          response: ids.map((id) => {
            if (id === 9001) return createFullFtFixturePayload(9001);
            return {
              fixture: {
                id: 9002,
                date: "2026-11-24T15:00:00+00:00",
                status:
                  phase === "LIVE"
                    ? { short: "1H", elapsed: 28 }
                    : { short: "FT", elapsed: 90 },
              },
              league: { id: 39, name: "Premier League", country: "England" },
              teams: {
                home: { id: 50, name: "Manchester City" },
                away: { id: 49, name: "Chelsea" },
              },
              goals: phase === "LIVE" ? { home: 1, away: 0 } : { home: 3, away: 1 },
              lineups: [
                {
                  team: { id: 50, name: "Manchester City" },
                  formation: "4-3-3",
                  startXI: [
                    { player: { id: 5001, name: "Erling Haaland", number: 9, pos: "F", grid: "4:2" } },
                  ],
                  substitutes: [],
                },
              ],
              events: [],
            };
          }),
        }),
        { status: 200 }
      );
    }

    if (url.includes("/fixtures?id=9002")) {
      return new Response(
        JSON.stringify({
          errors: [],
          response: [
            {
              fixture: {
                id: 9002,
                date: "2026-11-24T15:00:00+00:00",
                status: { short: "FT", elapsed: 90 },
              },
              league: { id: 39, name: "Premier League", country: "England" },
              teams: {
                home: { id: 50, name: "Manchester City" },
                away: { id: 49, name: "Chelsea" },
              },
              goals: { home: 3, away: 1 },
              lineups: [
                {
                  team: { id: 50, name: "Manchester City" },
                  formation: "4-3-3",
                  startXI: [
                    { player: { id: 5001, name: "Erling Haaland", number: 9, pos: "F", grid: "4:2" } },
                  ],
                  substitutes: [],
                },
              ],
              events: [
                {
                  time: { elapsed: 82 },
                  team: { id: 50, name: "Manchester City" },
                  player: { id: 5001, name: "Erling Haaland" },
                  type: "Goal",
                  detail: "Normal Goal",
                },
              ],
            },
          ],
        }),
        { status: 200 }
      );
    }

    return new Response(JSON.stringify({ errors: [], response: [] }), {
      status: 200,
    });
  };

  const provider = new ApiFootballProvider({
    apiKey: "valid-api_key-1234567890",
    fetchImpl: mockFetch,
    nowFn: () => nowMs,
    cacheRepo: dbRepo,
  });

  // 1) Initial fetch while 9001=FT and 9002=LIVE
  const first = await provider.getMatchesByDate("2026-11-24");
  assert.equal(first.fromCache, false);
  assert.equal(first.matches.length, 2);

  const liveDateRec = await dbRepo.getMatchesByDate("2026-11-24", nowMs);
  assert.equal(liveDateRec?.status, "LIVE");
  assert.equal(liveDateRec && getDateListExpiryMs(liveDateRec, nowMs), nowMs + CACHE_TTL_MS.DATE_LIST);

  const ftFixtureRec = await dbRepo.getFixtureDetail(9001, nowMs);
  assert.equal(ftFixtureRec?.status, "FT");
  assert.equal(ftFixtureRec?.expiresAtMs, null);

  const liveFixtureRec = await dbRepo.getFixtureDetail(9002, nowMs);
  assert.equal(liveFixtureRec?.status, "LIVE");
  assert.equal(liveFixtureRec?.expiresAtMs, nowMs + LIVE_REFRESH_MS);

  // 2) Clear memory cache; before the live detail is due, DB cache serves directly with 0 new requests
  ApiFootballProvider.clearCachesForTesting();
  nowMs += LIVE_REFRESH_MS - 1;
  const countBeforeDbHit = requestedUrls.length;
  const second = await provider.getMatchesByDate("2026-11-24");
  assert.equal(second.fromCache, true);
  assert.equal(requestedUrls.length, countBeforeDbHit);

  // 3) Advance past the list TTL, clear memory cache, and transition 9002 -> FT
  ApiFootballProvider.clearCachesForTesting();
  nowMs += CACHE_TTL_MS.DATE_LIST + 5_000;
  phase = "FT";
  requestedUrls.length = 0;

  const third = await provider.getMatchesByDate("2026-11-24");
  assert.equal(third.fromCache, false);
  assert.equal(third.matches.length, 2);
  assert.equal(third.matches[1].status, "FT");
  assert.equal(third.matches[1].homeTeam.score, 3);
  assert.equal(third.matches[1].awayTeam.score, 1);

  // Crucial quota saving: 9001 was reused from DB cache, so detail was ONLY fetched for 9002!
  assert.equal(requestedUrls.length, 2);
  assert.ok(requestedUrls[0].includes("/fixtures?date=2026-11-24"));
  assert.ok(requestedUrls[1].includes("/fixtures?id=9002"));
  assert.ok(!requestedUrls.some((u) => u.includes("9001")));

  // Both 9002 and the date list are now permanently retained (`expiresAtMs === null`)
  const upgradedDateRec = await dbRepo.getMatchesByDate("2026-11-24", nowMs);
  assert.equal(upgradedDateRec?.status, "FT");
  assert.equal(upgradedDateRec?.expiresAtMs, null);

  const upgradedFixtureRec = await dbRepo.getFixtureDetail(9002, nowMs);
  assert.equal(upgradedFixtureRec?.status, "FT");
  assert.equal(upgradedFixtureRec?.expiresAtMs, null);

  // Verify PRE fixture TTL expiration as well
  let preCalls = 0;
  const preFetch: typeof fetch = async () => {
    preCalls += 1;
    return new Response(
      JSON.stringify({
        errors: [],
        response: [
          {
            fixture: {
              id: 9500,
              date: "2026-11-25T19:00:00+00:00",
              status: { short: "NS", elapsed: null },
            },
            league: { id: 39, name: "Premier League", country: "England" },
            teams: {
              home: { id: 42, name: "Arsenal" },
              away: { id: 49, name: "Chelsea" },
            },
            goals: { home: null, away: null },
          },
        ],
      }),
      { status: 200 }
    );
  };
  const preProvider = new ApiFootballProvider({
    apiKey: "valid-api_key-1234567890",
    fetchImpl: preFetch,
    nowFn: () => nowMs,
    cacheRepo: dbRepo,
  });
  await preProvider.fetchFixtureDetail(9500);
  assert.equal(preCalls, 1);
  const preRec = await dbRepo.getFixtureDetail(9500, nowMs);
  assert.equal(preRec?.status, "PRE");
  assert.equal(preRec?.expiresAtMs, nowMs + CACHE_TTL_MS.PRE_LINEUPS);

  ApiFootballProvider.clearCachesForTesting();
  nowMs += CACHE_TTL_MS.PRE_LINEUPS + 1_000;
  await preProvider.fetchFixtureDetail(9500);
  assert.equal(preCalls, 2);

  ApiFootballProvider.clearCachesForTesting();
});

test("4. Expired DB snapshot still acts as staleFallback during 429 rate-limit after memory restart", async () => {
  ApiFootballProvider.clearCachesForTesting();
  const dbRepo = new MemoryFixtureCacheRepository();
  let nowMs = 1_770_000_000_000;
  let rateLimited = false;

  const mockFetch: typeof fetch = async () => {
    if (rateLimited) {
      return new Response(JSON.stringify({ message: "Too Many Requests" }), {
        status: 429,
      });
    }
    return new Response(
      JSON.stringify({
        errors: [],
        response: [
          {
            fixture: {
              id: 9901,
              date: "2026-11-26T15:00:00+00:00",
              status: { short: "1H", elapsed: 15 },
            },
            league: { id: 39, name: "Premier League", country: "England" },
            teams: {
              home: { id: 40, name: "Liverpool" },
              away: { id: 50, name: "Manchester City" },
            },
            goals: { home: 0, away: 0 },
            lineups: [
              {
                team: { id: 40, name: "Liverpool" },
                formation: "4-3-3",
                startXI: [
                  { player: { id: 301, name: "Mohamed Salah", number: 11, pos: "F" } },
                ],
                substitutes: [],
              },
            ],
            events: [],
          },
        ],
      }),
      { status: 200 }
    );
  };

  const provider = new ApiFootballProvider({
    apiKey: "valid-api_key-1234567890",
    fetchImpl: mockFetch,
    nowFn: () => nowMs,
    cacheRepo: dbRepo,
  });

  await provider.getMatchesByDate("2026-11-26");

  // Clear memory, expire TTL, trigger 429 -> falls back to stale DB snapshot gracefully
  ApiFootballProvider.clearCachesForTesting();
  nowMs += CACHE_TTL_MS.DATE_LIST + 10_000;
  rateLimited = true;

  const staleRes = await provider.getMatchesByDate("2026-11-26");
  assert.equal(staleRes.fromCache, true);
  assert.equal(staleRes.staleFallback, true);
  assert.equal(staleRes.matches.length, 1);
  assert.equal(staleRes.matches[0].id, "af-9901");

  ApiFootballProvider.clearCachesForTesting();
});

test("5. Core Drizzle PostgreSQL domain schema defines all 7 Phase 1-3 tables and status helpers", () => {
  assert.equal(getTableName(fixturesCache), "fixtures_cache");
  assert.equal(getTableName(users), "users");
  assert.equal(getTableName(holdings), "holdings");
  assert.equal(getTableName(ledgerEntries), "ledger_entries");
  assert.equal(getTableName(squadPosts), "squad_posts");
  assert.equal(getTableName(squadSlots), "squad_slots");
  assert.equal(getTableName(squadComments), "squad_comments");

  assert.equal(deriveDateMatchesStatus([]), "PRE");
  assert.equal(
    deriveSingleFixtureStatus({
      id: "af-1",
      leagueId: "pl-2021",
      leagueName: "프리미어리그",
      leagueCountry: "잉글랜드",
      status: "FT",
      kickoffTime: "종료",
      homeTeam: { id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107", formation: "4-3-3" },
      awayTeam: { id: "liv", name: "Liverpool", shortName: "LIV", color: "#C8102E", formation: "4-3-3" },
    }),
    "FT"
  );
});

describe("atomic writes", () => {
  const T0 = Date.UTC(2026, 11, 26, 15);
  const SECOND = 1_000;
  const DATE = "2026-12-27";
  /** 20:00 UTC on 2026-12-26 is 05:00 on 2026-12-27 in Korea. */
  const UTC_KICKOFF = "2026-12-26T20:00:00+00:00";

  const match = (id: number, over: Partial<Match> = {}): Match => ({
    ...referenceMatch(),
    id: `af-${id}`,
    utcDate: UTC_KICKOFF,
    status: "LIVE",
    ...over,
  });
  const listInput = (fetchedAtMs: number, matches: Match[], date = DATE) => ({
    date,
    matches,
    status: deriveDateMatchesStatus(matches),
    fetchedAtMs,
    ttlMs: 35 * SECOND,
  });
  const minutes = (matches: readonly Match[] | null | undefined) =>
    matches?.map(({ minute }) => minute);

  const createPostgres = () => {
    const db = new MemoryDrizzleDb([fixturesCache]);
    return { db, repo: new PostgresFixtureCacheRepository(db.asDb()) };
  };
  const onBoth = (
    name: string,
    run: (repo: FixtureCacheRepository) => Promise<void>
  ) => {
    it(`${name} (memory)`, () => run(new MemoryFixtureCacheRepository()));
    it(`${name} (postgres)`, () => run(createPostgres().repo));
  };

  /** Stores like the provider does: a halt time once stored stays. */
  const store = (repo: FixtureCacheRepository, fetchedAtMs: number, minute: number) =>
    repo.updateFixtureDetail({
      fixtureId: 7,
      fetchedAtMs,
      ttlMs: 35 * SECOND,
      update: (stored) =>
        match(7, {
          minute,
          detailFetchedAtMs: fetchedAtMs,
          haltedAtMs: stored?.haltedAtMs ?? fetchedAtMs,
        }),
    });

  onBoth("stores a detail from what is stored and returns it", async (repo) => {
    const seen: (Match | null)[] = [];
    const save = (fetchedAtMs: number, next: Match, ttlMs: number | null) =>
      repo.updateFixtureDetail({
        fixtureId: 7,
        fetchedAtMs,
        ttlMs,
        update: (stored) => {
          seen.push(stored);
          return next;
        },
      });
    const live = match(7, { minute: 30 });
    const finished = match(7, { status: "FT", minute: 90 });
    assert.deepEqual(await save(T0, live, 35 * SECOND), live);
    assert.deepEqual(await repo.getStaleFixtureDetail(7), {
      fixtureId: 7,
      match: live,
      status: "LIVE",
      fetchedAtMs: T0,
      expiresAtMs: T0 + 35 * SECOND,
    });
    assert.deepEqual(await save(T0 + SECOND, finished, null), finished);
    const stored = await repo.getStaleFixtureDetail(7);
    assert.deepEqual([stored?.status, stored?.expiresAtMs], ["FT", null]);
    assert.deepEqual(seen, [null, live]);
  });

  onBoth("ignores a detail older than the stored one and returns the stored one", async (repo) => {
    await store(repo, T0, 30);
    const before = await repo.getStaleFixtureDetail(7);
    let calls = 0;
    const kept = await repo.updateFixtureDetail({
      fixtureId: 7,
      fetchedAtMs: T0 - 1,
      ttlMs: null,
      update: () => {
        calls += 1;
        return match(7, { minute: 29 });
      },
    });
    assert.equal(kept?.minute, 30);
    assert.equal(calls, 0);
    assert.deepEqual(await repo.getStaleFixtureDetail(7), before);
    assert.equal((await store(repo, T0, 31))?.minute, 31, "the same time is not older");
  });

  for (const [order, times] of [
    ["older first", [T0, T0 + SECOND]],
    ["newer first", [T0 + SECOND, T0]],
  ] as const) {
    onBoth(`two writers without a row end with one halt time, ${order}`, async (repo) => {
      const results = await Promise.all(
        times.map((at) => store(repo, at, at === T0 ? 30 : 31))
      );
      const stored = (await repo.getStaleFixtureDetail(7))?.match;
      assert.equal(stored?.minute, 31);
      assert.equal(stored?.haltedAtMs, times[0], "the first stored halt time stays");
      assert.deepEqual(results.at(-1), stored);
    });
  }

  it("locks the key before it reads, in one transaction per write", async () => {
    const { db, repo } = createPostgres();
    await store(repo, T0, 30);
    await repo.setMatchesByDate(listInput(T0, [match(7)]));
    await repo.patchFixturesInCachedDates([match(7)]);
    assert.deepEqual(db.stats.advisoryLocks, [
      fixtureDetailCacheKey(7),
      dateCacheKey(DATE),
      dateCacheKey(DATE),
    ]);
    assert.equal(db.stats.commits, 3);
  });

  onBoth("patches the list of the Korean date", async (repo) => {
    const boundary = match(8, { utcDate: "2026-12-26T15:00:00+00:00", minute: 1 });
    const evening = match(9, { utcDate: "2026-12-26T14:59:00+00:00", minute: 1 });
    await repo.setMatchesByDate(listInput(T0, [match(7, { minute: 1 }), boundary, evening]));
    await repo.setMatchesByDate(
      listInput(T0, [match(7, { minute: 1 }), boundary, evening], "2026-12-26")
    );
    for (const changed of [match(7), boundary, evening]) {
      await repo.patchFixturesInCachedDates([{ ...changed, minute: 40, detailFetchedAtMs: T0 }]);
    }
    assert.deepEqual(minutes((await repo.getStaleMatchesByDate(DATE))?.matches), [40, 40, 1]);
    assert.deepEqual(
      minutes((await repo.getStaleMatchesByDate("2026-12-26"))?.matches),
      [1, 1, 40]
    );
  });

  const settled = (over: Partial<Match> = {}): Match =>
    match(7, {
      minute: 40,
      detailFetchedAtMs: T0,
      haltedAtMs: T0 - SECOND,
      stoppagePlayed: { firstHalf: 2 },
      pricingFacts: {
        scoringTimeline: [],
        events: [],
        score: { home: 0, away: 0 },
        clock: { phase: "1H", minute: 40 },
      },
      ...over,
    });
  const readList = async (repo: FixtureCacheRepository) =>
    (await repo.getStaleMatchesByDate(DATE))?.matches[0];

  for (const [name, incoming] of [
    ["a list item", { minute: 41 }],
    ["a detail that could not be stored", { minute: 41, detailFetchedAtMs: T0 + SECOND }],
  ] as const) {
    onBoth(`${name} without facts leaves those of a running match, in a list or alone`, async (repo) => {
      const expected = settled({ minute: 41 });
      await repo.setMatchesByDate(listInput(T0, [settled()]));
      await repo.setMatchesByDate(listInput(T0 + SECOND, [match(7, incoming)]));
      assert.deepEqual(await readList(repo), expected);
      await repo.patchFixturesInCachedDates([match(7, { ...incoming, detailFetchedAtMs: T0 + SECOND })]);
      assert.deepEqual(await readList(repo), expected);
    });
  }

  onBoth("a waiting score counts as a fact, and a finished match takes none over", async (repo) => {
    const unsettled = { sinceMs: T0, difference: { home: 1, away: 0 }, seen: [] };
    const waiting = match(7, { minute: 41, detailFetchedAtMs: T0 + SECOND, unsettled });
    await repo.setMatchesByDate(listInput(T0, [settled()]));
    await repo.setMatchesByDate(listInput(T0 + SECOND, [waiting]));
    assert.deepEqual(await readList(repo), waiting);
    await repo.setMatchesByDate(listInput(T0 + 2 * SECOND, [settled()]));
    const finished = match(7, { status: "FT", rawStatus: "FINISHED", minute: 90 });
    await repo.setMatchesByDate(listInput(T0 + 3 * SECOND, [finished]));
    assert.deepEqual(await readList(repo), finished);
  });

  onBoth("lists as many recent matches as asked for", async (repo) => {
    for (let id = 1; id <= 70; id += 1) {
      await repo.updateFixtureDetail({
        fixtureId: id,
        fetchedAtMs: T0 + id,
        ttlMs: null,
        update: () => match(id),
      });
    }
    const ids = async (limit: number) =>
      (await repo.listRecentCachedMatches?.(limit))?.map(({ id }) => id);
    assert.equal((await ids(60))?.length, 60);
    assert.deepEqual(await ids(2), ["af-70", "af-69"]);
  });

  onBoth("patches nothing for an unknown match, date, or kickoff", async (repo) => {
    await repo.setMatchesByDate(listInput(T0, [match(7, { minute: 1 })]));
    const patch = (id: number, over: Partial<Match>) =>
      repo.patchFixturesInCachedDates([match(id, { detailFetchedAtMs: T0, ...over })]);
    await patch(8, {});
    await patch(7, { utcDate: "2027-01-05T12:00:00+00:00" });
    await patch(7, { utcDate: undefined });
    await patch(7, { utcDate: "unknown" });
    assert.deepEqual(minutes((await repo.getStaleMatchesByDate(DATE))?.matches), [1]);
    assert.equal(await repo.getStaleMatchesByDate("2027-01-05"), null);
  });

  onBoth("never patches an older detail over a newer one", async (repo) => {
    await repo.setMatchesByDate(listInput(T0, [match(7, { minute: 1 })]));
    const patch = (at: number, minute: number) =>
      repo.patchFixturesInCachedDates([match(7, { minute, detailFetchedAtMs: at })]);
    const current = async () => minutes((await repo.getStaleMatchesByDate(DATE))?.matches);
    await patch(T0 - 1, 29);
    assert.deepEqual(await current(), [1], "a match without a detail is as old as its list");
    await patch(T0, 30);
    await patch(T0 - 1, 31);
    assert.deepEqual(await current(), [30]);
  });

  onBoth("keeps the expiry of a list, but no unfinished list for good", async (repo) => {
    const read = async () => {
      const record = await repo.getStaleMatchesByDate(DATE);
      return [record?.status, record?.expiresAtMs, record?.fetchedAtMs];
    };
    const patch = (at: number, status: Match["status"]) =>
      repo.patchFixturesInCachedDates([match(7, { status, detailFetchedAtMs: at })]);
    const finished = match(8, { status: "FT" });
    const expiresAtMs = T0 + 35 * SECOND;
    await repo.setMatchesByDate(listInput(T0, [match(7), finished]));
    await patch(T0 + 1, "FT");
    assert.deepEqual(await read(), ["FT", expiresAtMs, T0], "af-8 still has no detail");
    await repo.setMatchesByDate({
      ...listInput(T0, [match(7, { status: "FT" }), finished]),
      ttlMs: null,
    });
    await patch(T0 + 2, "FT");
    assert.deepEqual(await read(), ["FT", null, T0]);
    await patch(T0 + 3, "LIVE");
    assert.deepEqual(await read(), ["LIVE", T0, T0]);
  });

  onBoth("keeps newer details when a list is stored, and returns what is stored", async (repo) => {
    const detail = (id: number, at: number, minute: number) =>
      match(id, { minute, detailFetchedAtMs: at });
    await repo.setMatchesByDate(listInput(T0, [match(7), match(8), match(9), match(10)]));
    await repo.patchFixturesInCachedDates([detail(7, T0 + 20 * SECOND, 70)]);
    await repo.patchFixturesInCachedDates([detail(8, T0 + 5 * SECOND, 60)]);
    await repo.patchFixturesInCachedDates([detail(9, T0 + 8 * SECOND, 60)]);
    const stored = await repo.setMatchesByDate(
      listInput(T0 + 10 * SECOND, [
        match(7, { minute: 61 }), // requested before the stored detail
        match(8, { minute: 61 }), // requested after it
        detail(9, T0 + 7 * SECOND, 59), // a reused detail, older than the stored one
        detail(11, T0 + SECOND, 58),
      ])
    );
    assert.deepEqual(stored?.matches.map(({ id, minute }) => [id, minute]), [
      ["af-7", 70],
      ["af-8", 61],
      ["af-9", 60],
      ["af-11", 58],
    ]);
    const record = await repo.getStaleMatchesByDate(DATE);
    assert.deepEqual(record, stored);
    assert.deepEqual(
      [record?.fetchedAtMs, record?.expiresAtMs],
      [T0 + 10 * SECOND, T0 + 45 * SECOND]
    );
  });

  onBoth("takes only newer details from a list that arrives late", async (repo) => {
    await repo.setMatchesByDate(
      listInput(T0, [
        match(7, { minute: 50 }),
        match(8, { minute: 50 }),
        match(9, { minute: 50, detailFetchedAtMs: T0 - SECOND }),
        match(10, { minute: 50 }),
      ])
    );
    const late = await repo.setMatchesByDate(
      listInput(T0 - 5 * SECOND, [
        match(7, { minute: 45 }),
        match(8, { minute: 46, detailFetchedAtMs: T0 - 4 * SECOND }),
        match(9, { minute: 46, detailFetchedAtMs: T0 - 4 * SECOND }),
        match(10, { minute: 51, detailFetchedAtMs: T0 + SECOND }),
        match(11, { minute: 51, detailFetchedAtMs: T0 + SECOND }),
      ])
    );
    assert.deepEqual(late?.matches.map(({ id, minute }) => [id, minute]), [
      ["af-7", 50],
      ["af-8", 50],
      ["af-9", 50],
      ["af-10", 51],
    ]);
    const record = await repo.getStaleMatchesByDate(DATE);
    assert.deepEqual(record, late);
    assert.deepEqual([record?.fetchedAtMs, record?.expiresAtMs], [T0, T0 + 35 * SECOND]);
  });

  for (const [name, older] of [
    ["a detail", { detailFetchedAtMs: T0 }],
    ["a match without a detail", {}],
  ] as const) {
    onBoth(`never takes a finished match back to ${name} from before`, async (repo) => {
      const finished = match(7, { status: "FT", minute: 90 });
      const before = match(7, { minute: 60, ...older });
      const writes = [
        () => repo.setMatchesByDate(listInput(T0 + 40 * SECOND, [finished])),
        () => repo.setMatchesByDate(listInput(T0, [before])),
        () => repo.patchFixturesInCachedDates([before]),
      ];
      for (const order of [[0, 1, 2], [1, 2, 0], [1, 0, 2]]) {
        repo.clear?.();
        await repo.setMatchesByDate(listInput(T0 - SECOND, [match(7)]));
        for (const index of order) await writes[index]();
        const record = await repo.getStaleMatchesByDate(DATE);
        assert.deepEqual([record?.status, record?.matches[0].minute], ["FT", 90], `${order}`);
      }
    });
  }

  onBoth("replaces a list of the same time", async (repo) => {
    await repo.setMatchesByDate(listInput(T0, [match(7, { minute: 50 })]));
    const stored = await repo.setMatchesByDate(listInput(T0, [match(7, { minute: 51 }), match(8)]));
    assert.deepEqual(stored?.matches.map(({ id }) => id), ["af-7", "af-8"]);
    assert.equal(stored?.matches[0].minute, 51);
    const detail = (minute: number) => match(7, { minute, detailFetchedAtMs: T0 + SECOND });
    await repo.setMatchesByDate(listInput(T0, [detail(52)]));
    const again = await repo.setMatchesByDate(listInput(T0, [detail(53)]));
    assert.equal(again?.matches[0].minute, 53);
  });

  onBoth("loses no patch while the list is stored", async (repo) => {
    await repo.setMatchesByDate(listInput(T0, [match(7), match(8)]));
    const at = T0 + 40 * SECOND;
    await Promise.all([
      repo.patchFixturesInCachedDates([match(7, { minute: 71, detailFetchedAtMs: at + 1 })]),
      repo.setMatchesByDate(listInput(at, [match(7, { minute: 70 }), match(8, { minute: 70 })])),
      repo.patchFixturesInCachedDates([match(8, { minute: 71, detailFetchedAtMs: at + 1 })]),
    ]);
    assert.deepEqual(minutes((await repo.getStaleMatchesByDate(DATE))?.matches), [71, 71]);
  });

  onBoth("reads several details of any age at once", async (repo) => {
    for (const fixtureId of [7, 8]) {
      await repo.updateFixtureDetail({
        fixtureId,
        fetchedAtMs: T0,
        ttlMs: SECOND,
        update: () => match(fixtureId),
      });
    }
    const details = await repo.getStaleFixtureDetails([7, 8, 9, 7]);
    assert.deepEqual([...details.keys()].sort(), [7, 8]);
    assert.deepEqual(details.get(7), await repo.getStaleFixtureDetail(7));
    assert.equal((await repo.getStaleFixtureDetails([])).size, 0);
  });

  onBoth("lets a detail expire by the time to its kickoff when it is read", async (repo) => {
    const hourMs = 60 * 60 * SECOND;
    const kickoffMs = T0 + 24 * hourMs;
    const soonMs = kickoffMs - 2 * hourMs;
    const isFresh = async (nowMs: number) => {
      const isStored = (await repo.getFixtureDetail(7, nowMs)) !== null;
      assert.equal((await repo.getFixtureDetails?.([7], nowMs))?.has(7), isStored);
      return isStored;
    };
    const storeAt = (fetchedAtMs: number, ttlMs = 6 * hourMs) =>
      repo.updateFixtureDetail({
        fixtureId: 7,
        fetchedAtMs,
        ttlMs,
        update: () =>
          match(7, {
            status: "UPCOMING",
            rawStatus: "SCHEDULED",
            providerStatus: "NS",
            utcDate: new Date(kickoffMs).toISOString(),
          }),
      });
    await storeAt(T0);
    assert.equal(await isFresh(T0 + 6 * hourMs - 1), true);
    assert.equal(await isFresh(T0 + 6 * hourMs), false);
    await storeAt(soonMs - hourMs);
    assert.equal(await isFresh(soonMs - 1), true);
    assert.equal(await isFresh(soonMs), false);
    await storeAt(soonMs);
    assert.equal(await isFresh(soonMs + 300 * SECOND - 1), true);
    assert.equal(await isFresh(soonMs + 300 * SECOND), false);
    await storeAt(kickoffMs + 72 * hourMs, 300 * SECOND);
    assert.equal(await isFresh(kickoffMs + 73 * hourMs), false, "stored for a shorter time");
  });

  onBoth("keeps a list longer once its date is two days ago", async (repo) => {
    const minuteMs = 60 * SECOND;
    const midnightMs = Date.UTC(2026, 11, 28, 15); // 2026-12-29 00:00 in Korea
    const isFresh = async (nowMs: number) => (await repo.getMatchesByDate(DATE, nowMs)) !== null;
    const storeAt = (fetchedAtMs: number, ttlMs: number) =>
      repo.setMatchesByDate({ ...listInput(fetchedAtMs, [match(7, { status: "UPCOMING" })]), ttlMs });
    await storeAt(midnightMs - 6 * minuteMs, 6 * 60 * minuteMs);
    assert.equal(await isFresh(midnightMs - 1), false, "yesterday");
    assert.equal(await isFresh(midnightMs), true);
    assert.equal(await isFresh(midnightMs + 354 * minuteMs - 1), true);
    assert.equal(await isFresh(midnightMs + 354 * minuteMs), false);
    await storeAt(midnightMs + 400 * minuteMs, 5 * minuteMs);
    assert.equal(await isFresh(midnightMs + 405 * minuteMs), false, "stored for a shorter time");
  });

  onBoth("lets a list expire by how far its date is away when it is read", async (repo) => {
    const minuteMs = 60 * SECOND;
    const midnightMs = Date.UTC(2026, 11, 26, 15); // 2026-12-27 00:00 in Korea
    const isFresh = async (nowMs: number) => (await repo.getMatchesByDate(DATE, nowMs)) !== null;
    const storeAt = (fetchedAtMs: number, ttlMs: number) =>
      repo.setMatchesByDate({ ...listInput(fetchedAtMs, [match(7, { status: "UPCOMING" })]), ttlMs });

    // Two days ahead, then tomorrow.
    const eveningMs = midnightMs - 25 * 60 * minuteMs;
    await storeAt(eveningMs, 6 * 60 * minuteMs);
    assert.equal(await isFresh(eveningMs + 59 * minuteMs), true);
    assert.equal(await isFresh(eveningMs + 60 * minuteMs), false, "tomorrow by now");

    // Tomorrow, then today.
    const lateMs = midnightMs - 10 * minuteMs;
    await storeAt(lateMs, 60 * minuteMs);
    assert.equal(await isFresh(midnightMs - 1), true);
    assert.equal(await isFresh(midnightMs), false, "today by now, and older than 5 minutes");
    await storeAt(midnightMs - minuteMs, 60 * minuteMs);
    assert.equal(await isFresh(midnightMs + 4 * minuteMs - 1), true);
    assert.equal(await isFresh(midnightMs + 4 * minuteMs), false);
    assert.notEqual(await repo.getStaleMatchesByDate(DATE), null);
  });

  onBoth("lets a list kept for good expire at once when a match in it runs again", async (repo) => {
    await repo.setMatchesByDate({
      ...listInput(T0, [match(7, { status: "FT" })]),
      status: "FT",
      ttlMs: null,
    });
    assert.notEqual(await repo.getMatchesByDate(DATE, T0 + 90 * 24 * 60 * 60 * SECOND), null);
    await repo.patchFixturesInCachedDates([match(7, { detailFetchedAtMs: T0 + SECOND })]);
    assert.equal(await repo.getMatchesByDate(DATE, T0 + SECOND), null);
  });

  onBoth("finds a match in the lists of the 60 days before and 30 days after now", async (repo) => {
    const dayMs = 24 * 60 * 60 * SECOND;
    const listed: [id: number, date: string][] = [
      [1, "2026-10-27"],
      [2, "2026-10-28"],
      [3, DATE],
      [4, "2027-01-26"],
      [5, "2027-01-27"],
    ];
    for (const [id, date] of listed) {
      await repo.setMatchesByDate(listInput(T0 - 90 * dayMs, [match(99), match(id)], date));
    }
    const found = await Promise.all(listed.map(([id]) => repo.findListedMatch(`af-${id}`, T0)));
    assert.deepEqual(found.map((item) => item?.id), [undefined, "af-2", "af-3", "af-4", undefined]);
    await store(repo, T0, 30);
    assert.equal(await repo.findListedMatch("af-7", T0), null, "a detail is no list");
    assert.equal(await repo.findListedMatch("7001", T0), null);
  });

  it("looks through the stored lists once a minute, however many unknown matches are wanted", async () => {
    const { db, repo } = createPostgres();
    const other = new PostgresFixtureCacheRepository(db.asDb());
    await repo.setMatchesByDate(listInput(T0, [match(1)]));
    let reads = 0;
    const select = db.select.bind(db);
    db.select = (fields) => {
      reads += 1;
      return select(fields);
    };
    const findUnknown = (nowMs: number) =>
      Promise.all(Array.from({ length: 50 }, (_, i) => repo.findListedMatch(`af-${900 + i}`, nowMs)));

    assert.deepEqual(new Set(await findUnknown(T0)), new Set([null]));
    await findUnknown(T0 + 60 * SECOND - 1);
    assert.equal(reads, 1);
    assert.equal((await repo.findListedMatch("af-1", T0))?.id, "af-1");
    assert.equal(reads, 2, "a known match is read from the list of its date");
    await findUnknown(T0 + 60 * SECOND);
    assert.equal(reads, 3);

    const nowMs = T0 + 61 * SECOND;
    await other.setMatchesByDate(listInput(T0, [match(2)], "2026-12-28"));
    assert.equal(await repo.findListedMatch("af-2", nowMs), null);
    assert.equal((await repo.findListedMatch("af-2", nowMs + 60 * SECOND))?.id, "af-2");
    await repo.setMatchesByDate(listInput(T0, [match(3)], "2026-12-29"));
    assert.equal((await repo.findListedMatch("af-3", nowMs + 60 * SECOND))?.id, "af-3", "at once");
  });

  it("finds a listed match in its newest state, on its newest date, and on the day it comes into range", async () => {
    const { repo } = createPostgres();
    await repo.setMatchesByDate(listInput(T0 + SECOND, [match(1, { minute: 5 })], "2026-12-29"));
    await repo.setMatchesByDate(listInput(T0, [match(1, { minute: 1 })], "2026-12-28"));
    await repo.setMatchesByDate(listInput(T0, [match(2)], "2027-01-27"));
    assert.equal((await repo.findListedMatch("af-1", T0))?.minute, 5);
    await repo.setMatchesByDate(listInput(T0 + 2 * SECOND, [match(1, { minute: 6 })], "2026-12-29"));
    assert.equal((await repo.findListedMatch("af-1", T0))?.minute, 6);
    const midnightMs = T0 + 24 * 60 * 60 * SECOND;
    assert.equal(await repo.findListedMatch("af-2", midnightMs - 1), null);
    assert.equal((await repo.findListedMatch("af-2", midnightMs))?.id, "af-2");
  });

  it("looks through the lists again after a failure", async () => {
    const { db, repo } = createPostgres();
    await repo.setMatchesByDate(listInput(T0, [match(1)]));
    const select = db.select.bind(db);
    db.select = () => {
      throw new Error("connection lost");
    };
    assert.equal(await repo.findListedMatch("af-1", T0), null);
    db.select = select;
    assert.equal((await repo.findListedMatch("af-1", T0))?.id, "af-1");
  });

  it("returns null and logs no stored data when storage fails", async () => {
    const { db, repo } = createPostgres();
    const cause = new Error("connection lost");
    db.insert = () => {
      throw new Error(`Failed query: insert ... params: ${JSON.stringify(match(7))}`, { cause });
    };
    const originalConsoleError = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    try {
      assert.equal(await store(repo, T0, 30), null);
      assert.equal(await repo.setMatchesByDate(listInput(T0, [match(7)])), null);
    } finally {
      console.error = originalConsoleError;
    }
    assert.deepEqual(logged, [
      [`[fixtures_cache] ${fixtureDetailCacheKey(7)} was not stored`, cause],
      [`[fixtures_cache] ${dateCacheKey(DATE)} was not stored`, cause],
    ]);
    assert.equal(db.stats.rollbacks, 2);
  });
});
