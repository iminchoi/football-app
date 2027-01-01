import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import {
  ApiFootballProvider,
  getApiFootballRemainingQuota,
  recordApiFootballRemainingQuota,
  type ApiFootballRawFixtureItem,
} from "../src/lib/providers/ApiFootballProvider.ts";
import { MemoryFixtureCacheRepository } from "../src/lib/repositories/fixtureCacheRepository.ts";
import type { Match } from "../src/types/index.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const KICKOFF = Date.UTC(2026, 11, 26, 14);
/** 20 minutes into the match. */
const T0 = KICKOFF + 20 * MINUTE;
const DATE = "2026-12-26";
const LIVE_MS = 18 * SECOND;

interface FixtureState {
  short: string;
  elapsed: number | null;
  goals: [number, number];
  kickoffMs: number;
}

/** A provider with a list of fixtures that a test changes while time passes. */
function createWorld(count = 1, repo = new MemoryFixtureCacheRepository()) {
  const fixtures = new Map<number, FixtureState>(
    Array.from({ length: count }, (_, index) => [
      index + 1,
      { short: "1H", elapsed: 20, goals: [0, 0], kickoffMs: KICKOFF },
    ])
  );
  const toItem = (id: number, state: FixtureState, isDetail: boolean): ApiFootballRawFixtureItem => {
    const lineup = (team: { id: number; name: string }) => ({
      team,
      formation: "4-3-3",
      startXI: Array.from({ length: 11 }, (_, index) => ({
        player: { id: team.id * 100 + index, name: `P ${team.id} ${index}`, pos: "M", grid: null },
      })),
      substitutes: [],
    });
    const home = { id: id * 10 + 1, name: `Home ${id}` };
    const away = { id: id * 10 + 2, name: `Away ${id}` };
    const [homeGoals, awayGoals] = state.goals;
    const isOver = state.short === "FT";
    return {
      fixture: {
        id,
        date: new Date(state.kickoffMs).toISOString(),
        status: { short: state.short, elapsed: state.elapsed, extra: null },
      },
      league: { id: 39, name: "Premier League", country: "England" },
      teams: { home, away },
      goals: { home: homeGoals, away: awayGoals },
      score: { fulltime: isOver ? { home: homeGoals, away: awayGoals } : { home: null, away: null } },
      ...(isDetail
        ? {
            lineups: [lineup(home), lineup(away)],
            events: Array.from({ length: homeGoals + awayGoals }, (_, index) => ({
              time: { elapsed: 5 + index, extra: null },
              team: index < homeGoals ? home : away,
              player: { id: (index < homeGoals ? home : away).id * 100 + 9, name: "Scorer" },
              assist: { id: null, name: null },
              type: "Goal",
              detail: "Normal Goal",
            })),
          }
        : {}),
    };
  };
  const world = {
    repo,
    fixtures,
    nowMs: T0,
    latencyMs: 0,
    /** Answer to the next requests instead of the data. */
    failWith: null as null | "timeout" | "429" | "500" | "requests" | "rateLimit",
    failDetailsOnly: false,
    remaining: null as null | number,
    /** Ids that a batch answer leaves out. */
    withheld: new Set<number>(),
    whileRequesting: async () => {},
    requests: [] as string[],
    provider: () =>
      new ApiFootballProvider({
        apiKey: "valid-api_key-1234567890",
        cacheRepo: repo,
        nowFn: () => world.nowMs,
        fetchImpl: async (input) => {
          const { searchParams } = new URL(String(input));
          const ids = (searchParams.get("ids") ?? searchParams.get("id"))?.split("-").map(Number);
          world.requests.push(ids ? `ids ${ids.sort((a, b) => a - b).join(" ")}` : `list ${searchParams.get("date")}`);
          await world.whileRequesting();
          world.nowMs += world.latencyMs;
          const headers = new Headers(
            world.remaining === null
              ? {}
              : { "x-ratelimit-requests-remaining": String(world.remaining) }
          );
          if (world.failWith && (ids || !world.failDetailsOnly)) {
            if (world.failWith === "timeout") throw new DOMException("aborted", "AbortError");
            if (world.failWith === "requests" || world.failWith === "rateLimit") {
              const errors = { [world.failWith]: "You have reached the request limit" };
              return new Response(JSON.stringify({ errors, response: [] }), { status: 200, headers });
            }
            return new Response("", { status: Number(world.failWith), headers });
          }
          const response = [...fixtures]
            .filter(([id]) => !ids || (ids.includes(id) && !world.withheld.has(id)))
            .map(([id, state]) => toItem(id, state, ids !== undefined));
          return new Response(JSON.stringify({ errors: [], response }), { status: 200, headers });
        },
      }),
    load: (options?: Parameters<ApiFootballProvider["fetchMatchesForDate"]>[1]) =>
      world.provider().fetchMatchesForDate(DATE, options),
    /** The requests made by `act`. */
    during: async (act: () => Promise<unknown>) => {
      world.requests.length = 0;
      await act();
      return [...world.requests];
    },
    set: (id: number, state: Partial<FixtureState>) =>
      fixtures.set(id, { ...fixtures.get(id)!, ...state }),
  };
  return world;
}

/** Another server instance starts with nothing in memory. */
const loseMemory = () => ApiFootballProvider.clearCachesForTesting();
const byId = (matches: readonly Match[], id: number) => matches.find((match) => match.id === `af-${id}`)!;

describe("refresh of running matches", () => {
  beforeEach(loseMemory);

  it("requests only the running matches between two lists", async () => {
    const world = createWorld(3);
    world.set(2, { short: "NS", elapsed: null, kickoffMs: T0 + 60 * MINUTE });
    world.set(3, { short: "FT", elapsed: 90, kickoffMs: T0 - 120 * MINUTE });
    assert.deepEqual(await world.during(world.load), [`list ${DATE}`, "ids 1 2 3"]);

    world.nowMs = T0 + LIVE_MS - 1;
    assert.deepEqual(await world.during(world.load), [], "still fresh");
    world.nowMs = T0 + LIVE_MS;
    world.set(1, { elapsed: 21, goals: [1, 0] });
    assert.deepEqual(await world.during(world.load), ["ids 1"]);
    const { matches, fromCache, staleFallback } = await world.load();
    const running = byId(matches, 1);
    assert.deepEqual([running.homeTeam.score, running.minute], [1, 21]);
    assert.equal(running.detailFetchedAtMs, T0 + LIVE_MS);
    assert.deepEqual([fromCache, staleFallback], [true, false]);

    world.nowMs = T0 + 5 * MINUTE;
    assert.equal((await world.during(world.load))[0], `list ${DATE}`);
  });

  it("sees kickoff, half-time, and full time without a new list", async () => {
    const world = createWorld();
    world.set(1, { short: "NS", elapsed: null, kickoffMs: T0 + 90 * SECOND });
    await world.load();
    world.nowMs = T0 + 29 * SECOND;
    assert.deepEqual(await world.during(world.load), []);
    const states: [number, Partial<FixtureState>, string][] = [
      [30, {}, "SCHEDULED"],
      [100, { short: "1H", elapsed: 1 }, "1H"],
      [150, { short: "HT", elapsed: 45 }, "HT"],
      [200, { short: "FT", elapsed: 90, goals: [2, 1] }, "FINISHED"],
    ];
    for (const [seconds, state, rawStatus] of states) {
      world.nowMs = T0 + seconds * SECOND;
      world.set(1, state);
      assert.deepEqual(await world.during(world.load), ["ids 1"], rawStatus);
      assert.equal(byId((await world.load()).matches, 1).rawStatus, rawStatus);
    }
    world.nowMs = T0 + 290 * SECOND;
    assert.deepEqual(await world.during(world.load), [], "a finished match");
  });

  it("asks for 20 matches per call and shares one refresh between callers", async () => {
    const world = createWorld(25);
    await world.load();
    world.nowMs = T0 + LIVE_MS;
    const requests = await world.during(() => Promise.all([world.load(), world.load(), world.load()]));
    assert.deepEqual(requests.map((request) => request.split(" ").length - 1), [20, 5]);
  });

  it("counts the age from the moment the request was sent", async () => {
    const world = createWorld();
    world.latencyMs = 3 * SECOND;
    await world.load();
    world.nowMs = T0 + 60 * SECOND;
    await world.load();
    world.nowMs = T0 + 60 * SECOND + LIVE_MS;
    assert.deepEqual(await world.during(world.load), ["ids 1"]);
    // The detail of a single match follows the same clock.
    world.nowMs = T0 + 60 * SECOND + 2 * LIVE_MS;
    assert.deepEqual(await world.during(() => world.provider().fetchFixtureDetail(1)), ["ids 1"]);
  });

  it("slows down with the calls left, and stops without any until the next day", async () => {
    for (const [remaining, pauseMs] of [
      [1_499, 35 * SECOND],
      [499, 60 * SECOND],
    ] as const) {
      loseMemory();
      const world = createWorld();
      world.remaining = remaining;
      await world.load();
      world.nowMs = T0 + pauseMs - 1;
      assert.deepEqual(await world.during(world.load), [], String(remaining));
      world.nowMs = T0 + pauseMs;
      assert.deepEqual(await world.during(world.load), ["ids 1"], String(remaining));
    }
    loseMemory();
    const world = createWorld();
    await world.load();
    recordApiFootballRemainingQuota("0", T0);
    world.nowMs = T0 + 10 * MINUTE;
    const requests = await world.during(async () => {
      assert.equal((await world.load()).staleFallback, true);
      await world.provider().fetchFixtureDetail(1);
    });
    assert.deepEqual(requests, []);
    world.nowMs = T0 + 24 * 60 * MINUTE;
    assert.equal(getApiFootballRemainingQuota(world.nowMs), null);
    assert.equal((await world.during(world.load))[0], `list ${DATE}`);
  });

  it("returns old details at once when asked to, and refreshes them behind", async () => {
    const world = createWorld();
    await world.load();
    world.nowMs = T0 + LIVE_MS;
    world.set(1, { goals: [1, 0] });
    const tasks: Promise<unknown>[] = [];
    const result = await world.load({
      staleWhileRevalidateMs: 60 * MINUTE,
      waitUntil: (task) => tasks.push(task),
    });
    assert.equal(result.revalidating, true);
    assert.equal(byId(result.matches, 1).homeTeam.score, 0);
    await Promise.all(tasks);
    assert.equal(byId((await world.load()).matches, 1).homeTeam.score, 1);
  });

  it("asks for the previous day's list only while something in it can change", async () => {
    const world = createWorld(2);
    world.set(1, { short: "PST", elapsed: null });
    world.set(2, { short: "2H", elapsed: 80 });
    const load = () => world.load({ onlyWhileActive: true });
    assert.deepEqual(await world.during(load), [`list ${DATE}`, "ids 2"], "nothing is known yet");
    world.nowMs = T0 + 6 * MINUTE;
    assert.equal((await world.during(load))[0], `list ${DATE}`);
    world.nowMs += LIVE_MS;
    world.set(2, { short: "FT", elapsed: 90 });
    await load();
    world.nowMs += 60 * MINUTE;
    assert.deepEqual(await world.during(load), []);
    const both = await world.during(() => Promise.all([load(), world.load()]));
    assert.equal(both[0], `list ${DATE}`, "a normal caller at the same time");
  });
});

describe("refresh by several instances", () => {
  beforeEach(loseMemory);

  it("takes over what another instance stored, also while its own list is fresh", async () => {
    const world = createWorld();
    await world.load();
    const stored = (await world.repo.getStaleFixtureDetail(1))!.match;
    world.nowMs = T0 + LIVE_MS;
    // The other instance stores the detail and puts it into the stored list.
    const newer: Match = { ...stored, minute: 21, detailFetchedAtMs: world.nowMs - 5 * SECOND };
    await world.repo.patchFixturesInCachedDates([newer]);
    const requests = await world.during(async () => {
      assert.equal(byId((await world.load()).matches, 1).minute, 21);
    });
    assert.deepEqual(requests, []);
  });

  it("shows a refreshed match to every reader of the stored list", async () => {
    const world = createWorld(2);
    await world.load();
    world.nowMs = T0 + LIVE_MS;
    world.set(1, { goals: [1, 0] });
    world.set(2, { short: "FT", elapsed: 90, goals: [0, 3] });
    await world.load();
    const list = await world.repo.getStaleMatchesByDate(DATE);
    assert.deepEqual(
      list?.matches.map(({ homeTeam, awayTeam, status }) => [homeTeam.score, awayTeam.score, status]),
      [[1, 0, "LIVE"], [0, 3, "FT"]]
    );
    assert.equal(list?.fetchedAtMs, T0, "the list keeps its own age");
  });

  it("works while nothing can be stored", async () => {
    class BrokenRepository extends MemoryFixtureCacheRepository {
      override async updateFixtureDetail() {
        return null;
      }
      override async setMatchesByDate() {
        return null;
      }
      override async patchFixturesInCachedDates() {}
    }
    const world = createWorld(1, new BrokenRepository());
    await world.load();
    world.nowMs = T0 + LIVE_MS;
    world.set(1, { goals: [1, 0] });
    assert.equal(byId((await world.load()).matches, 1).homeTeam.score, 1);
  });
});

describe("a provider that does not answer", () => {
  beforeEach(loseMemory);

  for (const failWith of ["timeout", "500"] as const) {
    it(`keeps the known data after ${failWith} and tries again after the usual time`, async () => {
      const world = createWorld();
      await world.load();
      world.nowMs = T0 + LIVE_MS;
      world.failWith = failWith;
      const failed = await world.load();
      assert.equal(failed.staleFallback, true);
      assert.equal(byId(failed.matches, 1).detailFetchedAtMs, T0);
      world.nowMs += LIVE_MS - 1;
      assert.deepEqual(await world.during(world.load), []);
      world.failWith = null;
      world.nowMs += 1;
      assert.deepEqual(await world.during(world.load), ["ids 1"]);
      assert.equal((await world.load()).staleFallback, false);
    });
  }

  for (const [failWith, remaining, pauseMs] of [
    ["429", 4_000, 60 * SECOND],
    ["429", 0, 5 * MINUTE],
    ["rateLimit", 4_000, 60 * SECOND],
    // The provider's own words for the limit of the day.
    ["requests", 4_000, 5 * MINUTE],
  ] as const) {
    it(`pauses after ${failWith} with ${remaining} calls left`, async () => {
      const world = createWorld(25);
      await world.load();
      world.nowMs = T0 + LIVE_MS;
      world.failWith = failWith;
      world.remaining = remaining;
      const requests = await world.during(async () => {
        assert.equal((await world.load()).staleFallback, true);
      });
      assert.equal(requests.length, 1, "the second batch is not sent");
      world.failWith = null;
      world.remaining = null;
      // Only the pause counts here, not the number of calls.
      recordApiFootballRemainingQuota("4000", world.nowMs);
      const startMs = world.nowMs;
      world.nowMs = startMs + pauseMs - 1;
      const during = await world.during(async () => {
        assert.equal((await world.load()).staleFallback, true);
        await world.provider().fetchFixtureDetail(1);
        await assert.rejects(world.provider().fetchMatchesForDate("2026-12-27"), /RATE_LIMIT/);
      });
      assert.deepEqual(during, []);
      world.nowMs = startMs + pauseMs;
      assert.notEqual((await world.during(world.load)).length, 0);
    });
  }

  it("keeps the lineups of a match that a batch leaves out, also in a new instance", async () => {
    const world = createWorld(2);
    await world.load();
    loseMemory();
    world.nowMs = T0 + 6 * MINUTE;
    world.withheld.add(2);
    world.set(2, { goals: [0, 1], elapsed: 26 });
    const { matches, staleFallback } = await world.load();
    assert.equal(staleFallback, true);
    const left = byId(matches, 2);
    assert.equal(left.awayTeam.score, 1, "the list is newer");
    assert.equal(left.homeTeam.lineup?.length, 11);
    assert.equal(byId(matches, 1).detailFetchedAtMs, world.nowMs);
  });

  it("marks a new list whose details failed", async () => {
    const world = createWorld();
    world.failDetailsOnly = true;
    world.failWith = "500";
    assert.equal((await world.load()).staleFallback, true);
  });

  it("serves what is stored without a key", async () => {
    const world = createWorld();
    await world.load();
    world.nowMs = T0 + LIVE_MS;
    const provider = new ApiFootballProvider({
      apiKey: "",
      cacheRepo: world.repo,
      nowFn: () => world.nowMs,
      fetchImpl: () => assert.fail("no request is allowed"),
    });
    const { matches, staleFallback } = await provider.fetchMatchesForDate(DATE);
    assert.deepEqual([matches.length, staleFallback], [1, true]);
  });
});

describe("names in the provider's answers", () => {
  beforeEach(loseMemory);

  it("reads an escaped apostrophe in lineups and events", async () => {
    const answer = JSON.stringify({
      errors: [],
      response: [
        {
          fixture: { id: 1, date: new Date(KICKOFF).toISOString(), status: { short: "1H", elapsed: 20 } },
          league: { id: 39, name: "Premier League", country: "England" },
          teams: { home: { id: 11, name: "Ipswich" }, away: { id: 12, name: "Chelsea" } },
          goals: { home: 1, away: 0 },
          lineups: [
            {
              team: { id: 11, name: "Ipswich" },
              startXI: [{ player: { id: 7, name: "D. O&apos;Shea", pos: "D", grid: null } }],
              substitutes: [],
            },
          ],
          events: [
            {
              time: { elapsed: 9, extra: null },
              team: { id: 11, name: "Ipswich" },
              player: { id: 7, name: "D. O&apos;Shea" },
              assist: { id: null, name: null },
              type: "Goal",
              detail: "Normal Goal",
            },
          ],
        },
      ],
    });
    const provider = new ApiFootballProvider({
      apiKey: "valid-api_key-1234567890",
      cacheRepo: new MemoryFixtureCacheRepository(),
      nowFn: () => T0,
      fetchImpl: async () => new Response(answer, { status: 200 }),
    });
    const { match } = await provider.fetchFixtureDetail(1);
    assert.equal(match?.homeTeam.lineup?.[0].name, "D. O'Shea");
    assert.equal(match?.events?.[0].playerName, "D. O'Shea");
  });
});

describe("orders and the calls left", () => {
  beforeEach(loseMemory);

  it("refuses even the first order when its own answer reports too few calls", async () => {
    const errorLog = mock.method(console, "error", () => {});
    try {
      const world = createWorld();
      await world.load();
      loseMemory();
      world.nowMs = T0 + MINUTE;
      const fresh = () => world.provider().fetchFreshFixtureDetail(1, 20 * SECOND);
      world.remaining = 500;
      assert.equal((await fresh())?.id, "af-1");
      loseMemory();
      world.nowMs += MINUTE;
      world.remaining = 499;
      assert.equal(await fresh(), null);
      assert.equal(world.requests.at(-1), "ids 1", "it was asked for");
    } finally {
      errorLog.mock.restore();
    }
  });

  it("sends nothing for an order during a pause, and tries again after it", async () => {
    const world = createWorld();
    await world.load();
    world.nowMs = T0 + MINUTE;
    world.failWith = "429";
    world.remaining = 4_000;
    await world.load();
    world.failWith = null;
    const order = () => world.provider().fetchFreshFixtureDetail(1, 20 * SECOND);
    assert.deepEqual(await world.during(async () => assert.equal(await order(), null)), []);
    world.nowMs += MINUTE;
    assert.equal((await order())?.detailFetchedAtMs, world.nowMs);
  });
});
