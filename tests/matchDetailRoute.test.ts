import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { NextRequest } from "next/server.js";
import {
  ApiFootballProvider,
  normalizeApiFootballFixture,
  type ApiFootballRawFixtureItem,
} from "../src/lib/providers/ApiFootballProvider.ts";
import {
  getDefaultFixtureCacheRepository,
  kstDateKey,
  MemoryFixtureCacheRepository,
} from "../src/lib/repositories/fixtureCacheRepository.ts";

// `next` has no `exports` map, so Node needs the file extension that Next's bundler adds.
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    nextResolve(specifier === "next/server" ? "next/server.js" : specifier, context),
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const FIXTURE_ID = 7001;
const ENV = { DATABASE_URL: "", API_FOOTBALL_KEY: "valid-api_key-1234567890" };
const UNKNOWN = { source: "API_FOOTBALL", match: null, fromCache: false };

const fixture = (
  leagueId = 39,
  kickoffMs = Date.now() + 3 * 60 * MINUTE,
  id = FIXTURE_ID
): ApiFootballRawFixtureItem => ({
  fixture: {
    id,
    date: new Date(kickoffMs).toISOString(),
    status: { short: "NS", elapsed: null },
  },
  league: { id: leagueId, name: "League", country: "England" },
  teams: { home: { id: 42, name: "Arsenal" }, away: { id: 40, name: "Liverpool" } },
  goals: { home: null, away: null },
  lineups: [],
  events: [],
});

describe("GET /api/matches?fixtureId=", () => {
  const originalEnv = new Map(Object.keys(ENV).map((key) => [key, process.env[key]]));
  let requests = 0;

  before(() => {
    Object.assign(process.env, ENV);
  });
  afterEach(() => {
    mock.restoreAll();
    ApiFootballProvider.clearCachesForTesting();
  });
  after(() => {
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /** The provider knows `items`. */
  function serve(items: ApiFootballRawFixtureItem[]) {
    requests = 0;
    mock.method(globalThis, "fetch", async (input: string | URL) => {
      requests += 1;
      const { searchParams } = new URL(String(input));
      const date = searchParams.get("date");
      const response = items.filter(({ fixture: info }) =>
        date
          ? kstDateKey(Date.parse(info?.date ?? "")) === date
          : searchParams.get("id") === String(info?.id)
      );
      return Response.json({ errors: [], response });
    });
  }
  async function get(fixtureId: string) {
    const { GET } = await import("../src/app/api/matches/route.ts");
    const response = await GET(
      new NextRequest(`http://localhost/api/matches?fixtureId=${fixtureId}`)
    );
    assert.equal(response.status, 200);
    return response.json();
  }
  const storeList = (item: ApiFootballRawFixtureItem) =>
    getDefaultFixtureCacheRepository().setMatchesByDate({
      date: kstDateKey(Date.parse(item.fixture?.date ?? "")),
      matches: [normalizeApiFootballFixture(item)],
      status: "PRE",
      fetchedAtMs: Date.now() - DAY,
      ttlMs: MINUTE,
    });
  const storeDetail = (item: ApiFootballRawFixtureItem) =>
    getDefaultFixtureCacheRepository().updateFixtureDetail({
      fixtureId: FIXTURE_ID,
      update: () => normalizeApiFootballFixture(item),
      fetchedAtMs: Date.now() - DAY,
      ttlMs: MINUTE,
    });

  it("asks and stores nothing for ids that no stored match has", async () => {
    serve([fixture()]);
    await storeList(fixture(39, undefined, 7002));
    for (const id of [`af-${FIXTURE_ID}`, String(FIXTURE_ID), "af-1", "999999999999"]) {
      assert.deepEqual(await get(id), UNKNOWN, id);
    }
    assert.equal(requests, 0);
    assert.equal(await getDefaultFixtureCacheRepository().getStaleFixtureDetail(FIXTURE_ID), null);
  });

  it("loads a match that a stored list or an old detail knows", async () => {
    for (const store of [storeList, storeDetail]) {
      serve([fixture()]);
      await store(fixture());
      for (const id of [`af-${FIXTURE_ID}`, String(FIXTURE_ID)]) {
        const body = await get(id);
        assert.equal(body.match?.id, `af-${FIXTURE_ID}`);
      }
      assert.equal(requests, 1, "the second answer is stored");
      ApiFootballProvider.clearCachesForTesting();
    }
  });

  it("loads a match of a list that could not be stored", async () => {
    serve([fixture()]);
    class BrokenRepository extends MemoryFixtureCacheRepository {
      override async setMatchesByDate() {
        return null;
      }
    }
    const provider = new ApiFootballProvider({ cacheRepo: new BrokenRepository() });
    const date = kstDateKey(Date.parse(fixture().fixture?.date ?? ""));
    await provider.fetchMatchesForDate(date, { enrichTopDetailsCount: 0 });
    requests = 0;
    assert.equal((await get(`af-${FIXTURE_ID}`)).match?.id, `af-${FIXTURE_ID}`);
    assert.equal(requests, 1);
  });

  it("asks nothing for a stored match outside the dates that the app shows", async () => {
    const todayMs = Date.parse(kstDateKey(Date.now())) + 3 * 60 * MINUTE; // noon in Korea
    for (const [days, expected] of [[-61, 0], [-60, 1], [30, 1], [31, 0]]) {
      const item = fixture(39, todayMs + days * DAY);
      serve([item]);
      await storeDetail(item);
      const body = await get(`af-${FIXTURE_ID}`);
      assert.equal(requests, expected, String(days));
      if (expected === 0) assert.deepEqual(body, UNKNOWN);
      ApiFootballProvider.clearCachesForTesting();
    }
  });

  it("loads a match with an old detail that a list shows on a new date", async () => {
    serve([fixture()]);
    await storeDetail(fixture(39, Date.now() - 90 * DAY));
    await storeList(fixture());
    assert.equal((await get(`af-${FIXTURE_ID}`)).match?.id, `af-${FIXTURE_ID}`);
    assert.equal(requests, 1);
  });

  it("asks nothing for a stored match of a league that the app does not show", async () => {
    for (const store of [storeList, storeDetail]) {
      serve([fixture(9999)]);
      await store(fixture(9999));
      assert.deepEqual(await get(`af-${FIXTURE_ID}`), UNKNOWN);
      assert.equal(requests, 0);
      ApiFootballProvider.clearCachesForTesting();
    }
  });
});
