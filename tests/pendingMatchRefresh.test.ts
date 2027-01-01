import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  createPendingMatchRefresher,
  MAX_PENDING_MATCH_REQUESTS,
  MAX_PENDING_MATCH_WAIT_MS,
} from "../src/lib/leagues/pendingMatchRefresh.ts";
import {
  createLeagueValuationService,
  LeagueValuationPendingError,
} from "../src/lib/leagues/leagueValuationService.ts";
import {
  ApiFootballProvider,
  clearApiFootballQuotaStateForTesting,
  recordApiFootballRemainingQuota,
} from "../src/lib/providers/ApiFootballProvider.ts";
import { RADAR_MIN_REMAINING_QUOTA } from "../src/lib/radarPercentile.ts";
import { MemoryFixtureCacheRepository } from "../src/lib/repositories/fixtureCacheRepository.ts";
import { MemoryFixturePricingInputsRepository } from "../src/lib/repositories/fixturePricingInputsRepository.ts";
import { MemoryPlayerListingRepository } from "../src/lib/repositories/playerListingRepository.ts";
import type { Match } from "../src/types/index.ts";
import { liveMatch, referenceMatch } from "./support/matchPricingFixture.ts";

const NOW_MS = Date.UTC(2027, 0, 1, 12);

function createProvider(answer: (fixtureId: number) => { match: Match | null; fromCache: boolean }) {
  const requested: number[] = [];
  return {
    requested,
    syncRemainingQuota: async () => {},
    fetchFixtureDetail: async (fixtureId: number) => {
      requested.push(fixtureId);
      return answer(fixtureId);
    },
  };
}
const loaded = (fixtureId: number) => ({
  match: referenceMatch({ id: `af-${fixtureId}` }) as Match | null,
  fromCache: false,
});
const create = (provider: ReturnType<typeof createProvider>) =>
  createPendingMatchRefresher({ provider, nowFn: () => NOW_MS });

beforeEach(() => clearApiFootballQuotaStateForTesting());

test("requests each API-Football match once and only new data counts", async () => {
  const unsettled = { sinceMs: NOW_MS, difference: { home: 1, away: 0 }, seen: [] };
  const answers = new Map<number, ReturnType<typeof loaded>>([
    [1, loaded(1)],
    [2, { ...loaded(2), fromCache: true }],
    [3, { match: null, fromCache: false }],
    [4, { match: referenceMatch({ unsettled }), fromCache: false }],
  ]);
  const provider = createProvider((id) => answers.get(id)!);
  const refresh = create(provider);
  assert.equal(await refresh("af-1"), true);
  assert.equal(await refresh("af-1"), false, "the second league finds the data stored");
  assert.equal(await refresh("af-2"), false, "stored data was tried already");
  assert.equal(await refresh("af-3"), false);
  assert.equal(await refresh("af-4"), false, "the score is still not settled");
  for (const id of ["m-1", "1", "af-0", "af-1x", "af-"]) assert.equal(await refresh(id), false, id);
  assert.deepEqual(provider.requested, [1, 2, 3, 4]);
});

test("stops after a few matches per run", async () => {
  const provider = createProvider(loaded);
  const refresh = create(provider);
  for (let id = 1; id <= MAX_PENDING_MATCH_REQUESTS; id += 1) {
    assert.equal(await refresh(`af-${id}`), true);
  }
  assert.equal(await refresh("af-99"), false);
  assert.equal(provider.requested.length, MAX_PENDING_MATCH_REQUESTS);
});

test("keeps the calls below the floor, which an answer can reach, for the live feed", async () => {
  const provider = createProvider((id) => {
    recordApiFootballRemainingQuota(String(RADAR_MIN_REMAINING_QUOTA - 1), NOW_MS);
    return loaded(id);
  });
  recordApiFootballRemainingQuota(String(RADAR_MIN_REMAINING_QUOTA), NOW_MS);
  const refresh = create(provider);
  assert.equal(await refresh("af-1"), true);
  assert.equal(await refresh("af-2"), false);
  assert.deepEqual(provider.requested, [1]);
});

test("a failed request is logged and does not throw", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const provider = createProvider((id) => {
    if (id === 1) throw new Error("timeout");
    return loaded(id);
  });
  const refresh = create(provider);
  assert.equal(await refresh("af-1"), false);
  assert.match(String(warnings.mock.calls[0]?.arguments[0]), /af-1/);
  assert.equal(await refresh("af-2"), true);
});

test("slow answers leave time for the kickoff rates", async () => {
  let nowMs = NOW_MS;
  const provider = createProvider((id) => {
    nowMs += MAX_PENDING_MATCH_WAIT_MS / 2;
    return loaded(id);
  });
  const refresh = createPendingMatchRefresher({ provider, nowFn: () => nowMs });
  const results = [];
  for (let id = 1; id <= 4; id += 1) results.push(await refresh(`af-${id}`));
  assert.deepEqual(results, [true, true, true, false]);
});

test("the next ranking reads the result that was requested", async () => {
  ApiFootballProvider.clearCachesForTesting();
  const fixtureCache = new MemoryFixtureCacheRepository();
  const kickoffMs = NOW_MS - 3 * 60 * 60_000;
  const utcDate = new Date(kickoffMs).toISOString();
  const readAtMs = kickoffMs + 80 * 60_000;
  await fixtureCache.updateFixtureDetail({
    fixtureId: 1,
    update: () =>
      liveMatch({ phase: "2H", minute: 62 }, {}, {
        utcDate,
        unsettled: { sinceMs: readAtMs, difference: { home: 1, away: 0 }, seen: [] },
      }),
    fetchedAtMs: readAtMs,
    ttlMs: 18_000,
  });

  const lineup = (team: { id: number; name: string }, firstId: number) => ({
    team,
    formation: "4-4-2",
    startXI: Array.from({ length: 11 }, (_, i) => ({
      player: {
        id: firstId + i,
        name: `Player ${firstId + i}`,
        number: i + 1,
        pos: i === 0 ? "G" : i < 5 ? "D" : i < 9 ? "M" : "F",
      },
    })),
    substitutes: [],
  });
  const [home, away] = [{ id: 1, name: "Home" }, { id: 2, name: "Away" }];
  const item = {
    fixture: { id: 1, date: utcDate, status: { short: "FT", elapsed: 90 } },
    league: { id: 39, name: "Premier League", season: 2026 },
    teams: { home, away },
    goals: { home: 1, away: 0 },
    score: { fulltime: { home: 1, away: 0 } },
    events: [
      { time: { elapsed: 61 }, team: home, player: { id: 9, name: "Player 9" }, type: "Goal", detail: "Normal Goal" },
    ],
    lineups: [lineup(home, 1), lineup(away, 101)],
  };
  const urls: string[] = [];
  const provider = new ApiFootballProvider({
    apiKey: "test-key-0123456789",
    fetchImpl: async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ response: [item] }));
    },
    nowFn: () => NOW_MS,
    cacheRepo: fixtureCache,
  });
  const valuator = createLeagueValuationService({
    fixtureCache,
    playerListings: new MemoryPlayerListingRepository(),
    pricingInputs: new MemoryFixturePricingInputsRepository(),
    staticPlayers: [],
    staticMatches: [],
  });
  const rank = () =>
    valuator.valueWalletsAt(NOW_MS - 60_000, {
      wallets: [
        {
          walletId: "w",
          userId: "u",
          cashBalance: 0,
          holdings: { "af-p-9": { playerId: "af-p-9", quantity: 1, avgBuyPrice: 1 } },
        },
      ],
    });
  try {
    await assert.rejects(rank(), LeagueValuationPendingError);
    const refresh = createPendingMatchRefresher({ provider, nowFn: () => NOW_MS });
    assert.equal(await refresh("af-1"), true);
    const price = (await rank()).priceByPlayerId.get("af-p-9");
    assert.deepEqual([price?.source, price?.matchId], ["FT_CLOSE", "af-1"]);
    assert.equal(urls.length, 1);
  } finally {
    ApiFootballProvider.clearCachesForTesting();
  }
});
