import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LeagueWalletSnapshot } from "../src/lib/leagues.ts";
import {
  createLeagueValuationService,
  estimatePricingClockAt,
  LeagueValuationPendingError,
} from "../src/lib/leagues/leagueValuationService.ts";
import { INITIAL_MATCHES, INITIAL_PLAYERS } from "../src/data/dummyData.ts";
import { MATCH_PRICING_CONFIG } from "../src/lib/matchPricingConfig.ts";
import { createMatchPricer } from "../src/lib/matchPricing.ts";
import { MemoryFixtureCacheRepository } from "../src/lib/repositories/fixtureCacheRepository.ts";
import {
  MemoryFixturePricingInputsRepository,
  type FixturePricingInputsRepository,
} from "../src/lib/repositories/fixturePricingInputsRepository.ts";
import {
  MemoryPlayerListingRepository,
  PostgresPlayerListingRepository,
} from "../src/lib/repositories/playerListingRepository.ts";
import type { PitchTradeDb } from "../src/db/index.ts";
import type { FixtureRates, Match, PricingClock } from "../src/types/index.ts";
import {
  event,
  FACTS_AT_MS,
  goal,
  liveMatch,
  referenceMatch,
  referenceRates,
} from "./support/matchPricingFixture.ts";

const MINUTE = 60_000;
const STRIKER = "af-p-9";
const RATES: FixtureRates = { ...referenceRates(), version: MATCH_PRICING_CONFIG.version };

const wallet: LeagueWalletSnapshot = {
  walletId: "w",
  userId: "u",
  cashBalance: 0,
  holdings: { [STRIKER]: { playerId: STRIKER, quantity: 1, avgBuyPrice: 1 } },
};

async function storedRates(): Promise<MemoryFixturePricingInputsRepository> {
  const repo = new MemoryFixturePricingInputsRepository();
  await repo.insertIfAbsent({
    fixtureId: 1,
    apiLeagueId: 39,
    season: 2026,
    homeMatches: 10,
    awayMatches: 10,
    rates: RATES,
    computedAtMs: 0,
  });
  return repo;
}

/** A database whose queries all fail. */
function createBrokenDb(): PitchTradeDb {
  const where = () => Promise.reject(new Error("no database"));
  return { select: () => ({ from: () => ({ where }) }) } as unknown as PitchTradeDb;
}

/** The striker's ranking price. */
async function rank(
  match: Match,
  at: { nowMs: number; endsAtMs?: number },
  pricingInputs?: FixturePricingInputsRepository
) {
  const fixtureCache = new MemoryFixtureCacheRepository();
  const stored = { ...match };
  delete stored.pricingRates;
  await fixtureCache.updateFixtureDetail({
    fixtureId: 1,
    update: () => stored,
    fetchedAtMs: match.detailFetchedAtMs ?? at.nowMs,
    ttlMs: null,
  });
  const service = createLeagueValuationService({
    fixtureCache,
    playerListings: new MemoryPlayerListingRepository(),
    pricingInputs: pricingInputs ?? (await storedRates()),
    staticPlayers: [],
    staticMatches: [],
  });
  const { priceByPlayerId } =
    at.endsAtMs === undefined
      ? await service.valueWalletsLive(at.nowMs, { wallets: [wallet] })
      : await service.valueWalletsAt(at.endsAtMs, { wallets: [wallet] });
  return priceByPlayerId.get(STRIKER)!;
}

/** Return that the pricing rules give for the same input. */
function expected(match: Match, clock: PricingClock): number {
  const facts = match.pricingFacts;
  const pricer = createMatchPricer(
    {
      ...match,
      pricingRates: RATES,
      ...(facts ? { scoringTimeline: facts.scoringTimeline, events: facts.events } : {}),
    },
    { clock }
  );
  return pricer.price({ id: STRIKER, name: STRIKER, position: "ST" }, 100_000).currentPrice / 100_000;
}

/** Return of the ranking price on the base price of the player. */
async function returnOf(match: Match, at: { nowMs: number; endsAtMs?: number }) {
  // The base price is the same at any time; only a final ranking waits for a match to start.
  const upcoming = await rank(
    { ...match, status: "UPCOMING", pricingFacts: undefined },
    { nowMs: at.nowMs }
  );
  const priced = await rank(match, at);
  return { value: priced.price / upcoming.price, base: upcoming.price, priced };
}

const kickoffBefore = (minutes: number) => new Date(FACTS_AT_MS - minutes * MINUTE).toISOString();
const close = (actual: number, wanted: number, base: number, label?: string) =>
  assert.ok(Math.abs(actual - wanted) <= 10 / base, `${label ?? ""} ${actual} is not ${wanted}`);

describe("clock of a match at the end of a league", () => {
  const at = (elapsed: number, stoppagePlayed?: Match["stoppagePlayed"]) =>
    estimatePricingClockAt(0, elapsed * MINUTE, stoppagePlayed);

  it("counts first-half stoppage, half-time, and second-half stoppage", () => {
    const played = { firstHalf: 2, secondHalf: 5 };
    assert.deepEqual(at(0, played), { phase: "1H", minute: 1 });
    assert.deepEqual(at(30, played), { phase: "1H", minute: 30 });
    assert.deepEqual(at(45, played), { phase: "1H", minute: 45 });
    assert.deepEqual(at(47, played), { phase: "1H", minute: 45, stoppageMinute: 2 });
    assert.deepEqual(at(48, played), { phase: "HT", minute: 45 });
    assert.deepEqual(at(62, played), { phase: "HT", minute: 45 });
    assert.deepEqual(at(63, played), { phase: "2H", minute: 46 });
    assert.deepEqual(at(107, played), { phase: "2H", minute: 90 });
    assert.deepEqual(at(112, played), { phase: "2H", minute: 90, stoppageMinute: 5 });
    assert.deepEqual(at(113, played), { phase: "FT", minute: 90 });
  });

  it("takes average stoppage time where none is stored", () => {
    const { firstHalf, secondHalf } = MATCH_PRICING_CONFIG.averageStoppageMinutes;
    assert.equal(at(45 + firstHalf).phase, "1H");
    assert.equal(at(46 + firstHalf).phase, "HT");
    assert.equal(at(105 + firstHalf + secondHalf).phase, "2H");
    assert.equal(at(106 + firstHalf + secondHalf).phase, "FT");
  });
});

describe("ranking prices of a real match", () => {
  const goals = [goal(20, STRIKER)];

  it("follow the settled facts and the stored rates while it runs", async () => {
    const clock: PricingClock = { phase: "2H", minute: 60 };
    const match = liveMatch(clock, { goals }, { utcDate: kickoffBefore(78) });
    const now = await returnOf(match, { nowMs: FACTS_AT_MS });
    close(now.value, expected(match, clock), now.base);
    assert.equal(now.priced.source, "LIVE_QUOTE");
    assert.equal(now.priced.minute, 60);
    const later = await returnOf(match, { nowMs: FACTS_AT_MS + 3 * MINUTE });
    assert.equal(later.priced.minute, 63);
    close(later.value, expected(match, { phase: "2H", minute: 63 }), later.base);
  });

  it("read the clock at the end of the league, not that of the cached match", async () => {
    const finished = (minutesBefore: number) =>
      referenceMatch({
        utcDate: kickoffBefore(minutesBefore),
        scoringTimeline: goals,
        stoppagePlayed: { firstHalf: 4, secondHalf: 8 },
      });
    for (const [elapsed, clock] of [
      [30, { phase: "1H", minute: 30 }],
      [47, { phase: "1H", minute: 45, stoppageMinute: 2 }],
      [55, { phase: "HT", minute: 45 }],
      [84, { phase: "2H", minute: 65 }],
      [116, { phase: "2H", minute: 90, stoppageMinute: 7 }],
      [130, { phase: "FT", minute: 90 }],
    ] as [number, PricingClock][]) {
      const match = finished(elapsed);
      const at = { endsAtMs: FACTS_AT_MS, nowMs: FACTS_AT_MS + 180 * MINUTE };
      const { value, base, priced } = await returnOf(match, at);
      close(value, expected(match, clock), base, `${elapsed} minutes after kickoff`);
      assert.equal(priced.source, clock.phase === "FT" ? "FT_CLOSE" : "MATCH_AT_ENDS_AT");
    }
  });

  it("move a running clock back to the end of the league", async () => {
    const atEnd = async (clock: PricingClock, lag: number) => {
      const match = liveMatch(clock, { goals }, { utcDate: kickoffBefore(60) });
      const nowMs = FACTS_AT_MS;
      return (await rank(match, { endsAtMs: nowMs - lag * MINUTE, nowMs })).minute;
    };
    assert.equal(await atEnd({ phase: "2H", minute: 60 }, 3), 57);
    assert.equal(await atEnd({ phase: "2H", minute: 47 }, 4), 45);
    assert.equal(await atEnd({ phase: "HT", minute: 45 }, 4), 45);
    assert.equal(await atEnd({ phase: "2H", minute: 90, stoppageMinute: 2 }, 4), 88);
    assert.equal(await atEnd({ phase: "1H", minute: 2 }, 4), 1);
  });

  it("count a goal only when it was known at the end of the league", async () => {
    const at = { endsAtMs: FACTS_AT_MS, nowMs: FACTS_AT_MS + 180 * MINUTE };
    const with25 = (detectedAt?: number) =>
      rank(
        referenceMatch({
          utcDate: kickoffBefore(30),
          scoringTimeline: [...goals, goal(25, STRIKER, detectedAt ? { detectedAt } : {})],
        }),
        at
      );
    const without = await rank(
      referenceMatch({ utcDate: kickoffBefore(30), scoringTimeline: goals }),
      at
    );
    assert.equal((await with25(FACTS_AT_MS + MINUTE)).price, without.price);
    assert.ok((await with25(FACTS_AT_MS - MINUTE)).price > without.price);
    assert.ok((await with25()).price > without.price);
  });

  it("close a finished match without what was detected after the end of the league", async () => {
    const at = { endsAtMs: FACTS_AT_MS, nowMs: FACTS_AT_MS + 180 * MINUTE };
    const priceWith = async (late?: number) => {
      const extra = late === undefined ? [] : [goal(90, STRIKER, { extraMinute: 4, detectedAt: late })];
      const scoringTimeline = [...goals, ...extra];
      const match = referenceMatch({
        utcDate: kickoffBefore(130),
        scoringTimeline,
        pricingFacts: {
          scoringTimeline,
          events: [],
          score: { home: scoringTimeline.length, away: 0 },
          clock: { phase: "FT", minute: 90 },
        },
      });
      const { price, source } = await rank(match, at);
      assert.equal(source, "FT_CLOSE");
      return price;
    };
    assert.equal(await priceWith(FACTS_AT_MS + 5 * MINUTE), await priceWith());
    assert.ok((await priceWith(FACTS_AT_MS - 5 * MINUTE)) > (await priceWith()));
  });

  it("keep a substituted player's price until the end", async () => {
    const events = [event("SUB_OUT", STRIKER, 60), event("SUB_IN", "af-p-12", 60)];
    const match = (minute: number) =>
      liveMatch({ phase: "2H", minute }, { goals, events }, { utcDate: kickoffBefore(80) });
    const at = { nowMs: FACTS_AT_MS };
    assert.equal((await rank(match(61), at)).price, (await rank(match(85), at)).price);
  });

  it("keep the goals of a match stored before settled facts, whenever they were stored", async () => {
    const at = { endsAtMs: FACTS_AT_MS, nowMs: FACTS_AT_MS + 180 * MINUTE };
    const storedAt = (detectedAt?: number) =>
      rank(
        referenceMatch({
          utcDate: kickoffBefore(130),
          scoringTimeline: [goal(20, STRIKER, detectedAt ? { detectedAt } : {})],
          events: [event("YELLOW_CARD", STRIKER, 30, detectedAt ? { detectedAt } : {})],
        }),
        at
      );
    const late = await storedAt(FACTS_AT_MS + 60 * MINUTE);
    assert.equal(late.source, "FT_CLOSE");
    assert.equal(late.price, (await storedAt()).price);
    const goalless = await rank(referenceMatch({ utcDate: kickoffBefore(130) }), at);
    assert.ok(late.price > goalless.price);
  });

  describe("after an interrupted match", () => {
    const clock: PricingClock = { phase: "1H", minute: 35 };
    const stopped = (minutesAgo: number, overrides: Partial<Match> = {}) =>
      liveMatch(clock, { goals }, {
        utcDate: kickoffBefore(minutesAgo),
        rawStatus: "SUSPENDED",
        providerStatus: "ABD",
        ...overrides,
      });

    for (const minutesAgo of [70, 100, 5 * 60]) {
      it(`stay at its last minute ${minutesAgo} minutes after the kickoff`, async () => {
        for (const { readAfter, ...at } of [
          { nowMs: FACTS_AT_MS, readAfter: -30 },
          // Read long after the end of the league, so its clock is not corrected either.
          { nowMs: FACTS_AT_MS + 60 * MINUTE, endsAtMs: FACTS_AT_MS, readAfter: 30 },
        ]) {
          const match = stopped(minutesAgo, {
            detailFetchedAtMs: FACTS_AT_MS + readAfter * MINUTE,
          });
          const { value, base } = await returnOf(match, at);
          close(value, expected(match, clock), base, JSON.stringify(at));
        }
      });
    }

    it("take the minute at the end of the league when that came first", async () => {
      const match = stopped(20, { detailFetchedAtMs: FACTS_AT_MS + 60 * MINUTE });
      const at = { nowMs: FACTS_AT_MS + 90 * MINUTE, endsAtMs: FACTS_AT_MS };
      const { value, base, priced } = await returnOf(match, at);
      assert.equal(priced.minute, 20);
      close(value, expected(match, { phase: "1H", minute: 20 }), base);
    });

    it("come from a later match once one has ended", async () => {
      const fixtureCache = new MemoryFixtureCacheRepository();
      const later = referenceMatch({ id: "af-2", utcDate: kickoffBefore(130) });
      for (const [fixtureId, match] of [[1, stopped(26 * 60)], [2, later]] as const) {
        await fixtureCache.updateFixtureDetail({
          fixtureId,
          update: () => match,
          fetchedAtMs: FACTS_AT_MS,
          ttlMs: null,
        });
      }
      const service = createLeagueValuationService({
        fixtureCache,
        playerListings: new MemoryPlayerListingRepository(),
        pricingInputs: await storedRates(),
        staticPlayers: [],
        staticMatches: [],
      });
      const request = { wallets: [wallet] };
      const live = await service.valueWalletsLive(FACTS_AT_MS, request);
      assert.equal(live.hasLiveMatch, false, "nobody waits for a match abandoned yesterday");
      for (const { priceByPlayerId } of [live, await service.valueWalletsAt(FACTS_AT_MS, request)]) {
        assert.equal(priceByPlayerId.get(STRIKER)?.matchId, "af-2");
      }
    });
  });

  it("wait at the end of a league for a score that is not settled", async () => {
    const waiting = { sinceMs: FACTS_AT_MS, difference: { home: 1, away: 0 }, seen: [] };
    const match = liveMatch({ phase: "2H", minute: 60 }, { goals }, { utcDate: kickoffBefore(78) });
    const at = { nowMs: FACTS_AT_MS + MINUTE, endsAtMs: FACTS_AT_MS };
    const isPending = (err: unknown) =>
      err instanceof LeagueValuationPendingError && err.matchId === "af-1";
    await assert.rejects(rank({ ...match, unsettled: waiting }, at), isPending);
    await assert.rejects(rank({ ...match, pricingFacts: undefined }, at), isPending);
    await assert.rejects(
      rank({ ...match, pricingFacts: undefined, utcDate: kickoffBefore(300) }, at),
      isPending,
      "a match left running in storage is no final result"
    );
    assert.ok((await rank(match, at)).price > 0);
    assert.equal(
      (await rank({ ...match, unsettled: waiting }, { nowMs: FACTS_AT_MS })).source,
      "LIVE_QUOTE",
      "the running ranking shows the settled price meanwhile"
    );
  });

  describe("at the end of a league, with a later match of the team", () => {
    const earlier = referenceMatch({
      utcDate: kickoffBefore(3 * 24 * 60),
      scoringTimeline: goals,
      detailFetched: true,
      detailFetchedAtMs: FACTS_AT_MS - 2 * 24 * 60 * MINUTE,
    });
    const withoutLineups = (match: Match): Match => ({
      ...match,
      homeTeam: { ...match.homeTeam, lineup: undefined, bench: undefined },
      awayTeam: { ...match.awayTeam, lineup: undefined, bench: undefined },
    });
    const later = (overrides: Partial<Match> = {}): Match =>
      referenceMatch({ id: "af-2", utcDate: kickoffBefore(150), detailFetched: true, ...overrides });
    const scheduled = later({ status: "UPCOMING", rawStatus: "SCHEDULED", providerStatus: "NS" });
    const readAt = (match: Match, minutes: number): Match => ({
      ...match,
      detailFetchedAtMs: FACTS_AT_MS + minutes * MINUTE,
    });

    /** Price source of the striker with `listed` in a date list and `details` stored by id. */
    async function rankWith(listed: readonly Match[] = [], details: readonly Match[] = []) {
      const fixtureCache = new MemoryFixtureCacheRepository();
      for (const match of [earlier, ...details]) {
        await fixtureCache.updateFixtureDetail({
          fixtureId: Number(match.id.slice(3)),
          update: () => match,
          fetchedAtMs: match.detailFetchedAtMs ?? FACTS_AT_MS,
          ttlMs: null,
        });
      }
      await fixtureCache.setMatchesByDate({
        date: "2026-12-31",
        matches: [...listed],
        status: "PRE",
        fetchedAtMs: FACTS_AT_MS - 600 * MINUTE,
        ttlMs: MINUTE,
      });
      const pricingInputs = await storedRates();
      await pricingInputs.insertIfAbsent({
        fixtureId: 2,
        apiLeagueId: 39,
        season: 2026,
        homeMatches: 10,
        awayMatches: 10,
        rates: RATES,
        computedAtMs: 0,
      });
      const service = createLeagueValuationService({
        fixtureCache,
        playerListings: new MemoryPlayerListingRepository(),
        pricingInputs,
        staticPlayers: [],
        staticMatches: [],
      });
      const { priceByPlayerId } = await service.valueWalletsAt(FACTS_AT_MS, { wallets: [wallet] });
      return priceByPlayerId.get(STRIKER)?.matchId;
    }
    const isPending = (err: unknown) =>
      err instanceof LeagueValuationPendingError && err.matchId === "af-2";

    it("wait for a match whose last reading is older than that end", async () => {
      const running = liveMatch({ phase: "1H", minute: 10 }, {}, {
        id: "af-2",
        utcDate: kickoffBefore(150),
      });
      const cases: [string, (readonly Match[])?, (readonly Match[])?][] = [
        ["listed before the kickoff", [withoutLineups(scheduled)]],
        ["read before the kickoff", [], [readAt(scheduled, -160)]],
        ["read before the lineups", [], [readAt(withoutLineups(scheduled), -300)]],
        ["read while it ran", [], [readAt(running, -140)]],
        ["read a minute before that end", [], [readAt(running, -1)]],
        [
          "read a minute before that end, with a kickoff in between",
          [],
          [readAt({ ...scheduled, utcDate: kickoffBefore(0.5) }, -1)],
        ],
        ["finished without its detail", [withoutLineups({ ...later(), detailFetched: undefined })]],
        ["finished with an incomplete detail", [], [readAt({ ...later(), detailFetched: false }, 5)]],
      ];
      for (const [name, listed, details] of cases) {
        await assert.rejects(rankWith(listed, details), isPending, name);
      }
    });

    it("do not wait for a match that says nothing about the player", async () => {
      const others = later({ status: "FT" });
      const cases: [string, (readonly Match[])?, (readonly Match[])?][] = [
        ["called off", [withoutLineups({ ...scheduled, providerStatus: "PST" })]],
        ["still not started after the end", [], [readAt(scheduled, 5)]],
        ["kicks off after the end", [{ ...scheduled, utcDate: kickoffBefore(-10) }]],
        [
          "moved to a later date, still listed on the old one",
          [withoutLineups(scheduled)],
          [readAt({ ...scheduled, utcDate: kickoffBefore(-5 * 24 * 60) }, -120)],
        ],
        ["finished without lineups in the feed", [], [readAt(withoutLineups(later()), 5)]],
        [
          "other teams",
          [
            withoutLineups({
              ...scheduled,
              homeTeam: { ...others.homeTeam, id: "x", name: "X FC", shortName: "XXX" },
              awayTeam: { ...others.awayTeam, id: "y", name: "Y FC", shortName: "YYY" },
            }),
          ],
        ],
        [
          "a lineup without the player",
          [],
          [
            readAt(
              {
                ...scheduled,
                homeTeam: {
                  ...scheduled.homeTeam,
                  lineup: scheduled.homeTeam.lineup?.map((entry) =>
                    entry.id === STRIKER ? { ...entry, id: "af-p-77", name: "Somebody Else" } : entry
                  ),
                },
              },
              -60
            ),
          ],
        ],
      ];
      for (const [name, listed, details] of cases) {
        assert.equal(await rankWith(listed, details), "af-1", name);
      }
    });

    it("price the later match once it was read after that end", async () => {
      assert.equal(await rankWith([withoutLineups(scheduled)], [readAt(later(), 5)]), "af-2");
      const running = liveMatch({ phase: "1H", minute: 30 }, {}, {
        id: "af-2",
        utcDate: kickoffBefore(30),
      });
      for (const minutes of [0, 5]) {
        assert.equal(await rankWith([], [readAt(running, minutes)]), "af-2", String(minutes));
      }
    });
  });

  it("fail at the end of a league while the listed prices cannot be read", async (t) => {
    t.mock.method(console, "error", () => {});
    const fixtureCache = new MemoryFixtureCacheRepository();
    const playerListings = new PostgresPlayerListingRepository(createBrokenDb());
    const service = createLeagueValuationService({
      fixtureCache,
      playerListings,
      pricingInputs: await storedRates(),
      staticPlayers: [],
      staticMatches: [],
    });
    const request = { wallets: [wallet] };
    await assert.rejects(service.valueWalletsAt(FACTS_AT_MS, request), /no database/);
    const live = await service.valueWalletsLive(FACTS_AT_MS, request);
    assert.deepEqual(live.unpricedPlayerIds, [STRIKER], "a running ranking still opens");
  });

  it("use the base price only in a running league when the match cannot be priced", async () => {
    const clock: PricingClock = { phase: "2H", minute: 60 };
    const match = liveMatch(clock, { goals }, { utcDate: kickoffBefore(78) });
    const finished = referenceMatch({ utcDate: kickoffBefore(300), scoringTimeline: goals });
    const broken: FixturePricingInputsRepository = {
      kind: "memory",
      insertIfAbsent: async () => false,
      listByFixtureIds: async () => {
        throw new Error("no database");
      },
    };
    const originalError = console.error;
    console.error = () => {};
    try {
      const upcoming = { ...match, status: "UPCOMING", pricingFacts: undefined } as const;
      const { price: basePrice } = await rank(upcoming, { nowMs: FACTS_AT_MS });
      for (const priced of [
        await rank(match, { nowMs: FACTS_AT_MS }, broken),
        await rank(finished, { nowMs: FACTS_AT_MS }, broken),
        await rank({ ...match, pricingFacts: undefined }, { nowMs: FACTS_AT_MS }),
        // Left running or interrupted in storage, which is not finished either.
        ...(await Promise.all(
          ["2H", "SUSPENDED"].map((rawStatus) =>
            rank(
              { ...match, rawStatus, pricingFacts: undefined, utcDate: kickoffBefore(300) },
              { nowMs: FACTS_AT_MS }
            )
          )
        )),
      ]) {
        assert.equal(priced.price, basePrice);
        assert.equal(priced.source, "STATIC_BASE");
      }
      const atEnd = { nowMs: FACTS_AT_MS + MINUTE, endsAtMs: FACTS_AT_MS };
      await assert.rejects(rank(match, atEnd, broken), LeagueValuationPendingError);
      await assert.rejects(rank(finished, atEnd, broken), LeagueValuationPendingError);
    } finally {
      console.error = originalError;
    }
  });

  it("close a match that stayed live in the cache long after its end", async () => {
    // Nothing is known of the rest of the match, so its last settled price is the close.
    for (const clock of [{ phase: "2H", minute: 65 }, { phase: "HT", minute: 45 }] as const) {
      const match = liveMatch(clock, { goals }, {
        utcDate: kickoffBefore(360),
        detailFetchedAtMs: FACTS_AT_MS - 280 * MINUTE,
      });
      const { value, base, priced } = await returnOf(match, { nowMs: FACTS_AT_MS });
      assert.equal(priced.source, "FT_CLOSE");
      close(value, expected(match, clock), base, clock.phase);
    }
  });
});

describe("demo players in a ranking", () => {
  const DEMO_ID = "pitch-m-tot-ars-tot-start-0";
  const holder: LeagueWalletSnapshot = {
    ...wallet,
    holdings: { [DEMO_ID]: { playerId: DEMO_ID, quantity: 1, avgBuyPrice: 1 } },
  };
  const valueWith = async (match: Match | null) => {
    const fixtureCache = new MemoryFixtureCacheRepository();
    if (match) {
      await fixtureCache.updateFixtureDetail({
        fixtureId: 1,
        update: () => match,
        fetchedAtMs: FACTS_AT_MS,
        ttlMs: null,
      });
    }
    const service = createLeagueValuationService({
      fixtureCache,
      playerListings: new MemoryPlayerListingRepository(),
      pricingInputs: await storedRates(),
      staticPlayers: INITIAL_PLAYERS,
      staticMatches: INITIAL_MATCHES,
    });
    return Promise.all([
      service.valueWalletsLive(FACTS_AT_MS, { wallets: [holder] }),
      service.valueWalletsAt(FACTS_AT_MS, { wallets: [holder] }),
    ]);
  };

  it("have a price only while no real match is stored", async () => {
    for (const { priceByPlayerId, unpricedPlayerIds } of await valueWith(null)) {
      assert.ok((priceByPlayerId.get(DEMO_ID)?.price ?? 0) > 0);
      assert.deepEqual(unpricedPlayerIds, []);
    }
    const real = liveMatch({ phase: "1H", minute: 30 }, {}, { utcDate: kickoffBefore(30) });
    for (const { priceByPlayerId, unpricedPlayerIds, hasLiveMatch } of await valueWith(real)) {
      assert.equal(priceByPlayerId.get(DEMO_ID)?.source, "UNPRICED");
      assert.deepEqual(unpricedPlayerIds, [DEMO_ID]);
      assert.equal(typeof hasLiveMatch, "boolean");
    }
  });
});
