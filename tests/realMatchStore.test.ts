import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createStore } from "zustand/vanilla";
import { toClientMatch } from "../src/lib/matchFacts.ts";
import { createMatchMarket } from "../src/lib/matchMarket.ts";
import { toKstDateStr } from "../src/lib/matchSync.ts";
import {
  createTradeStoreCreator,
  mergePersistedTradeStoreState,
} from "../src/store/slices/composeTradeStore.ts";
import { createRealMatchPricing } from "../src/store/slices/realMatchPlayers.ts";
import {
  computeMatchPlayerSync,
  type MatchPlayerSyncInput,
} from "../src/store/slices/syncMatchPlayers.ts";
import type {
  ApiLineupPlayer,
  FixtureRates,
  Match,
  MatchEvent,
  PersistedPlayerPrice,
  Player,
  TeamInfo,
} from "../src/types/index.ts";
import {
  event,
  FACTS_AT_MS,
  goal,
  liveMatch,
  referenceMatch,
  referenceRates,
  type FactsInput,
} from "./support/matchPricingFixture.ts";

const MINUTE = 60_000;
const BASE = 10_000;
const DEMO_EVENTS: MatchEvent[] = [
  {
    id: "demo-goal",
    playerId: "p-star",
    minute: 20,
    type: "GOAL",
    description: "데모 득점",
    priceImpactPercent: 8.5,
    source: "REAL",
  },
];

/** The home striker as a catalog player of a demo match, with a demo goal in the price. */
function catalogStriker(overrides: Partial<Player> = {}): Player {
  return {
    id: "p-star",
    name: "Home Starter 9",
    englishName: "Home Starter 9",
    nationalTeam: "",
    matchId: "m-demo",
    teamId: "home",
    teamName: "Home FC",
    teamShort: "HOM",
    teamColor: "#111111",
    position: "ST",
    backNumber: 9,
    tier: "B",
    totalShares: 1000,
    marketSupply: 100,
    basePrice: BASE,
    openPrice: BASE,
    initialPrice: BASE,
    currentPrice: 10_850,
    previousPrice: BASE,
    highPrice: 10_850,
    lowPrice: BASE,
    volume: 300,
    events: DEMO_EVENTS,
    priceHistory: [{ minute: 0, timeLabel: "0'", price: BASE, changePercentFromOpen: 0 }],
    lastEvent: { text: "데모 득점", sentiment: "positive", minute: 20 },
    stats: { rating: 8, goals: 1, assists: 0, shotsOnTarget: 1, keyPasses: 0, tackles: 4 },
    ...overrides,
  };
}

/** A device: receives server matches at a time and keeps the store fields of the sync. */
function createDevice(players: Player[] = [], playerPrices: Record<string, PersistedPlayerPrice> = {}) {
  const state: Omit<MatchPlayerSyncInput, "incomingMatches"> = {
    players,
    playerPrices,
    matches: [],
    todayMatches: [],
    activeMatchContext: null,
  };
  const sync = (incoming: Match[], nowMs: number) => {
    const patch = computeMatchPlayerSync({ ...state, incomingMatches: incoming, nowMs });
    Object.assign(state, patch);
    return patch;
  };
  return {
    state,
    sync,
    receive: (match: Match, atMs = FACTS_AT_MS) => sync([toClientMatch(match, atMs)], atMs),
    player: (id: string) => {
      const found = state.players.find((candidate) => candidate.id === id);
      assert.ok(found, `${id} is not listed`);
      return found;
    },
    match: (id = "af-1") => {
      const found = state.matches.find((candidate) => candidate.id === id);
      assert.ok(found);
      return found;
    },
  };
}

/** The price that the server charges. */
function serverPrice(match: Match, player: Player, nowMs = FACTS_AT_MS): number {
  const market = createMatchMarket(match, { nowMs });
  assert.ok(market);
  return market.quote(player, player.basePrice ?? BASE).currentPrice;
}

const at = (minute: number, facts: FactsInput = {}, overrides: Partial<Match> = {}) =>
  liveMatch({ phase: minute > 45 ? "2H" : "1H", minute }, facts, overrides);

const withoutFacts = (match: Match): Match => {
  const row = { ...match };
  delete row.pricingFacts;
  delete row.pricingRates;
  delete row.stoppagePlayed;
  return row;
};

const patchLineup = (team: TeamInfo, id: string, patch: Partial<ApiLineupPlayer>): TeamInfo => ({
  ...team,
  lineup: team.lineup?.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)),
});

describe("client sync of real matches", () => {
  it("lists every player at the server's price", () => {
    const device = createDevice();
    const match = at(60, { goals: [goal(20, "af-p-9", { assistId: "af-p-7" }), goal(50, "af-p-109")] });
    device.receive(match);
    assert.equal(device.state.players.length, 28);
    for (const player of device.state.players) {
      assert.equal(player.currentPrice, serverPrice(match, player), player.id);
      assert.equal(player.openPrice, player.basePrice);
      assert.equal(player.volume, 0);
    }
    const scorer = device.player("af-p-9");
    assert.ok(scorer.currentPrice > (scorer.basePrice ?? 0));
    assert.equal(scorer.priceHistory.at(-1)?.price, scorer.currentPrice);
    // Kickoff, 45 minutes, three of stoppage, half-time, and 15 minutes.
    assert.equal(scorer.priceHistory.length, 65);
  });

  it("moves the price of a goalless match with the clock", () => {
    const device = createDevice();
    device.receive(at(20));
    const early = device.player("af-p-9");
    device.receive(at(70));
    const late = device.player("af-p-9");
    assert.notEqual(early.currentPrice, early.basePrice);
    assert.ok(late.currentPrice < early.currentPrice);
    assert.equal(late.previousPrice, late.priceHistory.at(-2)?.price);
  });

  it("takes back a cancelled goal: price, chart, statistics, and last event", () => {
    const device = createDevice();
    const before = at(60);
    device.receive(at(60, { goals: [goal(55, "af-p-9")] }));
    const scored = device.player("af-p-9");
    assert.equal(scored.stats.goals, 1);
    assert.equal(scored.lastEvent.minute, 55);
    assert.equal(scored.lastEvent.sentiment, "positive");
    device.receive(before);
    const cancelled = device.player("af-p-9");
    assert.equal(cancelled.currentPrice, serverPrice(before, cancelled));
    assert.ok(cancelled.currentPrice < scored.currentPrice);
    assert.deepEqual(cancelled.events, []);
    assert.equal(cancelled.stats.goals, 0);
    assert.equal(cancelled.lastEvent.sentiment, "neutral");
    assert.equal(cancelled.lastEvent.minute, 0);
  });

  it("wipes demo events and statistics of a catalog player, also when the match cannot be priced", () => {
    for (const overrides of [{}, { areRatesUnknown: true }]) {
      const device = createDevice([catalogStriker()]);
      const match = at(60, {}, overrides);
      device.receive(match);
      const star = device.player("p-star");
      assert.equal(star.matchId, "af-1");
      assert.equal(
        star.currentPrice,
        overrides.areRatesUnknown ? BASE : serverPrice(match, star)
      );
      assert.deepEqual(star.events, []);
      assert.equal(star.volume, 0);
      assert.equal(star.stats.goals, 0);
      assert.equal(star.stats.tackles, undefined);
      assert.equal(device.state.players.length, 28);
    }
  });

  it("keeps the last price while facts or rates are missing", () => {
    const priced = at(60, { goals: [goal(20, "af-p-9")] });
    const gaps: [string, Match][] = [
      ["no facts", withoutFacts({ ...priced, minute: 62, detailFetchedAtMs: undefined })],
      ["unknown rates", { ...withoutFacts(priced), pricingFacts: priced.pricingFacts, areRatesUnknown: true }],
    ];
    for (const [label, gap] of gaps) {
      const device = createDevice();
      device.receive(priced);
      const now = FACTS_AT_MS + MINUTE;
      device.receive(gap, now);
      const scorer = device.player("af-p-9");
      assert.equal(scorer.currentPrice, serverPrice(priced, scorer, now), label);
      assert.equal(scorer.events?.length, 1, label);
      const merged = device.match();
      assert.deepEqual(merged.pricingFacts?.scoringTimeline, priced.pricingFacts?.scoringTimeline, label);
      assert.deepEqual(merged.pricingRates, priced.pricingRates, label);
      assert.ok(!merged.areRatesUnknown, label);
    }
  });

  it("keeps the stoppage time already played when a list row has none", () => {
    const device = createDevice();
    device.receive(at(60, {}, { stoppagePlayed: { firstHalf: 4 } }));
    device.receive(withoutFacts(at(61)), FACTS_AT_MS + MINUTE);
    assert.deepEqual(device.match().stoppagePlayed, { firstHalf: 4 });
  });

  it("keeps the price of a match whose rates were never readable, but not one of another match", () => {
    const saved = (matchId: string | undefined): PersistedPlayerPrice => ({
      matchId,
      openPrice: BASE,
      currentPrice: 11_230,
      previousPrice: 11_200,
      highPrice: 11_300,
      lowPrice: 9_900,
      volume: 0,
      priceHistory: [],
    });
    const unknown = at(60, {}, { areRatesUnknown: true });
    const reload = (matchId?: string) => {
      const device = createDevice([catalogStriker()], { "p-star": saved(matchId) });
      device.receive(unknown);
      return device.player("p-star");
    };
    const restored = reload("af-1");
    assert.equal(restored.currentPrice, 11_230);
    assert.equal(restored.highPrice, 11_300);
    assert.deepEqual(restored.events, []);
    // The base price is no point of its chart.
    assert.deepEqual(restored.priceHistory, []);
    assert.equal(reload("af-2").currentPrice, BASE);
    assert.equal(reload(undefined).currentPrice, BASE);
  });

  it("ignores stored events of the old engine", () => {
    const device = createDevice([], {
      "af-p-9": {
        openPrice: 9_000,
        currentPrice: 12_000,
        previousPrice: 12_000,
        events: DEMO_EVENTS,
        priceHistory: [{ minute: 0, timeLabel: "0'", price: 9_000, changePercentFromOpen: 0 }],
      },
    });
    const match = at(60);
    device.receive(match);
    const player = device.player("af-p-9");
    assert.equal(player.currentPrice, serverPrice(match, player));
    assert.deepEqual(player.events, []);
  });

  it("stores only the last prices, with their match", () => {
    const device = createDevice();
    device.receive(at(60, { goals: [goal(20, "af-p-9")] }));
    const stored = device.state.playerPrices["af-p-9"];
    const player = device.player("af-p-9");
    assert.equal(stored.matchId, "af-1");
    assert.equal(stored.currentPrice, player.currentPrice);
    assert.equal(stored.openPrice, player.basePrice);
    assert.deepEqual(stored.priceHistory, []);
    assert.equal(stored.events, undefined);
  });

  it("gives the halt to every player of both teams, and lifts it", () => {
    const device = createDevice([catalogStriker()]);
    const now = FACTS_AT_MS + 12_000;
    device.receive(at(60, { goals: [goal(60, "af-p-9")] }, { haltedAtMs: FACTS_AT_MS }), now);
    assert.equal(device.state.players.length, 28);
    for (const player of device.state.players) {
      assert.equal(player.lastMajorEventAt, FACTS_AT_MS, player.id);
    }
    const later = FACTS_AT_MS + 40_000;
    device.receive(at(60, { goals: [goal(60, "af-p-9")] }, { detailFetchedAtMs: later }), later);
    for (const player of device.state.players) assert.equal(player.lastMajorEventAt, undefined);
  });

  it("keeps the halt and the score check when a response brings no facts", () => {
    const device = createDevice([catalogStriker()]);
    const scored = at(60, { goals: [goal(60, "af-p-9")] }, { haltedAtMs: FACTS_AT_MS });
    device.sync([{ ...toClientMatch(scored, FACTS_AT_MS), isScoreSettling: true }], FACTS_AT_MS);
    const row = withoutFacts(scored);
    delete row.haltedAtMs;
    const receiveRow = (afterMs: number) => {
      const nowMs = FACTS_AT_MS + afterMs;
      device.receive({ ...row, detailFetchedAtMs: nowMs }, nowMs);
    };
    receiveRow(10_000);
    assert.equal(device.match().haltedAtMs, FACTS_AT_MS);
    assert.equal(device.match().isScoreSettling, true);
    assert.equal(device.player("p-star").lastMajorEventAt, FACTS_AT_MS);

    const laterMs = FACTS_AT_MS + 20_000;
    device.receive(at(60, { goals: [goal(60, "af-p-9")] }, { detailFetchedAtMs: laterMs }), laterMs);
    assert.equal(device.match().haltedAtMs, undefined, "facts without a halt end it");
    assert.ok(!device.match().isScoreSettling);
  });

  it("reports nothing when nothing changed", () => {
    const device = createDevice([catalogStriker()]);
    const match = at(60, { goals: [goal(20, "af-p-9")], events: [event("YELLOW_CARD", "af-p-2", 40)] });
    assert.ok(device.receive(match));
    assert.equal(device.receive(match), null);
    const finished = referenceMatch({ detailFetchedAtMs: FACTS_AT_MS });
    const other = createDevice();
    assert.ok(other.receive(finished));
    assert.equal(other.receive(finished, FACTS_AT_MS + 7), null);
    // A list row without facts and rates says nothing new either.
    device.receive(withoutFacts(match));
    assert.equal(device.receive(withoutFacts(match)), null);
  });

  it("notices a change of only the facts, the rates, or the halt", () => {
    const start = at(60, { goals: [goal(20, "af-p-9")] });
    const rates: FixtureRates = { ...referenceRates(), teamGoals: { home: 2.4, away: 0.8 } };
    const facts = start.pricingFacts;
    assert.ok(facts);
    const changes: [string, Partial<Match>][] = [
      ["facts", { pricingFacts: { ...facts, scoringTimeline: [goal(20, "af-p-10")] } }],
      ["rates", { pricingRates: rates }],
      ["halt", { haltedAtMs: FACTS_AT_MS }],
      ["stoppage", { stoppagePlayed: { firstHalf: 6 } }],
    ];
    for (const [label, change] of changes) {
      const device = createDevice();
      device.receive(start);
      const next = { ...start, ...change };
      assert.ok(device.receive(next)?.matches, label);
      const player = device.player("af-p-9");
      assert.equal(player.currentPrice, serverPrice(next, player), label);
    }
  });

  it("takes the time of newer data although its facts are the same", () => {
    const device = createDevice([catalogStriker()]);
    const atMs = FACTS_AT_MS + 50_000;
    device.receive(at(60));
    const next = at(60, {}, { detailFetchedAtMs: atMs });
    device.receive(next, atMs);
    assert.equal(device.match().dataAtMs, atMs);
    // The provider still said 60 minutes, so 40 seconds later it is still the 60th.
    device.receive(next, atMs + 40_000);
    const star = device.player("p-star");
    assert.equal(star.priceHistory.at(-1)?.minute, 60);
  });

  it("takes no statistics from the lineup of a match that has not started", () => {
    const upcoming = referenceMatch({ status: "UPCOMING", rawStatus: "TIMED", minute: undefined });
    upcoming.homeTeam = patchLineup(upcoming.homeTeam, "af-p-9", { goals: 2, rating: 9.1 });
    const device = createDevice([catalogStriker()]);
    device.receive(upcoming);
    const { stats } = device.player("p-star");
    assert.equal(stats.goals, 0);
    assert.equal(stats.rating, 7);
  });

  it("prices a national-team match without moving its players to it", () => {
    const international = at(60, { goals: [goal(20, "af-p-9")] }, { isInternational: true });
    international.homeTeam = { ...international.homeTeam, id: "kor", name: "대한민국", shortName: "KOR" };
    international.awayTeam = { ...international.awayTeam, id: "jpn", name: "일본", shortName: "JPN" };
    const device = createDevice([
      catalogStriker({ nationalTeam: "대한민국", teamId: "tot", teamName: "토트넘", teamShort: "TOT" }),
    ]);
    device.receive(international);
    const star = device.player("p-star");
    assert.equal(star.matchId, "m-demo");
    assert.equal(star.teamName, "토트넘");
    assert.equal(star.currentPrice, serverPrice(international, star));
    assert.equal(star.stats.goals, 1);
    assert.equal(device.state.playerPrices["p-star"].matchId, "af-1");
    assert.equal(device.receive(international), null);
  });

  it("follows the running one of two matches", () => {
    const running = at(60, { goals: [goal(20, "af-p-9")] });
    const finished = referenceMatch({ id: "af-2" });
    const upcoming = referenceMatch({ id: "af-3", status: "UPCOMING", rawStatus: "TIMED", minute: undefined });
    for (const others of [
      [running, finished, upcoming],
      [upcoming, finished, running],
      [finished, running, upcoming],
    ]) {
      const device = createDevice([catalogStriker()]);
      const received = others.map((match) => toClientMatch(match, FACTS_AT_MS));
      device.sync(received, FACTS_AT_MS);
      const star = device.player("p-star");
      assert.equal(star.matchId, "af-1");
      assert.equal(star.currentPrice, serverPrice(running, star));
      assert.equal(star.stats.goals, 1);
      assert.equal(device.sync(received, FACTS_AT_MS), null);
    }
  });

  it("follows a running national-team match before the player's club match, and only until it ends", () => {
    const toNations = (match: Match): Match => ({
      ...match,
      isInternational: true,
      homeTeam: { ...match.homeTeam, id: "kor", name: "대한민국", shortName: "KOR" },
      awayTeam: { ...match.awayTeam, id: "jpn", name: "일본", shortName: "JPN" },
    });
    const facts = { goals: [goal(20, "af-p-9")] };
    const running = toNations(at(60, facts));
    const finished = toNations(referenceMatch({ scoringTimeline: facts.goals }));
    const clubMatches = [
      referenceMatch({ id: "af-100", status: "UPCOMING", rawStatus: "TIMED", minute: undefined }),
      referenceMatch({ id: "af-100" }),
    ];
    for (const club of clubMatches) {
      const device = createDevice([catalogStriker({ nationalTeam: "대한민국" })]);
      device.sync([club, running].map((match) => toClientMatch(match, FACTS_AT_MS)), FACTS_AT_MS);
      const star = device.player("p-star");
      assert.equal(star.matchId, "af-100");
      assert.equal(star.pricedMatchId, "af-1");
      assert.equal(star.currentPrice, serverPrice(running, star), club.status);
      assert.notEqual(star.currentPrice, serverPrice(club, star));

      device.receive(finished);
      const later = device.player("p-star");
      assert.equal(later.pricedMatchId, "af-100");
      assert.equal(later.currentPrice, serverPrice(club, later));
    }
  });

  it("keeps a catalog player on their own side when the other team has a namesake", () => {
    const match = at(60, { goals: [goal(20, "af-p-109")] });
    match.homeTeam = patchLineup(match.homeTeam, "af-p-9", { name: "Same Name" });
    match.awayTeam = patchLineup(match.awayTeam, "af-p-109", { name: "Same Name" });
    const device = createDevice([
      catalogStriker({
        name: "Same Name",
        englishName: "Same Name",
        teamId: "away",
        teamName: "Away FC",
        teamShort: "AWY",
      }),
    ]);
    device.receive(match);
    const star = device.player("p-star");
    assert.equal(star.teamName, "Away FC");
    assert.equal(star.stats.goals, 1);
    assert.equal(star.currentPrice, serverPrice(match, star));
    assert.equal(device.player("af-p-9").teamName, "Home FC");
  });

  it("still moves a catalog player who changed to the other club", () => {
    const match = at(60);
    match.homeTeam = patchLineup(match.homeTeam, "af-p-9", { name: "Moved Player" });
    const device = createDevice([
      catalogStriker({
        name: "Moved Player",
        englishName: "Moved Player",
        teamId: "away",
        teamName: "Away FC",
        teamShort: "AWY",
      }),
    ]);
    device.receive(match);
    assert.equal(device.player("p-star").teamName, "Home FC");
    assert.equal(device.state.players.filter(({ name }) => name === "Moved Player").length, 1);
  });

  it("counts goals, assists, and cards from the facts until player statistics arrive", () => {
    const facts: FactsInput = {
      goals: [goal(20, "af-p-9", { assistId: "af-p-7" }), goal(30, "af-p-9")],
      events: [event("YELLOW_CARD", "af-p-9", 40), event("RED_CARD", "af-p-103", 50)],
    };
    const match = at(60, facts);
    const device = createDevice();
    device.receive(match);
    const scorer = device.player("af-p-9");
    assert.equal(scorer.stats.goals, 2);
    assert.equal(scorer.yellowCards, 1);
    assert.equal(scorer.stats.yellowCards, 1);
    assert.equal(device.player("af-p-7").stats.assists, 1);
    assert.equal(device.player("af-p-103").redCards, 1);
    assert.equal(device.player("af-p-10").yellowCards, undefined);

    const statistics = { goals: 2, assists: 0, yellowCards: 1, shotsOnTarget: 5, rating: 8.7, tackles: 3 };
    device.receive({ ...match, homeTeam: patchLineup(match.homeTeam, "af-p-9", statistics) });
    const { stats, yellowCards } = device.player("af-p-9");
    assert.equal(stats.goals, 2);
    assert.equal(stats.shotsOnTarget, 5);
    assert.equal(stats.rating, 8.7);
    assert.equal(stats.tackles, 3);
    assert.equal(yellowCards, 1);

    // The final statistics may come after the final score.
    const finished = referenceMatch({ detailFetchedAtMs: FACTS_AT_MS });
    const other = createDevice();
    other.receive(finished);
    other.receive({ ...finished, homeTeam: patchLineup(finished.homeTeam, "af-p-9", { shotsOnTarget: 4 }) });
    assert.equal(other.player("af-p-9").stats.shotsOnTarget, 4);

    device.receive(at(60, { goals: facts.goals, events: [] }));
    assert.equal(device.player("af-p-9").yellowCards, undefined);
    assert.equal(device.player("af-p-103").redCards, undefined);
  });

  it("marks the price of a substituted player as final and gives the minutes of a substitution", () => {
    const change = event("SUB", "af-p-9", 55, { playerOutId: "af-p-9", playerInId: "af-p-12" });
    const device = createDevice();
    device.receive(at(60, { events: [change] }));
    const out = device.player("af-p-9");
    assert.equal(out.isPriceFinal, true);
    assert.equal(out.subOutMinute, 55);
    const substitute = device.player("af-p-12");
    assert.equal(substitute.isPriceFinal, false);
    assert.equal(substitute.subInMinute, 55);
    device.receive(at(85, { events: [change] }));
    assert.equal(device.player("af-p-9").currentPrice, out.currentPrice);
    assert.notEqual(device.player("af-p-12").currentPrice, substitute.currentPrice);
  });

  it("keeps the base price before kickoff and takes a new listing price", () => {
    const upcoming = referenceMatch({ status: "UPCOMING", rawStatus: "TIMED", minute: undefined });
    const device = createDevice([catalogStriker()]);
    device.receive(upcoming);
    const star = device.player("p-star");
    assert.equal(star.currentPrice, BASE);
    assert.deepEqual(star.events, []);
    assert.equal(star.closePrice, undefined);

    const listed = {
      ...upcoming,
      homeTeam: patchLineup(upcoming.homeTeam, "af-p-10", { basePrice: 7_770 }),
    };
    device.receive(listed);
    const relisted = device.player("af-p-10");
    assert.equal(relisted.basePrice, 7_770);
    assert.equal(relisted.currentPrice, 7_770);
    assert.equal(device.state.playerPrices["af-p-10"].currentPrice, 7_770);
  });

  it("closes at the price of full time", () => {
    const device = createDevice();
    const finished = referenceMatch({ scoringTimeline: [goal(20, "af-p-9")] });
    device.receive(finished);
    const player = device.player("af-p-9");
    assert.equal(player.closePrice, player.currentPrice);
    assert.equal(player.currentPrice, serverPrice(finished, player));
  });
});

describe("pricing of one player", () => {
  const match = toClientMatch(at(60, { goals: [goal(20, "af-p-9")] }), FACTS_AT_MS);

  it("returns the same objects when nothing changed", () => {
    const first = createRealMatchPricing(FACTS_AT_MS)(catalogStriker(), match, undefined);
    const again = createRealMatchPricing(FACTS_AT_MS)(first.player, match, first.saved);
    assert.equal(again.player, first.player);
    assert.equal(again.saved, first.saved);
  });

  it("keeps the price, chart, and events of a match that cannot be priced any more", () => {
    const { player, saved } = createRealMatchPricing(FACTS_AT_MS)(catalogStriker(), match, undefined);
    const unknown = { ...match, areRatesUnknown: true };
    const kept = createRealMatchPricing(FACTS_AT_MS)(player, unknown, saved).player;
    assert.notEqual(kept.currentPrice, BASE);
    assert.equal(kept.currentPrice, player.currentPrice);
    assert.deepEqual(kept.priceHistory, player.priceHistory);
    assert.deepEqual(kept.events, player.events);
  });
});

describe("store with real matches", () => {
  const TODAY = toKstDateStr(new Date(FACTS_AT_MS));
  const demoMatch: Match = {
    ...referenceMatch({ id: "m-demo", status: "LIVE", minute: 50 }),
    homeTeam: { id: "home", name: "Home FC", shortName: "HOM", color: "#111111" },
    awayTeam: { id: "away", name: "Away FC", shortName: "AWY", color: "#222222" },
  };

  /** A store on a device whose clock shows `FACTS_AT_MS`. */
  function createDeviceStore(t: TestContext, players: Player[] = [catalogStriker()]) {
    t.mock.timers.enable({ apis: ["Date"], now: FACTS_AT_MS });
    const store = createStore(
      createTradeStoreCreator({
        initialCash: 1_000_000,
        initialMatches: [demoMatch],
        initialPlayers: players,
      })
    );
    let updates = 0;
    store.subscribe(() => {
      updates += 1;
    });
    return {
      store,
      seed: (...matches: Match[]) =>
        store.getState().seedTodayMatches({
          date: TODAY,
          source: "API_FOOTBALL",
          matches: matches.map((match) => toClientMatch(match, Date.now())),
        }),
      player: (id: string) => {
        const found = store.getState().players.find((candidate) => candidate.id === id);
        assert.ok(found, `${id} is not listed`);
        return found;
      },
      countUpdates: (act: () => void) => {
        updates = 0;
        act();
        return updates;
      },
    };
  }

  it("moves prices with the clock between two responses, up to the end of the match", (t) => {
    const { store, seed, player, countUpdates } = createDeviceStore(t);
    const match = at(50, { goals: [goal(20, "af-p-9")] });
    seed(match);
    const start = player("p-star").currentPrice;
    assert.equal(countUpdates(() => store.getState().tickMarket()), 0);

    t.mock.timers.tick(20 * MINUTE);
    store.getState().tickMarket();
    const moved = player("p-star");
    assert.notEqual(moved.currentPrice, start);
    assert.equal(moved.currentPrice, serverPrice(match, moved, FACTS_AT_MS + 20 * MINUTE));
    assert.equal(moved.priceHistory.at(-1)?.minute, 70);
    assert.equal(store.getState().playerPrices["p-star"].currentPrice, moved.currentPrice);
    assert.equal(store.getState().todayMatches[0].minute, 70);
    assert.equal(countUpdates(() => store.getState().tickMarket()), 0);

    t.mock.timers.tick(40 * MINUTE);
    store.getState().tickMarket();
    assert.equal(player("p-star").priceHistory.at(-1)?.minute, 90);
    assert.equal(player("p-star").closePrice, undefined);
  });

  it("does not move a price without settled facts or known rates", (t) => {
    const { store, seed, player } = createDeviceStore(t);
    seed(at(40, {}, { areRatesUnknown: true }));
    t.mock.timers.tick(3 * MINUTE);
    store.getState().tickMarket();
    assert.equal(player("p-star").currentPrice, BASE);
  });

  it("keeps the price of a national-team player through a response without rates", (t) => {
    const { store, seed, player } = createDeviceStore(t, [
      catalogStriker({ nationalTeam: "대한민국", teamId: "tot", teamName: "토트넘", teamShort: "TOT" }),
    ]);
    const international = at(60, { goals: [goal(20, "af-p-9")] }, { isInternational: true });
    international.homeTeam = { ...international.homeTeam, id: "kor", name: "대한민국", shortName: "KOR" };
    international.awayTeam = { ...international.awayTeam, id: "jpn", name: "일본", shortName: "JPN" };
    seed(international);
    const before = player("p-star");
    assert.notEqual(before.currentPrice, BASE);
    const shown = new Set<number>();
    store.subscribe(() => shown.add(player("p-star").currentPrice));
    seed({ ...international, areRatesUnknown: true });
    // Not even for a moment does the base price appear.
    assert.deepEqual([...shown], [before.currentPrice]);
    assert.deepEqual(player("p-star").events, before.events);
  });

  it("shows the last price of a match after a reload until the match can be priced", (t) => {
    const { store, seed, player } = createDeviceStore(t);
    store.setState({
      playerPrices: {
        "p-star": { matchId: "af-1", currentPrice: 11_230, previousPrice: 11_200, priceHistory: [] },
      },
    });
    const match = at(60);
    seed({ ...match, areRatesUnknown: true });
    assert.equal(player("p-star").currentPrice, 11_230);
    // The base price is not a point of this match's chart.
    assert.deepEqual(player("p-star").priceHistory, []);
    seed(match);
    assert.equal(player("p-star").currentPrice, serverPrice(match, player("p-star")));
  });

  it("returns players without a match today to the base price", (t) => {
    const { seed, player } = createDeviceStore(t);
    seed(at(60, { events: [event("SUB", "af-p-9", 55, { playerOutId: "af-p-9", playerInId: "af-p-12" })] }));
    assert.equal(player("p-star").isPriceFinal, true);
    const other = referenceMatch({ id: "af-7", status: "UPCOMING", rawStatus: "TIMED", minute: undefined });
    other.homeTeam = { id: "x", name: "Other FC", shortName: "OTH", color: "#333333" };
    other.awayTeam = { id: "y", name: "Fourth FC", shortName: "FOU", color: "#444444" };
    seed(other);
    const reset = player("p-star");
    assert.equal(reset.currentPrice, BASE);
    assert.ok(!reset.isPriceFinal);
    assert.equal(reset.lastMajorEventAt, undefined);
  });

  it("opens a player of a past match at today's price, not at the past one", (t) => {
    const { store, seed, player } = createDeviceStore(t, []);
    const today = at(60, { goals: [goal(20, "af-p-9")] });
    seed(today);
    const { ensurePlayerInStore } = store.getState();
    const past = catalogStriker({ id: "af-p-900", name: "Past Player", englishName: "Past Player", matchId: "af-500" });
    ensurePlayerInStore(past);
    const added = player("af-p-900");
    assert.equal(added.currentPrice, BASE);
    assert.deepEqual(added.events, []);
    assert.equal(added.stats.goals, 0);

    const listed = player("af-p-10");
    store.setState({ players: [] });
    ensurePlayerInStore({ ...listed, currentPrice: 1, events: DEMO_EVENTS });
    assert.equal(player("af-p-10").currentPrice, serverPrice(today, listed));
  });

  it("does not put stored prices of a real match on a demo player after a reload", (t) => {
    const { store } = createDeviceStore(t);
    const restored = mergePersistedTradeStoreState(
      {
        playerPrices: {
          "p-star": {
            matchId: "af-1",
            openPrice: 9_000,
            currentPrice: 11_700,
            previousPrice: 11_700,
            priceHistory: [],
          },
        },
      },
      store.getState()
    );
    assert.deepEqual(restored.players, store.getState().players);
    assert.equal(restored.playerPrices["p-star"].matchId, "af-1");
  });

  it("refuses simulated events for a player of a real match", (t) => {
    const { store, seed, player } = createDeviceStore(t);
    seed(at(60));
    const before = player("p-star");
    store.getState().login("Admin", "Admin1234");
    assert.equal(store.getState().user?.role, "admin");
    assert.equal(store.getState().triggerMatchEvent("p-star", "GOAL"), null);
    assert.equal(store.getState().triggerMatchEvent(undefined, "GOAL"), null);
    assert.equal(player("p-star"), before);
  });

  it("picks a demo player for a simulated event, also when a real player is held", (t) => {
    const demo = { homeTeam: "Demo FC", teamId: "demo", teamShort: "DEM" };
    const { store, seed } = createDeviceStore(t, [
      catalogStriker(),
      catalogStriker({ id: "p-demo", name: "Demo Player", englishName: "Demo Player", teamId: demo.teamId, teamName: demo.homeTeam, teamShort: demo.teamShort }),
    ]);
    seed(at(50));
    store.getState().login("Admin", "Admin1234");
    assert.equal(store.getState().buyPlayer("p-star", 1).success, true);
    store.setState({
      matches: [
        ...store.getState().matches,
        { ...demoMatch, homeTeam: { ...demoMatch.homeTeam, id: "demo", name: "Demo FC", shortName: "DEM" } },
      ],
      players: store.getState().players.filter(({ id }) => id === "p-star" || id === "p-demo"),
    });
    assert.equal(store.getState().triggerMatchEvent(undefined, "GOAL")?.player.id, "p-demo");
  });

  it("sells but does not buy at a final price, and closes with regular time", (t) => {
    const { store, seed } = createDeviceStore(t);
    store.getState().login("Admin", "Admin1234");
    seed(at(50));
    assert.equal(store.getState().buyPlayer("p-star", 3).success, true);
    seed(at(60, { events: [event("SUB", "af-p-9", 55, { playerOutId: "af-p-9", playerInId: "af-p-12" })] }));
    const refused = store.getState().buyPlayer("p-star", 1);
    assert.equal(refused.success, false);
    assert.match(refused.message, /시세가 확정된 선수/);
    assert.equal(store.getState().sellPlayer("p-star", 1).success, true);

    seed(at(90, {}, { rawStatus: "ET", minute: 100 }));
    for (const trade of [store.getState().buyPlayer, store.getState().sellPlayer]) {
      const closed = trade("p-star", 1);
      assert.equal(closed.success, false);
      assert.match(closed.message, /종료/);
    }
  });
});
