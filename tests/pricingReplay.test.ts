import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { prepareFixtures, replaySeason, type CheckId } from "../scripts/pricing/replay.ts";
import type {
  ApiFootballRawEvent,
  ApiFootballRawFixtureItem,
} from "../src/lib/providers/ApiFootballProvider.ts";
import { REFERENCE_CONFIG } from "./support/matchPricingFixture.ts";

const HOUR_MS = 3_600_000;
const START = Date.UTC(2023, 7, 1, 12);
const WEEK_MS = 7 * 24 * HOUR_MS;

/** Without drift and clean-sheet values a return is the sum of its event weights. */
const EVENTS_ONLY = {
  ...REFERENCE_CONFIG,
  cleanSheet: { halfTime: 0, minute75: 0 },
  goalTiming: { firstHalf: 0, firstHalfStoppage: 0, secondHalf: 0, secondHalfStoppage: 0 },
  positionRates: {
    ST: { goals: 0.34, assists: 0.12, yellowCards: 0 },
    AM: { goals: 0.21, assists: 0.16, yellowCards: 0 },
    CM: { goals: 0.1, assists: 0.1, yellowCards: 0 },
    DF: { goals: 0.035, assists: 0.055, yellowCards: 0 },
    GK: { goals: 0.001, assists: 0.005, yellowCards: 0 },
  },
  benchRates: {
    FW: { goals: 0.275, assists: 0.14, yellowCards: 0 },
    MF: { goals: 0.155, assists: 0.13, yellowCards: 0 },
    DF: { goals: 0.035, assists: 0.055, yellowCards: 0 },
  },
  cards: { firstHalfShare: 0.5, directRed: 0, bookedRed: 0 },
};

/** 4-3-3 by shirt number: 1 GK, 2-5 DF, 6-8 CM, 9 ST, 10 LW, 11 RW. */
const GRIDS = ["1:1", "2:2", "2:3", "2:1", "2:4", "3:2", "3:1", "3:3", "4:2", "4:1", "4:3"];
const LINES = ["G", "D", "D", "D", "D", "M", "M", "M", "F", "F", "F"];
const team = (id: number) => ({ id, name: `Team ${id}` });
/** Shirt number `number` of team `teamId`; 12 to 14 are on the bench. */
const playerId = (teamId: number, number: number) => teamId * 100 + number;
const named = (id: number) => ({ id, name: `Player ${id}` });

/** Eleven players of no lineup, because a record needs both teams' statistics. */
const unlisted = (firstId: number) =>
  Array.from({ length: 11 }, (_, index) => ({
    player: { id: firstId + index },
    statistics: [{ games: { minutes: 90 }, goals: { total: null, assists: null } }],
  }));

interface MatchSpec {
  id: number;
  kickoffMs?: number;
  home?: number;
  away?: number;
  score?: { home: number | null; away: number | null };
  events?: ApiFootballRawEvent[];
  /** Goals, assists, and minutes of the match statistics, by player id. */
  stats?: Record<number, { goals?: number; assists?: number; minutes?: number | null }>;
  round?: string;
  season?: number;
  league?: number;
  /** Replaces starters by shirt number. */
  transfers?: Record<number, number>;
}

function rawMatch(spec: MatchSpec): ApiFootballRawFixtureItem {
  const { id, home = 1, away = 2, score = { home: 0, away: 0 }, season = 2023 } = spec;
  const lineup = (teamId: number) => ({
    team: team(teamId),
    formation: "4-3-3",
    startXI: GRIDS.map((grid, index) => {
      const own = playerId(teamId, index + 1);
      return { player: { ...named(spec.transfers?.[own] ?? own), pos: LINES[index], grid } };
    }),
    substitutes: ["F", "D", "M"].map((pos, index) => ({
      player: { ...named(playerId(teamId, index + 12)), pos },
    })),
  });
  return {
    fixture: {
      id,
      date: new Date(spec.kickoffMs ?? START + id * WEEK_MS).toISOString(),
      status: { short: "FT", elapsed: 90 },
    },
    league: { id: spec.league ?? 39, season, round: spec.round ?? `Regular Season - ${id}` },
    teams: { home: team(home), away: team(away) },
    goals: score,
    score: { fulltime: score },
    lineups: [lineup(home), lineup(away)],
    events: spec.events ?? [],
    players: [
      {
        team: { id: home },
        players: [
          ...Object.entries(spec.stats ?? {}).map(([statId, stat]) => ({
            player: { id: Number(statId) },
            statistics: [
              {
                games: { minutes: stat.minutes === undefined ? 90 : stat.minutes },
                goals: { total: stat.goals ?? null, assists: stat.assists ?? null },
              },
            ],
          })),
          ...unlisted(90_000),
        ],
      },
      { team: { id: away }, players: unlisted(91_000) },
    ],
  };
}

const goal = (elapsed: number, scorer: number, assist?: number): ApiFootballRawEvent => ({
  time: { elapsed, extra: null },
  team: team(Math.floor(scorer / 100)),
  player: named(scorer),
  assist: assist === undefined ? { id: null, name: null } : named(assist),
  type: "Goal",
  detail: "Normal Goal",
});
const card = (elapsed: number, id: number, detail: string): ApiFootballRawEvent => ({
  time: { elapsed, extra: null },
  team: team(Math.floor(id / 100)),
  player: named(id),
  type: "Card",
  detail,
});
const substitution = (elapsed: number, leaving: number, entering: number): ApiFootballRawEvent => ({
  time: { elapsed, extra: null },
  team: team(Math.floor(leaving / 100)),
  player: named(leaving),
  assist: named(entering),
  type: "subst",
  detail: "Substitution 1",
});

/** Team 1 beats team 2 by 3-0, its striker scoring all, in matches 1 to `count`. */
const oneSidedSeason = (count: number): MatchSpec[] =>
  Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    score: { home: 3, away: 0 },
    events: [goal(20, 109), goal(40, 109), goal(60, 109)],
    stats: { 109: { goals: 3 } },
  }));

function ratesOf(specs: readonly MatchSpec[], fixtureId: number) {
  const { prepared } = prepareFixtures(specs.map(rawMatch), REFERENCE_CONFIG);
  const found = prepared.find(({ match }) => match.id === `af-${fixtureId}`);
  assert.ok(found, `fixture ${fixtureId} is prepared`);
  return found;
}

function assertSamples(
  samples: ReturnType<typeof replaySeason>["early"],
  check: CheckId,
  expected: number[]
) {
  const actual = samples[check].map(({ value }) => value).sort((a, b) => a - b);
  assert.equal(actual.length, expected.length, `${check}: number of samples`);
  expected
    .sort((a, b) => a - b)
    .forEach((value, index) =>
      assert.ok(
        Math.abs(actual[index] - value) < 2e-5,
        `${check}: ${actual[index]} instead of ${value}`
      )
    );
}
const times = (count: number, value: number) => Array.from({ length: count }, () => value);

describe("rates of a replayed match", () => {
  it("do not change with its own result or a later match", () => {
    const season = oneSidedSeason(25);
    const before = ratesOf(season, 24).rates;
    assert.ok(before.teamGoals.home > before.teamGoals.away);
    const changed = season.map((spec) =>
      spec.id < 24 ? spec : { ...spec, score: { home: 0, away: 0 }, events: [], stats: {} }
    );
    assert.deepEqual(ratesOf(changed, 24).rates, before);
    assert.notDeepEqual(ratesOf(changed, 25).rates, ratesOf(season, 25).rates);
  });

  it("do not depend on the order of the fixtures in the list", () => {
    const season = oneSidedSeason(25);
    assert.deepEqual(ratesOf([...season].reverse(), 25).rates, ratesOf(season, 25).rates);
  });

  it("count a match from three hours after its kickoff", () => {
    const first = { id: 1, kickoffMs: START, stats: { 109: { goals: 2 } } };
    const goalRateAfter = (ms: number) =>
      ratesOf([first, { id: 2, kickoffMs: START + ms }], 2).rates.players["af-p-109"].goalRate;
    assert.equal(goalRateAfter(3 * HOUR_MS - 1000), 0.34);
    assert.equal(goalRateAfter(3 * HOUR_MS), (2 + 8 * 0.34) / 9);
  });

  it("start again with a new season or another league", () => {
    for (const next of [{ id: 26, season: 2024 }, { id: 26, league: 40 }]) {
      const { rates, hasHistory } = ratesOf([...oneSidedSeason(25), next], 26);
      assert.deepEqual(rates.teamGoals, { home: 1.4, away: 1.4 });
      assert.equal(rates.players["af-p-109"].goalRate, 0.34);
      assert.equal(hasHistory, false);
    }
  });

  it("keep a player's goals for a former club", () => {
    const season = [
      { id: 1, stats: { 109: { goals: 2, assists: 1 } } },
      { id: 2, home: 3, away: 4, transfers: { 309: 109 } },
    ];
    const { goalRate, assistRate } = ratesOf(season, 2).rates.players["af-p-109"];
    assert.equal(goalRate, (2 + 8 * 0.34) / 9);
    assert.equal(assistRate, (1 + 8 * 0.12) / 9);
  });

  it("use the rate of the line for substitutes and ignore players without minutes", () => {
    const { players } = ratesOf([{ id: 1, stats: { 109: { minutes: null } } }, { id: 2 }], 2).rates;
    assert.equal(players["af-p-112"].goalRate, 0.275);
    assert.equal(players["af-p-109"].goalRate, 0.34);
  });

  it("need ten counted matches of both teams for the main group", () => {
    assert.equal(ratesOf(oneSidedSeason(11), 10).hasHistory, false);
    assert.equal(ratesOf(oneSidedSeason(11), 11).hasHistory, true);
    const newcomer = [...oneSidedSeason(12), { id: 13, away: 3 }];
    assert.equal(ratesOf(newcomer, 13).hasHistory, false);
  });

  it("leave out a match without a score from the team totals", () => {
    const season = [...oneSidedSeason(9), { id: 10, score: { home: null, away: null } }, { id: 11 }];
    assert.equal(ratesOf(season, 11).hasHistory, false);
  });
});

describe("skipped matches", () => {
  it("are counted by reason and give no samples", () => {
    const short = rawMatch({ id: 1 });
    short.lineups?.[1].startXI?.pop();
    const result = replaySeason([
      short,
      rawMatch({ id: 2, score: { home: 1, away: 0 } }),
      rawMatch({ id: 3, round: "Relegation Round" }),
      rawMatch({ id: 4 }),
    ]);
    assert.deepEqual(result.skipped, { lineup: 1, unsettled: 1, "not-regular": 1 });
    assert.equal(result.replayed, 1);
    assert.deepEqual(
      [...new Set(result.early["hold-DF-GK"].map(({ matchId }) => matchId))],
      ["af-4"]
    );
  });

  it("add their record to later rates, except play-offs", () => {
    const stats = { 109: { goals: 2 } };
    const goalRateAfter = (spec: Omit<MatchSpec, "id">) =>
      ratesOf([{ id: 1, stats, ...spec }, { id: 2 }], 2).rates.players["af-p-109"].goalRate;
    assert.equal(goalRateAfter({ score: { home: 2, away: 0 } }), (2 + 8 * 0.34) / 9);
    assert.equal(goalRateAfter({ round: "Relegation Round" }), 0.34);
  });
});

describe("trade samples", () => {
  /**
   * Home 109 scores at 20' from 110, and its substitute 112 at 75'. Away 205 is sent off at
   * 50', home 106 booked at 60', and 112 replaces 109 at 70'.
   */
  const events = [
    goal(20, 109, 110),
    card(50, 205, "Red Card"),
    card(60, 106, "Yellow Card"),
    substitution(70, 109, 112),
    goal(75, 112),
  ];
  const replay = (own: ApiFootballRawEvent[], score: { home: number; away: number }) =>
    replaySeason([rawMatch({ id: 1, events: own, score })], EVENTS_ONLY);

  it("cover every check of a match with a goal, a red card, and a substitute", () => {
    const { main, early, neutral } = replay(events, { home: 2, away: 0 });
    for (const samples of [early, neutral]) {
      assertSamples(samples, "hold-ST", [0.08, -0.04]);
      assertSamples(samples, "hold-AM", [0.06, 0.02, -0.04, -0.04]);
      assertSamples(samples, "hold-CM", [-0.005, 0.02, 0.02, -0.04, -0.04, -0.04]);
      assertSamples(samples, "hold-DF-GK", [...times(5, 0.02), ...times(4, -0.04), -0.17]);
      assertSamples(samples, "substitutes", [0.08]);
      assertSamples(samples, "booked", [0.01 / 0.985]);
      assertSamples(samples, "44-HT-back", times(10, 0));
      assertSamples(samples, "44-HT-front", times(12, 0));
      assertSamples(samples, "73-77-back", [...times(5, 0.01 / 1.01), ...times(4, -0.02 / 0.98)]);
      assertSamples(samples, "73-77-front", [
        0.08,
        0.01 / 1.05,
        0.01 / 0.985,
        ...times(3, 0.01 / 1.01),
        ...times(6, -0.02 / 0.98),
      ]);
      assertSamples(samples, "90-FT-back", times(9, 0));
      assertSamples(samples, "90-FT-front", times(12, 0));
      assertSamples(samples, "after-opponent-red", [
        0,
        0.01 / 1.05,
        -0.015 / 1.01,
        ...times(8, 0.01 / 1.01),
      ]);
      assertSamples(samples, "buy-below-minus-10", []);
      assertSamples(samples, "hold-above-plus-10", []);
      assertSamples(samples, "strong-attack", []);
      assertSamples(samples, "weak-attack", []);
      assertSamples(samples, "expected-over-0.5", []);
    }
    assert.ok(Object.values(main).every((samples) => samples.length === 0));
  });

  it("sell at the end of a window, not at full time", () => {
    const inStoppage = { ...goal(45, 109), time: { elapsed: 45, extra: 2 } };
    const late = replay([inStoppage, goal(80, 109)], { home: 2, away: 0 }).early;
    assertSamples(late, "44-HT-back", [...times(5, 0.01), ...times(5, -0.02)]);
    assertSamples(late, "73-77-back", times(10, 0));
  });

  it("count a player from the entry slot until before the exit slot", () => {
    const own = [
      substitution(90, 109, 112),
      goal(90, 112),
    ].map((event, index) => ({ ...event, time: { elapsed: 90, extra: index === 0 ? null : 2 } }));
    const { early } = replay(own, { home: 1, away: 0 });
    assertSamples(early, "90-FT-front", [0.08, ...times(5, 0.01), ...times(6, -0.02)]);
    assertSamples(early, "substitutes", [0.08]);
  });

  it("price the neutral group without the match's rates", () => {
    const { main, neutral } = replaySeason(oneSidedSeason(21).map(rawMatch), REFERENCE_CONFIG);
    const last = (samples: typeof main) =>
      samples["strong-defense"].find(({ matchId }) => matchId === "af-21")?.value ?? NaN;
    assert.ok(last(neutral) > last(main) + 0.005);
  });

  it("take players beyond 10% at 30', half-time, and 60'", () => {
    const goals = [5, 10, 15, 20, 25, 28].map((minute, index) => goal(minute, 109 + (index % 2)));
    const last = goal(70, 209);
    const { early } = replay([...goals, last], { home: 6, away: 1 });
    assertSamples(early, "buy-below-minus-10", [...times(30, 0.01 / 0.88), ...times(3, 0.08 / 0.88)]);
    assertSamples(early, "hold-above-plus-10", times(6, -0.02 / 1.27));
  });

  it("leave out players beyond 10% who are no longer on the pitch", () => {
    const goals = [5, 10, 15, 20, 25, 28].map((minute) => goal(minute, 109));
    const own = [...goals, substitution(40, 109, 112), card(50, 205, "Red Card")];
    const { early } = replay(own, { home: 6, away: 0 });
    // 109 is at the +30% limit at 30' only; 205 is at -12% at 30' and half-time only.
    assertSamples(early, "hold-above-plus-10", [0]);
    assertSamples(early, "buy-below-minus-10", [...times(30, 0), ...times(2, -0.15 / 0.88)]);
  });

  it("give no entry sample to a substitute who leaves in the entry slot", () => {
    for (const leaving of [card(70, 112, "Red Card"), substitution(70, 112, 113)]) {
      const { early } = replay([substitution(70, 109, 112), leaving], { home: 0, away: 0 });
      assertSamples(early, "substitutes", leaving.type === "Card" ? [] : [0]);
    }
  });

  it("give no booked sample to a player who leaves in the slot of the card", () => {
    const yellow = card(60, 106, "Yellow Card");
    for (const leaving of [card(60, 106, "Red Card"), substitution(60, 106, 114)]) {
      assertSamples(replay([yellow, leaving], { home: 0, away: 0 }).early, "booked", []);
    }
  });

  it("ignore a yellow card shown on the bench before the entry", () => {
    const own = [
      card(30, 112, "Yellow Card"),
      substitution(60, 109, 112),
      card(70, 112, "Yellow Card"),
      goal(80, 112),
    ];
    const { early } = replay(own, { home: 1, away: 0 });
    assertSamples(early, "booked", [0.08 / 0.975]);
    assertSamples(early, "after-opponent-red", []);
  });

  it("give no red-card sample when both teams get their first in one slot", () => {
    const both = [card(50, 205, "Red Card"), card(50, 105, "Red Card"), card(70, 206, "Red Card")];
    const { early } = replay(both, { home: 0, away: 0 });
    assertSamples(early, "after-opponent-red", []);
  });

  it("ignore the red card of a player who is not on the pitch", () => {
    const { early } = replay(
      [
        card(10, 112, "Red Card"),
        substitution(30, 107, 114),
        card(40, 107, "Red Card"),
        card(50, 205, "Red Card"),
        goal(60, 109),
      ],
      { home: 1, away: 0 }
    );
    assertSamples(early, "after-opponent-red", [0.08, ...times(10, 0.01)]);
  });

  it("treat a second yellow as a red card", () => {
    const { early } = replay(
      [card(40, 205, "Yellow Card"), card(50, 205, "Yellow Card"), goal(60, 109)],
      { home: 1, away: 0 }
    );
    assertSamples(early, "booked", [-0.15 / 0.975]);
    assertSamples(early, "after-opponent-red", [0.08, ...times(10, 0.01)]);
  });

  it("leave out position checks of a starter without a formation place", () => {
    const item = rawMatch({ id: 1 });
    for (const entry of item.lineups?.[0].startXI ?? []) delete entry.player?.grid;
    const { early } = replaySeason([item], EVENTS_ONLY);
    assert.equal(early["hold-ST"].length, 1);
    assert.equal(early["hold-DF-GK"].length, 5);
    assert.equal(early["44-HT-back"].length, 10);
  });

  it("count a player listed both as a starter and on the bench once", () => {
    const item = rawMatch({ id: 1 });
    item.lineups?.[0].substitutes?.push({ player: { ...named(102), pos: "D" } });
    assert.equal(replaySeason([item], EVENTS_ONLY).early["44-HT-back"].length, 10);
  });

  it("group strong teams, weak teams, and likely scorers by the match's rates", () => {
    const { main, early, neutral, feel, replayed } = replaySeason(
      oneSidedSeason(21).map(rawMatch),
      EVENTS_ONLY
    );
    assert.equal(replayed, 21);
    const of = (samples: typeof main, check: CheckId) =>
      samples[check].filter(({ matchId }) => matchId === "af-21").length;
    for (const samples of [main, neutral]) {
      assert.equal(of(samples, "strong-attack"), 3);
      assert.equal(of(samples, "strong-defense"), 5);
      assert.equal(of(samples, "weak-attack"), 3);
      assert.equal(of(samples, "weak-defense"), 5);
      assert.equal(of(samples, "expected-over-0.5"), 1);
    }
    assert.equal(main["hold-ST"].length, 11 * 2);
    assert.equal(early["hold-ST"].length, 10 * 2);
    assert.equal(neutral["hold-ST"].length, 21 * 2);
    assert.equal(feel.startersMovingOver1Pct, 1);
    assert.equal(feel.attackersAboveBase, 0.5);
    assert.ok(Math.abs(feel.medianAttackerReturn - -0.015) < 1e-9);
  });
});
