import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createStore } from "zustand/vanilla";
import type { LeagueWalletSnapshot } from "../src/lib/leagues.ts";
import { createLeagueValuationService } from "../src/lib/leagues/leagueValuationService.ts";
import { buildHistoricalSnapshotsForView } from "../src/lib/historicalMatchPricing.ts";
import { createMatchMarket } from "../src/lib/matchMarket.ts";
import { toClientMatch } from "../src/lib/matchFacts.ts";
import { MATCH_PRICING_CONFIG } from "../src/lib/matchPricingConfig.ts";
import { toLocalDateStr } from "../src/lib/matchSync.ts";
import { createOrderPriceVerifier } from "../src/lib/orders/orderPriceVerifier.ts";
import { MemoryFixtureCacheRepository } from "../src/lib/repositories/fixtureCacheRepository.ts";
import {
  attachPricingRates,
  MemoryFixturePricingInputsRepository,
} from "../src/lib/repositories/fixturePricingInputsRepository.ts";
import { MemoryPlayerListingRepository } from "../src/lib/repositories/playerListingRepository.ts";
import { createTradeStoreCreator } from "../src/store/slices/composeTradeStore.ts";
import type {
  ApiMatchEvent,
  FixtureRates,
  Match,
  Player,
  PricingClock,
  ScoringEntry,
} from "../src/types/index.ts";
import {
  event,
  FACTS_AT_MS,
  goal,
  liveMatch,
  referenceMatch,
  referenceRates,
} from "./support/matchPricingFixture.ts";

const MINUTE = 60_000;
/** The home number 10 as a player of the built-in catalog. */
const CATALOG_PLAYER: Player = {
  id: "p-ten",
  name: "Home Starter 10",
  englishName: "Home Starter 10",
  nationalTeam: "",
  matchId: "m-demo",
  teamId: "home",
  teamName: "Home FC",
  teamShort: "HOM",
  teamColor: "#111111",
  position: "LW",
  backNumber: 10,
  tier: "B",
  totalShares: 1000,
  marketSupply: 100,
  basePrice: 12_340,
  initialPrice: 12_340,
  currentPrice: 12_340,
  previousPrice: 12_340,
  priceHistory: [{ minute: 0, timeLabel: "0'", price: 12_340, changePercentFromOpen: 0 }],
  lastEvent: { text: "", sentiment: "neutral", minute: 0 },
  stats: { rating: 7, goals: 0, assists: 0, shotsOnTarget: 0, keyPasses: 0 },
};
const PLAYERS = [
  "af-p-1",
  "af-p-2",
  "af-p-7",
  "af-p-9", // scores twice
  "af-p-11", // substituted by 12
  "af-p-12",
  "af-p-13", // stays on the bench
  "af-p-101",
  "af-p-102", // own goal
  "af-p-103", // red card
  "af-p-109",
  CATALOG_PLAYER.id,
];

const GOALS: ScoringEntry[] = [
  goal(20, "af-p-9", { assistId: "af-p-7" }),
  goal(45, "af-p-102", { side: "HOME", isOwnGoal: true, extraMinute: 1 }),
  goal(58, "af-p-109"),
  goal(90, "af-p-9", { extraMinute: 3 }),
];
const EVENTS: ApiMatchEvent[] = [
  event("YELLOW_CARD", "af-p-2", 25),
  event("RED_CARD", "af-p-103", 52),
  event("SUB", "af-p-11", 55, { playerOutId: "af-p-11", playerInId: "af-p-12" }),
];
const CLOCKS: PricingClock[] = [
  { phase: "1H", minute: 0 },
  { phase: "1H", minute: 30 },
  { phase: "1H", minute: 45, stoppageMinute: 2 },
  { phase: "HT", minute: 45 },
  { phase: "2H", minute: 60 },
  { phase: "2H", minute: 90, stoppageMinute: 4 },
  { phase: "FT", minute: 90 },
];

const HALF_ORDER = { PRE: 0, "1H": 1, HT: 2, "2H": 3, FT: 4 };
/** The match at `clock`: what happened until then, as stored on the server. */
function matchAt(clock: PricingClock, overrides: Partial<Match> = {}): Match {
  const hasHappened = ({ minute, extraMinute = 0 }: { minute: number; extraMinute?: number }) => {
    const half = minute > 45 ? 3 : 1;
    const now = HALF_ORDER[clock.phase];
    return half < now || (half === now && minute + extraMinute <= clock.minute + (clock.stoppageMinute ?? 0));
  };
  const goals = GOALS.filter(hasHappened);
  const events = EVENTS.filter(hasHappened);
  const stoppagePlayed = {
    ...(HALF_ORDER[clock.phase] > 1 ? { firstHalf: 3 } : {}),
    ...(clock.phase === "FT" ? { secondHalf: 5 } : {}),
  };
  // Stoppage of the first half and half-time take 18 minutes.
  const elapsed = clock.minute + (clock.stoppageMinute ?? 0) + (HALF_ORDER[clock.phase] > 1 ? 18 : 0);
  const utcDate = new Date(FACTS_AT_MS - elapsed * MINUTE).toISOString();
  const match = liveMatch(clock, { goals, events }, { stoppagePlayed, utcDate, ...overrides });
  delete match.pricingRates;
  return clock.phase === "FT" ? { ...match, status: "FT", rawStatus: "FINISHED" } : match;
}

const rates = (home: number): FixtureRates => ({
  ...referenceRates(),
  version: MATCH_PRICING_CONFIG.version,
  teamGoals: { home, away: 1.1 },
});

async function createServer(match: Match, catalogPlayer = CATALOG_PLAYER) {
  const pricingInputs = new MemoryFixturePricingInputsRepository();
  const store = (home: number) =>
    pricingInputs.insertIfAbsent({
      fixtureId: 1,
      apiLeagueId: 39,
      season: 2026,
      homeMatches: 10,
      awayMatches: 10,
      rates: rates(home),
      computedAtMs: 0,
    });
  await store(1.9);
  const fixtureCache = new MemoryFixtureCacheRepository();
  await fixtureCache.updateFixtureDetail({
    fixtureId: 1,
    update: () => match,
    fetchedAtMs: match.detailFetchedAtMs ?? FACTS_AT_MS,
    ttlMs: null,
  });
  const playerListings = new MemoryPlayerListingRepository();
  const verifier = createOrderPriceVerifier({
    pricingInputs,
    fixtureCache,
    playerListings,
    staticPlayers: [catalogPlayer],
    staticMatches: [],
    resolveKstTodayStr: () => "2026-12-31",
    refreshFixture: async () => match,
  });
  const valuation = createLeagueValuationService({
    fixtureCache,
    playerListings,
    pricingInputs,
    staticPlayers: [catalogPlayer],
    staticMatches: [],
  });
  const holdings: LeagueWalletSnapshot["holdings"] = {};
  for (const playerId of PLAYERS) holdings[playerId] = { playerId, quantity: 1, avgBuyPrice: 1 };
  const wallet: LeagueWalletSnapshot = { walletId: "w", userId: "u", cashBalance: 0, holdings };
  return {
    /** The season statistics of the teams are newer now. */
    recalculateRates: () => store(3.1),
    respond: async (nowMs: number) => {
      const [rated] = await attachPricingRates([match], pricingInputs);
      return toClientMatch(rated, nowMs);
    },
    /** The price an order gets. */
    orderPrice: async (player: Player, nowMs: number) => {
      const request = (currentPrice: number) =>
        verifier.verify({
          playerId: player.id,
          playerName: player.name,
          matchStatus: "LIVE",
          basePrice: player.basePrice ?? 0,
          currentPrice,
          matchContext: { matchId: match.id, status: "LIVE", homeScore: 0, awayScore: 0 },
          nowMs,
        } as Parameters<typeof verifier.verify>[0]);
      const result = await request(player.currentPrice);
      assert.ok(result.ok, `${player.id} ${JSON.stringify(result)}`);
      return result;
    },
    rankingPrices: async (nowMs: number, endsAtMs?: number) =>
      (endsAtMs === undefined
        ? await valuation.valueWalletsLive(nowMs, { wallets: [wallet] })
        : await valuation.valueWalletsAt(endsAtMs, { wallets: [wallet] })
      ).priceByPlayerId,
  };
}

/** A device that receives `response` at `nowMs`. */
function createClient(catalogPlayer = CATALOG_PLAYER) {
  const store = createStore(
    createTradeStoreCreator({
      initialCash: 100_000,
      initialMatches: [],
      initialPlayers: [catalogPlayer],
    })
  );
  return {
    receive: (response: Match, nowMs: number) =>
      store.getState().seedTodayMatches({
        date: toLocalDateStr(new Date(nowMs)),
        source: "API_FOOTBALL",
        matches: [response],
      }),
    tick: () => store.getState().tickMarket(),
    players: () => store.getState().players,
    player: (id: string) => {
      const found = store.getState().players.find((player) => player.id === id);
      assert.ok(found, id);
      return found;
    },
  };
}

const describeClock = ({ phase, minute, stoppageMinute }: PricingClock) =>
  `${phase} ${minute}${stoppageMinute ? `+${stoppageMinute}` : ""}`;

describe("one price for a real match", () => {
  for (const clock of CLOCKS) {
    it(`at ${describeClock(clock)}`, async (t) => {
      const nowMs = FACTS_AT_MS + 15_000;
      t.mock.timers.enable({ apis: ["Date"], now: nowMs });
      const match = matchAt(clock);
      const server = await createServer(match);
      const client = createClient();
      client.receive(await server.respond(nowMs), nowMs);
      const ranking = await server.rankingPrices(nowMs);

      const check = async (label: string) => {
        const response = await server.respond(nowMs);
        const past = buildHistoricalSnapshotsForView({
          match: response,
          viewPlayers: PLAYERS.map(client.player),
          storePlayers: [],
          activeTodayMatches: [],
        });
        for (const id of PLAYERS) {
          const shown = client.player(id);
          assert.equal(ranking.get(id)?.price, shown.currentPrice, `${label}: ranking of ${id}`);
          if (clock.phase === "FT") {
            assert.equal(past.get(id)?.currentPrice, shown.currentPrice, `${label}: past ${id}`);
            assert.equal(shown.closePrice, shown.currentPrice);
          } else {
            const order = await server.orderPrice(shown, nowMs);
            assert.equal(order.currentPrice, shown.currentPrice, `${label}: order for ${id}`);
            assert.equal(order.basePrice, shown.basePrice);
            assert.equal(order.isPriceFinal, shown.isPriceFinal);
          }
        }
      };
      await check("first");
      await server.recalculateRates();
      client.receive(await server.respond(nowMs), nowMs);
      await check("after newer season statistics");

      const prices = PLAYERS.map((id) => client.player(id).currentPrice / client.player(id).openPrice!);
      if (clock.minute > 0) assert.ok(new Set(prices).size > 4, "players must differ in price");
    });
  }

  it("with settled events ahead of the provider's clock", async (t) => {
    const nowMs = FACTS_AT_MS + 15_000;
    t.mock.timers.enable({ apis: ["Date"], now: nowMs });
    for (const [clock, minute, extraMinute] of [
      [{ phase: "2H", minute: 90 }, 90, 3],
      [{ phase: "1H", minute: 45, stoppageMinute: 2 }, 45, 3],
      [{ phase: "1H", minute: 0 }, 1, undefined],
    ] as [PricingClock, number, number | undefined][]) {
      const utcDate = new Date(FACTS_AT_MS - (minute + 20) * MINUTE).toISOString();
      const pricesOf = async (facts: Parameters<typeof liveMatch>[1]) => {
        const server = await createServer(liveMatch(clock, facts, { utcDate, pricingRates: undefined }));
        const client = createClient();
        client.receive(await server.respond(nowMs), nowMs);
        const ranking = await server.rankingPrices(nowMs);
        const prices = new Map<string, { change: number; isFinal?: boolean }>();
        for (const id of PLAYERS) {
          const shown = client.player(id);
          const order = await server.orderPrice(shown, nowMs);
          const label = `${describeClock(clock)} ${id}`;
          assert.equal(order.currentPrice, shown.currentPrice, `${label}: order`);
          assert.equal(order.isPriceFinal, shown.isPriceFinal, `${label}: final`);
          assert.equal(ranking.get(id)?.price, shown.currentPrice, `${label}: ranking`);
          const change = order.currentPrice / order.basePrice;
          prices.set(id, { change, isFinal: order.isPriceFinal });
        }
        return prices;
      };
      const before = await pricesOf({});
      const after = await pricesOf({
        goals: [goal(minute, "af-p-9", { extraMinute })],
        events: [event("RED_CARD", "af-p-103", minute, { extraMinute })],
      });
      const changeOf = (id: string) => (after.get(id)?.change ?? 0) - (before.get(id)?.change ?? 0);
      assert.ok(Math.abs(changeOf("af-p-9") - 0.08) < 0.003, `goal ${changeOf("af-p-9")}`);
      // The defender also concedes that goal, with its clean sheet.
      assert.ok(changeOf("af-p-103") < -0.165, `red card ${changeOf("af-p-103")}`);
      assert.equal(after.get("af-p-103")?.isFinal, true);
    }
  });

  it("of two namesakes whose lineups carry no ids", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: FACTS_AT_MS });
    const match = matchAt({ phase: "2H", minute: 60 });
    const withKim = (team: Match["homeTeam"]) => ({
      ...team,
      lineup: team.lineup?.map((entry, index) =>
        index === 7 ? { name: "Kim", position: entry.position, grid: entry.grid } : entry
      ),
    });
    const server = await createServer({
      ...match,
      homeTeam: withKim(match.homeTeam),
      awayTeam: withKim(match.awayTeam),
    });
    const client = createClient();
    client.receive(await server.respond(FACTS_AT_MS), FACTS_AT_MS);
    const kims = client.players().filter(({ name }) => name === "Kim");
    assert.deepEqual(kims.map(({ teamName }) => teamName).sort(), ["Away FC", "Home FC"]);
    assert.notEqual(kims[0].currentPrice, kims[1].currentPrice);
    for (const kim of kims) {
      const order = await server.orderPrice(kim, FACTS_AT_MS);
      assert.equal(order.currentPrice, kim.currentPrice, kim.teamName);
    }
  });

  it("of a built-in player who plays against the club of the catalog", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: FACTS_AT_MS });
    const away = { teamId: "away", teamName: "Away FC", teamShort: "AWY" };
    const transferred = { ...CATALOG_PLAYER, ...away };
    const renamed = (match: Match, side: "homeTeam" | "awayTeam", index: number): Match => ({
      ...match,
      [side]: {
        ...match[side],
        lineup: match[side].lineup?.map((entry, at) =>
          at === index ? { ...entry, name: CATALOG_PLAYER.name } : entry
        ),
      },
    });
    const withoutIds = (match: Match): Match => ({
      ...match,
      homeTeam: { ...match.homeTeam, lineup: match.homeTeam.lineup?.map((entry) => ({ ...entry, id: undefined })) },
    });
    const match = matchAt({ phase: "2H", minute: 60 });
    const left = matchAt({ phase: "2H", minute: 60 });
    left.pricingFacts?.events.push(
      event("SUB", "af-p-10", 50, { playerOutId: "af-p-10", playerInId: "af-p-14" })
    );
    const cases: [label: string, match: Match, player: Player, entryId: string][] = [
      ["home lineup", match, transferred, "af-p-10"],
      ["home lineup without ids", withoutIds(match), transferred, ""],
      ["substituted", left, transferred, "af-p-10"],
      ["namesake in their own away club", renamed(match, "awayTeam", 8), transferred, "af-p-109"],
      ["namesake in the other club", renamed(match, "awayTeam", 8), CATALOG_PLAYER, "af-p-10"],
    ];
    for (const [label, current, player, entryId] of cases) {
      const server = await createServer(current, player);
      const client = createClient(player);
      client.receive(await server.respond(FACTS_AT_MS), FACTS_AT_MS);
      const shown = client.player(player.id);
      const order = await server.orderPrice(shown, FACTS_AT_MS);
      const ranking = await server.rankingPrices(FACTS_AT_MS);
      assert.notEqual(shown.currentPrice, player.basePrice, label);
      assert.equal(order.currentPrice, shown.currentPrice, `${label}: order`);
      assert.equal(order.isPriceFinal, shown.isPriceFinal, `${label}: final`);
      assert.equal(order.isPriceFinal, label === "substituted", label);
      assert.equal(ranking.get(player.id)?.price, shown.currentPrice, `${label}: ranking`);
      if (entryId) {
        const [rated] = await Promise.all([server.respond(FACTS_AT_MS)]);
        const market = createMatchMarket(rated, { nowMs: FACTS_AT_MS });
        const quote = market?.quote({ id: entryId, name: "", position: "CM" }, player.basePrice ?? 0);
        assert.equal(shown.currentPrice, quote?.currentPrice, `${label}: ${entryId}`);
      }
    }
  });

  it("between two responses", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: FACTS_AT_MS });
    const server = await createServer(matchAt({ phase: "2H", minute: 60 }));
    const client = createClient();
    client.receive(await server.respond(FACTS_AT_MS), FACTS_AT_MS);
    const before = PLAYERS.map((id) => client.player(id).currentPrice);
    for (const elapsed of [1, 7, 25]) {
      const nowMs = FACTS_AT_MS + elapsed * MINUTE;
      t.mock.timers.setTime(nowMs);
      client.tick();
      const ranking = await server.rankingPrices(nowMs);
      for (const id of PLAYERS) {
        assert.equal(ranking.get(id)?.price, client.player(id).currentPrice, `${elapsed} ${id}`);
      }
    }
    assert.notDeepEqual(PLAYERS.map((id) => client.player(id).currentPrice), before);
  });

  it("in a ranking at the end of a league during the match", async () => {
    const kickoffMs = FACTS_AT_MS - 64 * MINUTE;
    const clock: PricingClock = { phase: "1H", minute: 30 };
    const utcDate = new Date(kickoffMs).toISOString();
    const finished = await createServer(matchAt({ phase: "FT", minute: 90 }, { utcDate }));
    const running = await createServer(matchAt(clock, { utcDate }));
    const later = await finished.rankingPrices(FACTS_AT_MS, kickoffMs + 30 * MINUTE);
    const then = await running.rankingPrices(FACTS_AT_MS);
    for (const id of PLAYERS) assert.equal(later.get(id)?.price, then.get(id)?.price, id);
  });

  it("before kickoff: the base price", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: FACTS_AT_MS });
    const client = createClient();
    const utcDate = new Date(FACTS_AT_MS + 60 * MINUTE).toISOString();
    const upcoming = referenceMatch({ status: "UPCOMING", rawStatus: "TIMED", minute: undefined, utcDate });
    const server = await createServer(upcoming);
    client.receive(await server.respond(FACTS_AT_MS), FACTS_AT_MS);
    const ranking = await server.rankingPrices(FACTS_AT_MS);
    for (const id of PLAYERS) {
      const { currentPrice, basePrice } = client.player(id);
      assert.equal(currentPrice, basePrice);
      assert.equal(ranking.get(id)?.price, currentPrice);
    }
  });
});
