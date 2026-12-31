import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import type {
  ApiFootballRawEvent,
  ApiFootballRawFixtureItem,
} from "../src/lib/providers/ApiFootballProvider.ts";
import { parseApiFootballTimeline } from "../src/lib/providers/apiFootballTimeline.ts";

type SampleName =
  | "ownGoalForHome"
  | "ownGoalForAway"
  | "stoppageGoals"
  | "cancelledGoal"
  | "missedPenalty"
  | "secondYellow"
  | "secondYellowInStoppage"
  | "cardAfterLeaving"
  | "wrongEventTeam";

/** Real API-Football responses of season 2023, cut to the events named by the key; names and ids are invented. */
const SAMPLES = JSON.parse(
  fs.readFileSync(new URL("./fixtures/apiFootballEvents.json", import.meta.url), "utf8")
) as Record<SampleName, ApiFootballRawFixtureItem>;

const sample = (name: SampleName) => structuredClone(SAMPLES[name]);
const parse = (name: SampleName) => parseApiFootballTimeline(sample(name));

const HOME = { id: 9001, name: "Home FC" };
const AWAY = { id: 9002, name: "Away FC" };
const player = (id: number) => ({ id, name: `Player ${id}` });

const goal = (
  elapsed: number,
  team: typeof HOME,
  scorerId: number,
  extra: Partial<ApiFootballRawEvent> = {}
): ApiFootballRawEvent => ({
  time: { elapsed, extra: null },
  team,
  player: player(scorerId),
  assist: { id: null, name: null },
  type: "Goal",
  detail: "Normal Goal",
  comments: null,
  ...extra,
});

/** Players 1 and 2 start for home, 11 and 12 for away; 3 and 13 are on the benches. */
function fixture(
  events: ApiFootballRawEvent[],
  score: { home: number | null; away: number | null },
  goals = score
): ApiFootballRawFixtureItem {
  const lineup = (team: typeof HOME, starters: number[], bench: number[]) => ({
    team,
    startXI: starters.map((id) => ({ player: player(id) })),
    substitutes: bench.map((id) => ({ player: player(id) })),
  });
  return {
    fixture: { id: 7, status: { short: "FT", elapsed: 90 } },
    teams: { home: HOME, away: AWAY },
    goals,
    score: { fulltime: score },
    lineups: [lineup(HOME, [1, 2], [3]), lineup(AWAY, [11, 12], [13])],
    events,
  };
}

describe("goals", () => {
  it("gives an own goal to the side that gained it", () => {
    for (const [name, side, scorerId] of [
      ["ownGoalForHome", "HOME", "af-p-3"],
      ["ownGoalForAway", "AWAY", "af-p-2"],
    ] as const) {
      const { scoringTimeline, isSettled } = parse(name);
      const ownGoals = scoringTimeline.filter((entry) => entry.isOwnGoal);
      assert.equal(ownGoals.length, 1);
      assert.equal(ownGoals[0].side, side);
      assert.equal(isSettled, true);
      assert.equal(ownGoals[0].scorerId, scorerId);
      assert.equal(ownGoals[0].assistId, undefined);
    }
  });

  it("places an own goal by the player's lineup, else by the team that gained it", () => {
    const ownGoal = (id: number) => goal(20, HOME, id, { detail: "Own Goal" });
    const side = (event: ApiFootballRawEvent) =>
      parseApiFootballTimeline(fixture([event], { home: 1, away: 0 })).scoringTimeline[0].side;
    assert.equal(side(ownGoal(11)), "HOME");
    assert.equal(side({ ...ownGoal(11), team: AWAY }), "HOME");
    assert.equal(side(ownGoal(99)), "HOME");
  });

  it("keeps an assist with its goal", () => {
    const { scoringTimeline } = parse("missedPenalty");
    assert.deepEqual(
      scoringTimeline.map(({ minute, side, scorerId, assistId }) => ({
        minute,
        side,
        scorerId,
        assistId,
      })),
      [{ minute: 73, side: "HOME", scorerId: "af-p-2", assistId: "af-p-3" }]
    );
  });

  it("keeps stoppage minutes apart from the minute", () => {
    const { scoringTimeline, isSettled } = parse("stoppageGoals");
    assert.deepEqual(
      scoringTimeline.map(({ minute, extraMinute }) => [minute, extraMinute]),
      [
        [29, undefined],
        [45, 4],
        [90, 6],
      ]
    );
    assert.equal(isSettled, true);
    const late = fixture([goal(90, HOME, 1, { time: { elapsed: 90, extra: 9 } })], {
      home: 1,
      away: 0,
    });
    const [entry] = parseApiFootballTimeline(late).scoringTimeline;
    assert.deepEqual([entry.minute, entry.extraMinute], [90, 9]);
  });

  it("leaves out a cancelled goal", () => {
    const { scoringTimeline, isSettled } = parse("cancelledGoal");
    assert.deepEqual(
      scoringTimeline.map(({ minute }) => minute),
      [24, 80]
    );
    assert.equal(isSettled, true);
  });

  it("leaves out missed penalties, extra time, and shootout kicks", () => {
    const events = [
      goal(30, HOME, 1, { detail: "Missed Penalty" }),
      goal(60, HOME, 1),
      goal(97, HOME, 2),
      goal(105, AWAY, 11, { time: { elapsed: 105, extra: 2 } }),
      goal(120, AWAY, 12, {
        time: { elapsed: 120, extra: 1 },
        detail: "Penalty",
        comments: "Penalty Shootout",
      }),
    ];
    const item = fixture(events, { home: 1, away: 0 }, { home: 2, away: 1 });
    const parsed = parseApiFootballTimeline(item);
    assert.deepEqual(
      parsed.scoringTimeline.map(({ minute }) => minute),
      [60]
    );
    assert.deepEqual(parsed.regularScore, { home: 1, away: 0 });
    assert.equal(parsed.isSettled, true);
  });

  it("orders goals by minute and stoppage minute", () => {
    const events = [
      goal(46, HOME, 1),
      goal(45, HOME, 2, { time: { elapsed: 45, extra: 3 } }),
      goal(45, AWAY, 11),
    ];
    assert.deepEqual(
      parseApiFootballTimeline(fixture(events, { home: 2, away: 1 })).scoringTimeline.map(
        ({ minute, extraMinute }) => [minute, extraMinute]
      ),
      [
        [45, undefined],
        [45, 3],
        [46, undefined],
      ]
    );
  });

  it("keeps an entry's id when an earlier goal is removed", () => {
    const events = [goal(10, HOME, 1), goal(50, AWAY, 11), goal(70, HOME, 1), goal(70, HOME, 1)];
    const ids = (list: ApiFootballRawEvent[]) =>
      parseApiFootballTimeline(fixture(list, { home: 3, away: 1 })).scoringTimeline.map(
        ({ id }) => id
      );
    const all = ids(events);
    assert.equal(new Set(all).size, 4);
    assert.deepEqual(ids(events.slice(1)), all.slice(1));
  });
});

describe("settled score", () => {
  it("is unsettled when a goal event is missing or on the other side", () => {
    const events = [goal(10, HOME, 1), goal(50, AWAY, 11)];
    const isSettled = (home: number, away: number) =>
      parseApiFootballTimeline(fixture(events, { home, away })).isSettled;
    assert.equal(isSettled(1, 1), true);
    assert.equal(isSettled(2, 1), false);
    assert.equal(isSettled(2, 0), false);
  });

  it("uses the running score before full time", () => {
    const item = fixture([goal(10, HOME, 1)], { home: null, away: null }, { home: 1, away: 0 });
    const parsed = parseApiFootballTimeline(item);
    assert.deepEqual(parsed.regularScore, { home: 1, away: 0 });
    assert.equal(parsed.isSettled, true);
  });

  it("is unsettled when a score is missing after kickoff", () => {
    const none = { home: null, away: null };
    const parseWith = (
      short: string,
      goals: { home: number | null; away: number | null },
      events: ApiFootballRawEvent[] = []
    ) =>
      parseApiFootballTimeline({
        ...fixture(events, none, goals),
        fixture: { id: 7, status: { short } },
      });
    assert.equal(parseWith("FT", none).isSettled, false);
    assert.equal(parseWith("1H", none).isSettled, false);
    assert.equal(parseWith("2H", { home: 1, away: null }, [goal(10, HOME, 1)]).isSettled, false);
    assert.equal(parseWith("NS", none).isSettled, true);
    assert.equal(parseWith("TBD", none).isSettled, true);
  });

  it("knows the score by status and never takes extra-time goals from the running one", () => {
    const parseWith = (
      short: string,
      goals: { home: number | null; away: number | null },
      fulltime: { home: number | null; away: number | null }
    ) => {
      const { regularScore, isScoreKnown } = parseApiFootballTimeline({
        ...fixture([], fulltime, goals),
        fixture: { id: 7, status: { short } },
      });
      return isScoreKnown ? [regularScore.home, regularScore.away] : null;
    };
    const none = { home: null, away: null };
    const running = { home: 2, away: 1 };
    const regular = { home: 1, away: 1 };
    for (const short of ["1H", "HT", "2H", "INT", "SUSP", "LIVE"]) {
      assert.deepEqual(parseWith(short, running, regular), [2, 1], short);
      assert.equal(parseWith(short, none, regular), null, short);
    }
    for (const short of ["ET", "BT", "P", "AET", "PEN"]) {
      assert.deepEqual(parseWith(short, running, regular), [1, 1], short);
      assert.equal(parseWith(short, running, none), null, short);
      assert.equal(parseWith(short, running, { home: 1, away: null }), null, short);
    }
    assert.deepEqual(parseWith("FT", running, regular), [1, 1]);
    assert.deepEqual(parseWith("FT", running, none), [2, 1]);
    assert.equal(parseWith("FT", none, none), null);
    assert.deepEqual(parseWith("NS", none, none), [0, 0]);
  });

  it("does not guess the side of a goal without a known team or player", () => {
    const unknown = goal(20, HOME, 99, { team: undefined });
    const against = (home: number, away: number) =>
      parseApiFootballTimeline(fixture([unknown], { home, away }));
    assert.deepEqual(against(0, 1).scoringTimeline, []);
    assert.equal(against(0, 1).isSettled, false);
    assert.equal(against(0, 0).isSettled, false);
  });

  it("does not put both lineups on one side when team ids are missing", () => {
    const item = fixture([goal(10, HOME, 1), goal(50, AWAY, 11)], { home: 1, away: 1 });
    const parsed = parseApiFootballTimeline({
      ...item,
      teams: { home: { name: HOME.name }, away: { name: AWAY.name } },
      lineups: item.lineups?.map((lineup) => ({ ...lineup, team: { name: lineup.team?.name } })),
    });
    assert.deepEqual(parsed.scoringTimeline, []);
    assert.equal(parsed.isSettled, false);
  });

  it("reads an own goal whatever its letter case", () => {
    const own = goal(20, HOME, 11, { detail: "Own goal", assist: player(12) });
    const [entry] = parseApiFootballTimeline(fixture([own], { home: 1, away: 0 })).scoringTimeline;
    assert.equal(entry.side, "HOME");
    assert.equal(entry.isOwnGoal, true);
    assert.equal(entry.assistId, undefined);
  });

  it("reads a match before kickoff as 0-0", () => {
    const parsed = parseApiFootballTimeline({
      fixture: { id: 7 },
      goals: { home: null, away: null },
    });
    assert.deepEqual(parsed, {
      scoringTimeline: [],
      events: [],
      regularScore: { home: 0, away: 0 },
      isScoreKnown: true,
      isSettled: true,
    });
  });
});

describe("cards", () => {
  it("keeps both yellows and the red of a second yellow", () => {
    const cards = (name: SampleName) =>
      parse(name).events.map(({ type, minute, extraMinute }) => [type, minute, extraMinute]);
    assert.deepEqual(cards("secondYellow"), [
      ["YELLOW_CARD", 32, undefined],
      ["YELLOW_CARD", 53, undefined],
      ["RED_CARD", 53, undefined],
    ]);
    assert.deepEqual(cards("secondYellowInStoppage"), [
      ["YELLOW_CARD", 45, 5],
      ["YELLOW_CARD", 45, 7],
      ["RED_CARD", 45, 7],
    ]);
  });

  it("reads only known kinds of cards", () => {
    const card = (elapsed: number, detail: string): ApiFootballRawEvent => ({
      time: { elapsed, extra: null },
      team: HOME,
      player: player(1),
      type: "Card",
      detail,
    });
    const events = [
      card(10, "Yellow Card"),
      card(20, "Second Yellow card"),
      card(30, "Red Card"),
      card(40, "Green Card"),
    ];
    assert.deepEqual(
      parseApiFootballTimeline(fixture(events, { home: 0, away: 0 })).events.map(
        ({ type, minute }) => [type, minute]
      ),
      [
        ["YELLOW_CARD", 10],
        ["RED_CARD", 20],
        ["RED_CARD", 30],
      ]
    );
  });

  it("leaves out a card shown outside the match, which has minute -5", () => {
    const { events } = parse("cardAfterLeaving");
    assert.deepEqual(
      events.map(({ type, minute }) => [type, minute]),
      [
        ["YELLOW_CARD", 74],
        ["SUB_OUT", 80],
        ["SUB_IN", 80],
      ]
    );
  });
});

describe("substitutions", () => {
  it("takes the team from the lineup when the event names the other team", () => {
    const { events } = parse("wrongEventTeam");
    const teams = new Map(events.map(({ playerId, teamName }) => [playerId, teamName]));
    for (const [id, team] of [
      ["af-p-1", "Home FC"],
      ["af-p-2", "Home FC"],
      ["af-p-3", "Away FC"],
      ["af-p-6", "Away FC"],
      ["af-p-7", "Home FC"],
    ]) {
      assert.equal(teams.get(id), team);
    }
  });

  it("names no team on a card whose side is unknown", () => {
    const card = { ...goal(20, HOME, 99), team: undefined, type: "Card", detail: "Yellow Card" };
    const [event] = parseApiFootballTimeline(fixture([card], { home: 0, away: 0 })).events;
    assert.equal(event.type, "YELLOW_CARD");
    assert.equal(event.teamName, undefined);
  });

  it("swaps a substitution whose bench player leaves", () => {
    const change = (elapsed: number, out: number, into: number): ApiFootballRawEvent => ({
      time: { elapsed, extra: null },
      team: HOME,
      player: player(out),
      assist: player(into),
      type: "subst",
      detail: "Substitution 1",
    });
    const roles = (events: ApiFootballRawEvent[]) =>
      parseApiFootballTimeline(fixture(events, { home: 0, away: 0 })).events.map(
        ({ type, playerId }) => [type, playerId]
      );
    const expected = [
      ["SUB_OUT", "af-p-1"],
      ["SUB_IN", "af-p-3"],
    ];
    assert.deepEqual(roles([change(60, 1, 3)]), expected);
    assert.deepEqual(roles([change(60, 3, 1)]), expected);
    // A substitute who is replaced later leaves normally.
    assert.deepEqual(roles([change(80, 3, 99), change(60, 1, 3)]), [
      ...expected,
      ["SUB_OUT", "af-p-3"],
      ["SUB_IN", "af-p-99"],
    ]);
  });
});

describe("limits of regular time", () => {
  const withStatus = (
    short: string,
    events: ApiFootballRawEvent[],
    score: { home: number | null; away: number | null },
    goals = score
  ) =>
    parseApiFootballTimeline({
      ...fixture(events, score, goals),
      fixture: { id: 7, status: { short, elapsed: 90 } },
    });
  const minutes = (parsed: ReturnType<typeof parseApiFootballTimeline>) =>
    parsed.scoringTimeline.map(({ minute, extraMinute }) => [minute, extraMinute]);

  it("leaves out the kicks of a shootout right after 90 minutes", () => {
    for (const comments of ["Penalty Shootout", "PENALTY SHOOTOUT"]) {
      const kick = (team: typeof HOME, id: number) => goal(90, team, id, { detail: "Penalty", comments });
      const events = [kick(HOME, 2), kick(AWAY, 12), goal(90, HOME, 1, { time: { elapsed: 90, extra: 3 } })];
      for (const status of ["P", "PEN", "FT"]) {
        const parsed = withStatus(status, events, { home: 1, away: 0 });
        assert.deepEqual(parsed.scoringTimeline.map(({ scorerId }) => scorerId), ["af-p-1"], status);
        assert.equal(parsed.isSettled, true, status);
      }
    }
    const penalty = goal(90, HOME, 1, { detail: "Penalty", comments: null });
    assert.equal(withStatus("FT", [penalty], { home: 1, away: 0 }).scoringTimeline.length, 1);
  });

  it("reads minutes 91 to 95 as stoppage time unless the match went to extra time", () => {
    const events = [goal(92, HOME, 1), goal(95, AWAY, 11), goal(96, AWAY, 11)];
    for (const status of ["2H", "FT", "2h", "AWD"]) {
      assert.deepEqual(minutes(withStatus(status, events, { home: 1, away: 1 })), [[90, 2], [90, 5]], status);
    }
    for (const status of ["ET", "BT", "P", "AET", "PEN", " aet "]) {
      assert.deepEqual(minutes(withStatus(status, events, { home: 0, away: 0 })), [], status);
    }
  });

  it("takes only whole numbers from 0 up as a score", () => {
    for (const bad of [NaN, -1, 1.5, Infinity]) {
      for (const score of [{ home: bad, away: 0 }, { home: 0, away: bad }]) {
        assert.equal(withStatus("2H", [], score).isScoreKnown, false, String(bad));
        const finished = withStatus("FT", [], score, { home: 0, away: 0 });
        assert.deepEqual([finished.isScoreKnown, finished.isSettled], [true, true], String(bad));
      }
    }
  });

  it("reads the status in any letter case and with spaces", () => {
    const parse = (status: string) =>
      withStatus(status, [], { home: 1, away: 0 }, { home: 2, away: 0 }).regularScore.home;
    assert.equal(parse(" 2h "), 2);
    assert.equal(parse("abd"), 2);
    assert.equal(parse("aet"), 1);
    assert.equal(withStatus("ns", [], { home: null, away: null }).isScoreKnown, true);
  });
});
