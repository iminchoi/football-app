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
  replacesQuota,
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
    remaining: 4_000 as number | null,
    /** The provider refuses every call, because the day's calls are used up. */
    isDayUsedUp: false,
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
          const body = world.isDayUsedUp
            ? { errors: { requests: "You have reached the request limit for the day" }, response: [] }
            : { errors: [], response: [item] };
          return new Response(JSON.stringify(body), {
            status: 200,
            headers:
              world.remaining === null
                ? {}
                : { "x-ratelimit-requests-remaining": String(world.remaining) },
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

describe("no calls left", () => {
  const PROBE = 20 * MINUTE;
  const DATE = "2026-12-26";
  beforeEach(startInstance);

  it("tries one call after 20 minutes and goes on when the provider has calls again", async () => {
    const world = createWorld();
    world.storeRow(0);
    const look = async () => (await world.provider().fetchFixtureDetail(1)).match?.id;
    world.nowMs = T0 + PROBE - 1;
    assert.equal(await look(), undefined);
    assert.deepEqual(world.requests, []);
    world.nowMs = T0 + PROBE;
    world.remaining = 7_000;
    assert.equal(await look(), "af-1");
    assert.equal(world.requests.length, 1);
    assert.deepEqual(world.quota.row, { remaining: 7_000, observedAtMs: world.nowMs });
    await world.provider().fetchFixturesByIds([1]);
    assert.equal(world.requests.length, 2);
  });

  it("sends a single call, whoever asks, while the provider still has none", async () => {
    const world = createWorld();
    world.storeRow(0);
    world.remaining = 0;
    const askAll = () =>
      Promise.allSettled([
        world.provider().fetchMatchesForDate(DATE),
        world.provider().fetchFixtureDetail(1),
        world.provider().fetchFixtureDetail(2),
        world.provider().fetchFixturesByIds([3]),
      ]);
    for (const [minutes, expected] of [[20, 1], [21, 1], [39, 1], [40, 2]]) {
      world.nowMs = T0 + minutes * MINUTE;
      await askAll();
      assert.equal(world.requests.length, expected, `${minutes} minutes`);
    }
  });

  it("waits as long after a try without an answer about the calls", async () => {
    const world = createWorld();
    world.storeRow(0);
    world.remaining = null;
    world.isDayUsedUp = true;
    world.nowMs = T0 + PROBE;
    await world.provider().fetchFixtureDetail(1).catch(() => null);
    world.nowMs += PROBE - 1;
    await world.provider().fetchFixtureDetail(1);
    assert.equal(world.requests.length, 1);
    world.nowMs += 1;
    await world.provider().fetchFixtureDetail(1).catch(() => null);
    assert.equal(world.requests.length, 2);
  });

  it("tells the other instances about a try without an answer about the calls", async () => {
    const world = createWorld();
    world.storeRow(0);
    world.remaining = null;
    world.isDayUsedUp = true;
    world.nowMs = T0 + PROBE;
    await world.provider().fetchFixtureDetail(1).catch(() => null);
    assert.deepEqual(world.quota.row, { remaining: 0, observedAtMs: world.nowMs });
    startInstance();
    world.nowMs += MINUTE;
    await world.provider().fetchFixtureDetail(1);
    assert.equal(world.requests.length, 1);
  });

  it("is still a normal stop for a scheduled job whose try is refused", async () => {
    const world = createWorld();
    world.storeRow(0);
    world.remaining = null;
    world.isDayUsedUp = true;
    world.nowMs = T0 + PROBE;
    await assert.rejects(world.provider().fetchFixturesByIds([1]), { code: "QUOTA_FLOOR_REACHED" });
    assert.equal(world.requests.length, 1);
  });

  it("leaves orders closed until the try has brought a number", async () => {
    const world = createWorld();
    world.storeRow(0);
    world.nowMs = T0 + PROBE;
    assert.equal(await world.provider().fetchFreshFixtureDetail(1, 20 * SECOND), null);
    assert.deepEqual(world.requests, []);
  });
});

describe("which of two reports is kept", () => {
  const DAY = 24 * 60 * MINUTE;
  const cases: [string, ApiQuotaSnapshot, ApiQuotaSnapshot, boolean][] = (
    [
      ["fewer calls later", [100, 0], [99, SECOND], true],
      ["the same number later", [100, 0], [100, SECOND], true],
      ["more calls a moment later: an answer out of order", [99, 0], [100, SECOND], false],
      ["more calls at the same time", [99, 0], [100, 0], false],
      ["slightly more calls after 5 minutes: the number before was wrong", [400, 0], [900, 5 * MINUTE], true],
      ["slightly more calls just before", [400, 0], [900, 5 * MINUTE - 1], false],
      ["a reset", [0, 0], [7_400, SECOND], true],
      ["the end of a reset", [7_400, MINUTE], [90, SECOND], false],
      ["fewer calls from a clock that is behind", [100, MINUTE], [98, 0], true],
      ["fewer calls from long ago", [800, 5 * MINUTE + 1], [400, 0], false],
      ["more calls from before", [100, MINUTE], [300, 0], false],
      ["a new day", [0, 0], [7, DAY], true],
      ["fewer calls of the day before", [300, 0], [200, -DAY], false],
    ] as const
  ).map(([name, [known, knownAt], [next, nextAt], expected]) => [
    name,
    { remaining: known, observedAtMs: T0 + knownAt },
    { remaining: next, observedAtMs: T0 + nextAt },
    expected,
  ]);

  for (const [name, known, next, expected] of cases) {
    it(`${expected ? "takes" : "ignores"} ${name}, in memory and in storage`, async () => {
      assert.equal(replacesQuota(known, next), expected);

      const repo = new PostgresApiQuotaRepository(new MemoryDrizzleDb([apiProviderQuotas]).asDb());
      await repo.record(known);
      await repo.record(next);
      assert.deepEqual(await repo.read(), expected ? next : known);

      startInstance();
      recordApiFootballRemainingQuota(String(known.remaining), known.observedAtMs);
      recordApiFootballRemainingQuota(String(next.remaining), next.observedAtMs);
      const kept = expected ? next : known;
      assert.equal(getApiFootballRemainingQuota(kept.observedAtMs), kept.remaining);
    });
  }

  it("knows the day before also right at midnight", async () => {
    const midnight = Date.UTC(2026, 11, 27);
    const late = { remaining: 5, observedAtMs: midnight - 1 };
    const early = { remaining: 7, observedAtMs: midnight };
    assert.equal(replacesQuota(late, early), true);
    assert.equal(replacesQuota(early, late), false);
    const repo = new PostgresApiQuotaRepository(new MemoryDrizzleDb([apiProviderQuotas]).asDb());
    for (const snapshot of [late, early, late]) await repo.record(snapshot);
    assert.deepEqual(await repo.read(), early);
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
