import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildActiveMatchContext,
  type ApiMatchEvent,
  type Match,
  type MatchEvent,
  type Player,
} from "../src/types/index.ts";
import { assignDistinctEventMinutes } from "../src/lib/marketPricingSpec.ts";
import { createOrderPriceVerifier } from "../src/lib/orders/orderPriceVerifier.ts";
import { MemoryFixturePricingInputsRepository } from "../src/lib/repositories/fixturePricingInputsRepository.ts";
import { computeMatchPlayerSync } from "../src/store/slices/syncMatchPlayers.ts";

// The price engine keys events by minute, so two events in one minute must be
// spread over distinct minutes, and client sync, the order verifier, and the
// past-match snapshot must all spread them the same way.

const ev = (id: string, minute: number, type: MatchEvent["type"], extra: Partial<MatchEvent> = {}): MatchEvent => ({
  id,
  playerId: "p-mcb",
  minute,
  type,
  description: type,
  priceImpactPercent: 0,
  source: "REAL",
  ...extra,
});

const layout = (events: readonly MatchEvent[]) =>
  events.map((e) => [e.type, e.minute, e.metadata?.originalMinute ?? null]);

describe("assignDistinctEventMinutes", () => {
  it("keeps the top event of a minute in place and records the moved one's minute", () => {
    const out = assignDistinctEventMinutes([ev("y", 21, "YELLOW_CARD"), ev("g", 21, "GOAL")]);
    assert.deepEqual(layout(out), [
      ["GOAL", 21, null],
      ["YELLOW_CARD", 22, 21],
    ]);
  });

  it("gives the same layout for any input order", () => {
    const events = [
      ev("g", 21, "GOAL"),
      ev("y", 21, "YELLOW_CARD"),
      ev("a", 22, "ASSIST"),
      ev("r", 21, "RED_CARD"),
    ];
    const expected = layout(assignDistinctEventMinutes(events));
    assert.deepEqual(expected, [
      ["GOAL", 21, null],
      ["ASSIST", 22, null],
      ["RED_CARD", 23, 21],
      ["YELLOW_CARD", 24, 21],
    ]);
    for (const order of [[...events].reverse(), [events[2], events[0], events[3], events[1]]]) {
      assert.deepEqual(layout(assignDistinctEventMinutes(order)), expected);
    }
  });

  it("is idempotent and matches one pass when events arrive one at a time", () => {
    const all = [ev("g", 21, "GOAL"), ev("y", 21, "YELLOW_CARD"), ev("a", 22, "ASSIST")];
    const batch = assignDistinctEventMinutes(all);
    assert.deepEqual(assignDistinctEventMinutes(batch), batch);

    let incremental: MatchEvent[] = [];
    for (const next of all) incremental = assignDistinctEventMinutes([...incremental, next]);
    assert.deepEqual(layout(incremental), layout(batch));
    // The late 22' assist reclaims its minute from the moved yellow card.
    assert.deepEqual(layout(batch), [
      ["GOAL", 21, null],
      ["ASSIST", 22, null],
      ["YELLOW_CARD", 23, 21],
    ]);
  });

  it("keeps other metadata and moves down at the 95' cap", () => {
    const out = assignDistinctEventMinutes([
      ev("g", 95, "GOAL"),
      ev("y", 95, "YELLOW_CARD", { metadata: { estimated: false } }),
    ]);
    assert.deepEqual(layout(out), [
      ["YELLOW_CARD", 94, 95],
      ["GOAL", 95, null],
    ]);
    assert.equal(out[0].metadata?.estimated, false);
  });
});

const NOW_MS = Date.parse("2026-12-17T12:00:00Z");
const BASE = 10_000;

const MATCH_EVENTS: ApiMatchEvent[] = [
  { id: "g21", minute: 21, type: "GOAL", playerId: "p-mcb", playerName: "Oli McBurnie", teamName: "Arsenal", source: "REAL" },
  { id: "y21", minute: 21, type: "YELLOW_CARD", playerId: "p-mcb", playerName: "Oli McBurnie", teamName: "Arsenal", source: "REAL" },
];

function liveMatch(events: ApiMatchEvent[]): Match {
  return {
    id: "m-mcb",
    leagueId: "epl",
    leagueName: "프리미어리그",
    leagueCountry: "잉글랜드",
    status: "LIVE",
    minute: 60,
    kickoffTime: "21:00",
    homeTeam: {
      id: "ars",
      name: "Arsenal",
      shortName: "ARS",
      color: "#EF0107",
      score: 1,
      lineup: [{ id: "p-mcb", name: "Oli McBurnie", position: "ST", grid: "4:1", shirtNumber: 9 }],
      bench: [],
    },
    awayTeam: { id: "che", name: "Chelsea", shortName: "CHE", color: "#034694", score: 0, lineup: [], bench: [] },
    events,
  };
}

const STORE_PLAYER: Player = {
  id: "p-mcb",
  name: "Oli McBurnie",
  englishName: "Oli McBurnie",
  nationalTeam: "",
  matchId: "m-mcb",
  teamId: "ars",
  teamName: "Arsenal",
  teamShort: "ARS",
  teamColor: "#EF0107",
  position: "ST",
  backNumber: 9,
  tier: "B",
  totalShares: 2500,
  marketSupply: 1000,
  basePrice: BASE,
  initialPrice: BASE,
  openPrice: BASE,
  currentPrice: BASE,
  previousPrice: BASE,
  events: [],
  priceHistory: [{ minute: 0, timeLabel: "0'", price: BASE, changePercentFromOpen: 0 }],
  lastEvent: { text: "기준가", sentiment: "neutral", minute: 0 },
  stats: { rating: 7, goals: 0, assists: 0, shotsOnTarget: 0, keyPasses: 0 },
};

function sync(players: Player[], match: Match): Player {
  const patch = computeMatchPlayerSync({
    incomingMatches: [match],
    players,
    playerPrices: {},
    matches: [match],
    todayMatches: [match],
    activeMatchContext: null,
    nowMs: NOW_MS,
  });
  const next = patch?.players ?? players;
  const player = next.find((p) => p.id === "p-mcb");
  assert.ok(player);
  return player;
}

describe("live sync and order verification", () => {
  it("keeps a goal and a card in the same minute across repeated syncs", () => {
    const first = sync([STORE_PLAYER], liveMatch(MATCH_EVENTS));
    assert.deepEqual(layout(first.events ?? []), [
      ["GOAL", 21, null],
      ["YELLOW_CARD", 22, 21],
    ]);
    assert.ok(first.currentPrice > BASE, `price ${first.currentPrice}`);

    // A later poll with the same events changes nothing (no re-add, no reset).
    const second = sync([first], liveMatch(MATCH_EVENTS));
    assert.deepEqual(second.events, first.events);
    assert.equal(second.currentPrice, first.currentPrice);

    // A late 22' assist takes its own minute; the card moves on, as in one pass.
    const third = sync(
      [second],
      liveMatch([
        ...MATCH_EVENTS,
        { id: "a22", minute: 22, type: "ASSIST", playerId: "p-mcb", playerName: "Oli McBurnie", teamName: "Arsenal", source: "REAL" },
      ])
    );
    assert.deepEqual(layout(third.events ?? []), [
      ["GOAL", 21, null],
      ["ASSIST", 22, null],
      ["YELLOW_CARD", 23, 21],
    ]);
  });

  it("prices the order at the same price the client shows", async () => {
    const match = liveMatch(MATCH_EVENTS);
    const client = sync([STORE_PLAYER], match);
    const verifier = createOrderPriceVerifier({
      pricingInputs: new MemoryFixturePricingInputsRepository(),
      staticPlayers: [STORE_PLAYER],
      staticMatches: [match],
      resolveKstTodayStr: () => "2026-12-17",
    });
    const result = await verifier.verify({
      playerId: "p-mcb",
      playerName: "Oli McBurnie",
      teamShort: "ARS",
      matchStatus: "LIVE",
      basePrice: BASE,
      currentPrice: client.currentPrice,
      matchContext: buildActiveMatchContext(match),
      nowMs: NOW_MS,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.ok && result.currentPrice, client.currentPrice);
    assert.ok(client.currentPrice > BASE);
  });
});
