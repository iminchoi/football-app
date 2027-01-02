import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createMatchPricer,
  priceMatchPlayer,
  type MatchPlayerPrice,
  type PricedEventType,
} from "../src/lib/matchPricing.ts";
import type { MatchPricingConfig } from "../src/lib/matchPricingConfig.ts";
import type {
  ApiMatchEvent,
  FixtureRates,
  Match,
  PricingClock,
  ScoringEntry,
} from "../src/types/index.ts";
import {
  REFERENCE_CONFIG,
  referenceMatch,
  referenceRates,
} from "./support/matchPricingFixture.ts";

const FT: PricingClock = { phase: "FT", minute: 90 };
const GOAL_DRIFT = 0.0112;

function price(
  id: string,
  match: Match = referenceMatch(),
  options: { clock?: PricingClock; config?: MatchPricingConfig; asOfMs?: number; name?: string } = {}
): MatchPlayerPrice {
  return priceMatchPlayer(
    {
      match,
      player: { id, name: options.name ?? id, position: "ST" },
      basePrice: 10000,
      clock: options.clock ?? FT,
      asOfMs: options.asOfMs,
    },
    options.config ?? REFERENCE_CONFIG
  );
}

const last = (result: MatchPlayerPrice) => result.minuteReturns.at(-1)?.value ?? 0;

function at(result: MatchPlayerPrice, minute: number, stoppageMinute?: number): number {
  const slot = result.minuteReturns.find(
    (entry) =>
      entry.phase !== "HT" && entry.minute === minute && entry.stoppageMinute === stoppageMinute
  );
  assert.ok(slot, `slot ${minute}+${stoppageMinute ?? 0} exists`);
  return slot.value;
}

/** Return lost in one minute. */
const loss = (result: MatchPlayerPrice, minute: number) =>
  at(result, minute - 1) - at(result, minute);

const impacts = (result: MatchPlayerPrice, type: PricedEventType) =>
  result.events.filter((event) => event.type === type).map((event) => event.impact);

function close(actual: number, expected: number, tolerance = 5e-7) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} is not close to ${expected}`);
}

const goal = (
  side: "HOME" | "AWAY",
  minute: number,
  extra: Partial<ScoringEntry> = {}
): ScoringEntry => ({ id: `g-${side}-${minute}-${extra.extraMinute ?? 0}`, minute, side, ...extra });

const event = (
  type: ApiMatchEvent["type"],
  playerId: string,
  minute: number,
  extra: Partial<ApiMatchEvent> = {}
): ApiMatchEvent => ({
  id: `${type}-${playerId}-${minute}`,
  minute,
  type,
  playerId,
  playerName: playerId,
  ...extra,
});

const sub = (outId: string, inId: string, minute: number, extraMinute?: number): ApiMatchEvent[] => [
  event("SUB_OUT", outId, minute, { extraMinute }),
  event("SUB_IN", inId, minute, { extraMinute }),
];

/** Only the clean sheet moves the price: return = cleanSheet(t) - cleanSheet(kickoff). */
const HALF_TIME_CLEAN_SHEET_ONLY: MatchPricingConfig = {
  ...REFERENCE_CONFIG,
  weights: { goal: 0, assist: 0, teamGoal: 0, conceded: 0, yellowCard: 0, redCard: 0 },
  cleanSheet: { halfTime: 0.02, minute75: 0 },
};
const KICKOFF_HALF_TIME_VALUE = 0.02 * Math.exp(-1.4 * 0.45);

describe("goals and clean sheets", () => {
  it("prices a goalless draw", () => {
    close(last(price("af-p-9")), -0.00795);
    close(last(price("af-p-2")), 0.0411956);
    assert.equal(price("af-p-9").currentPrice, 9920);
  });

  it("prices own events", () => {
    const result = price(
      "af-p-9",
      referenceMatch({ scoringTimeline: [goal("HOME", 23, { scorerId: "af-p-9" })] })
    );
    close(last(result), -0.00795 + 0.08);
    assert.deepEqual(result.events, [{ type: "GOAL", phase: "1H", minute: 23, impact: 0.08 }]);
  });

  it("prices a late concession", () => {
    const result = price("af-p-2", referenceMatch({ scoringTimeline: [goal("AWAY", 76)] }));
    close(last(result), 0.0211956);
    close(impacts(result, "CONCEDED")[0], -0.02);
  });

  it("removes the clean sheet when conceding", () => {
    const result = price("af-p-2", referenceMatch({ scoringTimeline: [goal("AWAY", 40)] }));
    close(last(result), -0.0238044);
    close(impacts(result, "CONCEDED")[0], -0.0520163);
  });

  it("charges only the goal for a second concession in the same minute", () => {
    const result = price(
      "af-p-2",
      referenceMatch({ scoringTimeline: [goal("AWAY", 40), goal("AWAY", 40)] })
    );
    const [first, second] = impacts(result, "CONCEDED");
    close(first, -0.0520163);
    close(second, -0.02);
  });

  it("keeps the half-time part when conceding between 46' and 75'", () => {
    const result = price("af-p-2", referenceMatch({ scoringTimeline: [goal("AWAY", 60)] }));
    close(last(result), 0.0411956 - 0.02 - 0.025);
  });

  it("finalizes the half-time clean sheet only at HT", () => {
    const options = { config: HALF_TIME_CLEAN_SHEET_ONLY };
    const running = price("af-p-2", referenceMatch(), {
      ...options,
      clock: { phase: "1H", minute: 45 },
    });
    close(last(running) + KICKOFF_HALF_TIME_VALUE, 0.02 * Math.exp(-1.4 * 0.02));
    const halfTime = price("af-p-2", referenceMatch(), {
      ...options,
      clock: { phase: "HT", minute: 45 },
    });
    assert.equal(halfTime.minuteReturns.at(-1)?.phase, "HT");
    close(last(halfTime) + KICKOFF_HALF_TIME_VALUE, 0.02);
    const conceded = price(
      "af-p-2",
      referenceMatch({ scoringTimeline: [goal("AWAY", 45, { extraMinute: 4 })] }),
      options
    );
    close(last(conceded) + KICKOFF_HALF_TIME_VALUE, 0);
  });

  it("prices a goal once for scorer and assister", () => {
    const pricer = createMatchPricer(
      referenceMatch({
        scoringTimeline: [goal("HOME", 23, { scorerId: "af-p-9", assistId: "af-p-10" })],
      }),
      { clock: FT },
      REFERENCE_CONFIG
    );
    const eventsOf = (id: string) =>
      pricer
        .price({ id, name: id, position: "ST" }, 10000)
        .events.map(({ type, impact }) => [type, impact]);
    assert.deepEqual(eventsOf("af-p-9"), [["GOAL", 0.08]]);
    assert.deepEqual(eventsOf("af-p-10"), [
      ["ASSIST", 0.04],
      ["TEAM_GOAL", 0.01],
    ]);
    assert.deepEqual(eventsOf("af-p-1"), [["TEAM_GOAL", 0.01]]);
    assert.deepEqual(eventsOf("af-p-109"), [["CONCEDED", -0.02]]);
  });

  it("gives an own goal no scorer", () => {
    const match = referenceMatch({
      scoringTimeline: [goal("HOME", 23, { scorerId: "af-p-103", isOwnGoal: true })],
    });
    assert.deepEqual(impacts(price("af-p-9", match), "TEAM_GOAL"), [0.01]);
    assert.deepEqual(impacts(price("af-p-109", match), "CONCEDED"), [-0.02]);
    assert.deepEqual(
      price("af-p-103", match).events.map(({ type }) => type),
      ["CONCEDED"]
    );
  });
});

describe("assists", () => {
  it("gives no assist for an own goal", () => {
    const match = referenceMatch({
      scoringTimeline: [
        goal("HOME", 23, { scorerId: "af-p-103", assistId: "af-p-10", isOwnGoal: true }),
      ],
    });
    assert.deepEqual(
      price("af-p-10", match).events.map(({ type }) => type),
      ["TEAM_GOAL"]
    );
  });
});

describe("stoppage time", () => {
  it("charges stoppage per played minute", () => {
    for (const secondHalf of [2, 12]) {
      const match = referenceMatch({ stoppagePlayed: { secondHalf } });
      const result = price("af-p-9", match);
      close(at(result, 90) - last(result), (secondHalf * GOAL_DRIFT * 0.05) / 6);
      close(at(result, 90, 1) - at(result, 90, 2), (GOAL_DRIFT * 0.05) / 6);
      const running = price("af-p-9", referenceMatch(), {
        clock: { phase: "2H", minute: 90, stoppageMinute: secondHalf },
      });
      close(last(running), last(result), 1e-12);
    }
  });

  it("charges live stoppage beyond the average", () => {
    const eight = (8 * GOAL_DRIFT * 0.05) / 6;
    const running = price("af-p-9", referenceMatch(), {
      clock: { phase: "2H", minute: 90, stoppageMinute: 8 },
    });
    close(at(running, 90) - last(running), eight);
    const ended = price("af-p-9", referenceMatch({ stoppagePlayed: { secondHalf: 8 } }));
    close(at(ended, 90) - last(ended), eight);
    const lateGoal = price(
      "af-p-9",
      referenceMatch({ scoringTimeline: [goal("AWAY", 90, { extraMinute: 8 })] })
    );
    close(at(lateGoal, 90) - last(lateGoal), (6 * GOAL_DRIFT * 0.05) / 6 + 0.02);
  });

  it("keeps a minimum risk in first-half stoppage", () => {
    for (const [stoppageMinute, expected] of [
      [1, 0.0196301],
      [3, 0.0198142],
      [5, 0.0198142],
    ]) {
      const result = price("af-p-2", referenceMatch(), {
        clock: { phase: "1H", minute: 45, stoppageMinute },
        config: HALF_TIME_CLEAN_SHEET_ONLY,
      });
      close(last(result) + KICKOFF_HALF_TIME_VALUE, expected);
    }
  });

  it("orders stoppage events", () => {
    const result = price(
      "af-p-2",
      referenceMatch({
        events: sub("af-p-2", "af-p-13", 45, 1),
        scoringTimeline: [goal("AWAY", 45, { extraMinute: 4 })],
      })
    );
    assert.equal(at(result, 45, 4), at(result, 45, 1));
    assert.equal(last(result), at(result, 45, 1));
    assert.deepEqual(impacts(result, "CONCEDED"), []);
  });

  it("reads minute 93 as 90+3 only on a match without a scoring timeline", () => {
    const events = [event("YELLOW_CARD", "af-p-9", 93)];
    const stored = price("af-p-9", referenceMatch({ events, scoringTimeline: undefined }));
    assert.deepEqual(stored.events, [
      { type: "YELLOW_CARD", phase: "2H", minute: 90, stoppageMinute: 3, impact: -0.025 },
    ]);
    assert.deepEqual(price("af-p-9", referenceMatch({ events })).events, []);
  });
});

describe("cards", () => {
  it("splits all card expectation by half", () => {
    const config = {
      ...REFERENCE_CONFIG,
      cards: { ...REFERENCE_CONFIG.cards, firstHalfShare: 0.35 },
    };
    const goalLoss = { first: (GOAL_DRIFT * 0.43) / 45, second: (GOAL_DRIFT * 0.5) / 45 };
    const unbooked = price("af-p-9", referenceMatch(), { config });
    close(goalLoss.first - loss(unbooked, 20), (0.35 * 0.00325) / 45, 1e-9);
    close(goalLoss.second - loss(unbooked, 70), (0.65 * 0.00325) / 45, 1e-9);
    const booked = price(
      "af-p-9",
      referenceMatch({ events: [event("YELLOW_CARD", "af-p-9", 10)] }),
      { config }
    );
    close(goalLoss.first - loss(booked, 20), (0.35 * 0.006) / 45, 1e-9);
    close(goalLoss.second - loss(booked, 70), (0.65 * 0.006) / 45, 1e-9);
  });

  it("counts one yellow and one red at most", () => {
    const yellows = [event("YELLOW_CARD", "af-p-9", 20), event("YELLOW_CARD", "af-p-9", 60)];
    for (const events of [
      [...yellows, event("RED_CARD", "af-p-9", 60)],
      [yellows[0], event("RED_CARD", "af-p-9", 60)],
      yellows,
    ]) {
      const result = price("af-p-9", referenceMatch({ events }));
      assert.deepEqual(
        result.events.map(({ type, impact }) => [type, impact]),
        [
          ["YELLOW_CARD", -0.025],
          ["RED_CARD", -0.15],
        ]
      );
      assert.equal(result.isFinal, true);
      assert.equal(result.onPitch, false);
    }
  });

  it("charges a booked player only the booked rate", () => {
    const result = price(
      "af-p-9",
      referenceMatch({ events: [event("YELLOW_CARD", "af-p-9", 10)] })
    );
    close((GOAL_DRIFT * 0.43) / 45 - loss(result, 11), (0.04 * 0.15) / 90, 1e-9);
  });
});

describe("substitutions", () => {
  const events = sub("af-p-10", "af-p-12", 60);

  it("ignores a goal in the entry minute except the substitute's own", () => {
    const teamGoal = referenceMatch({
      events,
      scoringTimeline: [goal("HOME", 60, { scorerId: "af-p-9" })],
    });
    assert.equal(at(price("af-p-12", teamGoal), 60), 0);
    assert.deepEqual(impacts(price("af-p-10", teamGoal), "TEAM_GOAL"), [0.01]);
    const ownGoal = referenceMatch({
      events,
      scoringTimeline: [goal("HOME", 60, { scorerId: "af-p-12" })],
    });
    assert.equal(at(price("af-p-12", ownGoal), 60), 0.08);
  });

  it("stops the price after a substitution", () => {
    const off = price("af-p-10", referenceMatch({ events, scoringTimeline: [goal("AWAY", 70)] }));
    assert.equal(off.isFinal, true);
    assert.equal(off.onPitch, false);
    assert.equal(last(off), at(off, 60));
    const on = price("af-p-12", referenceMatch({ events }));
    assert.equal(on.isFinal, false);
    assert.equal(on.onPitch, true);
    assert.equal(at(on, 59), 0);
    assert.ok(loss(on, 61) !== 0);
  });

  it("starts a substitute defender's clean sheet at the entry minute", () => {
    const result = price("af-p-13", referenceMatch({ events: sub("af-p-2", "af-p-13", 60) }), {
      config: {
        ...HALF_TIME_CLEAN_SHEET_ONLY,
        cleanSheet: { halfTime: 0.02, minute75: 0.025 },
      },
    });
    assert.equal(at(result, 60), 0);
    close(last(result), 0.025 * (1 - Math.exp((-1.4 * 0.5 * 15) / 45)));
  });

  it("reads one SUB event as both players", () => {
    const combined = referenceMatch({
      events: [
        event("SUB", "", 60, {
          playerId: undefined,
          playerOutId: "af-p-10",
          playerOutName: "Home Starter 10",
          playerInId: "af-p-12",
          playerInName: "Home Substitute 12",
        }),
      ],
    });
    for (const id of ["af-p-10", "af-p-12", "af-p-9"]) {
      assert.deepEqual(
        price(id, combined).minuteReturns,
        price(id, referenceMatch({ events })).minuteReturns
      );
    }
  });

  it("keeps shares at 0.97 when a star comes on", () => {
    const rates = referenceRates();
    rates.players["af-p-12"] = { goalRate: 0.9, assistRate: 0.1 };
    const match = referenceMatch({ events: sub("af-p-9", "af-p-12", 60), pricingRates: rates });
    const result = price("af-p-10", match);
    close(loss(result, 60), loss(result, 59), 1e-12);
    const share = (0.97 * (0.7475 / 9)) / (0.97 - 0.2 + 0.9);
    const assist = 0.063;
    const goalDrift = 1.4 * (share * 0.08 + assist * 0.04 + (1 - share) * 0.01) - 1.4 * 0.02;
    close(loss(result, 61), (goalDrift * 0.5) / 45 - (0.12 * 0.025 + 0.005 * 0.15) / 90, 1e-9);
  });
});

describe("inputs", () => {
  it("falls back to match.events", () => {
    const events = [
      event("ASSIST", "af-p-10", 23, { teamName: "Home FC" }),
      event("GOAL", "af-p-9", 23, { teamName: "Home FC" }),
      event("GOAL", "af-p-109", 50),
    ];
    const timeline = referenceMatch({
      scoringTimeline: [
        goal("HOME", 23, { scorerId: "af-p-9", assistId: "af-p-10" }),
        goal("AWAY", 50, { scorerId: "af-p-109" }),
      ],
    });
    const stored = referenceMatch({ events, scoringTimeline: undefined });
    for (const id of ["af-p-9", "af-p-10", "af-p-2", "af-p-109", "af-p-102"]) {
      assert.deepEqual(price(id, stored), price(id, timeline));
    }
  });

  it("treats an empty scoring timeline as no goals", () => {
    const match = referenceMatch({ events: [event("GOAL", "af-p-9", 23)] });
    assert.deepEqual(price("af-p-9", match).events, []);
  });

  it("uses one assist for one goal", () => {
    const match = referenceMatch({
      scoringTimeline: undefined,
      events: [
        event("GOAL", "af-p-9", 23, { id: "a" }),
        event("GOAL", "af-p-11", 23, { id: "b" }),
        event("ASSIST", "af-p-10", 23),
      ],
    });
    assert.deepEqual(impacts(price("af-p-10", match), "ASSIST"), [0.04]);
  });

  it("separates namesakes by id", () => {
    const match = referenceMatch({
      scoringTimeline: undefined,
      events: [event("GOAL", "af-p-3", 30, { playerName: "J. Silva" })],
    });
    match.homeTeam.lineup![2].name = "J. Silva";
    match.awayTeam.lineup![2].name = "J. Silva";
    assert.deepEqual(impacts(price("af-p-3", match, { name: "J. Silva" }), "GOAL"), [0.08]);
    assert.deepEqual(
      price("af-p-103", match, { name: "J. Silva" }).events.map(({ type }) => type),
      ["CONCEDED"]
    );
  });

  it("matches an event without an id by name within its team", () => {
    const match = referenceMatch({
      scoringTimeline: undefined,
      events: [
        event("GOAL", "", 30, {
          playerId: undefined,
          playerName: "J. Silva",
          teamName: "Away FC",
        }),
      ],
    });
    match.homeTeam.lineup![2].name = "J. Silva";
    match.awayTeam.lineup![2].name = "J. Silva";
    assert.deepEqual(impacts(price("af-p-103", match), "GOAL"), [0.08]);
    assert.deepEqual(impacts(price("af-p-3", match), "GOAL"), []);
  });

  it("keeps the base price without two full lineups", () => {
    const scoringTimeline = [goal("HOME", 23, { scorerId: "af-p-9" })];
    const short = referenceMatch({ scoringTimeline });
    short.awayTeam.lineup = short.awayTeam.lineup!.slice(0, 10);
    for (const match of [
      short,
      referenceMatch({ scoringTimeline, usesDummyLineup: true }),
      referenceMatch({ scoringTimeline, providerMode: "SCORE_ONLY" }),
    ]) {
      for (const id of ["af-p-9", "af-p-101"]) {
        assert.deepEqual(price(id, match), {
          currentPrice: 10000,
          minuteReturns: [],
          events: [],
          onPitch: false,
          isFinal: false,
        });
      }
    }
  });

  it("keeps the base price before kickoff and for a player who never plays", () => {
    assert.deepEqual(
      price("af-p-9", referenceMatch(), { clock: { phase: "PRE", minute: 0 } }).minuteReturns,
      []
    );
    const match = referenceMatch({ scoringTimeline: [goal("HOME", 23)] });
    for (const id of ["af-p-12", "af-p-999"]) {
      const result = price(id, match);
      assert.equal(result.currentPrice, 10000);
      assert.equal(result.onPitch, false);
      assert.ok(result.minuteReturns.length > 90);
      assert.ok(result.minuteReturns.every(({ value }) => value === 0));
    }
  });

  it("ignores entries detected after asOfMs", () => {
    const match = referenceMatch({
      scoringTimeline: [goal("HOME", 23, { scorerId: "af-p-9", detectedAt: 2000 })],
      events: [event("YELLOW_CARD", "af-p-9", 30, { detectedAt: 3000 })],
    });
    const types = (asOfMs?: number) =>
      price("af-p-9", match, { asOfMs }).events.map(({ type }) => type);
    assert.deepEqual(types(1999), []);
    assert.deepEqual(types(2000), ["GOAL"]);
    assert.deepEqual(types(), ["GOAL", "YELLOW_CARD"]);
  });

  it("ignores substitutions detected after asOfMs", () => {
    const events = sub("af-p-10", "af-p-12", 60).map((item) => ({ ...item, detectedAt: 2000 }));
    const match = referenceMatch({ events });
    assert.equal(price("af-p-10", match, { asOfMs: 1999 }).onPitch, true);
    assert.equal(price("af-p-12", match, { asOfMs: 1999 }).onPitch, false);
    assert.equal(price("af-p-12", match, { asOfMs: 2000 }).onPitch, true);
  });

  it("clamps at the limit", () => {
    const result = price(
      "af-p-9",
      referenceMatch({
        scoringTimeline: [1, 2, 3, 4, 5].map((minute) =>
          goal("HOME", minute, { scorerId: "af-p-9" })
        ),
      })
    );
    assert.equal(last(result), 0.3);
    assert.equal(result.currentPrice, 13000);
  });

  it("uses neutral rates without pricingRates", () => {
    const base = referenceMatch();
    const players: FixtureRates["players"] = {};
    for (const team of [base.homeTeam, base.awayTeam]) {
      for (const entry of team.lineup ?? []) {
        const group = { GK: "GK", CB: "DF", LB: "DF", RB: "DF", DM: "CM", CM: "CM", ST: "ST" }[
          String(entry.position)
        ] as "GK" | "DF" | "CM" | "ST" | undefined;
        const rates = REFERENCE_CONFIG.positionRates[group ?? "AM"];
        players[String(entry.id)] = { goalRate: rates.goals, assistRate: rates.assists };
      }
    }
    const explicit = referenceMatch({
      pricingRates: { version: "x", teamGoals: { home: 1.4, away: 1.4 }, players },
    });
    const neutral = referenceMatch({ pricingRates: undefined });
    for (const id of ["af-p-9", "af-p-2", "af-p-110"]) {
      assert.deepEqual(price(id, neutral), price(id, explicit));
    }
  });
});

describe("red-card team effects", () => {
  const NO_CARDS: MatchPricingConfig = {
    ...REFERENCE_CONFIG,
    cards: { firstHalfShare: 0.5, directRed: 0, bookedRed: 0 },
    positionRates: {
      ...REFERENCE_CONFIG.positionRates,
      ST: { ...REFERENCE_CONFIG.positionRates.ST, yellowCards: 0 },
    },
  };
  /** Goal drift of af-p-9 in one minute, scaled to a full match. */
  const fullMatchDrift = (match: Match, minute: number) =>
    (loss(price("af-p-9", match, { config: NO_CARDS }), minute) * 45) /
    (minute <= 45 ? 0.43 : 0.5);
  /** Clean-sheet value of a side without a goal against, at the end of a first-half minute. */
  const cleanSheetAt = (minute: number, opponentGoals: number) => {
    const untilHalfTime = (0.43 * (45 - minute)) / 45 + 0.02;
    return (
      0.02 * Math.exp(-opponentGoals * untilHalfTime) +
      0.025 * Math.exp(-opponentGoals * (untilHalfTime + 0.5 * (30 / 45)))
    );
  };

  it("raises the eleven-man team's drift from the next minute", () => {
    const match = referenceMatch({ events: [event("RED_CARD", "af-p-104", 30)] });
    close(fullMatchDrift(match, 30), GOAL_DRIFT);
    close(fullMatchDrift(match, 31), 0.04004);
    close(fullMatchDrift(match, 80), 0.04004);
  });

  it("treats ten against ten as 0.87", () => {
    const rates = referenceRates();
    for (const offset of [0, 100]) {
      for (const number of [1, 3, 4, 5, 6, 7, 8, 10, 11]) {
        rates.players[`af-p-${offset + number}`] =
          number === 4
            ? { goalRate: 0, assistRate: 0 }
            : { goalRate: 0.7475 / 8, assistRate: 0.567 / 8 };
      }
    }
    const match = referenceMatch({
      pricingRates: rates,
      events: [event("RED_CARD", "af-p-4", 30), event("RED_CARD", "af-p-104", 30)],
    });
    close(fullMatchDrift(match, 31), GOAL_DRIFT * 0.87);
  });

  it("passes a sent-off teammate's share on", () => {
    const match = referenceMatch({
      events: [event("RED_CARD", "af-p-4", 30), event("RED_CARD", "af-p-104", 30)],
    });
    close(fullMatchDrift(match, 31), 0.0118226);
  });

  it("multiplies again for nine men", () => {
    const match = referenceMatch({
      events: [event("RED_CARD", "af-p-104", 30), event("RED_CARD", "af-p-105", 50)],
    });
    close(fullMatchDrift(match, 51), 1.4 * 1.45 ** 2 * 0.028 - 1.4 * 0.6 ** 2 * 0.02);
  });

  it("revalues the clean sheet with the card", () => {
    const match = referenceMatch({ events: [event("RED_CARD", "af-p-104", 30)] });
    const [defender] = impacts(price("af-p-2", match), "OPPONENT_RED_CARD");
    assert.ok(defender > 0);
    close(defender, cleanSheetAt(30, 1.4 * 0.6) - cleanSheetAt(30, 1.4));
    const [shortHanded] = impacts(price("af-p-102", match), "TEAM_RED_CARD");
    close(shortHanded, cleanSheetAt(30, 1.4 * 1.45) - cleanSheetAt(30, 1.4));
    assert.deepEqual(impacts(price("af-p-9", match), "OPPONENT_RED_CARD"), [0]);
    assert.deepEqual(impacts(price("af-p-104", match), "TEAM_RED_CARD"), []);
    const without = price("af-p-2");
    const withCard = price("af-p-2", match);
    close(at(withCard, 29), at(without, 29), 1e-12);
    close(at(withCard, 30) - at(without, 30), defender, 1e-12);
  });

  it("does not revalue a clean sheet that is already lost", () => {
    const match = referenceMatch({
      scoringTimeline: [goal("AWAY", 30)],
      events: [event("RED_CARD", "af-p-104", 30)],
    });
    assert.deepEqual(impacts(price("af-p-2", match), "OPPONENT_RED_CARD"), [0]);
  });

  it("prices several red cards in one minute the same in any order", () => {
    const ids = ["af-p-2", "af-p-3", "af-p-9", "af-p-102", "af-p-104"];
    const cards = [
      event("RED_CARD", "af-p-104", 30),
      event("RED_CARD", "af-p-2", 30),
      event("RED_CARD", "af-p-3", 30),
    ];
    const inOrder = referenceMatch({ events: cards });
    const reversed = referenceMatch({ events: [...cards].reverse() });
    for (const id of ids) {
      assert.deepEqual(price(id, inOrder), price(id, reversed));
    }
    const kept = at(price("af-p-2"), 30) - 0.15;
    close(last(price("af-p-2", inOrder)), kept, 1e-12);
    close(last(price("af-p-3", inOrder)), at(price("af-p-3"), 30) - 0.15, 1e-12);
    assert.deepEqual(impacts(price("af-p-2", inOrder), "OPPONENT_RED_CARD"), []);
  });

  it("treats a second yellow like a red card for both teams", () => {
    const booked = event("YELLOW_CARD", "af-p-104", 10);
    const secondYellow = referenceMatch({
      events: [booked, event("YELLOW_CARD", "af-p-104", 30), event("RED_CARD", "af-p-2", 30)],
    });
    const red = referenceMatch({
      events: [booked, event("RED_CARD", "af-p-2", 30), event("RED_CARD", "af-p-104", 30)],
    });
    for (const id of ["af-p-2", "af-p-3", "af-p-9", "af-p-102", "af-p-104"]) {
      assert.deepEqual(price(id, secondYellow), price(id, red));
    }
    assert.equal(impacts(price("af-p-3", secondYellow), "TEAM_RED_CARD").length, 1);
  });

  it("applies a stoppage-time red to later stoppage minutes", () => {
    const match = referenceMatch({
      stoppagePlayed: { secondHalf: 5 },
      events: [event("RED_CARD", "af-p-104", 90, { extraMinute: 1 })],
    });
    const result = price("af-p-9", match);
    close(at(result, 90) - at(result, 90, 1), (GOAL_DRIFT * 0.05) / 6);
    close(at(result, 90, 1) - at(result, 90, 2), (0.04004 * 0.05) / 6);
    close(at(result, 90, 4) - at(result, 90, 5), (0.04004 * 0.05) / 6);
  });

  it("keeps the sent-off player's earlier clean-sheet value", () => {
    const result = price("af-p-2", referenceMatch({ events: [event("RED_CARD", "af-p-2", 30)] }));
    close(at(result, 30) - at(price("af-p-2"), 30), -0.15, 1e-12);
    assert.equal(last(result), at(result, 30));
  });

  it("ignores cards for players who are not on the pitch", () => {
    const events = sub("af-p-110", "af-p-112", 20);
    const without = referenceMatch({ events });
    for (const card of [
      event("RED_CARD", "af-p-113", 30),
      event("RED_CARD", "af-p-110", 30),
      event("RED_CARD", "af-p-999", 30, { playerName: "Coach" }),
    ]) {
      const match = referenceMatch({ events: [...events, card] });
      for (const id of ["af-p-9", "af-p-2", "af-p-102", "af-p-110", "af-p-113"]) {
        assert.deepEqual(price(id, match), price(id, without));
      }
    }
  });
});

describe("events ahead of the clock", () => {
  const live = (match: Match, clock: PricingClock, id: string, asOfMs?: number) =>
    createMatchPricer(match, { clock, asOfMs, includeAhead: true }, REFERENCE_CONFIG).price(
      { id, name: id, position: "ST" },
      10000
    );
  const CASES: [clock: PricingClock, minute: number, extraMinute?: number][] = [
    [{ phase: "1H", minute: 0 }, 1],
    [{ phase: "1H", minute: 40 }, 42],
    [{ phase: "1H", minute: 44 }, 45, 2],
    [{ phase: "1H", minute: 45 }, 45, 3],
    [{ phase: "1H", minute: 45, stoppageMinute: 2 }, 45, 3],
    [{ phase: "2H", minute: 74 }, 76],
    [{ phase: "2H", minute: 90 }, 90, 3],
  ];

  it("adds only the event itself, without drift or clean-sheet value for time not played", () => {
    for (const [clock, minute, extraMinute] of CASES) {
      const label = `${JSON.stringify(clock)} ${minute}+${extraMinute ?? 0}`;
      const scored = referenceMatch({
        scoringTimeline: [goal("HOME", minute, { scorerId: "af-p-9", extraMinute })],
      });
      const now = (id: string) => last(live(referenceMatch(), clock, id));
      close(last(live(scored, clock, "af-p-9")), now("af-p-9") + 0.08, 1e-12);
      close(last(live(scored, clock, "af-p-2")), now("af-p-2") + 0.01, 1e-12);
      close(last(live(scored, clock, "af-p-109")), now("af-p-109") - 0.02, 1e-12);
      const [scoredEvent] = live(scored, clock, "af-p-9").events;
      assert.deepEqual([scoredEvent.minute, scoredEvent.stoppageMinute], [minute, extraMinute], label);

      const sentOff = referenceMatch({ events: [event("RED_CARD", "af-p-2", minute, { extraMinute })] });
      const card = live(sentOff, clock, "af-p-2");
      close(last(card), now("af-p-2") - 0.15, 1e-12);
      assert.equal(card.isFinal, true, label);
    }
  });

  it("gives the usual price once the clock has caught up", () => {
    const match = referenceMatch({
      scoringTimeline: [goal("AWAY", 90, { extraMinute: 3 })],
      events: [event("RED_CARD", "af-p-103", 90, { extraMinute: 2 })],
    });
    const clock: PricingClock = { phase: "2H", minute: 90, stoppageMinute: 3 };
    for (const id of ["af-p-2", "af-p-9", "af-p-103"]) {
      assert.deepEqual(live(match, clock, id), price(id, match, { clock }));
    }
  });

  it("stays hidden in a replay, before its detection, and in the other half", () => {
    const clock: PricingClock = { phase: "1H", minute: 40 };
    const ahead = referenceMatch({
      scoringTimeline: [goal("HOME", 42, { scorerId: "af-p-9", detectedAt: 2000 })],
    });
    assert.deepEqual(price("af-p-9", ahead, { clock }).events, []);
    assert.deepEqual(live(ahead, clock, "af-p-9", 1999).events, []);
    assert.equal(live(ahead, clock, "af-p-9", 2000).events.length, 1);
    const later = referenceMatch({ scoringTimeline: [goal("HOME", 60, { scorerId: "af-p-9" })] });
    assert.deepEqual(live(later, clock, "af-p-9"), live(referenceMatch(), clock, "af-p-9"));
  });
});

describe("inconsistent provider data", () => {
  it("pays a scorer who is also named as the assister only for the goal", () => {
    const match = referenceMatch({
      scoringTimeline: [goal("HOME", 23, { scorerId: "af-p-9", assistId: "af-p-9" })],
    });
    assert.deepEqual(price("af-p-9", match).events.map(({ type }) => type), ["GOAL"]);
  });

  it("counts a player listed twice once", () => {
    const match = referenceMatch();
    const striker = match.homeTeam.lineup?.[8];
    assert.ok(striker);
    const twice = {
      ...match,
      homeTeam: {
        ...match.homeTeam,
        lineup: [...(match.homeTeam.lineup ?? []), { ...striker }],
        bench: [...(match.homeTeam.bench ?? []), { ...striker }],
      },
    };
    for (const id of ["af-p-9", "af-p-7", "af-p-109"]) {
      assert.deepEqual(price(id, twice), price(id, match), id);
    }
    const withoutIds = (source: Match): Match => ({
      ...source,
      homeTeam: {
        ...source.homeTeam,
        lineup: source.homeTeam.lineup?.map((entry) => ({ ...entry, id: undefined })),
        bench: [],
      },
    });
    assert.deepEqual(
      price("", withoutIds(twice), { name: "Home Starter 7" }),
      price("", withoutIds(match), { name: "Home Starter 7" })
    );
  });

  it("gives each of two goals of one minute the assist of the other scorer", () => {
    const teamName = "Home FC";
    const match = referenceMatch({
      scoringTimeline: undefined,
      events: [
        event("GOAL", "af-p-9", 23, { teamName }),
        event("GOAL", "af-p-7", 23, { teamName }),
        event("ASSIST", "af-p-9", 23, { teamName }),
        event("ASSIST", "af-p-7", 23, { teamName }),
      ],
    });
    for (const id of ["af-p-9", "af-p-7"]) {
      assert.deepEqual(impacts(price(id, match), "GOAL"), [0.08], id);
      assert.deepEqual(impacts(price(id, match), "ASSIST"), [0.04], id);
    }
  });

  it("reads externalId, with or without a prefix, when the id is missing or blank", () => {
    const match = referenceMatch({
      scoringTimeline: [goal("HOME", 23, { scorerId: "af-p-9" })],
    });
    for (const id of [undefined, "", " "]) {
      const { homeTeam } = match;
      const lineup = homeTeam.lineup?.map((entry) => ({
        ...entry,
        id,
        externalId: String(entry.id).replace("af-p-", ""),
      }));
      const external = { ...match, homeTeam: { ...homeTeam, lineup } };
      for (const player of ["af-p-9", "af-p-10", "af-p-2"]) {
        assert.deepEqual(price(player, external), price(player, match), `${id} ${player}`);
      }
    }
  });
});
