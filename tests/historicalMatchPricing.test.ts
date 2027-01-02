import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type {
  ApiLineupPlayer,
  ApiMatchEvent,
  Match,
  MatchStatus,
  Player,
  TeamInfo,
} from "../src/types/index.ts";
import {
  buildHistoricalPlayerSnapshot,
  buildHistoricalSnapshotsForView,
  isMatchInActivePool,
  resolveTodayTradableQuote,
  shouldUseHistoricalPricing,
  toHistoricalMatchView,
} from "../src/lib/historicalMatchPricing.ts";
import {
  buildTeamLineupForMatch,
  FALLBACK_POOL_BY_POSITION,
} from "../src/lib/lineupBuilder.ts";
import { createMatchMarket } from "../src/lib/matchMarket.ts";
import { resolvePlayerQuote } from "../src/lib/playerQuote.ts";
import { derivePlayerMarketData } from "../src/lib/priceEngine.ts";
import { goal, referenceMatch } from "./support/matchPricingFixture.ts";

function team(
  id: string,
  name: string,
  lineup: ApiLineupPlayer[] = [],
  bench: ApiLineupPlayer[] = []
): TeamInfo {
  return {
    id,
    name,
    shortName: name.slice(0, 3).toUpperCase(),
    color: "#475569",
    lineup,
    bench,
  };
}

function fixture(overrides: Partial<Match> & { id: string; status: MatchStatus }): Match {
  return {
    leagueId: "pl-2021",
    leagueName: "프리미어리그",
    leagueCountry: "잉글랜드",
    kickoffTime: "21:00",
    homeTeam: team("t-ars", "Arsenal"),
    awayTeam: team("t-che", "Chelsea"),
    ...overrides,
  };
}

const HOME_LINEUP: ApiLineupPlayer[] = [
  { id: 9001, name: "Goal Scorer", position: "ST", grid: "4:1", basePrice: 12340 },
  { id: 9002, name: "Assist Maker", position: "CAM", grid: "3:1", basePrice: 11110 },
  { id: 9003, name: "Booked Back", position: "CB", grid: "2:1" },
  { id: 9004, name: "Sent Off", position: "CB", grid: "2:2" },
  { id: 9005, name: "Quiet Keeper", position: "GK", grid: "1:1" },
];
const HOME_BENCH: ApiLineupPlayer[] = [
  { id: 9006, name: "Late Sub", position: "CM", basePrice: 8880 },
];

const PAST_EVENTS: ApiMatchEvent[] = [
  { id: "e1", minute: 23, type: "GOAL", playerId: "9001", playerName: "Goal Scorer", teamName: "Arsenal", source: "REAL" },
  { id: "e2", minute: 23, type: "ASSIST", playerId: "9002", playerName: "Assist Maker", teamName: "Arsenal", source: "REAL" },
  { id: "e3", minute: 40, type: "YELLOW_CARD", playerId: "9003", playerName: "Booked Back", teamName: "Arsenal", source: "REAL" },
  { id: "e4", minute: 61, type: "RED_CARD", playerId: "9004", playerName: "Sent Off", teamName: "Arsenal", source: "REAL" },
  {
    id: "e5",
    minute: 70,
    type: "SUB",
    playerName: "Goal Scorer",
    playerOutId: "9001",
    playerOutName: "Goal Scorer",
    playerInId: "9006",
    playerInName: "Late Sub",
    teamName: "Arsenal",
    source: "REAL",
  },
];

const PAST_FT = fixture({
  id: "m-past-ars",
  status: "FT",
  minute: 90,
  homeTeam: team("t-ars", "Arsenal", HOME_LINEUP, HOME_BENCH),
  events: PAST_EVENTS,
});

function lineupPlayers(match: Match, storePlayers: Player[]): Player[] {
  const built = buildTeamLineupForMatch(match, "HOME", storePlayers);
  return [...built.startingLineup, ...built.benchLineup];
}

function byName(players: Player[], name: string): Player {
  const found = players.find((p) => p.name === name || p.englishName === name);
  assert.ok(found, `missing ${name}`);
  return found;
}

function changePct(player: Player): number {
  return resolvePlayerQuote(player, "FT").changePct;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

describe("historical FT snapshot", () => {
  const players = lineupPlayers(PAST_FT, []);

  it("prices scorers and assisters up and booked or sent-off players down", () => {
    const scorer = buildHistoricalPlayerSnapshot(PAST_FT, byName(players, "Goal Scorer"));
    const assister = buildHistoricalPlayerSnapshot(PAST_FT, byName(players, "Assist Maker"));
    const booked = buildHistoricalPlayerSnapshot(PAST_FT, byName(players, "Booked Back"));
    const sentOff = buildHistoricalPlayerSnapshot(PAST_FT, byName(players, "Sent Off"));

    assert.ok(changePct(scorer) > 0, "goal");
    assert.ok(changePct(assister) > 0, "assist");
    assert.ok(changePct(booked) < 0, "yellow card");
    assert.ok(changePct(sentOff) < 0, "red card");
    assert.ok(changePct(sentOff) < changePct(booked), "red card weighs more than yellow");

    assert.deepEqual(scorer.events?.map((e) => [e.type, e.minute]), [["GOAL", 23]]);
    assert.deepEqual(assister.events?.map((e) => [e.type, e.minute]), [["ASSIST", 23]]);
    assert.deepEqual(booked.events?.map((e) => [e.type, e.minute]), [["YELLOW_CARD", 40]]);
    assert.deepEqual(sentOff.events?.map((e) => [e.type, e.minute]), [["RED_CARD", 61]]);

    for (const snap of [scorer, assister, booked, sentOff]) {
      assert.equal(snap.matchId, PAST_FT.id);
      assert.equal(snap.closePrice, snap.currentPrice);
      assert.ok(snap.priceHistory.length > 2, "chart points");
      assert.equal(snap.priceHistory[0].minute, 0);
      assert.ok(snap.priceHistory[snap.priceHistory.length - 1].minute >= 90);
      assert.equal(snap.priceHistory[0].price, snap.basePrice);
      assert.equal(snap.lastMajorEventAt, undefined);
    }
  });

  it("matches the frozen engine run directly with the same events", () => {
    const scorer = buildHistoricalPlayerSnapshot(PAST_FT, byName(players, "Goal Scorer"));
    const direct = derivePlayerMarketData({
      playerId: scorer.id,
      openPrice: scorer.basePrice!,
      basePrice: scorer.basePrice,
      events: scorer.events ?? [],
      currentMinute: 90,
      matchStatus: "FT",
    });
    assert.equal(scorer.closePrice, direct.closePrice);
    assert.deepEqual(scorer.priceHistory, direct.priceHistory);
  });

  // Without priced events the engine applies only its small deterministic drift.
  const DRIFT_LIMIT_PCT = 2;

  it("applies substitutions as markers, not priced events", () => {
    const scorer = buildHistoricalPlayerSnapshot(PAST_FT, byName(players, "Goal Scorer"));
    const sub = buildHistoricalPlayerSnapshot(PAST_FT, byName(players, "Late Sub"));
    assert.equal(scorer.subOutMinute, 70);
    assert.equal(sub.subInMinute, 70);
    assert.deepEqual(sub.events, []);
    assert.ok(Math.abs(changePct(sub)) < DRIFT_LIMIT_PCT);
  });

  it("keeps a player without events near the base price", () => {
    const keeper = buildHistoricalPlayerSnapshot(PAST_FT, byName(players, "Quiet Keeper"));
    assert.deepEqual(keeper.events, []);
    assert.ok(Math.abs(changePct(keeper)) < DRIFT_LIMIT_PCT);
  });

  it("ignores an event credited to the other team", () => {
    const awayGoal: Match = {
      ...PAST_FT,
      events: [
        { id: "x1", minute: 10, type: "GOAL", playerName: "Quiet Keeper", teamName: "Chelsea", source: "REAL" },
      ],
    };
    const keeper = buildHistoricalPlayerSnapshot(awayGoal, byName(players, "Quiet Keeper"));
    assert.deepEqual(keeper.events, []);
  });
});

describe("lineup base price", () => {
  it("prefers the server listing price over the position pool seed", () => {
    const players = lineupPlayers(PAST_FT, []);
    const scorer = byName(players, "Goal Scorer");
    const assister = byName(players, "Assist Maker");
    const sub = byName(players, "Late Sub");
    assert.equal(scorer.basePrice, 12340);
    assert.equal(scorer.currentPrice, 12340);
    assert.equal(assister.basePrice, 11110);
    assert.equal(sub.basePrice, 8880);

    const snapshot = buildHistoricalPlayerSnapshot(PAST_FT, scorer);
    assert.equal(snapshot.basePrice, 12340);
    assert.equal(snapshot.priceHistory[0].price, 12340);
  });

  it("falls back to the pool seed without a valid listing price", () => {
    const players = lineupPlayers(
      {
        ...PAST_FT,
        homeTeam: team("t-ars", "Arsenal", [
          { id: 9101, name: "No Listing", position: "CB", grid: "2:1" },
          { id: 9102, name: "Bad Listing", position: "CB", grid: "2:2", basePrice: -5 },
        ]),
      },
      []
    );
    const seed = FALLBACK_POOL_BY_POSITION.CB.basePriceSeed;
    for (const name of ["No Listing", "Bad Listing"]) {
      const base = byName(players, name).basePrice!;
      assert.ok(base >= seed && base < seed + 800, `${name}: ${base}`);
    }
  });
});

describe("store isolation", () => {
  const todayLive = fixture({
    id: "af-800001",
    status: "LIVE",
    minute: 55,
    homeTeam: team("t-ars", "Arsenal"),
    awayTeam: team("t-liv", "Liverpool"),
  });

  // Listed today, playing today's LIVE fixture, priced by today's goal.
  const livePlayer: Player = {
    id: "af-p-9001",
    name: "Goal Scorer",
    englishName: "Goal Scorer",
    nationalTeam: "",
    matchId: todayLive.id,
    teamId: "t-ars",
    teamName: "Arsenal",
    teamShort: "ARS",
    teamColor: "#475569",
    position: "ST",
    backNumber: 9,
    tier: "A",
    totalShares: 1000,
    marketSupply: 300,
    basePrice: 12340,
    initialPrice: 12340,
    openPrice: 12340,
    currentPrice: 13600,
    previousPrice: 13400,
    events: [
      { id: "today-goal", playerId: "af-p-9001", minute: 12, type: "GOAL", description: "실경기 득점 성공", priceImpactPercent: 11.9, source: "REAL" },
    ],
    priceHistory: [{ minute: 0, timeLabel: "0'", price: 12340, changePercentFromOpen: 0 }],
    lastEvent: { text: "⚽ 12'", sentiment: "positive", minute: 12 },
    lastMajorEventAt: 1_700_000_000_000,
    stats: { rating: 7.4, goals: 1, assists: 0, shotsOnTarget: 1, keyPasses: 0 },
  };
  // Listed, but without a fixture today: trades at its base price ("기준가").
  const idlePlayer: Player = {
    ...livePlayer,
    id: "af-p-9003",
    name: "Booked Back",
    englishName: "Booked Back",
    matchId: "",
    position: "CB",
    basePrice: 9000,
    initialPrice: 9000,
    openPrice: 9000,
    currentPrice: 9000,
    previousPrice: 9000,
    events: [],
    priceHistory: [{ minute: 0, timeLabel: "0'", price: 9000, changePercentFromOpen: 0 }],
    lastMajorEventAt: undefined,
  };

  it("leaves store players and matches untouched", () => {
    const storePlayers = deepFreeze([livePlayer, idlePlayer]);
    const storeMatches = deepFreeze([todayLive]);
    const playersBefore = structuredClone(storePlayers);
    const matchesBefore = structuredClone(storeMatches);
    const pastMatch = deepFreeze(structuredClone(PAST_FT));

    const viewPlayers = lineupPlayers(pastMatch, [...storePlayers]);
    const snapshots = viewPlayers.map((p) => buildHistoricalPlayerSnapshot(pastMatch, p));

    assert.deepEqual(storePlayers, playersBefore);
    assert.deepEqual(storeMatches, matchesBefore);
    assert.deepEqual(pastMatch, PAST_FT);

    const liveSnap = snapshots.find((p) => p.id === livePlayer.id);
    const idleSnap = snapshots.find((p) => p.id === idlePlayer.id);
    assert.ok(liveSnap && idleSnap, "store players are reused by the lineup");
    assert.notEqual(liveSnap, storePlayers[0]);

    // The past match's own events price the snapshot; today's goal does not leak in.
    assert.deepEqual(liveSnap.events?.map((e) => [e.type, e.minute]), [["GOAL", 23]]);
    assert.deepEqual(idleSnap.events?.map((e) => [e.type, e.minute]), [["YELLOW_CARD", 40]]);
    assert.ok(changePct(idleSnap) < 0);
    assert.equal(storePlayers[1].currentPrice, 9000);
    assert.equal(storePlayers[0].currentPrice, 13600);
  });

  it("decides when the snapshot replaces the stored quote", () => {
    assert.equal(isMatchInActivePool(PAST_FT, [todayLive]), false);
    assert.equal(
      shouldUseHistoricalPricing({ match: PAST_FT, isInActivePool: false, storePlayer: livePlayer }),
      true
    );
    // Today's finished fixture: the snapshot only stands in for players not synced to it.
    const todayFt = { ...PAST_FT, id: "m-today-ft" };
    assert.equal(
      shouldUseHistoricalPricing({ match: todayFt, isInActivePool: true, storePlayer: { ...livePlayer, matchId: todayFt.id } }),
      false
    );
    assert.equal(
      shouldUseHistoricalPricing({ match: todayFt, isInActivePool: true, storePlayer: idlePlayer }),
      true
    );
    assert.equal(
      shouldUseHistoricalPricing({ match: todayLive, isInActivePool: true, storePlayer: livePlayer }),
      false
    );
    // The match that priced the player counts, not the one the player is bound to.
    const priced = { ...livePlayer, matchId: "af-club", pricedMatchId: todayFt.id };
    const isRebuilt = (match: Match) =>
      shouldUseHistoricalPricing({ match, isInActivePool: true, storePlayer: priced });
    assert.equal(isRebuilt(todayFt), false);
    assert.equal(isRebuilt({ ...todayFt, id: "af-club" }), true);
  });

  it("builds view snapshots only for players the live market does not price here", () => {
    const viewPlayers = lineupPlayers(PAST_FT, []);
    const past = buildHistoricalSnapshotsForView({
      match: PAST_FT,
      viewPlayers,
      storePlayers: [livePlayer],
      activeTodayMatches: [todayLive],
    });
    assert.equal(past.size, viewPlayers.length);

    // Today's finished fixture with one synced player: only the others get snapshots.
    const todayFt: Match = { ...PAST_FT, id: "m-today-ft" };
    const synced: Player = { ...livePlayer, id: "9001", matchId: todayFt.id };
    const today = buildHistoricalSnapshotsForView({
      match: todayFt,
      viewPlayers,
      storePlayers: [synced],
      activeTodayMatches: [todayLive, todayFt],
    });
    assert.equal(today.has("9001"), false);
    assert.equal(today.size, viewPlayers.length - 1);

    const live = buildHistoricalSnapshotsForView({
      match: todayLive,
      viewPlayers,
      storePlayers: [],
      activeTodayMatches: [todayLive],
    });
    assert.equal(live.size, 0);
  });

  it("reports today's tradable quote only for a player in today's open fixture", () => {
    const today = resolveTodayTradableQuote({
      storePlayer: livePlayer,
      historicalMatch: PAST_FT,
      activeTodayMatches: [todayLive],
    });
    assert.ok(today);
    assert.equal(today.match.id, todayLive.id);
    assert.equal(today.quote.currentPrice, 13600);

    // Trading has ended in extra time, although the match goes on.
    assert.equal(
      resolveTodayTradableQuote({
        storePlayer: livePlayer,
        historicalMatch: PAST_FT,
        activeTodayMatches: [{ ...todayLive, rawStatus: "ET" }],
      }),
      null
    );

    assert.equal(
      resolveTodayTradableQuote({ storePlayer: idlePlayer, historicalMatch: PAST_FT, activeTodayMatches: [] }),
      null
    );
    assert.equal(
      resolveTodayTradableQuote({ historicalMatch: PAST_FT, activeTodayMatches: [todayLive] }),
      null
    );
  });
});

describe("past real match", () => {
  const match = referenceMatch({
    rawStatus: "FINISHED",
    scoringTimeline: [goal(23, "af-p-9"), goal(80, "af-p-109")],
  });
  const viewPlayers = lineupPlayers(match, []);
  const snapshotsOf = (past: Match) =>
    buildHistoricalSnapshotsForView({
      match: past,
      viewPlayers,
      storePlayers: [],
      activeTodayMatches: [],
    });

  it("gives every player the final price of the match market", () => {
    const market = createMatchMarket(match, { nowMs: 0 });
    assert.ok(market);
    const snapshots = snapshotsOf(match);
    assert.equal(snapshots.size, viewPlayers.length);
    for (const player of viewPlayers) {
      const snapshot = snapshots.get(player.id);
      assert.ok(snapshot, player.name);
      const expected = market.quote(player, snapshot.basePrice ?? 0);
      assert.equal(snapshot.matchId, match.id);
      assert.equal(snapshot.closePrice, expected.currentPrice);
      assert.deepEqual(snapshot.priceHistory, expected.priceHistory);
      assert.deepEqual(snapshot.events, expected.events);
      assert.equal(snapshot.volume, 0);
      assert.equal(resolvePlayerQuote(snapshot, "FT").currentPrice, expected.currentPrice);
    }
    const scorer = snapshots.get("af-p-9");
    assert.ok(scorer && changePct(scorer) > 0);
    // Not the text of the listed player, which speaks of trading now.
    assert.equal(scorer.lastEvent.minute, 80);
    assert.equal(scorer.lastEvent.sentiment, "negative");
    assert.deepEqual(scorer.events?.map(({ type, minute }) => [type, minute]), [
      ["GOAL", 23],
      ["CONCEDED", 80],
    ]);
  });

  it("says that the price is not known instead of showing the base price", () => {
    const unknown = { ...match, areRatesUnknown: true };
    const snapshots = snapshotsOf(unknown);
    assert.equal(snapshots.size, viewPlayers.length);
    assert.ok([...snapshots.values()].every((snapshot) => snapshot === null));

    const [player] = viewPlayers;
    assert.deepEqual(toHistoricalMatchView(unknown, player, snapshots), {
      match: unknown,
      player,
      isPriceUnavailable: true,
    });
  });

  it("opens the rebuilt price, and the stored one when the market prices the match", () => {
    const snapshots = snapshotsOf(match);
    const [player] = viewPlayers;
    assert.deepEqual(toHistoricalMatchView(match, player, snapshots), {
      match,
      player: snapshots.get(player.id),
    });
    assert.equal(toHistoricalMatchView(match, player, new Map()), null);
  });
});

describe("same-minute events", () => {
  const MCBURNIE: ApiLineupPlayer = { id: 7001, name: "O. McBurnie", position: "ST", grid: "4:1", basePrice: 10000 };
  const ev = (id: string, minute: number, type: ApiMatchEvent["type"]): ApiMatchEvent => ({
    id,
    minute,
    type,
    playerId: "7001",
    playerName: "O. McBurnie",
    teamName: "Arsenal",
    source: "REAL",
  });
  const snapshotFor = (events: ApiMatchEvent[]): Player => {
    const match = fixture({
      id: "m-same-minute",
      status: "FT",
      minute: 90,
      homeTeam: team("t-ars", "Arsenal", [MCBURNIE]),
      events,
    });
    return buildHistoricalPlayerSnapshot(match, byName(lineupPlayers(match, []), "O. McBurnie"));
  };
  const typesAt = (player: Player) => player.events?.map((e) => [e.type, e.minute]);

  it("keeps a goal and a yellow card in the same minute, in either input order", () => {
    for (const order of [
      [ev("g", 21, "GOAL"), ev("y", 21, "YELLOW_CARD")],
      [ev("y", 21, "YELLOW_CARD"), ev("g", 21, "GOAL")],
    ]) {
      const snap = snapshotFor(order);
      assert.deepEqual(typesAt(snap), [["GOAL", 21], ["YELLOW_CARD", 22]]);
      assert.ok(snap.closePrice! > snap.basePrice!, `close ${snap.closePrice}`);
      assert.ok(changePct(snap) > 0);
    }
  });

  it("moves the secondary event down at the 95' cap", () => {
    const snap = snapshotFor([ev("y", 95, "YELLOW_CARD"), ev("g", 95, "GOAL")]);
    assert.deepEqual(typesAt(snap), [["YELLOW_CARD", 94], ["GOAL", 95]]);
  });

  it("never displaces another minute's primary event", () => {
    const snap = snapshotFor([
      ev("g", 21, "GOAL"),
      ev("y", 21, "YELLOW_CARD"),
      ev("a", 22, "ASSIST"),
    ]);
    assert.deepEqual(typesAt(snap), [["GOAL", 21], ["ASSIST", 22], ["YELLOW_CARD", 23]]);
  });

  it("still drops an exact (minute, type) duplicate", () => {
    const snap = snapshotFor([ev("g1", 21, "GOAL"), ev("g2", 21, "GOAL")]);
    assert.deepEqual(typesAt(snap), [["GOAL", 21]]);
  });
});
