import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ApiLineupPlayer, Match, MatchStatus, TeamInfo } from "../src/types/index.ts";
import {
  filterDisplayableMatches,
  isDisplayableMatch,
  isSupportedLeagueId,
} from "../src/lib/matchDisplayFilter.ts";
import { ApiFootballProvider } from "../src/lib/providers/index.ts";
import {
  MemoryFixtureCacheRepository,
  getDefaultFixtureCacheRepository,
  clearDefaultFixtureCacheRepositoryForTesting,
} from "../src/lib/repositories/fixtureCacheRepository.ts";
import { loadMatchesForDate } from "../src/lib/matches/loadMatchesForDate.ts";

const LINEUP: ApiLineupPlayer[] = [{ id: 1, name: "Starter", position: "ST" }];

function team(name: string, lineup?: ApiLineupPlayer[]): TeamInfo {
  return { id: name, name, shortName: name.slice(0, 3).toUpperCase(), color: "#475569", ...(lineup ? { lineup } : {}) };
}

function match(overrides: Partial<Match> & { status: MatchStatus }): Match {
  return {
    id: "af-1",
    leagueId: "pl-2021",
    leagueName: "프리미어리그",
    leagueCountry: "잉글랜드",
    kickoffTime: "21:00",
    homeTeam: team("Arsenal"),
    awayTeam: team("Chelsea"),
    ...overrides,
  };
}

describe("supported league filter", () => {
  it("allows the major competitions and demo aliases", () => {
    for (const id of [
      "pl-2021", "epl", "pd", "bl1", "sa", "fl1", "cl", "ded", "ppl", "elc",
      "wc", "ec", "nl", "unl", "ca", "amatch", "ucl", "serie",
    ]) {
      assert.equal(isSupportedLeagueId(id), true, id);
    }
  });

  it("rejects unmapped provider leagues such as Liga Revelação U23", () => {
    for (const id of ["af-league-702", "af-league-233", "cli", "other", "", undefined]) {
      assert.equal(isSupportedLeagueId(id), false, String(id));
    }
    assert.equal(
      isDisplayableMatch(match({ status: "UPCOMING", leagueId: "af-league-702", leagueName: "Liga Revelação U23" })),
      false
    );
  });
});

describe("lineup visibility rule", () => {
  it("always keeps upcoming matches, even without a lineup", () => {
    assert.equal(isDisplayableMatch(match({ status: "UPCOMING", usesDummyLineup: true, detailFetched: true })), true);
    assert.equal(isDisplayableMatch(match({ status: "UPCOMING", usesDummyLineup: true })), true);
  });

  it("hides LIVE/FT matches whose fetched detail has no lineup", () => {
    for (const status of ["LIVE", "FT"] as const) {
      assert.equal(isDisplayableMatch(match({ status, usesDummyLineup: true, detailFetched: true })), false, status);
    }
  });

  it("keeps LIVE/FT matches whose detail was not fetched yet", () => {
    for (const status of ["LIVE", "FT"] as const) {
      assert.equal(isDisplayableMatch(match({ status, usesDummyLineup: true, detailFetched: false })), true, status);
      assert.equal(isDisplayableMatch(match({ status, usesDummyLineup: true })), true, status);
    }
  });

  it("keeps LIVE/FT matches with a fetched lineup", () => {
    const withLineup = match({
      status: "LIVE",
      detailFetched: true,
      usesDummyLineup: false,
      homeTeam: team("Arsenal", LINEUP),
      awayTeam: team("Chelsea", LINEUP),
    });
    assert.deepEqual(filterDisplayableMatches([withLineup]).map((m) => m.id), ["af-1"]);
  });
});

function fixtureItem(id: number, leagueId: number, leagueName: string, statusShort: string) {
  return {
    fixture: { id, date: "2026-12-16T10:00:00+00:00", status: { short: statusShort, elapsed: statusShort === "NS" ? null : 60 } },
    league: { id: leagueId, name: leagueName, country: "Portugal" },
    teams: { home: { id: id * 10, name: `Home ${id}` }, away: { id: id * 10 + 1, name: `Away ${id}` } },
    goals: { home: null, away: null },
  };
}

describe("ApiFootballProvider collection", () => {
  afterEach(() => ApiFootballProvider.clearCachesForTesting());

  it("returns and caches an empty list when no major league plays that day", async () => {
    ApiFootballProvider.clearCachesForTesting();
    const urls: string[] = [];
    const cacheRepo = new MemoryFixtureCacheRepository();
    const provider = new ApiFootballProvider({
      apiKey: "testapikey1234567890abcdef",
      nowFn: () => 1_700_000_000_000,
      cacheRepo,
      fetchImpl: async (input) => {
        urls.push(String(input));
        return new Response(
          JSON.stringify({
            errors: [],
            response: [
              fixtureItem(1, 702, "Liga Revelação U23", "NS"),
              fixtureItem(2, 703, "Some U19 League", "FT"),
            ],
          }),
          { status: 200 }
        );
      },
    });

    const first = await provider.fetchMatchesForDate("2026-12-16", { enrichTopDetailsCount: 0 });
    assert.deepEqual(first.matches, []);
    const cached = await cacheRepo.getStaleMatchesByDate("2026-12-16");
    assert.deepEqual(cached?.matches, []);

    const second = await provider.fetchMatchesForDate("2026-12-16", { enrichTopDetailsCount: 0 });
    assert.deepEqual(second.matches, []);
    assert.equal(urls.length, 1, "the empty day is served from cache");
  });

  it("flags matches whose detail was merged and drops LIVE ones without lineups", async () => {
    ApiFootballProvider.clearCachesForTesting();
    const live = fixtureItem(11, 39, "Premier League", "2H");
    const provider = new ApiFootballProvider({
      apiKey: "testapikey1234567890abcdef",
      nowFn: () => 1_700_000_000_000,
      cacheRepo: new MemoryFixtureCacheRepository(),
      fetchImpl: async (input) => {
        const url = String(input);
        // Date list and detail (`ids=` / `id=`) both answer without lineups.
        const body = url.includes("date=") ? [live] : [{ ...live, lineups: [], events: [] }];
        return new Response(JSON.stringify({ errors: [], response: body }), { status: 200 });
      },
    });
    const result = await provider.fetchMatchesForDate("2026-12-16");
    assert.equal(result.matches.length, 1);
    assert.equal(result.matches[0].detailFetched, true);
    assert.equal(result.matches[0].usesDummyLineup, true);
    assert.deepEqual(filterDisplayableMatches(result.matches), []);
  });
});

describe("loadMatchesForDate", () => {
  const savedKey = process.env.API_FOOTBALL_KEY;
  const savedFetch = globalThis.fetch;
  afterEach(() => {
    process.env.API_FOOTBALL_KEY = savedKey;
    globalThis.fetch = savedFetch;
    ApiFootballProvider.clearCachesForTesting();
    clearDefaultFixtureCacheRepositoryForTesting();
  });

  it("drops minor-league rows already stored in the cache without calling upstream", async () => {
    ApiFootballProvider.clearCachesForTesting();
    process.env.API_FOOTBALL_KEY = "testapikey1234567890abcdef";
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("network access is not allowed in this test");
    }) as typeof fetch;

    // A fixed past date, so no previous-day carryover lookup is involved.
    const date = "2026-12-16";
    await getDefaultFixtureCacheRepository(undefined).setMatchesByDate({
      date,
      matches: [
        match({ id: "af-1", status: "UPCOMING" }),
        match({ id: "af-2", status: "UPCOMING", leagueId: "af-league-702", leagueName: "Liga Revelação U23" }),
      ],
      status: "PRE",
      fetchedAtMs: Date.now(),
      ttlMs: 60 * 60_000,
    });

    const payload = await loadMatchesForDate(date);
    assert.deepEqual(payload.matches.map((m) => m.id), ["af-1"]);
    assert.equal(fetchCalls, 0);
  });
});
