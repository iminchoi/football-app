import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { apiProviderQuotas } from "../src/db/schema.ts";
import {
  ApiFootballProvider,
  getApiFootballRemainingQuota,
  recordApiFootballRemainingQuota,
} from "../src/lib/providers/ApiFootballProvider.ts";
import {
  getDefaultApiQuotaRepository,
  PostgresApiQuotaRepository,
  type ApiQuotaRepository,
  type ApiQuotaSnapshot,
} from "../src/lib/repositories/apiQuotaRepository.ts";
import { MemoryFixtureCacheRepository } from "../src/lib/repositories/fixtureCacheRepository.ts";
import { MemoryDrizzleDb } from "./support/memoryDrizzleDb.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const T0 = Date.UTC(2026, 11, 26, 14);

/** One stored row for several server instances. */
class SharedQuota implements ApiQuotaRepository {
  row: ApiQuotaSnapshot | null = null;
  reads = 0;
  failWith: null | "error" | "silence" = null;
  private async answer<T>(act: () => T): Promise<T> {
    if (this.failWith === "error") throw new Error("no database");
    if (this.failWith === "silence") return new Promise<T>(() => {});
    return act();
  }
  read() {
    this.reads += 1;
    return this.answer(() => this.row);
  }
  record(snapshot: ApiQuotaSnapshot) {
    return this.answer(() => {
      this.row = snapshot;
    });
  }
}

function createWorld() {
  const world = {
    quota: new SharedQuota(),
    cache: new MemoryFixtureCacheRepository(),
    nowMs: T0,
    /** What the provider reports with its next answer. */
    remaining: 4_000,
    requests: [] as string[],
    provider: (): ApiFootballProvider =>
      new ApiFootballProvider({
        apiKey: "valid-api_key-1234567890",
        cacheRepo: world.cache,
        quotaRepo: world.quota,
        nowFn: () => world.nowMs,
        fetchImpl: async (input): Promise<Response> => {
          world.requests.push(String(input));
          const item = {
            fixture: { id: 1, date: new Date(T0).toISOString(), status: { short: "1H", elapsed: 20 } },
            league: { id: 39, name: "Premier League", country: "England" },
            teams: { home: { id: 11, name: "Home" }, away: { id: 12, name: "Away" } },
            goals: { home: 0, away: 0 },
          };
          return new Response(JSON.stringify({ errors: [], response: [item] }), {
            status: 200,
            headers: { "x-ratelimit-requests-remaining": String(world.remaining) },
          });
        },
      }),
    storeRow: (remaining: number, observedAtMs?: number) => {
      world.quota.row = { remaining, observedAtMs: observedAtMs ?? world.nowMs };
    },
  };
  return world;
}
/** Another server instance starts with nothing in memory. */
const startInstance = () => ApiFootballProvider.clearCachesForTesting();

describe("remaining calls shared between instances", () => {
  beforeEach(startInstance);

  it("stores what every answer reports", async () => {
    const world = createWorld();
    await world.provider().fetchFixtureDetail(1);
    assert.deepEqual(world.quota.row, { remaining: 4_000, observedAtMs: T0 });
  });

  it("refuses the first order of a new instance, also on fresh stored data", async () => {
    const world = createWorld();
    await world.provider().fetchFixtureDetail(1);
    const order = () => world.provider().fetchFreshFixtureDetail(1, 20 * SECOND);
    assert.equal((await order())?.id, "af-1");
    startInstance();
    world.storeRow(499);
    world.requests.length = 0;
    assert.equal(await order(), null);
    assert.deepEqual(world.requests, []);
  });

  it("stops the first call of a new instance below the floor of the season data", async () => {
    const world = createWorld();
    world.storeRow(999);
    await assert.rejects(world.provider().fetchFixturesByIds([1]), { code: "QUOTA_FLOOR_REACHED" });
    startInstance();
    assert.deepEqual(await world.provider().fetchPlayerProfile(7), {
      status: "SKIPPED",
      reason: "LOW_REMAINING_QUOTA",
    });
    assert.deepEqual(world.requests, []);
  });

  it("requests neither lists nor details once another instance has used up the day", async () => {
    const world = createWorld();
    world.storeRow(0);
    await assert.rejects(world.provider().fetchMatchesForDate("2026-12-26"), /RATE_LIMIT/);
    startInstance();
    assert.equal((await world.provider().fetchFixtureDetail(1)).match, null);
    assert.deepEqual(world.requests, []);
  });

  it("asks the storage at most every 10 seconds, once for parallel callers", async () => {
    const world = createWorld();
    const sync = () => world.provider().syncRemainingQuota();
    world.storeRow(700);
    await Promise.all([sync(), sync(), sync()]);
    assert.equal(world.quota.reads, 1);
    assert.equal(getApiFootballRemainingQuota(T0), 700);
    world.nowMs = T0 + 10 * SECOND - 1;
    await sync();
    assert.equal(world.quota.reads, 1);
    world.nowMs = T0 + 10 * SECOND;
    world.storeRow(650);
    await sync();
    assert.equal(world.quota.reads, 2);
    assert.equal(getApiFootballRemainingQuota(world.nowMs), 650);
    world.nowMs = T0 - MINUTE;
    await sync();
    assert.equal(world.quota.reads, 3, "after the clock was set back");
  });

  it("needs no storage while its own number is recent", async () => {
    const world = createWorld();
    recordApiFootballRemainingQuota("3000", T0 - 5 * SECOND);
    await world.provider().syncRemainingQuota();
    assert.equal(world.quota.reads, 0);
  });

  it("keeps the newer number and forgets the one of yesterday", async () => {
    const world = createWorld();
    recordApiFootballRemainingQuota("3000", T0 - 20 * SECOND);
    world.storeRow(3_100, T0 - 30 * SECOND);
    await world.provider().syncRemainingQuota();
    assert.equal(getApiFootballRemainingQuota(T0), 3_000);
    startInstance();
    world.storeRow(0, Date.UTC(2026, 11, 25, 23, 59));
    await world.provider().syncRemainingQuota();
    assert.equal(getApiFootballRemainingQuota(T0), null);
  });

  it("does not take the last number of a day for the new one", async () => {
    const world = createWorld();
    world.remaining = 0;
    const midnight = Date.UTC(2026, 11, 27);
    world.nowMs = midnight + 2 * MINUTE - 1;
    await world.provider().fetchFixtureDetail(1);
    assert.equal(world.quota.row, null);
    assert.equal(getApiFootballRemainingQuota(world.nowMs), null);
    startInstance();
    world.nowMs = midnight + 2 * MINUTE;
    world.cache.clear();
    await world.provider().fetchFixtureDetail(1);
    assert.deepEqual(await world.quota.read(), { remaining: 0, observedAtMs: world.nowMs });
  });

  it("works on its own number while the storage fails or does not answer", async () => {
    const errorLog = mock.method(console, "error", () => {});
    try {
      for (const failWith of ["error", "silence"] as const) {
        startInstance();
        const world = createWorld();
        world.quota.failWith = failWith;
        const startedAt = Date.now();
        assert.equal((await world.provider().fetchFixtureDetail(1)).match?.id, "af-1");
        assert.ok(Date.now() - startedAt < 5_000, failWith);
        assert.equal(getApiFootballRemainingQuota(T0), 4_000);
      }
      assert.ok(errorLog.mock.callCount() > 0);
    } finally {
      errorLog.mock.restore();
    }
  });
});

describe("stored remaining calls", () => {
  it("keeps one row with the newest number", async () => {
    const db = new MemoryDrizzleDb([apiProviderQuotas]);
    const repo = new PostgresApiQuotaRepository(db.asDb());
    assert.equal(await repo.read(), null);
    await repo.record({ remaining: 100, observedAtMs: T0 });
    await repo.record({ remaining: 7_400, observedAtMs: T0 + MINUTE });
    await repo.record({ remaining: 90, observedAtMs: T0 + SECOND });
    assert.deepEqual(await repo.read(), { remaining: 7_400, observedAtMs: T0 + MINUTE });
    assert.equal(db.rows(apiProviderQuotas).length, 1);
  });

  it("does not exist without a database", () => {
    assert.equal(getDefaultApiQuotaRepository(""), null);
  });
});
