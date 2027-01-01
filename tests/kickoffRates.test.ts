import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { buildFixturePricingInputs } from "../src/lib/fixtureRates.ts";
import { storeKickoffRates } from "../src/lib/kickoffRatesService.ts";
import { MATCH_PRICING_CONFIG as CONFIG } from "../src/lib/matchPricingConfig.ts";
import {
  ApiFootballProvider,
  clearApiFootballQuotaStateForTesting,
  normalizeApiFootballFixture,
  recordApiFootballRemainingQuota,
  type ApiFootballRawFixtureItem,
} from "../src/lib/providers/ApiFootballProvider.ts";
import {
  RADAR_SUPPORTED_LEAGUES,
  type SeasonFixtureRecord,
} from "../src/lib/radarPercentile.ts";
import type { ApiQuotaSnapshot } from "../src/lib/repositories/apiQuotaRepository.ts";
import { MemoryFixtureCacheRepository } from "../src/lib/repositories/fixtureCacheRepository.ts";
import { MemoryFixturePricingInputsRepository } from "../src/lib/repositories/fixturePricingInputsRepository.ts";
import { MemoryPlayerSeasonStatsRepository } from "../src/lib/repositories/playerSeasonStatsRepository.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** 2026-12-26 22:00 KST. */
const NOW_MS = Date.UTC(2026, 11, 26, 13);
const TODAY = "2026-12-26";
const TOMORROW = "2026-12-27";
const EPL = 39;
const LA_LIGA = 140;
const FA_CUP = 45;
const CHAMPIONS_LEAGUE = 2;
const STRIKER = 109;

const GRIDS = ["1:1", "2:1", "2:2", "2:3", "2:4", "3:1", "3:2", "3:3", "4:1", "4:2", "4:3"];

interface FixtureOptions {
  kickoffMs?: number;
  league?: number;
  season?: number | null;
  status?: string;
  hasLineups?: boolean;
}

/** Team 1 against team 2, as `/fixtures?ids=` returns it. */
function rawItem(id: number, options: FixtureOptions = {}): ApiFootballRawFixtureItem {
  const { league = EPL, season = 2026, status = "NS", hasLineups = true } = options;
  const lineup = (teamId: number) => ({
    team: { id: teamId, name: `Team ${teamId}` },
    startXI: GRIDS.map((grid, index) => {
      const playerId = teamId * 100 + index + 1;
      const pos = "GDDDDMMMFFF"[index];
      return { player: { id: playerId, name: `Player ${playerId}`, pos, grid } };
    }),
    substitutes: [],
  });
  return {
    fixture: {
      id,
      date: new Date(options.kickoffMs ?? NOW_MS + 30 * MINUTE).toISOString(),
      status: { short: status, elapsed: null },
    },
    // The provider can send null although the type has none.
    league: { id: league, season: season as number, round: "Regular Season - 18" },
    teams: { home: { id: 1, name: "Team 1" }, away: { id: 2, name: "Team 2" } },
    goals: { home: null, away: null },
    lineups: hasLineups ? [lineup(1), lineup(2)] : [],
  };
}

/** Team 1 won; the striker scored `goals`. */
function record(fixtureId: number, goals: number): SeasonFixtureRecord {
  return {
    fixtureId,
    kickoffMs: NOW_MS - 7 * DAY,
    round: "Regular Season - 17",
    home: { teamId: 1, goals },
    away: { teamId: 2, goals: 0 },
    players: [{ id: STRIKER, minutes: 90, goals, assists: 0 }],
  };
}

const kstDate = (ms: number) => new Date(ms + 9 * HOUR).toISOString().slice(0, 10);

class CountingSeasonStats extends MemoryPlayerSeasonStatsRepository {
  recordReads: string[] = [];
  override async listSeasonFixtureRecords(apiLeagueId: number, season: number) {
    this.recordReads.push(`${apiLeagueId}/${season}`);
    return super.listSeasonFixtureRecords(apiLeagueId, season);
  }
}

/** Real provider over a stub of API-Football that knows `items`. */
function createWorld(items: ApiFootballRawFixtureItem[]) {
  const calls: string[] = [];
  const failing = new Set<string>();
  const fixtureCache = new MemoryFixtureCacheRepository();
  const seasonStats = new CountingSeasonStats();
  const pricingInputs = new MemoryFixturePricingInputsRepository();
  const state = {
    items,
    nowMs: NOW_MS,
    /** Remaining calls that another server instance stored. */
    sharedQuota: null as ApiQuotaSnapshot | null,
  };
  return Object.assign(state, {
    calls,
    /** Parts of a URL whose request answers 500. */
    failing,
    fixtureCache,
    seasonStats,
    pricingInputs,
    idsCalls: () =>
      calls.flatMap((url) => {
        const ids = new URL(url).searchParams.get("ids");
        return ids ? [ids.split("-").map(Number)] : [];
      }),
    dateCalls: () =>
      calls.flatMap((url) => new URL(url).searchParams.get("date") ?? []),
    /** Store the date list as an earlier visit did: no lineups. */
    storeList: (date: string, ageMs = HOUR, listed = state.items) =>
      fixtureCache.setMatchesByDate({
        date,
        matches: listed
          .filter((item) => kstDate(Date.parse(item.fixture?.date ?? "")) === date)
          .map((item) => normalizeApiFootballFixture({ ...item, lineups: [] })),
        status: "PRE",
        fetchedAtMs: state.nowMs - ageMs,
        ttlMs: 7 * MINUTE,
      }),
    storeSeason: (
      apiLeagueId: number,
      season: number,
      records: SeasonFixtureRecord[],
      lineupFixturesCount = records.length
    ) => {
      const league = RADAR_SUPPORTED_LEAGUES.find((l) => l.apiLeagueId === apiLeagueId);
      return seasonStats.replaceLeagueSeasonSnapshot({
        run: {
          apiLeagueId,
          canonicalLeagueId: league?.canonicalLeagueId ?? "stray",
          leagueName: league?.leagueName ?? "Stray",
          season,
          seasonLabel: `${season}`,
          playerCount: 0,
          qualifiedCount: 0,
          pagesFetched: 1,
          lineupFixturesCount,
          lastRefreshedAt: NOW_MS - HOUR,
        },
        snapshots: [],
        newLineups: records.map((r) => ({ fixtureId: r.fixtureId, starts: [], record: r })),
      });
    },
    run: () => {
      const provider = new ApiFootballProvider({
        apiKey: "test-key-0123456789",
        cacheRepo: fixtureCache,
        quotaRepo: {
          read: async () => state.sharedQuota,
          record: async () => {},
        },
        nowFn: () => state.nowMs,
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          calls.push(url);
          if ([...failing].some((part) => url.includes(part))) {
            return new Response("{}", { status: 500 });
          }
          const query = new URL(url).searchParams;
          const ids = (query.get("ids") ?? query.get("id") ?? "").split("-").map(Number);
          const date = query.get("date");
          const response = state.items.filter((item) =>
            date
              ? kstDate(Date.parse(item.fixture?.date ?? "")) === date
              : ids.includes(item.fixture?.id ?? 0)
          );
          return Response.json({ errors: [], response });
        }) as typeof fetch,
      });
      return storeKickoffRates({
        fixtureCache,
        seasonStats,
        pricingInputs,
        provider,
        nowMs: state.nowMs,
      });
    },
    storedIds: async () => {
      const ids = state.items.map((item) => item.fixture?.id ?? 0);
      return [...(await pricingInputs.listByFixtureIds(ids, CONFIG.version)).keys()];
    },
  });
}

/** Fixtures of today with a stored list, and a Premier League season with one record. */
async function readyWorld(items: ApiFootballRawFixtureItem[]) {
  const world = createWorld(items);
  await world.storeList(TODAY);
  await world.storeSeason(EPL, 2026, [record(1, 2)]);
  return world;
}

beforeEach(() => ApiFootballProvider.clearCachesForTesting());

describe("storeKickoffRates: which fixtures are requested", () => {
  it("takes supported leagues from 60 minutes before the kickoff to 30 after a late one", async () => {
    const at = (offsetMs: number, options: FixtureOptions = {}) => ({
      kickoffMs: NOW_MS + offsetMs,
      ...options,
    });
    const world = await readyWorld([
      rawItem(101, at(60 * MINUTE)),
      rawItem(102, at(60 * MINUTE + 1000)),
      rawItem(103, at(-30 * MINUTE)),
      rawItem(104, at(-30 * MINUTE - 1000)),
      rawItem(105, at(0, { status: "1H" })),
      rawItem(106, at(0, { league: FA_CUP })),
      rawItem(107, at(0, { league: CHAMPIONS_LEAGUE })),
      rawItem(108, at(-20 * MINUTE, { status: "FT" })),
      rawItem(109, at(0, { league: LA_LIGA })), // no refresh run
      rawItem(110),
    ]);
    const row = buildFixturePricingInputs(rawItem(110), [], NOW_MS);
    assert.ok(row);
    await world.pricingInputs.insertIfAbsent(row);

    assert.deepEqual(await world.run(), { checked: 2, stored: 2, apiCalls: 1 });
    assert.deepEqual(world.idsCalls(), [[101, 103]]);
    assert.equal(world.calls.length, 1);
    assert.deepEqual(await world.storedIds(), [101, 103, 110]);
  });

  it("asks for no match that is called off or has no kickoff time", async () => {
    const world = await readyWorld(
      ["PST", "CANC", "TBD", "ABD"].map((status, index) => rawItem(101 + index, { status }))
    );
    assert.deepEqual(await world.run(), { checked: 0, stored: 0, apiCalls: 0 });
    assert.deepEqual(world.calls, []);
  });

  it("leaves out a league whose run has no refresh time", async () => {
    const world = await readyWorld([rawItem(101), rawItem(102, { league: LA_LIGA })]);
    await world.storeSeason(LA_LIGA, 2026, [record(3, 5)]);
    const list = world.seasonStats.listLeagueRadarRuns.bind(world.seasonStats);
    world.seasonStats.listLeagueRadarRuns = async () =>
      (await list()).map((run) =>
        run.apiLeagueId === EPL ? { ...run, lastRefreshedAt: null } : run
      );
    assert.deepEqual(await world.run(), { checked: 1, stored: 1, apiCalls: 1 });
    assert.deepEqual(await world.storedIds(), [102]);
  });

  it("asks again when only another pricing version has a row", async () => {
    const world = await readyWorld([rawItem(101)]);
    const row = buildFixturePricingInputs(rawItem(101), [], NOW_MS);
    assert.ok(row);
    await world.pricingInputs.insertIfAbsent({
      ...row,
      rates: { ...row.rates, version: "older" },
    });
    assert.deepEqual(await world.run(), { checked: 1, stored: 1, apiCalls: 1 });
  });

  it("knows every supported league by the id that date lists use", async () => {
    const world = createWorld(
      RADAR_SUPPORTED_LEAGUES.map(({ apiLeagueId }) => rawItem(apiLeagueId, { league: apiLeagueId }))
    );
    await world.storeList(TODAY);
    for (const { apiLeagueId } of RADAR_SUPPORTED_LEAGUES) {
      await world.storeSeason(apiLeagueId, 2026, []);
    }
    assert.deepEqual(await world.run(), { checked: 8, stored: 8, apiCalls: 1 });
  });

  it("ignores listed matches without an API-Football fixture id", async () => {
    const world = await readyWorld([]);
    const match = normalizeApiFootballFixture(rawItem(101, { hasLineups: false }));
    await world.fixtureCache.setMatchesByDate({
      date: TODAY,
      // The provider's id 0 means unknown.
      matches: ["af-0", "m-101", "x-af-101", "af-101-x"].map((id) => ({ ...match, id })),
      status: "PRE",
      fetchedAtMs: NOW_MS,
      ttlMs: null,
    });
    assert.deepEqual(await world.run(), { checked: 0, stored: 0, apiCalls: 0 });
    assert.deepEqual(world.calls, []);
  });

  it("requests 20 fixtures per call", async () => {
    const world = await readyWorld(Array.from({ length: 21 }, (_, i) => rawItem(101 + i)));
    assert.deepEqual(await world.run(), { checked: 21, stored: 21, apiCalls: 2 });
    assert.deepEqual(world.idsCalls().map((ids) => ids.length), [20, 1]);
  });

  it("makes no call at all while no supported league has a refresh run", async () => {
    const world = createWorld([rawItem(101)]);
    await world.storeSeason(-1, 2026, [record(1, 2)]);
    assert.deepEqual(await world.run(), { checked: 0, stored: 0, apiCalls: 0 });
    assert.deepEqual(world.calls, []);
  });
});

describe("storeKickoffRates: date lists", () => {
  it("loads tomorrow's list once, from 60 minutes before midnight in Korea", async () => {
    const midnight = Date.UTC(2026, 11, 26, 15);
    const world = await readyWorld([rawItem(101, { kickoffMs: midnight })]);
    world.nowMs = midnight - 65 * MINUTE;
    await world.run();
    assert.deepEqual(world.calls, []);

    world.nowMs = midnight - 55 * MINUTE;
    assert.equal((await world.run()).stored, 1);
    assert.deepEqual(world.dateCalls(), [TOMORROW]);
    assert.deepEqual(await world.storedIds(), [101]);

    world.nowMs += 5 * MINUTE;
    await world.run();
    assert.deepEqual(world.dateCalls(), [TOMORROW]);
  });

  it("loads only the list of a new date, not the details of its matches", async () => {
    const midnight = Date.UTC(2026, 11, 26, 15);
    const world = await readyWorld([
      rawItem(101, { kickoffMs: midnight, hasLineups: false }),
      ...Array.from({ length: 30 }, (_, i) =>
        rawItem(201 + i, { kickoffMs: midnight + HOUR + i * MINUTE, hasLineups: false })
      ),
    ]);
    world.nowMs = midnight - 55 * MINUTE;
    await world.run();
    assert.deepEqual(world.dateCalls(), [TOMORROW]);
    assert.deepEqual(world.idsCalls(), [[101]]);
  });

  it("still finds a match of yesterday's list after midnight", async () => {
    const world = await readyWorld([rawItem(101, { kickoffMs: Date.UTC(2026, 11, 26, 14, 50) })]);
    world.nowMs = Date.UTC(2026, 11, 26, 15, 10);
    await world.storeList(TOMORROW);
    assert.deepEqual(await world.run(), { checked: 1, stored: 1, apiCalls: 1 });
  });

  it("replaces a list only once it is over 24 hours old", async () => {
    const world = await readyWorld([rawItem(101, { hasLineups: false })]);
    world.fixtureCache.clear();
    await world.storeList(TODAY, DAY, []);
    assert.deepEqual(await world.run(), { checked: 0, stored: 0, apiCalls: 0 });
    world.fixtureCache.clear();
    await world.storeList(TODAY, DAY + 1, []);
    assert.deepEqual(await world.run(), { checked: 1, stored: 0, apiCalls: 2 });
    assert.deepEqual(world.dateCalls(), [TODAY]);
  });

  it("uses the old list when a new one cannot be loaded", async () => {
    const world = await readyWorld([rawItem(101)]);
    world.fixtureCache.clear();
    await world.storeList(TODAY, 2 * DAY);
    world.failing.add("date=");
    assert.deepEqual(await world.run(), { checked: 1, stored: 1, apiCalls: 1 });
  });
});

describe("storeKickoffRates: what is stored", () => {
  for (const status of ["1H", "HT", "2H"]) {
    it(`stores nothing once the match is in ${status}, also from an older list`, async () => {
      const world = await readyWorld([rawItem(101, { kickoffMs: NOW_MS - 20 * MINUTE })]);
      world.items = [rawItem(101, { kickoffMs: NOW_MS - 20 * MINUTE, status })];
      assert.deepEqual(await world.run(), { checked: 1, stored: 0, apiCalls: 1 });
      assert.deepEqual(await world.storedIds(), []);
    });
  }

  it("counts only the rates that were not stored yet", async () => {
    const world = await readyWorld([rawItem(101), rawItem(102)]);
    const row = buildFixturePricingInputs(rawItem(101), [], NOW_MS);
    assert.ok(row);
    const list = world.pricingInputs.listByFixtureIds.bind(world.pricingInputs);
    world.pricingInputs.listByFixtureIds = async (ids, version) => {
      const known = await list(ids, version);
      // Another run stores the same fixture right after this one has looked.
      await world.pricingInputs.insertIfAbsent(row);
      return known;
    };
    assert.deepEqual(await world.run(), { checked: 2, stored: 1, apiCalls: 1 });
  });

  it("waits for the lineup and then keeps the first rates", async () => {
    const world = await readyWorld([rawItem(101, { hasLineups: false })]);
    assert.deepEqual(await world.run(), { checked: 1, stored: 0, apiCalls: 1 });
    assert.deepEqual(world.seasonStats.recordReads, [], "season read without a lineup");

    world.items = [rawItem(101)];
    world.nowMs += 5 * MINUTE;
    assert.deepEqual(await world.run(), { checked: 1, stored: 1, apiCalls: 1 });

    world.nowMs += 5 * MINUTE;
    assert.deepEqual(await world.run(), { checked: 0, stored: 0, apiCalls: 0 });
    assert.equal(world.calls.length, 2);
  });

  it("uses the records of the fixture's own league and season", async () => {
    const items = [rawItem(101), rawItem(102, { league: LA_LIGA }), rawItem(103)];
    const world = createWorld(items);
    await world.storeList(TODAY);
    await world.storeSeason(EPL, 2025, [record(1, 7)]);
    await world.storeSeason(EPL, 2026, [record(2, 2)]);
    await world.storeSeason(LA_LIGA, 2026, [record(3, 5)]);
    assert.equal((await world.run()).stored, 3);

    const stored = await world.pricingInputs.listByFixtureIds([101, 102, 103], CONFIG.version);
    assert.deepEqual(stored.get(101), buildFixturePricingInputs(items[0], [record(2, 2)], NOW_MS));
    assert.deepEqual(stored.get(102), buildFixturePricingInputs(items[1], [record(3, 5)], NOW_MS));
    assert.deepEqual(stored.get(103), buildFixturePricingInputs(items[2], [record(2, 2)], NOW_MS));
    assert.deepEqual(world.seasonStats.recordReads, ["39/2026", "140/2026"]);
  });

  for (const [name, season] of [
    ["another season", 2027],
    ["no season", null],
  ] as const) {
    it(`stores nothing for a fixture with ${name} than the league's refresh run`, async () => {
      const world = await readyWorld([rawItem(101, { season })]);
      assert.deepEqual(await world.run(), { checked: 1, stored: 0, apiCalls: 1 });
      assert.deepEqual(await world.storedIds(), []);
    });
  }

  it("stores nothing while a league's finished fixtures have no records yet", async () => {
    const world = await readyWorld([rawItem(101, { league: LA_LIGA })]);
    await world.storeSeason(LA_LIGA, 2026, [], 160);
    assert.deepEqual(await world.run(), { checked: 1, stored: 0, apiCalls: 1 });
    assert.deepEqual(await world.storedIds(), []);
  });
});

describe("storeKickoffRates: failures", () => {
  it("stops at the floor of 1000 daily calls without an error", async () => {
    const world = await readyWorld([rawItem(101)]);
    recordApiFootballRemainingQuota("999", NOW_MS);
    assert.deepEqual(await world.run(), { checked: 1, stored: 0, apiCalls: 0 });
    assert.deepEqual(world.calls, []);
    clearApiFootballQuotaStateForTesting();
    recordApiFootballRemainingQuota("1000", NOW_MS);
    assert.deepEqual(await world.run(), { checked: 1, stored: 1, apiCalls: 1 });
  });

  it("loads no date list when another instance saw fewer calls than the floor", async () => {
    const world = await readyWorld([rawItem(101)]);
    world.fixtureCache.clear();
    world.sharedQuota = { remaining: 999, observedAtMs: NOW_MS };
    assert.deepEqual(await world.run(), { checked: 0, stored: 0, apiCalls: 0 });
    assert.deepEqual(world.calls, []);
  });

  it("loads no date list below that floor, and keeps using an old one", async () => {
    const kickoffMs = Date.UTC(2026, 11, 26, 15);
    const world = await readyWorld([
      rawItem(101, { kickoffMs: kickoffMs - 30 * MINUTE }),
      rawItem(102, { kickoffMs }),
    ]);
    world.nowMs = kickoffMs - 55 * MINUTE;
    world.fixtureCache.clear();
    await world.storeList(TODAY, 2 * DAY);
    recordApiFootballRemainingQuota("999", world.nowMs);
    // Today's list is too old and tomorrow's is missing.
    assert.deepEqual(await world.run(), { checked: 1, stored: 0, apiCalls: 0 });
    assert.deepEqual(world.calls, []);

    clearApiFootballQuotaStateForTesting();
    recordApiFootballRemainingQuota("1000", world.nowMs);
    assert.equal((await world.run()).stored, 2);
    assert.deepEqual(world.dateCalls(), [TODAY, TOMORROW]);
  });

  it("goes on after failures and then reports the first one", async () => {
    const world = await readyWorld(Array.from({ length: 22 }, (_, i) => rawItem(101 + i)));
    world.failing.add("ids=101-");
    const insert = world.pricingInputs.insertIfAbsent.bind(world.pricingInputs);
    world.pricingInputs.insertIfAbsent = async (inputs) => {
      if (inputs.fixtureId === 121) throw new Error("insert failed");
      return insert(inputs);
    };
    await assert.rejects(world.run(), { code: "UPSTREAM_ERROR" });
    assert.deepEqual(await world.storedIds(), [122]);
  });

  it("goes on with the other date when one list cannot be loaded", async () => {
    const world = await readyWorld([rawItem(101, { kickoffMs: Date.UTC(2026, 11, 26, 14, 30) })]);
    world.nowMs = Date.UTC(2026, 11, 26, 14, 5);
    world.failing.add(`date=${TOMORROW}`);
    await assert.rejects(world.run(), { code: "UPSTREAM_ERROR" });
    assert.deepEqual(await world.storedIds(), [101]);
  });

  it("requests no fixture while the table of the rates is missing", async () => {
    const world = await readyWorld([rawItem(101)]);
    world.pricingInputs.listByFixtureIds = async () => {
      throw new Error('relation "fixture_pricing_inputs" does not exist');
    };
    await assert.rejects(world.run(), { message: /does not exist/ });
    assert.deepEqual(world.calls, []);
  });
});

describe("ApiFootballProvider.fetchFixturesByIds", () => {
  it("sends nothing without ids and refuses more than 20", async () => {
    let calls = 0;
    const provider = new ApiFootballProvider({
      apiKey: "test-key-0123456789",
      cacheRepo: new MemoryFixtureCacheRepository(),
      fetchImpl: (async () => {
        calls += 1;
        return Response.json({ response: [] });
      }) as typeof fetch,
    });
    assert.deepEqual(await provider.fetchFixturesByIds([]), []);
    await assert.rejects(
      provider.fetchFixturesByIds(Array.from({ length: 21 }, (_, i) => i + 1)),
      RangeError
    );
    assert.equal(calls, 0);
  });
});
