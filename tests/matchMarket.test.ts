import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { toClientMatch } from "../src/lib/matchFacts.ts";
import {
  buildCandles,
  createMatchMarket,
  isRegularTimeOver,
  resolvePricingClock,
  resolveTradingStatus,
  type MarketPlayer,
  type PlayerMarket,
} from "../src/lib/matchMarket.ts";
import { createMatchPricer } from "../src/lib/matchPricing.ts";
import { stampProviderClock } from "../src/lib/matchSync.ts";
import type {
  Match,
  PricePoint,
  PricingClock,
} from "../src/types/index.ts";
import {
  event,
  FACTS_AT_MS as NOW,
  goal,
  liveMatch as live,
  referenceMatch,
  type FactsInput,
} from "./support/matchPricingFixture.ts";

const MINUTE = 60_000;
const BASE = 10_000;
const FT: PricingClock = { phase: "FT", minute: 90 };

const player = (id: string, extra: Partial<MarketPlayer> = {}): MarketPlayer => ({
  id,
  name: id,
  position: "ST",
  ...extra,
});
const STRIKER = player("af-p-9");
const DEFENDER = player("af-p-2", { position: "CB" });

function quote(match: Match, who: MarketPlayer = STRIKER, nowMs = NOW): PlayerMarket {
  const market = createMatchMarket(match, { nowMs });
  assert.ok(market, "the match can be priced");
  return market.quote(who, BASE);
}

/** The price of the pricing module for exactly these goals, cards, and clock. */
function expectedPrice(clock: PricingClock, facts: FactsInput = {}, who = STRIKER): number {
  const match = referenceMatch({ scoringTimeline: facts.goals ?? [], events: facts.events ?? [] });
  return createMatchPricer(match, { clock }).price(who, BASE).currentPrice;
}

describe("what a match can be priced from", () => {
  const goals = [goal(20, "af-p-9")];
  const at30: PricingClock = { phase: "1H", minute: 30 };

  it("has the base price before kickoff, whatever is unknown", () => {
    const match = live(at30, { goals }, { status: "UPCOMING", rawStatus: "SCHEDULED", areRatesUnknown: true });
    const market = quote(match);
    assert.equal(createMatchMarket(match, { nowMs: NOW, clock: at30 })?.clock.phase, "PRE");
    assert.equal(market.currentPrice, BASE);
    assert.equal(market.closePrice, undefined);
    assert.deepEqual(market.events, []);
    assert.deepEqual(market.priceHistory.map(({ slot, price }) => [slot, price]), [[0, BASE]]);
  });

  it("has the base price without two full lineups", () => {
    const { awayTeam } = referenceMatch();
    const lineup = awayTeam.lineup?.slice(0, 10);
    for (const match of [
      live(at30, { goals }, { awayTeam: { ...awayTeam, lineup } }),
      live(at30, { goals }, { usesDummyLineup: true }),
      live(at30, {}, { pricingFacts: undefined, awayTeam: { ...awayTeam, lineup } }),
    ]) {
      assert.equal(quote(match).currentPrice, BASE);
      assert.equal(quote(match).priceHistory.length, 1);
      assert.deepEqual(createMatchMarket(match, { nowMs: NOW })?.clock, at30);
      assert.equal(quote(match).closePrice, undefined);
    }
  });

  it("has no price while the rates are unknown, but neutral rates when none are stored", () => {
    const priced = live(at30, { goals });
    assert.equal(createMatchMarket({ ...priced, areRatesUnknown: true }, { nowMs: NOW }), null);
    const { pricingRates: _pricingRates, ...neutral } = priced;
    assert.ok(createMatchMarket(neutral, { nowMs: NOW }));
    const finished = live(FT, { goals }, { status: "FT", rawStatus: "FINISHED", areRatesUnknown: true });
    assert.equal(createMatchMarket(finished, { nowMs: NOW }), null);
  });

  it("has no price for a live match without settled facts", () => {
    const match = live(at30, {}, { pricingFacts: undefined });
    assert.equal(createMatchMarket(match, { nowMs: NOW }), null);
    assert.equal(createMatchMarket(match, { nowMs: NOW, clock: at30 }), null, "nor for a given minute");
  });

  it("counts the settled facts, not what the last response listed", () => {
    const market = quote(live(at30, { goals }));
    assert.equal(market.currentPrice, expectedPrice(at30, { goals }));
    assert.deepEqual(market.events.map(({ type }) => type), ["GOAL"]);
  });

  it("prices a finished match from its facts, else from its stored events", () => {
    const finished = live(FT, { goals }, { status: "FT", rawStatus: "FINISHED" });
    assert.equal(quote(finished).currentPrice, expectedPrice(FT, { goals }));
    assert.equal(quote(finished).closePrice, quote(finished).currentPrice);

    const older = referenceMatch({
      scoringTimeline: undefined,
      events: [event("GOAL", "af-p-9", 20, { teamName: "Home FC" })],
    });
    assert.equal(quote(older).currentPrice, expectedPrice(FT, { goals }));
  });

  it("keeps the last settled price of a match that was ended without a final response", () => {
    const abandoned = live(at30, { goals }, { status: "FT", rawStatus: "FINISHED", minute: 90 });
    assert.equal(quote(abandoned, STRIKER, NOW + 600 * MINUTE).currentPrice, expectedPrice(at30, { goals }));
  });

  it("ignores what was detected after `asOfMs`", () => {
    const late = [goal(20, "af-p-9", { detectedAt: NOW + 1 }), goal(21, "af-p-10", { detectedAt: NOW })];
    const market = createMatchMarket(live(FT, { goals: late }, { status: "FT" }), {
      nowMs: NOW,
      asOfMs: NOW,
      clock: at30,
    });
    assert.equal(market?.quote(STRIKER, BASE).currentPrice, expectedPrice(at30, { goals: [late[1]] }));
  });
});

describe("pricing clock", () => {
  const minuteAfter = (match: Match, minutes: number) =>
    resolvePricingClock(match, NOW + minutes * MINUTE)?.minute;

  it("moves on by whole minutes since the data was true, up to the end of the half", () => {
    const first = live({ phase: "1H", minute: 30 });
    assert.equal(minuteAfter(first, 0), 30);
    assert.equal(minuteAfter(first, 0.99), 30);
    assert.equal(minuteAfter(first, 1), 31);
    assert.equal(minuteAfter(first, 14), 44);
    assert.equal(minuteAfter(first, 40), 45);
    assert.equal(minuteAfter(live({ phase: "2H", minute: 80 }), 9), 89);
    assert.equal(minuteAfter(live({ phase: "2H", minute: 80 }), 60), 90);
    assert.equal(minuteAfter(live({ phase: "1H", minute: 0 }), 0), 0, "minute 0 is a minute");
    assert.equal(minuteAfter(first, -5), 30, "not back when the clocks differ");
  });

  it("stands still when no clock is running or its start is unknown", () => {
    const at30: PricingClock = { phase: "1H", minute: 30 };
    const still: [string, Match][] = [
      ["half-time", live({ phase: "HT", minute: 45 })],
      ["stoppage time", live({ phase: "1H", minute: 45, stoppageMinute: 2 })],
      ["half-time not settled yet", live(at30, {}, { rawStatus: "HT" })],
      ["second half not settled yet", live(at30, {}, { rawStatus: "2H" })],
      ["interrupted", live(at30, {}, { rawStatus: "SUSPENDED" })],
      ["no phase known", live(at30, {}, { rawStatus: "LIVE" })],
      ["no age", live(at30, {}, { detailFetchedAtMs: undefined })],
      ["waiting on a client", live(at30, {}, { isScoreSettling: true })],
      [
        "waiting on the server",
        live(at30, {}, { unsettled: { sinceMs: NOW, difference: { home: 1, away: 0 }, seen: [] } }),
      ],
    ];
    for (const [name, match] of still) {
      assert.deepEqual(resolvePricingClock(match, NOW + 5 * MINUTE), match.pricingFacts?.clock, name);
    }
  });

  it("is the same on the server and on a client, whatever the device clock says", () => {
    const goals = [goal(20, "af-p-9")];
    const stored = live({ phase: "1H", minute: 30 }, { goals }, { stoppagePlayed: { firstHalf: 4 } });
    const sentAt = NOW + 2.5 * MINUTE;
    for (const deviceError of [0, 10 * MINUTE, -10 * MINUTE]) {
      const received = JSON.parse(JSON.stringify(toClientMatch(stored, sentAt))) as Match;
      const shown = stampProviderClock(received, undefined, sentAt + deviceError);
      for (const later of [0, 0.4 * MINUTE, 0.6 * MINUTE, 7 * MINUTE]) {
        for (const who of [STRIKER, DEFENDER, player("af-p-102")]) {
          assert.deepEqual(
            quote(shown, who, sentAt + deviceError + later),
            quote(stored, who, sentAt + later),
            `${who.id}, ${deviceError} ms off, ${later} ms later`
          );
        }
      }
    }
  });
});

describe("trading status", () => {
  it("closes with regular time, not with the match", () => {
    const facts: PricingClock = { phase: "2H", minute: 88 };
    const cases: [Match, string][] = [
      [live(facts, {}, { status: "UPCOMING", rawStatus: "SCHEDULED" }), "UPCOMING"],
      [live(facts), "LIVE"],
      [live({ phase: "HT", minute: 45 }), "LIVE"],
      [live(facts, {}, { rawStatus: "SUSPENDED" }), "LIVE"],
      [live(facts, {}, { pricingFacts: undefined }), "LIVE"],
      [live(FT), "FT"],
      [live(FT, {}, { rawStatus: "2H" }), "FT"],
      [live(facts, {}, { status: "FT", rawStatus: "FINISHED" }), "FT"],
      [live(FT, {}, { status: "FT", rawStatus: "FINISHED" }), "FT"],
    ];
    for (const rawStatus of ["ET", "BT", "P"]) {
      cases.push([live(facts, {}, { rawStatus }), "FT"]);
    }
    for (const [match, status] of cases) {
      assert.equal(resolveTradingStatus(match), status, `${match.status} ${match.rawStatus}`);
      assert.equal(isRegularTimeOver(match), status === "FT" && match.status === "LIVE");
    }
  });

  it("has a closing price once regular time is over", () => {
    const goals = [goal(20, "af-p-9")];
    const extraTime = live(FT, { goals }, { minute: 95 });
    assert.equal(quote(extraTime, STRIKER, NOW + 20 * MINUTE).closePrice, expectedPrice(FT, { goals }));
    assert.equal(quote(live({ phase: "2H", minute: 90 }, { goals })).closePrice, undefined);
  });
});

describe("which player of the lineups", () => {
  const goals = [goal(20, "af-p-9")];
  const clock: PricingClock = { phase: "1H", minute: 30 };
  const { homeTeam, awayTeam } = referenceMatch();
  const named = (team: Match["homeTeam"], index: number, name: string) => ({
    ...team,
    lineup: team.lineup?.map((entry, at) => (at === index ? { ...entry, name } : entry)),
  });
  const club = (team: Match["homeTeam"]) => ({
    teamId: team.id,
    teamName: team.name,
    teamShort: team.shortName,
  });
  // The home striker and the away goalkeeper share a name.
  const match = live(clock, { goals }, {
    homeTeam: named(homeTeam, 8, "Adam Namesake"),
    awayTeam: named(awayTeam, 0, "Adam Namesake"),
  });
  const catalogPlayer = (extra: Partial<MarketPlayer>) =>
    player("p-namesake", { name: "Adam Namesake", englishName: "Adam Namesake", ...extra });
  const homePrice = quote(match, player("af-p-9")).currentPrice;
  const awayPrice = quote(match, player("af-p-101")).currentPrice;

  it("keeps namesakes of both teams apart by the club", () => {
    assert.notEqual(homePrice, awayPrice);
    assert.equal(quote(match, catalogPlayer(club(homeTeam))).currentPrice, homePrice);
    assert.equal(quote(match, catalogPlayer(club(awayTeam))).currentPrice, awayPrice);
  });

  it("does not take a namesake of the other team for a player who is not listed", () => {
    const without = live(clock, { goals }, { homeTeam: named(homeTeam, 8, "Adam Namesake") });
    const market = quote(without, catalogPlayer(club(awayTeam)));
    assert.equal(market.currentPrice, BASE);
    assert.equal(market.onPitch, false);
  });

  it("tells the sides of a national-team match apart by the nation", () => {
    const nations: Match = {
      ...match,
      homeTeam: { ...match.homeTeam, name: "South Korea", shortName: "KOR" },
      awayTeam: { ...match.awayTeam, name: "England", shortName: "ENG" },
    };
    const clubElsewhere = { teamId: "tot", teamName: "Tottenham", teamShort: "TOT" };
    assert.equal(
      quote(nations, catalogPlayer({ ...clubElsewhere, nationalTeam: "대한민국" })).currentPrice,
      homePrice
    );
    assert.equal(
      quote(nations, catalogPlayer({ ...clubElsewhere, nationalTeam: "잉글랜드" })).currentPrice,
      awayPrice
    );
  });

  it("finds a transferred player whose catalog club does not play", () => {
    const only = live(clock, { goals }, { homeTeam: named(homeTeam, 8, "Adam Namesake") });
    const moved = catalogPlayer({ teamId: "old", teamName: "Old Town", teamShort: "OLD" });
    assert.equal(quote(only, moved).currentPrice, homePrice);
  });

  it("lets the lineup id decide before the club", () => {
    assert.equal(quote(match, player("af-p-9", club(awayTeam))).currentPrice, homePrice);
  });
});

describe("a player's market", () => {
  const secondHalf: PricingClock = { phase: "2H", minute: 70 };

  it("has one point per minute, stoppage time and half-time included", () => {
    const match = live(
      { phase: "2H", minute: 47 },
      { goals: [goal(45, "af-p-9", { extraMinute: 2 })] },
      { stoppagePlayed: { firstHalf: 3 } }
    );
    const { priceHistory, currentPrice, previousPrice, highPrice, lowPrice } = quote(match);
    assert.deepEqual(priceHistory.map(({ slot }) => slot), [...Array(52).keys()]);
    assert.deepEqual(
      priceHistory.slice(44).map(({ timeLabel }) => timeLabel),
      ["44'", "45'", "45+1'", "45+2'", "45+3'", "HT", "46'", "47'"]
    );
    assert.equal(priceHistory[0].timeLabel, "0'");
    assert.equal(priceHistory[47].event?.type, "GOAL");
    assert.equal(priceHistory.filter(({ event: marker }) => marker).length, 1);
    const prices = priceHistory.map(({ price }) => price);
    assert.equal(currentPrice, prices.at(-1));
    assert.equal(previousPrice, prices.at(-2));
    assert.equal(highPrice, Math.max(...prices));
    assert.equal(lowPrice, Math.min(...prices));
    assert.equal(priceHistory[47].changePercentFromOpen, (prices[47] - BASE) / 100);
  });

  it("marks a goal in the last minute of a half once, and keeps the price before it", () => {
    const goals = [goal(45, "af-p-9")];
    const atHalfTime = quote(live({ phase: "HT", minute: 45 }, { goals }));
    assert.deepEqual(
      atHalfTime.priceHistory.filter(({ event: marker }) => marker).map(({ timeLabel }) => timeLabel),
      ["45'"]
    );
    const { currentPrice, previousPrice } = quote(live({ phase: "1H", minute: 45 }, { goals }));
    assert.equal(currentPrice, expectedPrice({ phase: "1H", minute: 45 }, { goals }));
    assert.equal(previousPrice, expectedPrice({ phase: "1H", minute: 44 }));
    assert.ok(currentPrice > previousPrice);
  });

  it("starts at the rounded base price", () => {
    const market = createMatchMarket(live({ phase: "1H", minute: 0 }), { nowMs: NOW });
    const { openPrice, currentPrice, previousPrice } = market?.quote(STRIKER, 12_344) ?? {};
    assert.deepEqual([openPrice, currentPrice, previousPrice], [12_340, 12_340, 12_340]);
  });

  it("lists every event with its minute and its effect, two in one minute included", () => {
    const market = quote(
      live(secondHalf, {
        goals: [goal(45, "af-p-9", { extraMinute: 2 }), goal(60, "af-p-9"), goal(65, "af-p-109")],
        events: [event("YELLOW_CARD", "af-p-9", 60)],
      })
    );
    assert.deepEqual(
      market.events.map(({ type, minute, extraMinute, priceImpactPercent }) => [
        type,
        minute,
        extraMinute,
        priceImpactPercent,
      ]),
      [
        ["GOAL", 45, 2, 8],
        ["GOAL", 60, undefined, 8],
        ["YELLOW_CARD", 60, undefined, -2.5],
        ["CONCEDED", 65, undefined, -2],
      ]
    );
    assert.equal(new Set(market.events.map(({ id }) => id)).size, 4);
    for (const { playerId, source, description } of market.events) {
      assert.equal(playerId, STRIKER.id);
      assert.equal(source, "REAL");
      assert.match(description, /[가-힣]/);
    }
    assert.equal(market.priceHistory.find(({ timeLabel }) => timeLabel === "60'")?.event?.type, "GOAL");
  });

  it("keeps the ids of events when the match goes on", () => {
    const goals = [goal(20, "af-p-9"), goal(40, "af-p-9")];
    const ids = (minute: number) =>
      quote(live({ phase: "2H", minute }, { goals })).events.map(({ id }) => id);
    assert.deepEqual(ids(50), ids(80));
  });

  it("is final once the player has left the pitch", () => {
    const events = [event("SUB_OUT", "af-p-9", 60), event("SUB_IN", "af-p-12", 60), event("RED_CARD", "af-p-2", 65)];
    const match = live(secondHalf, { events });
    const at = (who: MarketPlayer) => {
      const { isPriceFinal, onPitch, closePrice, events: listed } = quote(match, who);
      assert.equal(closePrice, undefined);
      return { isPriceFinal, onPitch, types: listed.map(({ type }) => type) };
    };
    assert.deepEqual(at(STRIKER), { isPriceFinal: true, onPitch: false, types: ["SUB_OUT"] });
    assert.deepEqual(at(player("af-p-12")), { isPriceFinal: false, onPitch: true, types: ["SUB_IN"] });
    assert.deepEqual(at(DEFENDER), { isPriceFinal: true, onPitch: false, types: ["RED_CARD"] });
    // A red card changes a midfielder's price only through later goals.
    assert.deepEqual(at(player("af-p-7")), { isPriceFinal: false, onPitch: true, types: [] });
    assert.deepEqual(at(player("af-p-3")).types, ["TEAM_RED_CARD"]);
    assert.deepEqual(at(player("af-p-102")).types, ["OPPONENT_RED_CARD"]);
    assert.deepEqual(at(player("af-p-13")), { isPriceFinal: false, onPitch: false, types: [] });
  });
});

describe("candles", () => {
  const points = (labels: string[], prices: number[]): PricePoint[] =>
    prices.map((price, slot) => ({ slot, minute: 0, timeLabel: labels[slot], price }));
  const firstHalf = Array.from({ length: 46 }, (_, minute) => `${minute}'`);
  const labels = [...firstHalf, "45+1'", "45+2'", "HT", "46'", "47'", "48'", "49'"];
  const prices = labels.map((_, index) => 1_000 + ((index * 70) % 300));
  const history = points(labels, prices).map((point, index) => ({
    ...point,
    minute: index <= 45 ? index : index <= 48 ? 45 : index - 3,
  }));

  it("groups real prices only, and starts again with the second half", () => {
    for (const [minutes, expected] of [
      [1, labels.slice(1)],
      [3, [...Array(15).keys()].map((index) => `${index * 3 + 1}'`).concat("45+1'", "46'", "49'")],
      [15, ["1'", "16'", "31'", "45+1'", "46'"]],
      // The whole match: one candle for each half.
      [history.length, ["1'", "46'"]],
    ] as const) {
      const candles = buildCandles(history, minutes);
      assert.deepEqual(candles.map(({ label }) => label), expected, `${minutes} minutes`);
      assert.equal(candles[0].open, prices[0]);
      assert.equal(candles.at(-1)?.close, prices.at(-1));
      candles.forEach((candle, index) => {
        assert.equal(candle.index, index);
        assert.equal(candle.volume, 0);
        if (index > 0) assert.equal(candle.open, candles[index - 1].close);
        for (const price of [candle.open, candle.high, candle.low, candle.close]) {
          assert.ok(prices.includes(price), "no invented price");
        }
        assert.ok(candle.high >= Math.max(candle.open, candle.close));
        assert.ok(candle.low <= Math.min(candle.open, candle.close));
      });
      assert.equal(Math.max(...candles.map(({ high }) => high)), Math.max(...prices));
      assert.equal(Math.min(...candles.map(({ low }) => low)), Math.min(...prices));
    }
  });

  it("puts half-time into the last candle of the first half", () => {
    const short = history.filter(({ timeLabel }) => !timeLabel?.startsWith("45+"));
    const labelsOf = (minutes: number) => buildCandles(short, minutes).map(({ label }) => label);
    assert.deepEqual(labelsOf(3).slice(14), ["43'", "46'", "49'"]);
    assert.deepEqual(labelsOf(15), ["1'", "16'", "31'", "46'"]);
    assert.deepEqual(labelsOf(1).slice(44), ["45'", "HT", "46'", "47'", "48'", "49'"]);
  });

  it("keeps the strongest event of a group", () => {
    const marked = history.map((point) =>
      point.timeLabel === "2'" || point.timeLabel === "3'"
        ? {
            ...point,
            event: {
              type: point.timeLabel === "2'" ? ("GOAL" as const) : ("YELLOW_CARD" as const),
              label: "",
              impactPercent: point.timeLabel === "2'" ? 8 : -2.5,
            },
          }
        : point
    );
    assert.equal(buildCandles(marked, 3)[0].event?.type, "GOAL");
    assert.equal(buildCandles(marked, 3)[1].event, undefined);
  });

  it("has none before the first minute", () => {
    assert.deepEqual(buildCandles(history.slice(0, 1), 1), []);
    assert.deepEqual(buildCandles([], 1), []);
  });
});

describe("settled events ahead of the provider's clock", () => {
  const CASES: [clock: PricingClock, minute: number, extraMinute?: number][] = [
    [{ phase: "2H", minute: 90 }, 90, 3],
    [{ phase: "1H", minute: 45, stoppageMinute: 2 }, 45, 3],
    [{ phase: "1H", minute: 0 }, 1],
  ];

  it("count at once, with no other change of the price", () => {
    for (const [clock, minute, extraMinute] of CASES) {
      const before = live(clock);
      const scored = live(clock, { goals: [goal(minute, "af-p-9", { extraMinute })] });
      const rise = quote(scored).currentPrice - quote(before).currentPrice;
      assert.ok(Math.abs(rise - 800) <= 10, `${minute}: goal ${rise}`);
      assert.deepEqual(createMatchMarket(scored, { nowMs: NOW })?.clock, clock);

      const sentOff = live(clock, { events: [event("RED_CARD", "af-p-2", minute, { extraMinute })] });
      const market = quote(sentOff, DEFENDER);
      const fall = market.currentPrice - quote(before, DEFENDER).currentPrice;
      assert.ok(Math.abs(fall + 1500) <= 10, `${minute}: red card ${fall}`);
      assert.equal(market.isPriceFinal, true);
    }
  });

  it("of the second half count while the clock still shows the first one or half-time", () => {
    const firstHalf = (clock: PricingClock) => ({ stoppagePlayed: { firstHalf: clock.stoppageMinute ?? 0 } });
    for (const clock of [
      { phase: "HT", minute: 45 },
      { phase: "1H", minute: 45, stoppageMinute: 2 },
    ] as const satisfies PricingClock[]) {
      const played = firstHalf(clock);
      const before = quote(live({ phase: "HT", minute: 45 }, {}, played));
      const scored = live(clock, { goals: [goal(47, "af-p-9")] }, played);
      const rise = quote(scored).currentPrice - before.currentPrice;
      assert.ok(Math.abs(rise - 800) <= 10, `${clock.phase}: goal ${rise}`);
      assert.equal(quote(scored).priceHistory.at(-1)?.price, quote(scored).currentPrice);

      const sentOff = live(clock, { events: [event("RED_CARD", "af-p-2", 46)] }, played);
      assert.equal(quote(sentOff, DEFENDER).isPriceFinal, true, clock.phase);

      const unknownYet = live(clock, { goals: [goal(47, "af-p-9", { detectedAt: NOW + 1 })] }, played);
      const market = createMatchMarket(unknownYet, { nowMs: NOW, asOfMs: NOW });
      assert.equal(market?.clock.phase, clock.phase);
    }
  });

  it("stay hidden at a given minute and before their detection", () => {
    const [[clock, minute, extraMinute]] = CASES;
    const scored = live(clock, {
      goals: [goal(minute, "af-p-9", { extraMinute, detectedAt: NOW })],
    });
    const priceAt = (options: { asOfMs?: number; clock?: PricingClock }) =>
      createMatchMarket(scored, { nowMs: NOW, ...options })?.quote(STRIKER, BASE).currentPrice;
    const without = quote(live(clock)).currentPrice;
    assert.equal(priceAt({ clock, asOfMs: NOW }), without);
    assert.equal(priceAt({ asOfMs: NOW - 1 }), without);
    assert.notEqual(priceAt({ asOfMs: NOW }), without);
  });

  it("reads the raw status in any letter case", () => {
    const match = live({ phase: "2H", minute: 60 }, {}, { rawStatus: "2h" });
    assert.equal(resolvePricingClock(match, NOW + 3 * MINUTE)?.minute, 63);
  });
});
