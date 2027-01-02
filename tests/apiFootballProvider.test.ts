import test, { beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import {
  ApiFootballError,
  ApiFootballProvider,
  CACHE_TTL_MS,
  mapApiFootballStatus,
  normalizeApiFootballEvents,
  normalizeApiFootballFixture,
  type ApiFootballRawEvent,
  type ApiFootballRawFixtureItem,
  type ApiFootballRawLineup,
} from "../src/lib/providers/index.ts";
import {
  clearApiFootballQuotaStateForTesting,
  recordApiFootballRemainingQuota,
} from "../src/lib/providers/ApiFootballProvider.ts";
import { resolveFetchedMatchesForDate } from "../src/lib/matchSync.ts";
import { MemoryFixtureCacheRepository } from "../src/lib/repositories/fixtureCacheRepository.ts";
import type { Match } from "../src/types/index.ts";
import {
  resolveHoldingPlayer,
  resolvePlayerQuote,
} from "../src/lib/playerQuote.ts";
import { resolvePlayerMatchStatus } from "../src/lib/lineupStatus.ts";
import { buildTeamLineupForMatch } from "../src/lib/lineupBuilder.ts";
import {
  buildRealMatchStatRows,
  hasRealPlayerMatchStats,
} from "../src/lib/playerMatchStats.ts";

test("1. API-Football status, lineup, and event normalization maps to PRE/1H/HT/2H/FT and REAL DEEP_DATA events", () => {
  assert.deepEqual(mapApiFootballStatus("NS", null), {
    status: "UPCOMING",
    rawStatus: "SCHEDULED",
    phase: "PRE",
    minute: undefined,
  });
  assert.deepEqual(mapApiFootballStatus("1H", 34), {
    status: "LIVE",
    rawStatus: "1H",
    phase: "1H",
    minute: 34,
  });
  assert.deepEqual(mapApiFootballStatus("HT", 45), {
    status: "LIVE",
    rawStatus: "HT",
    phase: "HT",
    minute: 45,
  });
  assert.deepEqual(mapApiFootballStatus("2H", 73), {
    status: "LIVE",
    rawStatus: "2H",
    phase: "2H",
    minute: 73,
  });
  assert.deepEqual(mapApiFootballStatus("FT", 90), {
    status: "FT",
    rawStatus: "FINISHED",
    phase: "FT",
    minute: 90,
  });
  for (const [short, elapsed, rawStatus, phase, minute] of [
    ["INT", 30, "SUSPENDED", "1H", 30],
    ["SUSP", 46, "SUSPENDED", "2H", 46],
    ["ABD", 62, "SUSPENDED", "2H", 62],
    ["INT", null, "SUSPENDED", "1H", undefined],
    ["LIVE", 30, "LIVE", "1H", 30],
    ["LIVE", 70, "LIVE", "2H", 70],
    ["ET", 104, "ET", "2H", 95],
    ["BT", 90, "BT", "2H", 90],
    ["P", 120, "P", "2H", 95],
    ["P", null, "P", "2H", 90],
  ] as const) {
    assert.deepEqual(
      mapApiFootballStatus(short, elapsed),
      { status: "LIVE", rawStatus, phase, minute },
      `${short} ${elapsed}`
    );
  }
  for (const elapsed of [null, undefined, 0]) {
    const { status, rawStatus } = mapApiFootballStatus("ABD", elapsed);
    // The client learns from `rawStatus` that orders are refused.
    assert.deepEqual([status, rawStatus], ["UPCOMING", "SUSPENDED"], "called off before kickoff");
  }

  const rawEvents: ApiFootballRawEvent[] = [
    {
      time: { elapsed: 22 },
      team: { id: 33, name: "Arsenal" },
      player: { id: 101, name: "Bukayo Saka" },
      assist: { id: 102, name: "Martin Odegaard" },
      type: "Goal",
      detail: "Normal Goal",
    },
    {
      time: { elapsed: 58 },
      team: { id: 34, name: "Newcastle" },
      player: { id: 201, name: "Bruno Guimaraes" },
      type: "Card",
      detail: "Yellow Card",
    },
    {
      time: { elapsed: 81 },
      team: { id: 34, name: "Newcastle" },
      player: { id: 202, name: "Anthony Gordon" },
      type: "Card",
      detail: "Red Card",
    },
  ];

  const rawLineups: ApiFootballRawLineup[] = [
    {
      team: { id: 33, name: "Arsenal" },
      coach: { name: "Mikel Arteta" },
      formation: "4-3-3",
      startXI: [
        { player: { id: 100, name: "David Raya", number: 22, pos: "G" } },
        { player: { id: 101, name: "Bukayo Saka", number: 7, pos: "F" } },
      ],
      substitutes: [
        { player: { id: 103, name: "Leandro Trossard", number: 19, pos: "F" } },
      ],
    },
    {
      team: { id: 34, name: "Newcastle" },
      coach: { name: "Eddie Howe" },
      formation: "4-3-3",
      startXI: [
        { player: { id: 200, name: "Nick Pope", number: 22, pos: "G" } },
        { player: { id: 201, name: "Bruno Guimaraes", number: 39, pos: "M" } },
      ],
      substitutes: [],
    },
  ];

  const rawFixture: ApiFootballRawFixtureItem = {
    fixture: {
      id: 998877,
      date: "2026-11-23T15:00:00+00:00",
      status: { short: "2H", elapsed: 82 },
    },
    league: { id: 39, name: "Premier League", country: "England" },
    teams: {
      home: { id: 33, name: "Arsenal" },
      away: { id: 34, name: "Newcastle" },
    },
    goals: { home: 1, away: 0 },
    events: rawEvents,
    lineups: rawLineups,
  };

  const normalized = normalizeApiFootballFixture(rawFixture);
  assert.equal(normalized.id, "af-998877");
  assert.equal(normalized.status, "LIVE");
  assert.equal(normalized.rawStatus, "2H");
  assert.equal(normalized.minute, 82);
  assert.equal(normalized.providerMode, "DEEP_DATA");
  assert.equal(normalized.usesDummyLineup, false);
  assert.equal(normalized.homeTeam.score, 1);
  assert.equal(normalized.awayTeam.score, 0);
  assert.equal(normalized.homeTeam.lineup?.length, 2);
  assert.equal(normalized.homeTeam.bench?.length, 1);

  assert.ok(normalized.events && normalized.events.length === 4);
  for (const ev of normalized.events) {
    assert.equal(ev.source, "REAL");
    assert.equal(ev.estimated, false);
    assert.deepEqual(ev.metadata, { estimated: false });
  }

  const { teamEvents } = normalizeApiFootballEvents(
    rawEvents,
    "af-998877",
    33,
    "Arsenal",
    "Newcastle"
  );
  assert.equal(teamEvents.length, 4);
  assert.equal(teamEvents[0].kind, "GOAL");
  assert.equal(teamEvents[0].goalContext, "OPENER");
  assert.equal(teamEvents[1].kind, "ASSIST");
  assert.equal(teamEvents[2].kind, "YELLOW_CARD");
  assert.equal(teamEvents[3].kind, "RED_CARD");
});

test("2. ApiFootballProvider caches date queries by TTL and falls back to last cached snapshot on 429 or error", async () => {
  ApiFootballProvider.clearCachesForTesting();

  let currentTimeMs = 1_700_000_000_000;
  let callCount = 0;
  let shouldReturn429 = false;

  const mockFetch: typeof fetch = async (input) => {
    callCount += 1;
    const url = String(input);

    if (shouldReturn429) {
      return new Response(JSON.stringify({ message: "Too Many Requests" }), {
        status: 429,
      });
    }

    if (url.includes("/fixtures?date=")) {
      const payload = {
        errors: [],
        response: [
          {
            fixture: {
              id: 5001,
              date: "2026-11-23T12:30:00+00:00",
              status: { short: "1H", elapsed: 28 },
            },
            league: { id: 39, name: "Premier League", country: "England" },
            teams: {
              home: { id: 40, name: "Liverpool" },
              away: { id: 50, name: "Manchester City" },
            },
            goals: { home: 1, away: 1 },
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
            events: [
              {
                time: { elapsed: 19 },
                team: { id: 40, name: "Liverpool" },
                player: { id: 301, name: "Mohamed Salah" },
                type: "Goal",
                detail: "Normal Goal",
              },
            ],
          },
        ],
      };
      return new Response(JSON.stringify(payload), { status: 200 });
    }

    return new Response(JSON.stringify({ errors: [], response: [] }), {
      status: 200,
    });
  };

  const provider = new ApiFootballProvider({
    apiKey: "testapikey1234567890abcdef",
    fetchImpl: mockFetch,
    nowFn: () => currentTimeMs,
  });

  // 1) Initial fetch hits upstream
  const first = await provider.fetchMatchesForDate("2026-11-23");
  assert.equal(first.fromCache, false);
  assert.equal(first.staleFallback, false);
  assert.equal(first.matches.length, 1);
  assert.equal(callCount, 1);

  // 2) Second fetch before the running match is due is served from memory cache without calling fetch
  currentTimeMs += 10_000;
  const second = await provider.fetchMatchesForDate("2026-11-23");
  assert.equal(second.fromCache, true);
  assert.equal(second.staleFallback, false);
  assert.equal(callCount, 1);

  // 3) After TTL expires, upstream returns 429 -> provider returns stale cached snapshot safely
  currentTimeMs += CACHE_TTL_MS.DATE_LIST + 5_000;
  shouldReturn429 = true;
  const third = await provider.fetchMatchesForDate("2026-11-23");
  assert.equal(third.fromCache, true);
  assert.equal(third.staleFallback, true);
  assert.equal(third.matches.length, 1);
  assert.equal(third.matches[0].id, "af-5001");
  assert.equal(callCount, 2);

  // 4) Right after a quota error, repeated requests (live-score polling) do not retry upstream
  currentTimeMs += 59_000;
  const fourth = await provider.fetchMatchesForDate("2026-11-23");
  assert.equal(fourth.matches[0].id, "af-5001");
  assert.equal(callCount, 2);

  ApiFootballProvider.clearCachesForTesting();
});

test("3. Date-scoped API_FOOTBALL queries isolate cache per date and preserve empty/past/future dates without demo fallback", async () => {
  ApiFootballProvider.clearCachesForTesting();

  const seenUrls: string[] = [];
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);

    if (url.includes("date=2026-11-18")) {
      return new Response(
        JSON.stringify({
          errors: [],
          response: [
            {
              fixture: {
                id: 7001,
                date: "2026-11-18T19:45:00+00:00",
                status: { short: "FT", elapsed: 90 },
              },
              league: { id: 39, name: "Premier League", country: "England" },
              teams: {
                home: { id: 42, name: "Arsenal" },
                away: { id: 49, name: "Chelsea" },
              },
              goals: { home: 2, away: 1 },
            },
          ],
        }),
        { status: 200 }
      );
    }

    if (url.includes("date=2026-11-26")) {
      return new Response(
        JSON.stringify({ errors: [], response: [] }),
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

  const pastRes = await provider.fetchMatchesForDate("2026-11-18", {
    enrichTopDetailsCount: 0,
  });
  assert.equal(pastRes.matches.length, 1);
  assert.equal(pastRes.matches[0].status, "FT");
  assert.equal(pastRes.matches[0].providerMode, "DEEP_DATA");

  const emptyFutureRes = await provider.fetchMatchesForDate("2026-11-26", {
    enrichTopDetailsCount: 0,
  });
  assert.equal(emptyFutureRes.matches.length, 0);
  assert.equal(emptyFutureRes.fromCache, false);

  // Confirm resolveFetchedMatchesForDate keeps empty API_FOOTBALL date empty instead of falling back to demo fixtures
  const mergedEmptyFuture = resolveFetchedMatchesForDate({
    source: "API_FOOTBALL",
    matches: emptyFutureRes.matches,
    fallbackMatches: pastRes.matches,
    fixturePool: pastRes.matches,
    requestedDateStr: "2026-11-26",
    todayStr: "2026-11-23",
  });
  assert.equal(mergedEmptyFuture.length, 0);

  // Second query on 2026-11-26 hits cache without another external call
  const cachedEmpty = await provider.fetchMatchesForDate("2026-11-26", {
    enrichTopDetailsCount: 0,
  });
  assert.equal(cachedEmpty.fromCache, true);
  assert.equal(seenUrls.length, 2);

  ApiFootballProvider.clearCachesForTesting();
});

test("4. Free Plan 3-day window PLAN_WINDOW error returns clean Korean userMessage, negative-caches, and does not corrupt valid date caches", async () => {
  ApiFootballProvider.clearCachesForTesting();

  let nowMs = 1_700_000_000_000;
  let outOfWindowCalls = 0;
  let inWindowCalls = 0;

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("date=2026-11-28")) {
      outOfWindowCalls += 1;
      return new Response(
        JSON.stringify({
          errors: {
            plan: "Free plans do not have access to this date, try from 2026-11-22 to 2026-11-24.",
          },
          response: [],
        }),
        { status: 200 }
      );
    }

    inWindowCalls += 1;
    return new Response(
      JSON.stringify({
        errors: [],
        response: [
          {
            fixture: {
              id: 8001,
              date: "2026-11-23T19:00:00+00:00",
              status: { short: "NS", elapsed: null },
            },
            league: { id: 39, name: "Premier League", country: "England" },
            teams: {
              home: { id: 40, name: "Liverpool" },
              away: { id: 42, name: "Arsenal" },
            },
            goals: { home: null, away: null },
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
  });

  // Valid in-window date populates positive cache
  const validRes = await provider.fetchMatchesForDate("2026-11-23", {
    enrichTopDetailsCount: 0,
  });
  assert.equal(validRes.matches.length, 1);
  assert.equal(inWindowCalls, 1);

  // Out-of-window date throws typed ApiFootballError with clean Korean message (no raw JSON)
  await assert.rejects(
    () => provider.fetchMatchesForDate("2026-11-28"),
    (err: unknown) => {
      assert.ok(err instanceof ApiFootballError);
      assert.equal(err.code, "PLAN_WINDOW");
      assert.ok(err.userMessage.includes("3일"));
      assert.ok(!err.userMessage.includes("{"));
      return true;
    }
  );
  assert.equal(outOfWindowCalls, 1);

  // Repeat click on the same out-of-window date within TTL rethrows cached error without burning quota
  nowMs += 60_000;
  await assert.rejects(
    () => provider.fetchMatchesForDate("2026-11-28"),
    (err: unknown) => err instanceof ApiFootballError && err.code === "PLAN_WINDOW"
  );
  assert.equal(outOfWindowCalls, 1);

  // Valid in-window cache remains completely untouched
  const stillCached = await provider.fetchMatchesForDate("2026-11-23", {
    enrichTopDetailsCount: 0,
  });
  assert.equal(stillCached.fromCache, true);
  assert.equal(stillCached.matches.length, 1);
  assert.equal(inWindowCalls, 1);

  ApiFootballProvider.clearCachesForTesting();
});

test("5. resolveHoldingPlayer preserves dynamic API-Football holdings and matchContext consistently across PRE/LIVE quotes", () => {
  const holding = {
    playerId: "af-p-90123",
    quantity: 3,
    avgBuyPrice: 12400,
    matchContext: {
      matchId: "af-8001",
      competition: "Premier League",
      homeTeam: "LIV",
      awayTeam: "ARS",
      homeScore: 0,
      awayScore: 0,
      status: "PRE" as const,
      rawStatus: "SCHEDULED",
      kickoffTime: "04:00",
      minute: 0,
    },
  };

  const resolved = resolveHoldingPlayer(
    holding,
    [],
    [
      {
        id: "tx-1",
        timestamp: "2026-11-23T01:00:00Z",
        type: "BUY",
        playerId: "af-p-90123",
        playerName: "Dominik Szoboszlai",
        teamShort: "LIV",
        quantity: 3,
        unitPrice: 12400,
        totalAmount: 37200,
        balanceAfter: 62800,
      },
    ],
    {
      "af-p-90123": {
        openPrice: 12400,
        previousPrice: 12400,
        currentPrice: 13100,
        highPrice: 13100,
        lowPrice: 12400,
        volume: 12,
        priceHistory: [
          { minute: 0, price: 12400 },
          { minute: 30, price: 13100 },
        ],
        events: [],
      },
    }
  );

  assert.equal(resolved.id, "af-p-90123");
  assert.equal(resolved.name, "Dominik Szoboszlai");
  assert.equal(resolved.matchId, "af-8001");
  assert.equal(resolved.currentPrice, 13100);

  // Under UPCOMING (PRE), quote pins cleanly to basePrice (12400, 0%)
  const preQuote = resolvePlayerQuote(resolved, "UPCOMING");
  assert.equal(preQuote.isPreMatch, true);
  assert.equal(preQuote.currentPrice, 12400);
  assert.equal(preQuote.diff, 0);
  assert.equal(preQuote.changePct, 0);

  // Under LIVE, quote reflects live price (13100)
  const liveQuote = resolvePlayerQuote(resolved, "LIVE");
  assert.equal(liveQuote.isPreMatch, false);
  assert.equal(liveQuote.currentPrice, 13100);
  assert.equal(liveQuote.diff, 700);
});

test("6. All matches within the same league (even 5th, 6th, 7th+) are batch-enriched via /fixtures?ids=... without stopping at 4", async () => {
  ApiFootballProvider.clearCachesForTesting();

  const seenUrls: string[] = [];
  const fixtureIds = [6001, 6002, 6003, 6004, 6005, 6006, 6007];

  const makeFixtureMeta = (id: number, isUpcoming: boolean): ApiFootballRawFixtureItem => ({
    fixture: {
      id,
      date: "2026-11-23T15:00:00+00:00",
      status: isUpcoming
        ? { short: "NS", elapsed: null }
        : { short: "FT", elapsed: 90 },
    },
    league: { id: 39, name: "Premier League", country: "England" },
    teams: {
      home: { id: 100 + id, name: `Home Club ${id}` },
      away: { id: 200 + id, name: `Away Club ${id}` },
    },
    goals: isUpcoming ? { home: null, away: null } : { home: 1, away: 0 },
  });

  const makeFixtureDetails = (id: number, isUpcoming: boolean): ApiFootballRawFixtureItem => ({
    ...makeFixtureMeta(id, isUpcoming),
    lineups: [
      {
        team: { id: 100 + id, name: `Home Club ${id}` },
        formation: "4-4-2",
        startXI: [
          { player: { id: id * 10 + 1, name: `Starter ${id}`, number: 9, pos: "F" } },
        ],
        substitutes: [],
      },
    ],
    events: isUpcoming
      ? []
      : [
          {
            time: { elapsed: 37 },
            team: { id: 100 + id, name: `Home Club ${id}` },
            player: { id: id * 10 + 1, name: `Starter ${id}` },
            type: "Goal",
            detail: "Normal Goal",
          },
        ],
  });

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);

    if (url.includes("/fixtures?date=")) {
      return new Response(
        JSON.stringify({
          errors: [],
          response: fixtureIds.map((id, idx) => makeFixtureMeta(id, idx === 6)),
        }),
        { status: 200 }
      );
    }

    if (url.includes("/fixtures?ids=")) {
      const idsPart = url.split("ids=")[1]?.split("&")[0] ?? "";
      const requestedIds = idsPart.split("-").map(Number);
      return new Response(
        JSON.stringify({
          errors: [],
          response: requestedIds.map((id) =>
            makeFixtureDetails(id, id === 6007)
          ),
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

  const res = await provider.fetchMatchesForDate("2026-11-23");
  assert.equal(res.matches.length, 7);
  // Only 2 API calls total: 1 for /fixtures?date= and 1 batch call /fixtures?ids=...
  assert.equal(seenUrls.length, 2);
  assert.ok(seenUrls[1].includes("/fixtures?ids="));

  // Verify ALL 7 matches (especially #5 #6 #7 in the same Premier League!) received real lineups & events
  for (const m of res.matches) {
    assert.equal(m.usesDummyLineup, false);
    assert.equal(m.homeTeam.lineup?.length, 1);
    assert.equal(m.homeTeam.formation, "4-4-2");
    if (m.status === "FT") {
      assert.equal(m.events?.length, 1);
      assert.equal(m.events?.[0].source, "REAL");
    }
  }

  ApiFootballProvider.clearCachesForTesting();
});

test("7. Free Plan ids-parameter rejection falls back to /fixtures?id={id}, preserves startXI/substitutes/coach/rating/captain/SUB_IN, and supports on-demand fetchFixtureDetail", async () => {
  ApiFootballProvider.clearCachesForTesting();

  const seenUrls: string[] = [];
  const fixtureIds = [1557467, 1557468, 1557470, 1557471, 1557476, 1563263];

  const makeMeta = (id: number): ApiFootballRawFixtureItem => ({
    fixture: {
      id,
      date: "2026-11-22T15:00:00+00:00",
      status: { short: "FT", elapsed: 90 },
    },
    league: {
      id: id === 1563263 ? 40 : 39,
      name: id === 1563263 ? "Championship" : "Premier League",
      country: "England",
    },
    teams: {
      home: { id: 66, name: "Aston Villa" },
      away: { id: 746, name: "Sunderland" },
    },
    goals: { home: 2, away: 0 },
  });

  const makeFullDetail = (id: number): ApiFootballRawFixtureItem => ({
    ...makeMeta(id),
    lineups: [
      {
        team: { id: 66, name: "Aston Villa" },
        coach: { id: 18, name: "Unai Emery" },
        formation: "4-2-3-1",
        startXI: [
          { player: { id: 199578, name: "Z. Suzuki", number: 1, pos: "G", grid: "1:1" } },
          { player: { id: 19071, name: "E. Buendia", number: 10, pos: "M", grid: "4:2" } },
          { player: { id: 511, name: "L. Goretzka", number: 8, pos: "M", grid: "3:1" } },
        ],
        substitutes: [
          { player: { id: 446249, name: "I. Mbaye", number: 19, pos: "F", grid: null } },
          { player: { id: 19191, name: "J. McGinn", number: 7, pos: "M", grid: null } },
        ],
      },
      {
        team: { id: 746, name: "Sunderland" },
        coach: { id: 99, name: "Regis Le Bris" },
        formation: "4-3-3",
        startXI: [
          { player: { id: 119121, name: "T. Hume", number: 32, pos: "D", grid: "2:4" } },
        ],
        substitutes: [],
      },
    ],
    events: [
      {
        time: { elapsed: 54, extra: null },
        team: { id: 66, name: "Aston Villa" },
        player: { id: 511, name: "Leon Goretzka" },
        assist: { id: null, name: null },
        type: "Card",
        detail: "Yellow Card",
      },
      {
        time: { elapsed: 60, extra: null },
        team: { id: 66, name: "Aston Villa" },
        player: { id: 19071, name: "Emiliano Buendía" },
        assist: { id: 446249, name: "Ibrahim Mbaye" },
        type: "subst",
        detail: "Substitution 2",
      },
    ],
    players: [
      {
        team: { id: 66, name: "Aston Villa" },
        players: [
          {
            player: { id: 511, name: "Leon Goretzka" },
            statistics: [{ games: { rating: "7.8", captain: true } }],
          },
          {
            player: { id: 446249, name: "Ibrahim Mbaye" },
            statistics: [{ games: { rating: "7.1", captain: false } }],
          },
        ],
      },
    ],
  });

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);

    if (url.includes("/fixtures?date=")) {
      return new Response(
        JSON.stringify({
          errors: [],
          response: fixtureIds.map((id) => makeMeta(id)),
        }),
        { status: 200 }
      );
    }

    if (url.includes("/fixtures?ids=")) {
      return new Response(
        JSON.stringify({
          errors: { plan: "Free plans do not have access to the Ids parameter." },
          response: [],
        }),
        { status: 200 }
      );
    }

    if (url.includes("/fixtures?id=")) {
      const idNum = Number(url.split("id=")[1]?.split("&")[0]);
      return new Response(
        JSON.stringify({
          errors: [],
          response: [makeFullDetail(idNum)],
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

  // Initial date fetch detects Free Plan ids restriction and falls back to /fixtures?id= for the first 5 (all 5 PL matches)
  const dateRes = await provider.fetchMatchesForDate("2026-11-22");
  assert.equal(dateRes.matches.length, 6);
  for (let i = 0; i < 5; i++) {
    assert.equal(dateRes.matches[i].usesDummyLineup, false);
    assert.equal(dateRes.matches[i].homeManager, "Unai Emery");
    assert.equal(dateRes.matches[i].homeTeam.manager, "Unai Emery");
    assert.equal(dateRes.matches[i].homeTeam.lineup?.length, 3);
    assert.equal(dateRes.matches[i].homeTeam.bench?.length, 2);
  }
  // 6th fixture awaits on-demand fetchFixtureDetail
  assert.equal(dateRes.matches[5].usesDummyLineup, true);

  // Verify SUB_IN & SUB_OUT + abbreviated lineup name ("I. Mbaye") vs full event name ("Ibrahim Mbaye") via af-p-446249
  const firstMatch = dateRes.matches[0];
  const subInEv = firstMatch.events?.find(
    (e) => e.type === "SUB_IN" && e.playerId === "af-p-446249"
  );
  const subOutEv = firstMatch.events?.find(
    (e) => e.type === "SUB_OUT" && e.playerId === "af-p-19071"
  );
  assert.ok(subInEv);
  assert.equal(subInEv?.minute, 60);
  assert.ok(subOutEv);
  assert.equal(subOutEv?.minute, 60);

  const built = buildTeamLineupForMatch(firstMatch, "HOME", []);
  assert.equal(built.startingLineup.length, 3);
  assert.equal(built.benchLineup.length, 2);

  const goretzka = built.startingLineup.find((p) => p.id === "af-p-511");
  assert.ok(goretzka);
  assert.equal(goretzka?.stats.rating, 7.8);
  assert.equal(goretzka?.isCaptain, true);

  const mbayeBench = built.benchLineup.find((p) => p.id === "af-p-446249");
  assert.ok(mbayeBench);
  const mbayeStatus = resolvePlayerMatchStatus({
    player: mbayeBench!,
    match: firstMatch,
    teamSide: "HOME",
  });
  assert.equal(mbayeStatus.subInMinute, 60);

  // On-demand fetchFixtureDetail enriches the 6th match and patches fixturesByDateCache
  const detail6 = await provider.fetchFixtureDetail(1563263);
  assert.equal(detail6.fromCache, false);
  assert.equal(detail6.match?.usesDummyLineup, false);
  assert.equal(detail6.match?.homeTeam.lineup?.length, 3);
  assert.equal(detail6.match?.homeTeam.bench?.length, 2);

  // Cached date read now reflects the newly loaded 6th match immediately without extra API calls
  const cachedDateRes = await provider.fetchMatchesForDate("2026-11-22");
  assert.equal(cachedDateRes.fromCache, true);
  assert.equal(cachedDateRes.matches[5].usesDummyLineup, false);
  assert.equal(cachedDateRes.matches[5].homeTeam.bench?.length, 2);

  ApiFootballProvider.clearCachesForTesting();
});

test("8. Mocked full API-Football fixture payload maps passes, shots, tackles, dribbles, duels, saves, stoppage-time goals, cards, and grid-fallback positions end-to-end", () => {
  const fullFixture: ApiFootballRawFixtureItem = {
    fixture: {
      id: 1559999,
      date: "2026-11-22T15:00:00+00:00",
      status: { short: "FT", elapsed: 90 },
    },
    league: { id: 39, name: "Premier League", country: "England" },
    teams: {
      home: { id: 42, name: "Arsenal" },
      away: { id: 49, name: "Chelsea" },
    },
    goals: { home: 3, away: 1 },
    lineups: [
      {
        team: { id: 42, name: "Arsenal" },
        coach: { id: 1, name: "Mikel Arteta" },
        formation: "4-3-3",
        startXI: [
          // Missing pos must fall back cleanly to GK via grid "1:1"
          { player: { id: 1001, name: "D. Raya", number: 22, pos: undefined, grid: "1:1" } },
          { player: { id: 1002, name: "W. Saliba", number: 2, pos: "D", grid: "2:2" } },
          { player: { id: 1003, name: "M. Odegaard", number: 8, pos: "M", grid: "3:2" } },
          { player: { id: 1004, name: "B. Saka", number: 7, pos: "F", grid: "4:3" } },
        ],
        substitutes: [
          { player: { id: 1005, name: "L. Trossard", number: 19, pos: "F", grid: null } },
        ],
      },
      {
        team: { id: 49, name: "Chelsea" },
        coach: { id: 2, name: "Enzo Maresca" },
        formation: "4-2-3-1",
        startXI: [
          { player: { id: 2001, name: "C. Palmer", number: 20, pos: "M", grid: "4:2" } },
        ],
        substitutes: [],
      },
    ],
    events: [
      {
        time: { elapsed: 18, extra: null },
        team: { id: 42, name: "Arsenal" },
        player: { id: 1004, name: "Bukayo Saka" },
        assist: { id: 1003, name: "Martin Odegaard" },
        type: "Goal",
        detail: "Normal Goal",
      },
      {
        time: { elapsed: 41, extra: null },
        team: { id: 42, name: "Arsenal" },
        player: { id: 1003, name: "Martin Odegaard" },
        assist: { id: null, name: null },
        type: "Goal",
        detail: "Penalty",
      },
      {
        time: { elapsed: 55, extra: null },
        team: { id: 49, name: "Chelsea" },
        player: { id: 2001, name: "Cole Palmer" },
        assist: { id: null, name: null },
        type: "Goal",
        detail: "Missed Penalty",
      },
      {
        time: { elapsed: 77, extra: null },
        team: { id: 42, name: "Arsenal" },
        player: { id: 1004, name: "Bukayo Saka" },
        assist: { id: 1005, name: "Leandro Trossard" },
        type: "subst",
        detail: "Substitution 1",
      },
      {
        time: { elapsed: 84, extra: null },
        team: { id: 49, name: "Chelsea" },
        player: { id: 2001, name: "Cole Palmer" },
        assist: { id: null, name: null },
        type: "Card",
        detail: "Second Yellow card",
      },
      {
        time: { elapsed: 90, extra: 4 },
        team: { id: 42, name: "Arsenal" },
        player: { id: 1005, name: "Leandro Trossard" },
        assist: { id: null, name: null },
        type: "Goal",
        detail: "Normal Goal",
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
                goals: { total: 0, conceded: 1, assists: 0, saves: 5 },
                passes: { total: 28, key: 0, accuracy: "22" },
                duels: { total: 2, won: 2 },
              },
            ],
          },
          {
            player: { id: 1003, name: "Martin Odegaard" },
            statistics: [
              {
                games: { minutes: 90, rating: "8.6", captain: true },
                shots: { total: 4, on: 2 },
                goals: { total: 1, assists: 1 },
                passes: { total: 64, key: 3, accuracy: "56" },
                tackles: { total: 3, blocks: 1, interceptions: 2 },
                dribbles: { attempts: 4, success: 3 },
                duels: { total: 9, won: 6 },
              },
            ],
          },
        ],
      },
    ],
  };

  const match = normalizeApiFootballFixture(fullFixture);
  assert.equal(match.usesDummyLineup, false);
  assert.equal(match.homeManager, "Mikel Arteta");
  assert.equal(match.homeTeam.lineup?.[0].position, "GK");

  // Verify stoppage time goal (90+4' -> 94), missed penalty ignored, second yellow -> RED_CARD, subst -> SUB_OUT + SUB_IN
  assert.equal(
    match.events?.some((e) => e.type === "GOAL" && e.playerId === "af-p-1005" && e.minute === 94),
    true
  );
  assert.equal(
    match.events?.some((e) => e.type === "GOAL" && e.playerId === "af-p-2001"),
    false
  );
  assert.equal(
    match.events?.some((e) => e.type === "RED_CARD" && e.playerId === "af-p-2001" && e.minute === 84),
    true
  );
  assert.equal(
    match.events?.some((e) => e.type === "SUB_IN" && e.playerId === "af-p-1005" && e.minute === 77),
    true
  );

  const built = buildTeamLineupForMatch(match, "HOME", []);
  const ode = built.startingLineup.find((p) => p.id === "af-p-1003");
  const raya = built.startingLineup.find((p) => p.id === "af-p-1001");
  const saliba = built.startingLineup.find((p) => p.id === "af-p-1002");

  assert.ok(ode);
  assert.equal(ode?.stats.passesTotal, 64);
  assert.equal(ode?.stats.passAccuracy, 56);
  assert.equal(ode?.stats.keyPasses, 3);
  assert.equal(ode?.stats.shotsTotal, 4);
  assert.equal(ode?.stats.shotsOnTarget, 2);
  assert.equal(ode?.stats.tackles, 3);
  assert.equal(ode?.stats.interceptions, 2);
  assert.equal(ode?.stats.blocks, 1);
  assert.equal(ode?.isCaptain, true);

  assert.equal(hasRealPlayerMatchStats(ode), true);
  const odeRows = buildRealMatchStatRows(ode!);
  assert.equal(
    odeRows.find((r) => r.label.includes("패스"))?.valueText,
    "56/64 (88%)"
  );
  assert.equal(
    odeRows.find((r) => r.label === "키패스")?.valueText,
    "3회"
  );

  assert.ok(raya);
  const rayaRows = buildRealMatchStatRows(raya!);
  assert.equal(
    rayaRows.find((r) => r.label.includes("선방"))?.valueText,
    "5회"
  );
  assert.equal(
    rayaRows.find((r) => r.label.includes("패스"))?.valueText,
    "22/28 (79%)"
  );
  assert.equal(raya?.stats.goalsConceded, 1);
  assert.equal(rayaRows.find((r) => r.label === "실점")?.valueText, "1골");
  // Rows expose only real values; no derived gauge percent or grade.
  assert.ok(rayaRows.every((r) => !("percent" in r) && !("tier" in r)));

  // Player without players[] stats returns false / [] cleanly (no fake seeded stats)
  assert.ok(saliba);
  assert.equal(hasRealPlayerMatchStats(saliba), false);
  assert.deepEqual(buildRealMatchStatRows(saliba!), []);
});

test("9. staleWhileRevalidateMs serves an expired date list at once and refreshes it with one shared upstream call", async () => {
  ApiFootballProvider.clearCachesForTesting();

  let currentTimeMs = Date.UTC(2026, 10, 23, 13);
  let callCount = 0;
  let homeGoals = 0;
  let releaseUpstream: (() => void) | null = null;
  const mockFetch: typeof fetch = async (input) => {
    callCount += 1;
    if (!String(input).includes("/fixtures?date=")) {
      return new Response(JSON.stringify({ errors: [], response: [] }), { status: 200 });
    }
    if (releaseUpstream === null) {
      // Hold the refresh until the test releases it, to observe sharing.
      await new Promise<void>((resolve) => {
        releaseUpstream = resolve;
      });
    }
    return new Response(
      JSON.stringify({
        errors: [],
        response: [
          {
            fixture: {
              id: 7001,
              date: "2026-11-23T12:30:00+00:00",
              status: { short: "1H", elapsed: 30 },
            },
            league: { id: 39, name: "Premier League", country: "England" },
            teams: {
              home: { id: 40, name: "Liverpool" },
              away: { id: 50, name: "Manchester City" },
            },
            goals: { home: homeGoals, away: 0 },
          },
        ],
      }),
      { status: 200 }
    );
  };
  const provider = new ApiFootballProvider({
    apiKey: "testapikey1234567890abcdef",
    fetchImpl: mockFetch,
    nowFn: () => currentTimeMs,
  });
  const swr = { staleWhileRevalidateMs: 60 * 60_000, enrichTopDetailsCount: 0 };

  releaseUpstream = () => {};
  const first = await provider.fetchMatchesForDate("2026-11-23", swr);
  assert.equal(first.revalidating, undefined, "a missing cache entry is loaded, not revalidated");
  const callsAfterFirst = callCount;

  // The list expired: the old one comes back at once.
  currentTimeMs += CACHE_TTL_MS.DATE_LIST + 5_000;
  homeGoals = 1;
  releaseUpstream = null;
  const backgroundTasks: Promise<unknown>[] = [];
  const stale = await provider.fetchMatchesForDate("2026-11-23", {
    ...swr,
    waitUntil: (task) => backgroundTasks.push(task),
  });
  assert.equal(stale.revalidating, true);
  assert.equal(stale.fromCache, true);
  assert.equal(stale.matches[0].id, "af-7001");
  assert.equal(backgroundTasks.length, 1, "the refresh is handed to waitUntil");

  // A blocking caller (refresh button) joins the running refresh.
  const blocking = provider.fetchMatchesForDate("2026-11-23", { enrichTopDetailsCount: 0 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(callCount, callsAfterFirst + 1, "one upstream call for both callers");
  (releaseUpstream as (() => void) | null)?.();
  const fresh = await blocking;
  await Promise.all(backgroundTasks);
  assert.equal(fresh.fromCache, false);
  assert.equal(callCount, callsAfterFirst + 1);

  // Expired longer ago than the window: the caller waits for upstream.
  currentTimeMs += CACHE_TTL_MS.DATE_LIST + 2 * 60 * 60_000;
  releaseUpstream = () => {};
  const tooOld = await provider.fetchMatchesForDate("2026-11-23", swr);
  assert.equal(tooOld.revalidating, undefined);
  assert.equal(tooOld.fromCache, false);

  ApiFootballProvider.clearCachesForTesting();
});

test("10. staleWhileRevalidateMs also serves an expired DB cache entry when the server memory is empty", async () => {
  ApiFootballProvider.clearCachesForTesting();
  let nowMs = Date.UTC(2026, 10, 24, 13, 30);
  let upstreamCalls = 0;
  const cacheRepo = new MemoryFixtureCacheRepository();
  const fixtureBody = JSON.stringify({
    errors: [],
    response: [
      {
        fixture: {
          id: 8001,
          date: "2026-11-24T12:30:00+00:00",
          status: { short: "2H", elapsed: 60 },
        },
        league: { id: 39, name: "Premier League", country: "England" },
        teams: {
          home: { id: 40, name: "Liverpool" },
          away: { id: 50, name: "Manchester City" },
        },
        goals: { home: 2, away: 1 },
      },
    ],
  });
  const makeProvider = () =>
    new ApiFootballProvider({
      apiKey: "testapikey1234567890abcdef",
      fetchImpl: async () => {
        upstreamCalls += 1;
        return new Response(fixtureBody, { status: 200 });
      },
      nowFn: () => nowMs,
      cacheRepo,
    });
  const options = { enrichTopDetailsCount: 0 };

  await makeProvider().fetchMatchesForDate("2026-11-24", options);
  assert.equal(upstreamCalls, 1);

  // A restarted server: memory caches are gone, the DB entry expired 10 minutes ago.
  ApiFootballProvider.clearCachesForTesting();
  nowMs += CACHE_TTL_MS.DATE_LIST + 10 * 60_000;
  const tasks: Promise<unknown>[] = [];
  const result = await makeProvider().fetchMatchesForDate("2026-11-24", {
    ...options,
    staleWhileRevalidateMs: 60 * 60_000,
    waitUntil: (task) => tasks.push(task),
  });
  assert.equal(result.revalidating, true);
  assert.deepEqual(result.matches.map((m) => m.id), ["af-8001"]);
  assert.equal(tasks.length, 1);
  await Promise.all(tasks);
  assert.equal(upstreamCalls, 2, "the background refresh calls upstream once");

  ApiFootballProvider.clearCachesForTesting();
});

test("10b. staleWhileRevalidateMs reuses a fresh DB snapshot without reading the date row twice", async () => {
  ApiFootballProvider.clearCachesForTesting();
  const nowMs = Date.UTC(2026, 10, 24, 13, 30);
  let staleReads = 0;
  let freshReads = 0;
  class CountingFixtureCacheRepository extends MemoryFixtureCacheRepository {
    override async getMatchesByDate(date: string, now?: number) {
      freshReads += 1;
      return super.getMatchesByDate(date, now);
    }
    override async getStaleMatchesByDate(date: string) {
      staleReads += 1;
      return super.getStaleMatchesByDate(date);
    }
  }
  const countingRepo = new CountingFixtureCacheRepository();
  const fixtureBody = JSON.stringify({
    errors: [],
    response: [
      {
        fixture: {
          id: 8002,
          date: "2026-11-24T12:30:00+00:00",
          status: { short: "2H", elapsed: 60 },
        },
        league: { id: 39, name: "Premier League", country: "England" },
        teams: {
          home: { id: 40, name: "Liverpool" },
          away: { id: 50, name: "Manchester City" },
        },
        goals: { home: 1, away: 0 },
      },
    ],
  });
  const makeProvider = () =>
    new ApiFootballProvider({
      apiKey: "testapikey1234567890abcdef",
      fetchImpl: async () => new Response(fixtureBody, { status: 200 }),
      nowFn: () => nowMs,
      cacheRepo: countingRepo,
    });
  const options = { enrichTopDetailsCount: 0 };

  await makeProvider().fetchMatchesForDate("2026-11-24", options);

  // Cold server memory while DB still holds a fresh snapshot.
  ApiFootballProvider.clearCachesForTesting();
  staleReads = 0;
  freshReads = 0;
  const result = await makeProvider().fetchMatchesForDate("2026-11-24", {
    ...options,
    staleWhileRevalidateMs: 60 * 60_000,
  });
  assert.equal(result.fromCache, true);
  assert.equal(result.revalidating, undefined);
  assert.deepEqual(result.matches.map((m) => m.id), ["af-8002"]);
  assert.equal(staleReads, 1, "DB date snapshot is read once in SWR check");
  assert.equal(freshReads, 0, "fresh DB snapshot must be reused from memory without a second DB read");

  ApiFootballProvider.clearCachesForTesting();
});

test("11. normalizeApiFootballFixture disambiguates Egypt Premier League (league 233) from English Premier League", () => {
  const egyptMatch = normalizeApiFootballFixture({
    fixture: {
      id: 99233,
      date: "2026-12-15T16:00:00+00:00",
      status: { short: "NS", elapsed: null },
    },
    league: { id: 233, name: "Premier League", country: "Egypt" },
    teams: {
      home: { id: 1577, name: "Al Ahly" },
      away: { id: 1040, name: "Zamalek SC" },
    },
    goals: { home: null, away: null },
  });

  assert.equal(egyptMatch.leagueId, "af-league-233");
  assert.equal(egyptMatch.leagueCountry, "이집트");
  assert.equal(egyptMatch.leagueName, "이집트 프리미어리그");
});

test("10. passes.accuracy is read as an accurate-pass count, and a count above passes.total is rejected", () => {
  const buildFixture = (accuracy: string) => ({
    fixture: { id: 777001, date: "2026-12-14T15:00:00+00:00", status: { short: "FT", elapsed: 90 } },
    league: { id: 39, name: "Premier League", country: "England", season: 2026 },
    teams: { home: { id: 42, name: "Arsenal" }, away: { id: 49, name: "Chelsea" } },
    goals: { home: 0, away: 0 },
    lineups: [
      {
        team: { id: 42, name: "Arsenal" },
        formation: "4-3-3",
        startXI: [{ player: { id: 1003, name: "Martin Odegaard", number: 8, pos: "M", grid: "3:2" } }],
        substitutes: [],
      },
      { team: { id: 49, name: "Chelsea" }, formation: "4-3-3", startXI: [], substitutes: [] },
    ],
    players: [
      {
        team: { id: 42, name: "Arsenal" },
        players: [
          {
            player: { id: 1003, name: "Martin Odegaard" },
            statistics: [{ games: { minutes: 90 }, passes: { total: 22, key: 1, accuracy } }],
          },
        ],
      },
    ],
  });

  const lowVolume = buildTeamLineupForMatch(
    normalizeApiFootballFixture(buildFixture("19")),
    "HOME",
    []
  ).startingLineup.find((p) => p.id === "af-p-1003");
  assert.equal(lowVolume?.stats.passAccuracy, 19);
  assert.equal(
    buildRealMatchStatRows(lowVolume!).find((r) => r.label.includes("패스"))?.valueText,
    "19/22 (86%)"
  );

  const inconsistent = buildTeamLineupForMatch(
    normalizeApiFootballFixture(buildFixture("30")),
    "HOME",
    []
  ).startingLineup.find((p) => p.id === "af-p-1003");
  assert.equal(inconsistent?.stats.passesTotal, 22);
  assert.equal(inconsistent?.stats.passAccuracy, undefined);
});

describe("stored facts and their age", () => {
  const T0 = Date.UTC(2026, 11, 26, 20, 40);
  const SECOND = 1_000;
  const FIXTURE_ID = 7001;
  const MATCH_ID = `af-${FIXTURE_ID}`;
  /** The match starts at 20:00 UTC, on the next day in Korea. */
  const DATE = "2026-12-27";
  const HOME = { id: 42, name: "Arsenal" };
  const AWAY = { id: 40, name: "Liverpool" };

  const goal = (elapsed: number, playerId: number): ApiFootballRawEvent => ({
    time: { elapsed, extra: null },
    team: playerId > 2000 ? AWAY : HOME,
    player: { id: playerId, name: `Player ${playerId}` },
    assist: { id: null, name: null },
    type: "Goal",
    detail: "Normal Goal",
  });
  const lineup = (team: typeof HOME, firstId: number): ApiFootballRawLineup => ({
    team,
    formation: "4-3-3",
    startXI: Array.from({ length: 11 }, (_, index) => ({
      player: {
        id: firstId + index,
        name: `Player ${firstId + index}`,
        number: index + 1,
        pos: index === 0 ? "G" : "M",
        grid: null,
      },
    })),
    substitutes: [],
  });
  const fixture = (
    elapsed: number,
    goals: [number, number],
    events: ApiFootballRawEvent[],
    short = "1H"
  ): ApiFootballRawFixtureItem => ({
    fixture: {
      id: FIXTURE_ID,
      date: "2026-12-26T20:00:00+00:00",
      status: { short, elapsed, extra: null },
    },
    league: { id: 39, name: "Premier League", country: "England" },
    teams: { home: HOME, away: AWAY },
    goals: { home: goals[0], away: goals[1] },
    score: {
      fulltime: short === "FT" ? { home: goals[0], away: goals[1] } : { home: null, away: null },
    },
    lineups: [lineup(HOME, 1001), lineup(AWAY, 2001)],
    events,
  });

  /** One process and one storage; `latencyMs` passes while a request is on its way. */
  function createWorld(repo = new MemoryFixtureCacheRepository()) {
    const world = {
      repo,
      nowMs: T0,
      latencyMs: 0,
      item: fixture(40, [1, 0], [goal(35, 1005)]),
      /** Other matches of the date. */
      others: [] as ApiFootballRawFixtureItem[],
      /** The parts of a detail that the provider already sends in its list. */
      inline: [] as ("lineups" | "events")[],
      hasDetailOutage: false,
      isQuotaUsedUp: false,
      whileRequesting: async () => {},
      requests: [] as string[],
      provider: () =>
        new ApiFootballProvider({
          apiKey: "valid-api_key-1234567890",
          cacheRepo: repo,
          nowFn: () => world.nowMs,
          fetchImpl: async (input) => {
            const { searchParams } = new URL(String(input));
            const isList = searchParams.has("date");
            world.requests.push(isList ? "list" : "detail");
            await world.whileRequesting();
            world.nowMs += world.latencyMs;
            if (world.isQuotaUsedUp) return new Response("", { status: 429 });
            if (!isList && world.hasDetailOutage) return new Response("", { status: 500 });
            const wanted = (searchParams.get("ids") ?? searchParams.get("id"))?.split("-").map(Number);
            const items = [world.item, ...world.others].filter(
              (item) => !wanted || wanted.includes(item.fixture?.id ?? 0)
            );
            const response = items.map((item) => {
              if (!isList) return item;
              const { lineups: _lineups, events: _events, players: _players, ...listItem } = item;
              return { ...listItem, ...Object.fromEntries(world.inline.map((key) => [key, item[key]])) };
            });
            return new Response(JSON.stringify({ errors: [], response }), { status: 200 });
          },
        }),
      detail: async () => (await world.provider().fetchFixtureDetail(FIXTURE_ID)).match!,
      list: async (options?: { enrichTopDetailsCount?: number }) =>
        (await world.provider().fetchMatchesForDate(DATE, options)).matches[0],
      stored: async () => (await repo.getStaleFixtureDetail(FIXTURE_ID))!.match,
      storedList: async () => (await repo.getStaleMatchesByDate(DATE))!.matches[0],
      /** Another server instance, or this one after a restart. */
      loseMemory: () => ApiFootballProvider.clearCachesForTesting(),
    };
    return world;
  }
  class FailingRepository extends MemoryFixtureCacheRepository {
    isFailing = false;
    /** Only details cannot be stored, as when another writer holds the lock of their row. */
    isDetailLocked = false;
    isDetailUnreadable = false;
    override async getStaleFixtureDetail(fixtureId: number) {
      return this.isDetailUnreadable ? null : super.getStaleFixtureDetail(fixtureId);
    }
    afterListStored = async () => {};
    override async updateFixtureDetail(
      input: Parameters<MemoryFixtureCacheRepository["updateFixtureDetail"]>[0]
    ) {
      return this.isFailing || this.isDetailLocked ? null : super.updateFixtureDetail(input);
    }
    override async setMatchesByDate(
      input: Parameters<MemoryFixtureCacheRepository["setMatchesByDate"]>[0]
    ) {
      const stored = this.isFailing ? null : await super.setMatchesByDate(input);
      await this.afterListStored();
      return stored;
    }
  }
  const goalTimes = (match: Match) => ({
    halted: match.haltedAtMs,
    fact: match.pricingFacts?.scoringTimeline[0]?.detectedAt,
    event: match.events?.find(({ type }) => type === "GOAL")?.detectedAt,
  });

  const detectionTimes = (match: Match) =>
    match.events?.filter(({ type }) => type === "GOAL").map(({ detectedAt }) => detectedAt);

  beforeEach(() => ApiFootballProvider.clearCachesForTesting());

  it("stores the facts of a detail with the time before its request", async () => {
    const world = createWorld();
    world.latencyMs = 4 * SECOND;
    const match = await world.detail();
    assert.equal(match.detailFetchedAtMs, T0);
    assert.deepEqual(match.pricingFacts?.score, { home: 1, away: 0 });
    assert.deepEqual(match.pricingFacts?.clock, { phase: "1H", minute: 40 });
    assert.equal(match.haltedAtMs, T0 + 4 * SECOND, "seen when the answer arrived");
    assert.deepEqual(await world.stored(), match);
    assert.equal((await world.repo.getStaleFixtureDetail(FIXTURE_ID))?.fetchedAtMs, T0);

    world.loseMemory();
    const listed = createWorld();
    listed.latencyMs = 4 * SECOND;
    assert.equal((await listed.list()).detailFetchedAtMs, T0 + 4 * SECOND, "sent after the list");

    world.loseMemory();
    const several = createWorld();
    several.latencyMs = 4 * SECOND;
    const { fixture: info, ...rest } = several.item;
    several.others = [{ ...rest, fixture: { ...info, id: FIXTURE_ID + 1 } }];
    const { matches } = await several.provider().fetchMatchesForDate(DATE);
    assert.deepEqual(several.requests, ["list", "detail"], "one request for both");
    assert.deepEqual(
      matches.map(({ detailFetchedAtMs }) => detailFetchedAtMs),
      [T0 + 4 * SECOND, T0 + 4 * SECOND]
    );
  });

  it("requests an expired detail again", async () => {
    const world = createWorld();
    await world.list();
    world.nowMs += 60 * SECOND;
    assert.equal((await world.list()).detailFetchedAtMs, T0 + 60 * SECOND);
    assert.deepEqual(world.requests, ["list", "detail", "detail"]);
    world.nowMs = T0 + CACHE_TTL_MS.DATE_LIST;
    assert.equal((await world.list()).detailFetchedAtMs, world.nowMs);
    assert.deepEqual(world.requests, ["list", "detail", "detail", "list", "detail"]);
  });

  describe("the lifetime of a list", () => {
    const MINUTE = 60 * SECOND;
    const HOUR = 60 * MINUTE;
    const MIDNIGHT = Date.UTC(2026, 11, 26, 15); // DATE begins in Korea
    const createUpcoming = (nowMs: number) => {
      const world = createWorld();
      world.nowMs = nowMs;
      world.item = fixture(0, [0, 0], [], "NS");
      return world;
    };
    const countLists = (world: ReturnType<typeof createWorld>) =>
      world.requests.filter((kind) => kind === "list").length;

    for (const from of ["memory", "storage"] as const) {
      it(`follows in ${from} the distance of its date when it is read`, async () => {
        for (const [fetchedAtMs, lastFreshMs] of [
          [MIDNIGHT - 40 * HOUR, 6 * HOUR],
          [MIDNIGHT - 25 * HOUR, HOUR],
          [MIDNIGHT - 10 * HOUR, HOUR],
          [MIDNIGHT - 10 * MINUTE, 10 * MINUTE],
          [MIDNIGHT - MINUTE, 5 * MINUTE],
          [MIDNIGHT, 5 * MINUTE],
          [MIDNIGHT + 47 * HOUR, 5 * MINUTE],
          [MIDNIGHT + 48 * HOUR - MINUTE, 6 * HOUR],
          [MIDNIGHT + 60 * 24 * HOUR, 6 * HOUR],
        ]) {
          ApiFootballProvider.clearCachesForTesting();
          const world = createUpcoming(fetchedAtMs);
          await world.list();
          for (const [ageMs, expected] of [[lastFreshMs - 1, 1], [lastFreshMs, 2]]) {
            world.nowMs = fetchedAtMs + ageMs;
            if (from === "memory") world.repo.clear();
            else world.loseMemory();
            await world.list();
            assert.equal(countLists(world), expected, `${(fetchedAtMs - MIDNIGHT) / MINUTE} ${ageMs}`);
          }
        }
      });

      it(`is shown from ${from} right after midnight while a new one is loaded`, async () => {
        const world = createUpcoming(MIDNIGHT - 10 * MINUTE);
        await world.list();
        if (from === "memory") world.repo.clear();
        else world.loseMemory();
        world.nowMs = MIDNIGHT + SECOND;
        const tasks: Promise<unknown>[] = [];
        const result = await world.provider().fetchMatchesForDate(DATE, {
          staleWhileRevalidateMs: HOUR,
          waitUntil: (task) => tasks.push(task),
        });
        assert.equal(result.revalidating, true);
        await Promise.all(tasks);
        assert.equal(countLists(world), 2);
      });

      it(`is 5 minutes in ${from} for every date while details are missing`, async () => {
        // Otherwise an hour for the list of tomorrow, and 6 for one of three days ago.
        for (const fetchedAtMs of [MIDNIGHT - 90 * MINUTE, MIDNIGHT + 72 * HOUR]) {
          ApiFootballProvider.clearCachesForTesting();
          const world = createUpcoming(fetchedAtMs);
          const date = new Date(MIDNIGHT + 15 * MINUTE).toISOString();
          world.item = { ...world.item, fixture: { ...world.item.fixture, date } };
          world.hasDetailOutage = true;
          await world.list();
          world.hasDetailOutage = false;
          for (const [ageMs, expected] of [[5 * MINUTE - 1, 1], [5 * MINUTE, 2], [HOUR, 2]]) {
            world.nowMs = fetchedAtMs + ageMs;
            if (from === "memory") world.repo.clear();
            else world.loseMemory();
            await world.list();
            assert.equal(countLists(world), expected, `${(fetchedAtMs - MIDNIGHT) / HOUR} ${ageMs}`);
          }
        }
      });
    }

    it("is 5 minutes for yesterday while a match of it runs after midnight", async () => {
      const world = createWorld();
      world.nowMs = MIDNIGHT + 24 * HOUR + 10 * MINUTE;
      const load = () => world.provider().fetchMatchesForDate(DATE, { onlyWhileActive: true });
      world.item = {
        ...world.item,
        fixture: { ...world.item.fixture, date: new Date(world.nowMs - HOUR).toISOString() },
      };
      await load();
      world.nowMs += 5 * MINUTE;
      await load();
      assert.equal(countLists(world), 2);
    });

    it("follows the date also while the list cannot be stored", async () => {
      const repo = new FailingRepository();
      repo.isFailing = true;
      const world = createWorld(repo);
      world.item = fixture(0, [0, 0], [], "PST");
      world.nowMs = MIDNIGHT + 48 * HOUR - MINUTE;
      await world.list();
      world.nowMs += HOUR;
      await world.list();
      assert.equal(countLists(world), 1);
    });

    it("does not begin with an answer that failed", async () => {
      const repo = new MemoryFixtureCacheRepository();
      const answers = [
        new Response("", { status: 500 }),
        Response.json({ errors: { server: "busy" }, response: [] }),
        Response.json({ message: "busy" }),
        Response.json({ errors: [], response: null }),
      ];
      for (const answer of answers) {
        const provider = new ApiFootballProvider({
          apiKey: "valid-api_key-1234567890",
          cacheRepo: repo,
          nowFn: () => MIDNIGHT + 72 * HOUR,
          fetchImpl: async () => answer,
        });
        await assert.rejects(provider.fetchMatchesForDate(DATE), ApiFootballError);
        assert.equal(await repo.getStaleMatchesByDate(DATE), null);
      }
      const world = createWorld(repo);
      world.nowMs = MIDNIGHT + 72 * HOUR;
      await world.list();
      assert.equal(countLists(world), 1, "the next request asks again");
    });
  });

  describe("the lifetime of a detail", () => {
    const MINUTE = 60 * SECOND;
    const HOUR = 60 * MINUTE;
    const KICKOFF = Date.UTC(2026, 11, 26, 20);
    const createUpcoming = (nowMs: number, short = "NS") => {
      const world = createWorld();
      world.nowMs = nowMs;
      world.item = fixture(0, [0, 0], [], short);
      return world;
    };
    const countDetails = (world: ReturnType<typeof createWorld>) =>
      world.requests.filter((kind) => kind === "detail").length;

    for (const from of ["memory", "storage"] as const) {
      it(`follows in ${from} the time to the kickoff when it is read`, async () => {
        for (const [short, fetchedAtMs, lastFreshMs] of [
          ["NS", KICKOFF - 20 * HOUR, 6 * HOUR],
          ["NS", KICKOFF - 3 * HOUR, HOUR],
          ["NS", KICKOFF - 2 * HOUR, 5 * MINUTE],
          ["PST", KICKOFF + 72 * HOUR, 6 * HOUR],
          ["CANC", KICKOFF - HOUR, 6 * HOUR],
          ["TBD", KICKOFF - HOUR, 6 * HOUR],
          ["2H", KICKOFF + 6 * HOUR, 18 * SECOND],
          ["2H", KICKOFF + 6 * HOUR + 1, 5 * MINUTE],
          ["2H", KICKOFF + 72 * HOUR, 5 * MINUTE],
        ] as const) {
          ApiFootballProvider.clearCachesForTesting();
          const world = createUpcoming(fetchedAtMs, short);
          await world.detail();
          for (const [ageMs, expected] of [[lastFreshMs - 1, 1], [lastFreshMs, 2]]) {
            world.nowMs = fetchedAtMs + ageMs;
            if (from === "memory") world.repo.clear();
            else world.loseMemory();
            await world.detail();
            assert.equal(countDetails(world), expected, `${short} ${ageMs}`);
          }
        }
      });

      it(`serves the next lists from ${from} until 2 hours before the kickoff`, async () => {
        const world = createUpcoming(KICKOFF - 3 * HOUR);
        await world.detail();
        await world.list();
        for (const [untilKickoffMs, expected] of [[2 * HOUR + MINUTE, 1], [2 * HOUR - 5 * MINUTE, 2]]) {
          world.nowMs = KICKOFF - untilKickoffMs;
          if (from === "memory") world.repo.clear();
          else world.loseMemory();
          await world.list();
          assert.equal(countDetails(world), expected);
        }
      });

      it(`ends in ${from} when the list shows another kickoff`, async () => {
        const world = createUpcoming(KICKOFF - 10 * HOUR);
        await world.detail();
        await world.list();
        world.nowMs += HOUR;
        // The same time as the detail, in the time zone that lists are requested with.
        const date = "2026-12-27T05:00:00+09:00";
        world.item = { ...world.item, fixture: { ...world.item.fixture, date } };
        if (from === "memory") world.repo.clear();
        else world.loseMemory();
        await world.list();
        assert.equal(countDetails(world), 1);

        world.nowMs += HOUR;
        const moved = "2026-12-27T03:00:00+09:00";
        world.item = { ...world.item, fixture: { ...world.item.fixture, date: moved } };
        if (from === "memory") world.repo.clear();
        else world.loseMemory();
        assert.equal((await world.list()).utcDate, moved);
        assert.equal(countDetails(world), 2);
      });

      it(`is 5 minutes in ${from} for an answer without lineups or events`, async () => {
        for (const key of ["lineups", "events"] as const) {
          for (const [short, fetchedAtMs] of [
            ["NS", KICKOFF - 10 * HOUR],
            ["FT", KICKOFF + 3 * HOUR],
          ] as const) {
            ApiFootballProvider.clearCachesForTesting();
            const world = createUpcoming(fetchedAtMs, short);
            const { [key]: _missing, ...partial } = world.item;
            world.item = partial;
            await world.detail();
            for (const [ageMs, expected] of [[5 * MINUTE - 1, 1], [5 * MINUTE, 2]]) {
              world.nowMs = fetchedAtMs + ageMs;
              if (from === "memory") world.repo.clear();
              else world.loseMemory();
              await world.detail();
              assert.equal(countDetails(world), expected, `${key} ${short}`);
            }
          }
        }
      });

      it(`is 5 minutes in ${from} for a finished list with such an answer`, async () => {
        for (const key of ["lineups", "events"] as const) {
          ApiFootballProvider.clearCachesForTesting();
          const world = createUpcoming(KICKOFF + 72 * HOUR, "FT");
          const { item } = world;
          const { [key]: _missing, ...partial } = item;
          const listAfter = async (waitedMs: number) => {
            world.nowMs += waitedMs;
            if (from === "memory") world.repo.clear();
            else world.loseMemory();
            const match = await world.list();
            return [match.detailFetched === true, countDetails(world)];
          };
          world.item = partial;
          assert.deepEqual(await listAfter(0), [false, 1], key);
          assert.deepEqual(await listAfter(5 * MINUTE - 1), [false, 1], key);
          world.item = item;
          assert.deepEqual(await listAfter(1), [true, 2], key);
          assert.deepEqual(await listAfter(20 * MINUTE), [true, 2], "complete by now");
        }
      });
    }

    it("does not begin with an answer that lacks the state of the match", async () => {
      const good = fixture(0, [0, 0], [], "NS");
      for (const broken of [
        { ...good, fixture: { ...good.fixture, status: undefined } },
        { ...good, fixture: { ...good.fixture, date: undefined } },
        { ...good, teams: undefined },
        { ...good, league: undefined },
      ]) {
        ApiFootballProvider.clearCachesForTesting();
        const world = createUpcoming(KICKOFF - 10 * HOUR);
        world.item = broken;
        assert.equal((await world.provider().fetchFixtureDetail(FIXTURE_ID)).match, null);
        assert.equal(await world.repo.getStaleFixtureDetail(FIXTURE_ID), null);

        world.item = good;
        world.nowMs += MINUTE;
        const known = await world.detail();
        assert.equal(known.status, "UPCOMING");
        world.item = broken;
        world.nowMs += 6 * HOUR;
        assert.deepEqual(await world.detail(), known, "the last good one stays");
        assert.deepEqual(await world.stored(), known);
      }
    });

    it("is loaded once for requests at the same time", async () => {
      const world = createUpcoming(KICKOFF - 10 * HOUR);
      const load = () => world.provider().fetchFixtureDetail(FIXTURE_ID);
      const results = await Promise.all([load(), load(), load()]);
      assert.equal(countDetails(world), 1);
      assert.deepEqual(results.map(({ match }) => match?.id), Array(3).fill(`af-${FIXTURE_ID}`));
      world.nowMs += 6 * HOUR;
      await load();
      assert.equal(countDetails(world), 2);
    });

    it("is not loaded for an order by the earlier request of a page", async () => {
      const world = createUpcoming(KICKOFF - 10 * HOUR);
      const page = world.provider().fetchFixtureDetail(FIXTURE_ID);
      const order = world.provider().fetchFreshFixtureDetail(FIXTURE_ID, 0);
      assert.equal((await order)?.id, (await page).match?.id);
      assert.equal(countDetails(world), 2);
    });

    it("asks for a detail that could not be loaded once a minute", async () => {
      for (const failure of ["outage", "unknown"]) {
        ApiFootballProvider.clearCachesForTesting();
        const world = createUpcoming(KICKOFF - 10 * HOUR);
        const { item } = world;
        world.hasDetailOutage = failure === "outage";
        if (failure === "unknown") world.item = { ...item, fixture: { ...item.fixture, id: 1 } };
        const load = () => world.provider().fetchFixtureDetail(FIXTURE_ID).catch(() => null);
        await load();
        world.nowMs += MINUTE - 1;
        await load();
        assert.equal(countDetails(world), 1, failure);
        world.hasDetailOutage = false;
        world.item = item;
        world.nowMs += 1;
        assert.equal((await load())?.match?.id, `af-${FIXTURE_ID}`, failure);
      }
    });
  });

  it("changes nothing else in the match", async () => {
    const world = createWorld();
    const { events, ...expected } = normalizeApiFootballFixture(world.item);
    for (const match of [await world.detail(), await world.list()]) {
      const rest: Match = { ...match };
      for (const key of ["pricingFacts", "haltedAtMs", "detailFetchedAtMs"] as const) {
        assert.notEqual(rest[key], undefined, key);
        delete rest[key];
      }
      assert.deepEqual(rest, {
        ...expected,
        detailFetched: true,
        events: events?.map((event) => (event.type === "GOAL" ? { ...event, detectedAt: T0 } : event)),
      });
    }
  });

  it("keeps halt and detection times when process memory is lost", async () => {
    const world = createWorld();
    const first = goalTimes(await world.detail());
    assert.deepEqual(first, { halted: T0, fact: T0, event: T0 });
    for (const read of [world.detail, world.list]) {
      world.loseMemory();
      world.nowMs += 60 * SECOND;
      assert.deepEqual(goalTimes(await read()), first);
      assert.deepEqual(goalTimes(await world.stored()), first);
    }
  });

  it("shows a waiting score in the detail and in the list", async () => {
    const world = createWorld();
    await world.list();
    world.nowMs += 60 * SECOND;
    world.item = fixture(41, [2, 0], [goal(35, 1005)]);
    const match = await world.list();
    assert.deepEqual(match.unsettled?.difference, { home: 1, away: 0 });
    assert.equal(match.homeTeam.score, 2);
    assert.deepEqual(await world.stored(), match);
    assert.deepEqual(await world.storedList(), match);
  });

  for (const from of ["memory", "storage"] as const) {
    describe(`a new list with a detail from ${from}`, () => {
      const EXPIRED_MS = T0 + CACHE_TTL_MS.DATE_LIST;
      /** The list has just expired, the detail is 4 seconds old and known only there. */
      const withFreshDetail = async () => {
        const world = createWorld();
        await world.list();
        world.nowMs = EXPIRED_MS - 4 * SECOND;
        const detail = await world.detail();
        world.nowMs = EXPIRED_MS;
        world.requests.length = 0;
        if (from === "memory") world.repo.clear();
        else world.loseMemory();
        return { world, detail };
      };

      it("reuses it with its own age", async () => {
        const { world, detail } = await withFreshDetail();
        assert.deepEqual(await world.list(), detail);
        assert.equal(detail.detailFetchedAtMs, EXPIRED_MS - 4 * SECOND);
        assert.deepEqual(world.requests, ["list"]);
      });

      it("requests it again when the list has another score or status", async () => {
        for (const item of [
          fixture(41, [2, 0], [goal(35, 1005), goal(41, 1006)]),
          fixture(41, [1, 1], [goal(35, 1005), goal(41, 2006)]),
          fixture(45, [1, 0], [goal(35, 1005)], "HT"),
          fixture(46, [1, 0], [goal(35, 1005)], "2H"),
          fixture(90, [1, 0], [goal(35, 1005)], "FT"),
        ]) {
          ApiFootballProvider.clearCachesForTesting();
          const { world } = await withFreshDetail();
          world.item = item;
          const match = await world.list();
          assert.deepEqual(world.requests, ["list", "detail"]);
          assert.equal(match.detailFetchedAtMs, EXPIRED_MS);
          assert.equal(match.pricingFacts?.scoringTimeline.length, item.events?.length);
        }
      });
    });
  }

  it("requests a detail again when a match is called off before kickoff", async () => {
    // Ten hours before the kickoff, where an opened detail is good for 6 hours.
    const ahead = (short: string) => {
      const item = fixture(0, [0, 0], [], short);
      return { ...item, fixture: { ...item.fixture, date: new Date(T0 + 36_000_000).toISOString() } };
    };
    for (const short of ["SUSP", "ABD"]) {
      ApiFootballProvider.clearCachesForTesting();
      const world = createWorld();
      const live = world.item;
      world.others = [{ ...live, fixture: { ...live.fixture, id: FIXTURE_ID + 1 } }];
      world.item = ahead("NS");
      await world.detail();
      await world.list();
      world.nowMs += CACHE_TTL_MS.DATE_LIST;
      world.item = ahead(short);
      const match = await world.list();
      assert.equal(match.providerStatus, short);
      assert.equal(match.detailFetchedAtMs, world.nowMs);
    }
  });

  it("asks for an interrupted match no more often than for an upcoming one", async () => {
    for (const short of ["INT", "SUSP", "ABD"]) {
      ApiFootballProvider.clearCachesForTesting();
      const world = createWorld();
      world.item = fixture(40, [1, 0], [goal(35, 1005)], short);
      assert.equal((await world.list()).status, "LIVE");
      world.requests.length = 0;
      world.nowMs += CACHE_TTL_MS.PRE_LINEUPS - 1;
      await world.list();
      await world.detail();
      assert.deepEqual(world.requests, [], short);
      world.nowMs += CACHE_TTL_MS.DATE_LIST;
      world.item = fixture(41, [1, 0], [goal(35, 1005)]);
      assert.equal((await world.list()).rawStatus, "1H", "until it goes on");
    }
  });

  it("reuses a finished detail that has no provider status", async () => {
    const world = createWorld();
    world.item = fixture(90, [1, 0], [goal(35, 1005)], "FT");
    const { providerStatus: _providerStatus, ...detail } = await world.detail();
    world.loseMemory();
    const other = createWorld();
    other.item = world.item;
    await other.repo.updateFixtureDetail({
      fixtureId: FIXTURE_ID,
      fetchedAtMs: T0,
      ttlMs: null,
      update: () => detail,
    });
    assert.deepEqual(await other.list(), detail);
    assert.deepEqual(other.requests, ["list"]);

    other.repo.clear();
    world.loseMemory();
    await other.repo.updateFixtureDetail({
      fixtureId: FIXTURE_ID,
      fetchedAtMs: T0,
      ttlMs: null,
      update: () => ({ ...detail, status: "LIVE" }),
    });
    assert.equal((await other.list()).status, "FT", "an unfinished one is requested again");
  });

  it("serves a stored list without new requests once the quota is used up", async () => {
    const world = createWorld();
    const known = await world.list();
    world.loseMemory();
    world.nowMs += CACHE_TTL_MS.DATE_LIST;
    world.requests.length = 0;
    world.isQuotaUsedUp = true;
    assert.deepEqual([await world.list(), await world.list()], [known, known]);
    assert.deepEqual(world.requests, ["list"]);
  });

  it("keeps a finished list for good only when every match has its detail", async () => {
    const world = createWorld();
    world.item = fixture(90, [1, 0], [goal(35, 1005)], "FT");
    world.hasDetailOutage = true;
    await world.list();
    const expiresAtMs = async () => (await world.repo.getStaleMatchesByDate(DATE))?.expiresAtMs;
    assert.equal(await expiresAtMs(), T0 + CACHE_TTL_MS.DATE_LIST);
    world.hasDetailOutage = false;
    world.nowMs += CACHE_TTL_MS.DATE_LIST;
    assert.equal((await world.list()).events?.length, 1);
    assert.equal(await expiresAtMs(), null);
  });

  it("ends the facts with the match", async () => {
    const world = createWorld();
    await world.list();
    world.nowMs += 60 * SECOND;
    world.item = fixture(90, [1, 0], [goal(35, 1005)], "FT");
    const match = await world.list();
    assert.deepEqual(match.pricingFacts?.clock, { phase: "FT", minute: 90 });
    assert.equal(match.providerStatus, "FT");
    assert.equal((await world.repo.getStaleFixtureDetail(FIXTURE_ID))?.expiresAtMs, null);
  });

  it("gives a match known only from a list no age and no facts", async () => {
    const match = await createWorld().list({ enrichTopDetailsCount: 0 });
    assert.equal(match.homeTeam.score, 1);
    assert.equal(match.providerStatus, "1H");
    for (const key of ["detailFetchedAtMs", "pricingFacts", "unsettled", "haltedAtMs"] as const) {
      assert.equal(key in match, false, key);
    }
  });

  it("shows the last known facts, events, lineups, and ratings with a new list when details fail", async () => {
    const world = createWorld();
    const player = { id: 1005, name: "Player 1005" };
    world.item.players = [
      { team: HOME, players: [{ player, statistics: [{ games: { minutes: 40, rating: "7.9" } }] }] },
    ];
    const known = await world.list();
    world.nowMs += CACHE_TTL_MS.DATE_LIST;
    world.hasDetailOutage = true;
    world.item = fixture(41, [2, 0], [goal(35, 1005), goal(41, 1006)]);
    const match = await world.list();
    assert.equal(match.homeTeam.score, 2);
    assert.equal(match.events?.length, 1);
    assert.equal(goalTimes(match).event, T0);
    const homeIds = (of: Match) => of.homeTeam.lineup?.map(({ id }) => id);
    assert.equal(homeIds(match)?.length, 11);
    assert.deepEqual(homeIds(match), homeIds(known));
    assert.equal(match.homeTeam.lineup?.find(({ id }) => id === "af-p-1005")?.rating, 7.9);
    for (const shown of [match, await world.storedList()]) {
      assert.deepEqual(shown.pricingFacts, known.pricingFacts);
      assert.equal(shown.haltedAtMs, T0);
      assert.equal(shown.detailFetchedAtMs, T0, "the age belongs to the facts");
    }
    assert.deepEqual(await world.stored(), known);

    world.hasDetailOutage = false;
    world.item = fixture(41, [2, 0], [goal(35, 1005), goal(41, 1006)], "INT");
    await world.detail();
    world.hasDetailOutage = true;
    world.nowMs += CACHE_TTL_MS.DATE_LIST;
    assert.equal((await world.list()).events?.length, 2, "also from an interrupted match");
  });

  it("takes a list item as a detail only when it has lineups and events", async () => {
    const world = createWorld();
    world.hasDetailOutage = true;
    world.inline = ["lineups"];
    assert.equal("detailFetchedAtMs" in (await world.list()), false);
    assert.equal(await world.repo.getStaleFixtureDetail(FIXTURE_ID), null);

    world.nowMs += CACHE_TTL_MS.DATE_LIST;
    world.latencyMs = 4 * SECOND;
    world.inline = ["lineups", "events"];
    const match = await world.list();
    assert.equal(match.detailFetchedAtMs, T0 + CACHE_TTL_MS.DATE_LIST);
    assert.deepEqual(match.pricingFacts?.score, { home: 1, away: 0 });
    assert.deepEqual(await world.stored(), match);

    world.loseMemory();
    const interrupted = createWorld();
    interrupted.item = fixture(30, [1, 0], [goal(25, 1005)], "INT");
    interrupted.inline = ["lineups"];
    interrupted.hasDetailOutage = true;
    assert.equal("detailFetchedAtMs" in (await interrupted.list()), false);
    assert.equal(await interrupted.repo.getStaleFixtureDetail(FIXTURE_ID), null);

    for (const short of ["NS", "TBD"]) {
      world.loseMemory();
      const upcoming = createWorld();
      upcoming.item = fixture(0, [0, 0], [], short);
      upcoming.inline = ["lineups", "events"];
      assert.equal((await upcoming.list()).detailFetchedAtMs, T0);
      assert.deepEqual(upcoming.requests, ["list"], "no events are expected before kickoff");
    }
  });

  it("mixes nothing older into a list item taken as a detail", async () => {
    const world = createWorld();
    const player = { id: 1005, name: "Player 1005" };
    world.item.players = [
      { team: HOME, players: [{ player, statistics: [{ games: { minutes: 40, rating: "7.9" } }] }] },
    ];
    const rating = (match: Match) =>
      match.homeTeam.lineup?.find(({ id }) => id === "af-p-1005")?.rating;
    assert.equal(rating(await world.list()), 7.9);
    world.nowMs += CACHE_TTL_MS.DATE_LIST;
    world.inline = ["lineups", "events"];
    const match = await world.list();
    assert.equal(match.detailFetchedAtMs, T0 + CACHE_TTL_MS.DATE_LIST);
    assert.equal(rating(match), undefined);
  });

  it("keeps a newer list when an older detail arrives late", async () => {
    for (const isFailing of [false, true]) {
      ApiFootballProvider.clearCachesForTesting();
      const repo = new FailingRepository();
      repo.isFailing = isFailing;
      const world = createWorld(repo);
      const older = world.item;
      world.whileRequesting = async () => {
        world.whileRequesting = async () => {};
        world.nowMs += 40 * SECOND;
        world.item = fixture(90, [2, 0], [goal(35, 1005), goal(88, 1006)], "FT");
        await world.list({ enrichTopDetailsCount: 0 });
        world.item = older;
      };
      assert.equal((await world.detail()).homeTeam.score, 1);
      const match = await world.list();
      assert.deepEqual([match.status, match.homeTeam.score], ["FT", 2]);
      assert.deepEqual(world.requests, ["detail", "list"], "from process memory");
      if (!isFailing) assert.deepEqual(await world.storedList(), match);
    }
  });

  it("remembers a newer list that another instance stored while its own was loading", async () => {
    const world = createWorld();
    const ids = async () =>
      (await world.provider().fetchMatchesForDate(DATE)).matches.map(({ id }) => id);
    world.whileRequesting = async () => {
      world.whileRequesting = async () => {};
      const match = normalizeApiFootballFixture(world.item);
      await world.repo.setMatchesByDate({
        date: DATE,
        matches: [match, { ...match, id: "af-7002" }],
        status: "LIVE",
        fetchedAtMs: T0 + 10 * SECOND,
        ttlMs: 35 * SECOND,
      });
    };
    assert.deepEqual(await ids(), [MATCH_ID, "af-7002"]);
    assert.deepEqual(world.requests, ["list", "detail"]);
    assert.deepEqual(await ids(), [MATCH_ID, "af-7002"]);
    assert.deepEqual(world.requests, ["list", "detail", "detail"], "the detail of the other match");
  });

  for (const from of ["another instance", "this process while storage fails"] as const) {
    it(`forgets a newer list of ${from} when that one expires`, async () => {
      const repo = new FailingRepository();
      const world = createWorld(repo);
      const live = world.item;
      const upcoming = fixture(0, [0, 0], [], "NS");
      world.item = upcoming;
      world.hasDetailOutage = true;
      world.whileRequesting = async () => {
        world.whileRequesting = async () => {};
        world.nowMs = T0 + 10 * SECOND;
        repo.isFailing = from !== "another instance";
        world.item = live;
        await world.list({ enrichTopDetailsCount: 0 });
        world.item = upcoming;
        if (!repo.isFailing) world.loseMemory();
      };
      assert.equal((await world.list({ enrichTopDetailsCount: 1 })).status, "LIVE");
      world.requests.length = 0;
      const expiresAtMs = T0 + 10 * SECOND + CACHE_TTL_MS.DATE_LIST;
      world.nowMs = expiresAtMs - SECOND;
      await world.list({ enrichTopDetailsCount: 0 });
      assert.deepEqual(world.requests, []);
      world.nowMs = expiresAtMs;
      await world.list({ enrichTopDetailsCount: 0 });
      assert.equal(world.requests[0], "list");
    });
  }

  it("remembers a detail that arrives while the list is being stored", async () => {
    const repo = new FailingRepository();
    const world = createWorld(repo);
    let newer: Match | null = null;
    repo.afterListStored = async () => {
      repo.afterListStored = async () => {};
      world.nowMs += 36 * SECOND;
      newer = await world.detail();
      world.nowMs = T0 + SECOND;
    };
    await world.list();
    assert.deepEqual(await world.list(), newer);
    assert.deepEqual(world.requests, ["list", "detail", "detail"]);
  });

  it("keeps a newer detail that another instance stored while the list was loading", async () => {
    const world = createWorld();
    const first = await world.list();
    world.nowMs += CACHE_TTL_MS.DATE_LIST;
    let newer = first;
    world.whileRequesting = async () => {
      world.nowMs += SECOND;
      newer = { ...first, minute: 41, detailFetchedAtMs: world.nowMs };
      await world.repo.patchFixturesInCachedDates([newer]);
    };
    assert.deepEqual(await world.list({ enrichTopDetailsCount: 0 }), newer);
    assert.equal(newer.detailFetchedAtMs, T0 + CACHE_TTL_MS.DATE_LIST + SECOND);
    assert.deepEqual(await world.list(), newer, "from process memory");
    assert.deepEqual(world.requests, ["list", "detail", "list"]);
  });

  it("keeps a newer detail of a stored list in process memory", async () => {
    const repo = new FailingRepository();
    const world = createWorld(repo);
    const newer: Match = {
      ...(await world.list({ enrichTopDetailsCount: 0 })),
      minute: 41,
      detailFetchedAtMs: T0 + 2 * SECOND,
    };
    await repo.patchFixturesInCachedDates([newer]);
    world.loseMemory();
    world.nowMs = T0 + SECOND;
    assert.deepEqual(await world.list(), newer);
    repo.isFailing = true;
    assert.equal((await world.detail()).detailFetchedAtMs, T0 + SECOND);
    assert.deepEqual(await world.list(), newer);
    assert.deepEqual(world.requests, ["list", "detail"]);
  });

  it("keeps the provider's own status", () => {
    const statusOf = (short: string | undefined) => {
      const item = fixture(40, [0, 0], []);
      return normalizeApiFootballFixture({
        ...item,
        fixture: { ...item.fixture, status: { short, elapsed: 40 } },
      });
    };
    for (const [short, rawStatus] of [
      ["NS", "SCHEDULED"],
      ["SUSP", "SUSPENDED"],
      ["INT", "SUSPENDED"],
      ["ABD", "SUSPENDED"],
    ]) {
      assert.equal(statusOf(short).rawStatus, rawStatus);
      assert.equal(statusOf(short).providerStatus, short);
    }
    assert.equal(statusOf(" ht ").providerStatus, "HT");
    assert.equal("providerStatus" in statusOf(undefined), false, "unknown is not NS");
  });

  it("continues the remembered facts while storage fails", async () => {
    const repo = new FailingRepository();
    const world = createWorld(repo);
    await world.list();
    const stored = await world.stored();
    repo.isFailing = true;
    const laterMs = T0 + CACHE_TTL_MS.DATE_LIST;
    world.nowMs = laterMs;
    world.item = fixture(41, [2, 0], [goal(35, 1005), goal(41, 1006)]);
    // The second round reads process memory.
    for (const match of [
      await world.list(),
      await world.detail(),
      await world.list(),
      await world.detail(),
    ]) {
      assert.equal(match.homeTeam.score, 2);
      assert.deepEqual(detectionTimes(match), [T0, laterMs]);
      assert.equal(match.detailFetchedAtMs, laterMs);
      assert.deepEqual(match.pricingFacts?.score, { home: 2, away: 0 });
      assert.deepEqual(
        match.pricingFacts?.scoringTimeline.map(({ detectedAt }) => detectedAt),
        [T0, laterMs]
      );
      assert.equal(match.haltedAtMs, laterMs, "the new goal halts trading");
    }
    assert.deepEqual(world.requests, ["list", "detail", "list", "detail"]);
    assert.deepEqual(await world.stored(), stored);

    repo.isFailing = false;
    world.nowMs += 60 * SECOND;
    const recovered = await world.detail();
    assert.equal(recovered.haltedAtMs, laterMs + 60 * SECOND);
    assert.deepEqual(
      detectionTimes(recovered),
      [T0, laterMs],
      "the shown goal keeps its first time"
    );
  });

  for (const memory of ["kept", "lost"] as const) {
    it(`keeps facts and halt in every place while a detail is locked, memory ${memory}`, async () => {
      const errorLog = mock.method(console, "error", () => {});
      try {
        const repo = new FailingRepository();
        const world = createWorld(repo);
        const known = await world.list();
        assert.equal(known.haltedAtMs, T0);
        repo.isDetailLocked = true;
        if (memory === "lost") world.loseMemory();
        const check = (match: Match, name: string) => {
          assert.deepEqual(
            match.pricingFacts?.scoringTimeline,
            known.pricingFacts?.scoringTimeline,
            name
          );
          assert.equal(match.haltedAtMs, T0, name);
        };

        world.nowMs += 60 * SECOND;
        world.item = fixture(41, [1, 0], [goal(35, 1005)]);
        check(await world.detail(), "the detail");
        check(await world.detail(), "the remembered detail");
        assert.deepEqual(await world.storedList(), known, "what is not stored patches no list");

        world.nowMs += 60 * SECOND;
        await world.list();
        assert.deepEqual(await world.storedList(), known, "also not as part of a list");

        world.nowMs += CACHE_TTL_MS.DATE_LIST;
        check(await world.list(), "a new list");
        check(await world.storedList(), "the new stored list");
      } finally {
        errorLog.mock.restore();
      }
    });
  }

  it("shows a detail that is not stored, but stores the list with what is known", async () => {
    const repo = new FailingRepository();
    const world = createWorld(repo);
    const known = await world.list();
    repo.isDetailLocked = true;
    const atMs = (world.nowMs += CACHE_TTL_MS.DATE_LIST);
    world.item = fixture(45, [2, 0], [goal(35, 1005), goal(44, 1006)]);
    const shown = await world.list();
    assert.deepEqual(shown.pricingFacts?.score, { home: 2, away: 0 });
    assert.equal(shown.haltedAtMs, atMs);
    const listed = await world.storedList();
    assert.equal(listed.homeTeam.score, 2);
    assert.deepEqual(listed.pricingFacts, known.pricingFacts);
    assert.equal(listed.haltedAtMs, T0);
    assert.equal(listed.detailFetchedAtMs, T0, "other instances still ask for the detail");
  });

  it("keeps no finished list for good while a detail in it is not stored", async () => {
    const repo = new FailingRepository();
    const world = createWorld(repo);
    await world.list();
    repo.isDetailLocked = true;
    world.nowMs += CACHE_TTL_MS.DATE_LIST;
    world.item = fixture(90, [1, 0], [goal(35, 1005)], "FT");
    assert.equal((await world.list()).status, "FT");
    const record = await repo.getStaleMatchesByDate(DATE);
    assert.equal(record?.expiresAtMs, world.nowMs + CACHE_TTL_MS.DATE_LIST);
    repo.isDetailLocked = false;
    world.nowMs += CACHE_TTL_MS.DATE_LIST;
    await world.list();
    assert.equal((await world.stored()).status, "FT");
    assert.equal((await repo.getStaleMatchesByDate(DATE))?.expiresAtMs, null);
  });

  it("tries again after 5 minutes to store a finished match", async () => {
    const repo = new FailingRepository();
    const world = createWorld(repo);
    await world.detail();
    repo.isDetailLocked = true;
    world.nowMs += 60 * SECOND;
    world.item = fixture(90, [1, 0], [goal(35, 1005)], "FT");
    assert.equal((await world.detail()).status, "FT");
    repo.isDetailLocked = false;
    world.nowMs += CACHE_TTL_MS.DATE_LIST;
    await world.detail();
    assert.equal((await world.stored()).status, "FT");
  });

  it("takes the newer row of another instance when its own late answer is not stored", async () => {
    const repo = new FailingRepository();
    const world = createWorld(repo);
    await world.detail();
    world.nowMs += 60 * SECOND;
    const newer = { ...(await world.stored()), minute: 43, detailFetchedAtMs: world.nowMs + 5 * SECOND };
    world.item = fixture(41, [0, 0], []);
    repo.isDetailLocked = true;
    repo.getStaleFixtureDetail = async () => ({
      fixtureId: FIXTURE_ID,
      match: newer,
      status: "LIVE",
      fetchedAtMs: newer.detailFetchedAtMs,
      expiresAtMs: null,
    });
    assert.deepEqual(await world.detail(), newer);
  });

  it("gives a match without any known facts none while storage fails", async () => {
    const repo = new FailingRepository();
    repo.isFailing = true;
    const match = await createWorld(repo).detail();
    assert.equal(match.homeTeam.score, 1);
    for (const key of ["pricingFacts", "unsettled", "haltedAtMs", "stoppagePlayed"] as const) {
      assert.equal(key in match, false, key);
    }
  });

  it("keeps the facts of a stored list when neither details nor their rows can be read", async () => {
    const repo = new FailingRepository();
    const world = createWorld(repo);
    const known = await world.list();
    world.loseMemory();
    repo.isDetailUnreadable = true;
    world.hasDetailOutage = true;
    world.nowMs += CACHE_TTL_MS.DATE_LIST;
    world.item = fixture(44, [1, 0], [goal(35, 1005)]);
    for (const match of [await world.list(), await world.storedList()]) {
      assert.equal(match.minute, 44);
      assert.deepEqual(match.pricingFacts, known.pricingFacts);
      assert.equal(match.haltedAtMs, T0);
      assert.equal(match.detailFetchedAtMs, T0);
    }
  });

  it("stores the details of 20 matches without using up the database connections", async () => {
    let writers = 0;
    let most = 0;
    class SlowRepository extends MemoryFixtureCacheRepository {
      override async updateFixtureDetail(
        input: Parameters<MemoryFixtureCacheRepository["updateFixtureDetail"]>[0]
      ) {
        writers += 1;
        most = Math.max(most, writers);
        await new Promise((resolve) => setTimeout(resolve, 1));
        writers -= 1;
        return super.updateFixtureDetail(input);
      }
    }
    for (const inline of [[], ["lineups", "events"]] as const) {
      ApiFootballProvider.clearCachesForTesting();
      const world = createWorld(new SlowRepository());
      const { fixture: info, ...rest } = world.item;
      world.others = Array.from({ length: 19 }, (_, index) => ({
        ...rest,
        fixture: { ...info, id: FIXTURE_ID + 1 + index },
      }));
      world.inline = [...inline];
      most = 0;
      const { matches } = await world.provider().fetchMatchesForDate(DATE);
      assert.equal(matches.length, 20);
      assert.ok(matches.every(({ pricingFacts }) => pricingFacts), "every match is stored");
      assert.equal(most, 2, inline.length > 0 ? "details in the list" : "details by id");
    }
  });

  it("asks with a list only for details that can have lineups", async () => {
    const HOUR = 3_600 * SECOND;
    const wanted: string[] = [];
    const states: [number, string, number | null, number][] = [
      [1, "NS", null, 2 * HOUR],
      [2, "NS", null, 2 * HOUR + SECOND],
      [3, "NS", null, 12 * HOUR],
      [4, "PST", null, HOUR],
      [5, "CANC", null, HOUR],
      [6, "TBD", null, HOUR],
      [7, "ABD", null, HOUR],
      [8, "ABD", 35, -HOUR],
      [9, "1H", 20, -HOUR],
      [10, "FT", 90, -4 * HOUR],
    ];
    const items = states.map(([id, short, elapsed, untilKickoffMs]) => ({
      ...fixture(0, [0, 0], []),
      fixture: {
        id,
        date: new Date(T0 + untilKickoffMs).toISOString(),
        status: { short, elapsed },
      },
    }));
    const repo = new MemoryFixtureCacheRepository();
    let nowMs = T0;
    const provider = new ApiFootballProvider({
      apiKey: "valid-api_key-1234567890",
      cacheRepo: repo,
      nowFn: () => nowMs,
      fetchImpl: async (input) => {
        const { searchParams } = new URL(String(input));
        const ids = searchParams.get("ids") ?? searchParams.get("id");
        if (!ids) {
          return Response.json({
            errors: [],
            response: items.map(({ lineups: _lineups, events: _events, ...item }) => item),
          });
        }
        wanted.push(ids);
        return Response.json({
          errors: [],
          response: items.filter((item) => ids.split("-").includes(String(item.fixture.id))),
        });
      },
    });
    // Somebody opened this match, so its detail is stored and good for 6 hours.
    await provider.fetchFixtureDetail(3);
    wanted.length = 0;
    const { matches } = await provider.fetchMatchesForDate(DATE);
    assert.deepEqual(wanted.flatMap((ids) => ids.split("-")).map(Number).sort((a, b) => a - b), [1, 8, 9, 10]);
    assert.equal(matches.length, states.length);
    const withDetail = matches.filter(({ detailFetchedAtMs }) => detailFetchedAtMs !== undefined);
    assert.deepEqual(withDetail.map(({ id }) => id).sort(), ["af-1", "af-10", "af-3", "af-8", "af-9"]);

    wanted.length = 0;
    nowMs += 6 * HOUR;
    await provider.fetchFixtureDetail(4);
    assert.deepEqual(wanted, ["4"], "a match that somebody opens is still loaded");
  });

  it("is asked for again soon when a list was loaded without its details", async () => {
    const world = createWorld();
    await world.list({ enrichTopDetailsCount: 0 });
    const record = await world.repo.getStaleMatchesByDate(DATE);
    assert.equal(record?.expiresAtMs, T0 + CACHE_TTL_MS.DATE_LIST);
  });

  it("prefers a stored detection time over the one in process memory", async () => {
    const repo = new FailingRepository();
    const world = createWorld(repo);
    repo.isFailing = true;
    assert.deepEqual(detectionTimes(await world.detail()), [T0]);
    repo.isFailing = false;
    const remembered = await world.detail();
    await repo.updateFixtureDetail({
      fixtureId: FIXTURE_ID,
      fetchedAtMs: T0 + 5 * SECOND,
      ttlMs: 0,
      update: () => ({
        ...remembered,
        events: remembered.events?.map((event) => ({ ...event, detectedAt: T0 + 5 * SECOND })),
      }),
    });
    world.nowMs += 60 * SECOND;
    assert.deepEqual(detectionTimes(await world.detail()), [T0 + 5 * SECOND]);
  });

  for (const [suffix, isFailing] of [
    ["with storage", false],
    ["while storage fails", true],
  ] as const) {
    it(`drops an answer that arrives after a newer one ${suffix}`, async () => {
      const repo = new FailingRepository();
      const world = createWorld(repo);
      await world.list();
      const stored = await world.stored();
      repo.isFailing = isFailing;
      world.nowMs += 60 * SECOND;
      const answers: (() => void)[] = [];
      const request = (item: ApiFootballRawFixtureItem) =>
        new ApiFootballProvider({
          apiKey: "valid-api_key-1234567890",
          // Another object for the same storage, because one instance would share the request.
          cacheRepo: Object.create(world.repo),
          nowFn: () => world.nowMs,
          fetchImpl: () =>
            new Promise((resolve) => {
              answers.push(() =>
                resolve(new Response(JSON.stringify({ errors: [], response: [item] }), { status: 200 }))
              );
            }),
        }).fetchFixtureDetail(FIXTURE_ID);
      const waitForRequests = async (count: number) => {
        while (answers.length < count) await new Promise((resolve) => setImmediate(resolve));
      };

      const slow = request(fixture(41, [1, 0], [goal(35, 1005)]));
      await waitForRequests(1);
      world.nowMs += SECOND;
      const quick = request(fixture(42, [1, 1], [goal(35, 1005), goal(42, 2006)]));
      await waitForRequests(2);
      answers[1]();
      const newer = (await quick).match;
      world.nowMs += SECOND;
      answers[0]();
      assert.deepEqual((await slow).match, newer);
      assert.equal(newer?.awayTeam.score, 1);
      assert.deepEqual(await world.stored(), isFailing ? stored : newer);
      if (!isFailing) assert.deepEqual(await world.storedList(), newer);
      assert.deepEqual(await world.detail(), newer);

      world.hasDetailOutage = true;
      world.nowMs += 60 * SECOND;
      assert.equal((await world.list()).events?.length, 2, "the last known events");
    });
  }

  it("requests a finished list in process memory again once one of its matches is running", async () => {
    const world = createWorld();
    const live = world.item;
    world.item = fixture(90, [1, 0], [goal(35, 1005)], "FT");
    await world.list();
    world.loseMemory();
    await world.list();
    world.repo.clear();
    world.requests.length = 0;
    world.nowMs += 60 * SECOND;
    world.item = live;
    await world.detail();
    await world.list();
    assert.deepEqual(world.requests, ["detail", "list"]);
  });

  describe("fetchFreshFixtureDetail", () => {
    const MAX_AGE_MS = 20 * SECOND;
    type World = ReturnType<typeof createWorld>;
    const fresh = (world: World) =>
      world.provider().fetchFreshFixtureDetail(FIXTURE_ID, MAX_AGE_MS);
    /** A world whose match was stored at `T0`; no request is counted yet. */
    const withStored = async (repo?: MemoryFixtureCacheRepository) => {
      const world = createWorld(repo);
      await world.list();
      world.requests.length = 0;
      return world;
    };

    it("uses stored data up to the given age", async () => {
      const world = await withStored();
      const stored = await world.stored();
      world.nowMs = T0 + MAX_AGE_MS;
      assert.deepEqual(await fresh(world), stored);
      assert.deepEqual(world.requests, []);
      world.nowMs += 1;
      assert.equal((await fresh(world))?.detailFetchedAtMs, T0 + MAX_AGE_MS + 1);
      assert.deepEqual(world.requests, ["detail"]);
    });

    it("counts the age from before the request", async () => {
      const world = createWorld();
      world.latencyMs = 5 * SECOND;
      assert.equal((await fresh(world))?.detailFetchedAtMs, T0);
      world.nowMs = T0 + MAX_AGE_MS + 1;
      await fresh(world);
      assert.deepEqual(world.requests, ["detail", "detail"]);
    });

    it("reads the stored match, not the one in process memory", async () => {
      const world = await withStored();
      world.nowMs = T0 + 30 * SECOND;
      const newer: Match = { ...(await world.stored()), minute: 41, detailFetchedAtMs: world.nowMs };
      await world.repo.updateFixtureDetail({
        fixtureId: FIXTURE_ID,
        fetchedAtMs: world.nowMs,
        ttlMs: 35 * SECOND,
        update: () => newer,
      });
      assert.deepEqual(await fresh(world), newer);

      world.repo.clear();
      await fresh(world);
      assert.deepEqual(world.requests, ["detail"], "memory still holds the match");
    });

    it("loads a stored match of unknown age", async () => {
      const world = await withStored();
      const { detailFetchedAtMs: _detailFetchedAtMs, ...match } = await world.stored();
      await world.repo.updateFixtureDetail({
        fixtureId: FIXTURE_ID,
        fetchedAtMs: T0,
        ttlMs: 35 * SECOND,
        update: () => match,
      });
      assert.equal((await fresh(world))?.detailFetchedAtMs, T0);
      assert.deepEqual(world.requests, ["detail"]);
    });

    it("returns a finished match without a request, whatever its age and the calls left", async () => {
      const world = createWorld();
      world.item = fixture(90, [1, 0], [goal(35, 1005)], "FT");
      const match = await world.detail();
      world.requests.length = 0;
      world.nowMs += 3_600 * SECOND;
      recordApiFootballRemainingQuota("0", world.nowMs);
      assert.deepEqual(await fresh(world), match);
      assert.deepEqual(world.requests, []);
    });

    it("gives nothing below 500 remaining calls, even when the stored match is fresh", async () => {
      const world = await withStored();
      world.nowMs = T0 + 10 * SECOND;
      recordApiFootballRemainingQuota("499", world.nowMs);
      assert.equal(await fresh(world), null);
      world.nowMs = T0 + 60 * SECOND;
      assert.equal(await fresh(world), null);
      assert.deepEqual(world.requests, []);
      clearApiFootballQuotaStateForTesting();
      recordApiFootballRemainingQuota("500", world.nowMs);
      assert.equal((await fresh(world))?.detailFetchedAtMs, world.nowMs);
    });

    it("gives nothing while the provider does not answer, and tries again next time", async () => {
      const errorLog = mock.method(console, "error", () => {});
      try {
        const world = await withStored();
        world.nowMs = T0 + 60 * SECOND;
        world.hasDetailOutage = true;
        assert.equal(await fresh(world), null);
        world.hasDetailOutage = false;
        world.isQuotaUsedUp = true;
        assert.equal(await fresh(world), null);
        world.isQuotaUsedUp = false;
        world.nowMs += 60 * SECOND;
        world.whileRequesting = async () => {
          throw new DOMException("aborted", "AbortError");
        };
        assert.equal(await fresh(world), null);
        assert.deepEqual(
          errorLog.mock.calls.map(({ arguments: [, cause] }) => (cause as ApiFootballError).code),
          ["UPSTREAM_ERROR", "RATE_LIMIT", "TIMEOUT"]
        );
        world.whileRequesting = async () => {};
        assert.equal((await fresh(world))?.detailFetchedAtMs, world.nowMs);
        assert.equal(world.requests.length, 4);
      } finally {
        errorLog.mock.restore();
      }
    });

    it("asks for a match that cannot change now only as often as a page does", async () => {
      const errorLog = mock.method(console, "error", () => {});
      try {
        const world = await withStored();
        const patient = () => world.provider().fetchFreshFixtureDetail(FIXTURE_ID, 300 * SECOND);
        world.nowMs = T0 + 301 * SECOND;
        world.hasDetailOutage = true;
        assert.equal(await patient(), null);
        world.hasDetailOutage = false;
        world.nowMs += 60 * SECOND - 1;
        assert.equal(await patient(), null);
        assert.deepEqual(world.requests, ["detail"]);
        world.nowMs += 1;
        assert.equal((await patient())?.detailFetchedAtMs, world.nowMs);

        world.nowMs += 301 * SECOND;
        world.isQuotaUsedUp = true;
        await world.list();
        world.isQuotaUsedUp = false;
        world.requests.length = 0;
        assert.equal(await patient(), null, "the provider refuses calls for now");
        assert.deepEqual(world.requests, []);
        assert.equal(await fresh(world), null, "also for a running match");
        assert.deepEqual(world.requests, []);
        world.nowMs += 60 * SECOND;
        assert.equal((await fresh(world))?.detailFetchedAtMs, world.nowMs);
      } finally {
        errorLog.mock.restore();
      }
    });

    it("sends nothing while the provider refuses calls, and uses only fresh data", async () => {
      const errorLog = mock.method(console, "error", () => {});
      try {
        const world = await withStored();
        world.nowMs = T0 + 5 * SECOND;
        world.isQuotaUsedUp = true;
        // The refusal comes from another request of the same server.
        await world.provider().fetchFixturesByIds([1]).catch(() => null);
        world.requests.length = 0;
        world.nowMs = T0 + MAX_AGE_MS;
        assert.deepEqual(await fresh(world), await world.stored());
        for (const ageMs of [MAX_AGE_MS + 1, 40 * SECOND, 65 * SECOND - 1]) {
          world.nowMs = T0 + ageMs;
          assert.equal(await fresh(world), null);
        }
        assert.deepEqual(world.requests, []);
        world.isQuotaUsedUp = false;
        world.nowMs = T0 + 65 * SECOND;
        assert.equal((await fresh(world))?.detailFetchedAtMs, world.nowMs);
      } finally {
        errorLog.mock.restore();
      }
    });

    it("gives nothing for a match that the provider does not know", async () => {
      const world = createWorld();
      assert.equal(await world.provider().fetchFreshFixtureDetail(1, MAX_AGE_MS), null);
      assert.deepEqual(world.requests, ["detail"]);
    });

    it("gives nothing when the answer cannot be stored", async () => {
      const repo = new FailingRepository();
      const world = await withStored(repo);
      world.nowMs = T0 + 60 * SECOND;
      repo.isFailing = true;
      assert.equal(await fresh(world), null);
      repo.isFailing = false;
      assert.equal((await fresh(world))?.detailFetchedAtMs, world.nowMs);
    });

    it("shares one request between parallel calls", async () => {
      const world = await withStored();
      world.nowMs = T0 + 60 * SECOND;
      const matches = await Promise.all([fresh(world), fresh(world), fresh(world)]);
      assert.deepEqual(world.requests, ["detail"]);
      for (const match of matches) assert.equal(match?.detailFetchedAtMs, world.nowMs);
      const { fixture: info, ...rest } = world.item;
      world.others = [{ ...rest, fixture: { ...info, id: FIXTURE_ID + 1 } }];
      world.nowMs += 60 * SECOND;
      const [one, other] = await Promise.all([
        fresh(world),
        world.provider().fetchFreshFixtureDetail(FIXTURE_ID + 1, MAX_AGE_MS),
      ]);
      assert.deepEqual([one?.id, other?.id], [MATCH_ID, `af-${FIXTURE_ID + 1}`]);
    });

    it("makes no request without a key", async () => {
      const world = await withStored();
      const withoutKey = () =>
        new ApiFootballProvider({
          apiKey: "",
          cacheRepo: world.repo,
          nowFn: () => world.nowMs,
          fetchImpl: () => assert.fail("no request is allowed"),
        }).fetchFreshFixtureDetail(FIXTURE_ID, MAX_AGE_MS);
      assert.deepEqual(await withoutKey(), await world.stored());
      world.nowMs = T0 + 60 * SECOND;
      assert.equal(await withoutKey(), null);
    });

    it("updates the list of the match too", async () => {
      const world = await withStored();
      world.nowMs = T0 + 30 * SECOND;
      world.item = fixture(41, [2, 0], [goal(35, 1005), goal(41, 1006)]);
      const match = await fresh(world);
      assert.equal(match?.homeTeam.score, 2);
      assert.deepEqual(await world.storedList(), match);
      assert.deepEqual(await world.list(), match, "from process memory");
      assert.deepEqual(world.requests, ["detail"]);
    });
  });
});

test("resolveHoldingPlayer reads a stored price without a series", () => {
  const holding = { playerId: "af-p-77", quantity: 1, avgBuyPrice: 9_000 };
  // localStorage can hold what an older or a broken version wrote.
  const saved = JSON.parse('{"af-p-77":{"currentPrice":9500,"previousPrice":9400}}');
  const player = resolveHoldingPlayer(holding, [], [], saved);
  assert.equal(player.currentPrice, 9_500);
  assert.equal(player.priceHistory.length, 1);
});

test("normalizeApiFootballEvents leaves out the kicks of a shootout", () => {
  const kick = (elapsed: number, extra: number | null, id: number, comments: string | null) => ({
    time: { elapsed, extra },
    team: { id: 33, name: "Arsenal" },
    player: { id, name: `Player ${id}` },
    assist: { id: null, name: null },
    type: "Goal",
    detail: "Penalty",
    comments,
  });
  const { apiEvents, teamEvents } = normalizeApiFootballEvents(
    [kick(90, null, 2, "Penalty Shootout"), kick(90, 3, 1, null)],
    "af-1",
    33,
    "Arsenal",
    "Newcastle"
  );
  assert.deepEqual(apiEvents.map(({ playerId }) => playerId), ["af-p-1"]);
  assert.equal(teamEvents.length, 1);
});
