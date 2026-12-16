import test from "node:test";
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
import { resolveFetchedMatchesForDate } from "../src/lib/matchSync.ts";
import { MemoryFixtureCacheRepository } from "../src/lib/repositories/fixtureCacheRepository.ts";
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

  // 2) Second fetch within LIVE_FIXTURES TTL (35s) is served from memory cache without calling fetch
  currentTimeMs += 20_000;
  const second = await provider.fetchMatchesForDate("2026-11-23");
  assert.equal(second.fromCache, true);
  assert.equal(second.staleFallback, false);
  assert.equal(callCount, 1);

  // 3) After TTL expires (e.g. +40s > 35s), upstream returns 429 -> provider returns stale cached snapshot safely
  currentTimeMs += CACHE_TTL_MS.LIVE_FIXTURES + 5_000;
  shouldReturn429 = true;
  const third = await provider.fetchMatchesForDate("2026-11-23");
  assert.equal(third.fromCache, true);
  assert.equal(third.staleFallback, true);
  assert.equal(third.matches.length, 1);
  assert.equal(third.matches[0].id, "af-5001");
  assert.equal(callCount, 2);

  // 4) Right after a quota error, repeated requests (live-score polling) do not retry upstream
  currentTimeMs += CACHE_TTL_MS.LIVE_FIXTURES + 5_000;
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

  let currentTimeMs = 1_700_000_000_000;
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

  // Live list TTL (35s) expired: the old list comes back at once.
  currentTimeMs += CACHE_TTL_MS.LIVE_FIXTURES + 5_000;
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
  currentTimeMs += CACHE_TTL_MS.LIVE_FIXTURES + 2 * 60 * 60_000;
  releaseUpstream = () => {};
  const tooOld = await provider.fetchMatchesForDate("2026-11-23", swr);
  assert.equal(tooOld.revalidating, undefined);
  assert.equal(tooOld.fromCache, false);

  ApiFootballProvider.clearCachesForTesting();
});

test("10. staleWhileRevalidateMs also serves an expired DB cache entry when the server memory is empty", async () => {
  ApiFootballProvider.clearCachesForTesting();
  let nowMs = 1_700_000_000_000;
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
  nowMs += CACHE_TTL_MS.LIVE_FIXTURES + 10 * 60_000;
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
