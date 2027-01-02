import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMatchMarket, toPlayerPriceFields } from "../src/lib/matchMarket.ts";
import {
  buildChartAxis,
  buildPlayerCandles,
  findCandleIndex,
  findEventSlot,
  resolvePlayerChart,
  toLineCandles,
} from "../src/lib/playerChart.ts";
import { resolveHoldingPlayer } from "../src/lib/playerQuote.ts";
import type { Match, Player, PricingClock } from "../src/types/index.ts";
import {
  FACTS_AT_MS,
  goal,
  liveMatch,
  type FactsInput,
} from "./support/matchPricingFixture.ts";

const BASE = 10_000;

const STORED: Player = {
  id: "af-p-9",
  name: "Home Starter 9",
  englishName: "Home Starter 9",
  nationalTeam: "",
  matchId: "af-1",
  teamId: "home",
  teamName: "Home FC",
  teamShort: "HOM",
  teamColor: "#111111",
  position: "ST",
  backNumber: 9,
  tier: "B",
  totalShares: 1_000,
  marketSupply: 1_000,
  basePrice: BASE,
  initialPrice: BASE,
  openPrice: BASE,
  currentPrice: BASE,
  previousPrice: BASE,
  priceHistory: [],
  lastEvent: { text: "", sentiment: "neutral", minute: 0 },
  stats: { rating: 7, goals: 0, assists: 0, shotsOnTarget: 0, keyPasses: 0 },
};

function realChart(clock: PricingClock, facts: FactsInput = {}) {
  const match = liveMatch(clock, facts);
  const market = createMatchMarket(match, { nowMs: FACTS_AT_MS });
  assert.ok(market);
  const player: Player = { ...STORED, ...toPlayerPriceFields(market.quote(STORED, BASE)) };
  const input = { player, match, status: "LIVE" as const, minute: clock.minute };
  return { input, player, chart: resolvePlayerChart(input) };
}

const FACTS: FactsInput = {
  goals: [goal(30, "af-p-9"), goal(45, "af-p-9", { extraMinute: 2 }), goal(30, "af-p-109")],
};

const DEMO_MATCH: Match = {
  ...liveMatch({ phase: "2H", minute: 70 }),
  id: "m-demo",
  utcDate: undefined,
};
const DEMO_PLAYER: Player = {
  ...STORED,
  events: [
    {
      id: "demo-goal",
      playerId: STORED.id,
      minute: 62,
      type: "GOAL",
      description: "",
      priceImpactPercent: 8.5,
      source: "SIMULATED",
    },
  ],
};
const DEMO_INPUT = { player: DEMO_PLAYER, match: DEMO_MATCH, status: "LIVE" as const, minute: 70 };

describe("chart of a player", () => {
  it("draws the stored prices and events of a real match", () => {
    const { player, chart } = realChart({ phase: "2H", minute: 60 }, FACTS);
    assert.deepEqual(chart.points, player.priceHistory);
    assert.deepEqual(chart.events, player.events);
  });

  it("starts with the base price alone before kickoff", () => {
    const { input } = realChart({ phase: "2H", minute: 60 }, FACTS);
    const chart = resolvePlayerChart({ ...input, status: "UPCOMING" });
    assert.deepEqual(chart.points.map(({ slot, price }) => [slot, price]), [[0, BASE]]);
    assert.deepEqual(chart.events, []);
  });

  it("gives demo points their minute as the slot", () => {
    const chart = resolvePlayerChart(DEMO_INPUT);
    assert.ok(chart.points.length > 10);
    for (const { slot, minute } of chart.points) assert.equal(slot, minute);
    assert.equal(chart.points.at(-1)?.minute, 70);
    assert.deepEqual(chart.events.map(({ id }) => id), ["demo-goal"]);
  });
});

describe("minute axis", () => {
  const axisOf = (clock: PricingClock) => buildChartAxis(realChart(clock).chart.points);

  it("keeps stoppage time and half-time apart from the second half", () => {
    const { chart } = realChart({ phase: "2H", minute: 60 }, FACTS);
    const halfTime = chart.points.find(({ timeLabel }) => timeLabel === "HT");
    assert.ok(halfTime);
    const axis = buildChartAxis(chart.points);
    assert.equal(axis.halfTimeSlot, halfTime.slot);
    assert.deepEqual(axis.ticks.map(({ label }) => label), [
      "0'",
      "15'",
      "30'",
      "HT",
      "60'",
      "75'",
      "90'",
    ]);
    for (const { slot, label } of axis.ticks.slice(0, 5)) {
      assert.equal(chart.points.find((point) => point.slot === slot)?.timeLabel, label);
    }
    assert.equal(axis.endSlot, halfTime.slot + 45);
  });

  it("leaves room for the rest of the match while the first half runs", () => {
    const early = axisOf({ phase: "1H", minute: 20 });
    assert.equal(early.halfTimeSlot, 46);
    assert.equal(early.endSlot, 91);
    const stoppage = axisOf({ phase: "1H", minute: 45, stoppageMinute: 4 });
    assert.equal(stoppage.halfTimeSlot, 50);
  });

  it("ends with the last minute of stoppage time", () => {
    const { chart } = realChart({ phase: "2H", minute: 90, stoppageMinute: 6 });
    assert.equal(buildChartAxis(chart.points).endSlot, chart.points.at(-1)?.slot);
  });

  it("puts half-time of a demo match at 45 minutes", () => {
    const axis = buildChartAxis(resolvePlayerChart(DEMO_INPUT).points);
    assert.equal(axis.halfTimeSlot, 45);
    assert.equal(axis.endSlot, 90);
  });
});

describe("candles of a player", () => {
  const { input, player, chart } = realChart({ phase: "2H", minute: 60 }, FACTS);
  const [first, conceded, second] = ["GOAL-30+0", "CONCEDED-30+0", "GOAL-45+2"].map((key) =>
    chart.events.find(({ id }) => id.endsWith(key))
  );

  it("finds the slot of an event in stoppage time", () => {
    assert.ok(first && second);
    const slotOf = (label: string) =>
      chart.points.find(({ timeLabel }) => timeLabel === label)?.slot;
    assert.equal(findEventSlot(chart.points, first), 30);
    assert.equal(findEventSlot(chart.points, second), slotOf("45+2'"));
  });

  it("shows only prices of a real match, in candles and as a line", () => {
    const prices = player.priceHistory.map(({ price }) => price);
    for (const minutes of [1, 3, 15] as const) {
      const candles = buildPlayerCandles(input, minutes);
      assert.equal(candles.at(-1)?.close, player.currentPrice);
      for (const { open, high, low, close, volume } of candles) {
        for (const price of [open, high, low, close]) assert.ok(prices.includes(price));
        assert.equal(volume, 0);
      }
    }
    const line = toLineCandles(chart);
    assert.deepEqual(line.map(({ close }) => close), prices);
    assert.deepEqual(line.map(({ label }) => label), player.priceHistory.map(({ timeLabel }) => timeLabel));
  });

  it("marks the candle in which an event happened", () => {
    assert.ok(first && second);
    for (const candles of [
      toLineCandles(chart),
      ...([1, 3, 15] as const).map((minutes) => buildPlayerCandles(input, minutes)),
    ]) {
      const index = candles.findIndex(({ matchEvent }) => matchEvent?.id === first.id);
      assert.ok(index >= 0);
      assert.equal(candles[index].event?.type, "GOAL");
      assert.equal(findCandleIndex(candles, chart.points, first), index);
      const later = findCandleIndex(candles, chart.points, second);
      assert.ok(later > index);
      assert.equal(candles[later].matchEvent?.id, second.id);
      assert.equal(candles.filter(({ matchEvent }) => matchEvent?.id === first.id).length, 1);
    }
  });

  it("finds the candle of an event that a stronger one hides", () => {
    assert.ok(first && conceded);
    const candles = buildPlayerCandles(input, 1);
    const index = findCandleIndex(candles, chart.points, conceded);
    assert.equal(candles[index].matchEvent?.id, first.id);
  });

  it("keeps the candles of demo matches", () => {
    for (const minutes of [1, 3, 15] as const) {
      const candles = buildPlayerCandles(DEMO_INPUT, minutes);
      const index = candles.findIndex(({ matchEvent }) => matchEvent?.minute === 62);
      assert.ok(index >= 0, `${minutes} minutes`);
      const [demoEvent] = DEMO_PLAYER.events ?? [];
      const { points } = resolvePlayerChart(DEMO_INPUT);
      assert.equal(findCandleIndex(candles, points, demoEvent), index);
    }
  });

  it("has nothing to draw while only the last price is known", () => {
    const restored = { ...input, player: { ...player, priceHistory: [], events: [] } };
    assert.deepEqual(resolvePlayerChart(restored).points, []);
    assert.deepEqual(buildPlayerCandles(restored, 3), []);
  });
});

describe("chart of a real player whose match is not loaded", () => {
  const events = (["TEAM_GOAL", "TEAM_RED_CARD", "SUB_OUT"] as const).map((type, index) => ({
    id: `stored-${type}`,
    playerId: STORED.id,
    minute: 50 + index,
    type,
    description: "",
    priceImpactPercent: 1,
    source: "REAL" as const,
  }));
  const priceHistory = [0, 50, 51, 52].map((minute, slot) => ({
    slot,
    minute,
    timeLabel: `${minute}'`,
    price: BASE + slot * 100,
    changePercentFromOpen: slot,
  }));

  it("draws only what is stored", () => {
    for (const ids of [
      { pricedMatchId: "af-123", matchId: "m-demo" },
      { matchId: "af-123" },
      { matchId: "fd-9" },
    ]) {
      const player: Player = { ...STORED, ...ids, events, priceHistory };
      for (const status of ["LIVE", "FT", "UPCOMING"] as const) {
        const input = { player, match: undefined, status, minute: 70 };
        const chart = resolvePlayerChart(input);
        assert.deepEqual(chart.points, priceHistory);
        assert.deepEqual(chart.events, events);
        const candles = buildPlayerCandles(input, 1);
        assert.deepEqual(candles.map(({ close }) => close), [BASE + 100, BASE + 200, BASE + 300]);
        assert.deepEqual(candles.map(({ matchEvent }) => matchEvent?.type), events.map(({ type }) => type));
      }
    }
  });

  it("has nothing to draw without a stored history", () => {
    const player: Player = { ...STORED, pricedMatchId: "af-123", events: undefined };
    const input = { player, match: undefined, status: "LIVE" as const, minute: 70 };
    assert.deepEqual(resolvePlayerChart(input), { points: [], events: [] });
    assert.deepEqual(buildPlayerCandles(input, 3), []);
  });

  it("draws only what is stored for a holding restored without its match", () => {
    const saved = { openPrice: BASE, currentPrice: BASE + 300, previousPrice: BASE, priceHistory };
    for (const playerId of ["af-p-1100", "api-p-1100"]) {
      const holding = { playerId, quantity: 2, avgBuyPrice: BASE };
      const player = resolveHoldingPlayer(holding, [], [], { [playerId]: saved });
      for (const status of ["LIVE", "UPCOMING"] as const) {
        const input = { player, match: undefined, status, minute: 70 };
        assert.deepEqual(resolvePlayerChart(input).points, priceHistory);
      }
    }
  });

  it("still derives the series of a demo player", () => {
    const player = { ...DEMO_PLAYER, matchId: "m-demo" };
    const chart = resolvePlayerChart({ ...DEMO_INPUT, player, match: undefined });
    assert.ok(chart.points.length > 10);
  });
});
