import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRng } from "../scripts/pricing/gate.ts";
import { resolveMatchFacts, toClientMatch } from "../src/lib/matchFacts.ts";
import type {
  ApiFootballRawEvent,
  ApiFootballRawFixtureItem,
} from "../src/lib/providers/ApiFootballProvider.ts";
import type { Match, PricingClock } from "../src/types/index.ts";
import { referenceMatch } from "./support/matchPricingFixture.ts";

const MINUTE = 60_000;
const START_MS = Date.UTC(2026, 11, 26, 15);
const HOME = { id: 9001, name: "Home FC" };
const AWAY = { id: 9002, name: "Away FC" };
type Score = readonly [number | null, number | null];
type Facts = ReturnType<typeof resolveMatchFacts>;

/** `scorer` 1 to 99 plays for home, 101 and up for away. */
function goal(at: number | [number, number], scorer: number, assist?: number): ApiFootballRawEvent {
  const [elapsed, extra] = Array.isArray(at) ? at : [at, null];
  return {
    time: { elapsed, extra },
    team: scorer > 100 ? AWAY : HOME,
    player: { id: scorer, name: `Player ${scorer}` },
    assist: { id: assist ?? null, name: null },
    type: "Goal",
    detail: "Normal Goal",
  };
}
const card = (at: number, playerId: number, detail = "Red Card"): ApiFootballRawEvent => ({
  ...goal(at, playerId),
  type: "Card",
  detail,
});

interface Snapshot {
  status?: string;
  elapsed?: number | null;
  extra?: number | null;
  goals?: Score;
  fulltime?: Score;
  events?: ApiFootballRawEvent[];
}
const toScore = (score: Score | undefined) => ({
  home: score?.[0] ?? null,
  away: score?.[1] ?? null,
});

function item(minute: number, snapshot: Snapshot): ApiFootballRawFixtureItem {
  return {
    fixture: {
      id: 7,
      status: {
        short: snapshot.status ?? (minute <= 45 ? "1H" : "2H"),
        elapsed: snapshot.elapsed === undefined ? minute : snapshot.elapsed,
        extra: snapshot.extra ?? null,
      },
    },
    teams: { home: HOME, away: AWAY },
    goals: toScore(snapshot.goals),
    score: { fulltime: toScore(snapshot.fulltime) },
    events: snapshot.events ?? [],
  };
}

/** One match whose stored state passes from snapshot to snapshot; `at` is minutes since the start. */
function createGame() {
  let stored: Match | null = null;
  return {
    at(minute: number, snapshot: Snapshot): Facts {
      const facts = resolveMatchFacts(stored, item(minute, snapshot), START_MS + minute * MINUTE);
      stored = { ...referenceMatch(), ...{ scoringTimeline: undefined }, ...facts };
      return facts;
    },
  };
}

/** Each goal as `minute scorer`, `?` for an inferred one. */
const goalsOf = (facts: Facts) =>
  facts.pricingFacts?.scoringTimeline.map(
    ({ minute, extraMinute, scorerId, isInferred, side }) =>
      `${minute}${extraMinute ? `+${extraMinute}` : ""} ${isInferred ? `?${side}` : scorerId?.slice(5)}`
  );
const redCards = (facts: Facts) =>
  facts.pricingFacts?.events.filter(({ type }) => type === "RED_CARD").length;
const since = (minute: number) => START_MS + minute * MINUTE;

describe("score and clock by status", () => {
  const clockOf = (snapshot: Snapshot, minute = 60): PricingClock | undefined =>
    createGame().at(minute, { goals: [0, 0], fulltime: [0, 0], ...snapshot }).pricingFacts?.clock;

  it("reads the running halves", () => {
    assert.deepEqual(clockOf({}, 30), { phase: "1H", minute: 30 });
    assert.deepEqual(clockOf({ extra: 2 }, 45), { phase: "1H", minute: 45, stoppageMinute: 2 });
    assert.deepEqual(clockOf({ status: "1H", elapsed: 47 }), { phase: "1H", minute: 45 });
    assert.deepEqual(clockOf({ status: "HT", extra: 4 }, 45), { phase: "HT", minute: 45 });
    assert.deepEqual(clockOf({}, 60), { phase: "2H", minute: 60 });
    assert.deepEqual(clockOf({ extra: 6 }, 90), { phase: "2H", minute: 90, stoppageMinute: 6 });
  });

  it("ends the clock with regular time", () => {
    for (const status of ["ET", "BT", "P", "AET", "PEN", "FT"]) {
      assert.deepEqual(clockOf({ status, elapsed: 105 }), { phase: "FT", minute: 90 }, status);
    }
  });

  it("uses the running score while live, not the full-time one", () => {
    for (const status of ["1H", "HT", "2H", "INT", "SUSP"]) {
      const facts = createGame().at(40, {
        status,
        goals: [1, 0],
        fulltime: [0, 0],
        events: [goal(10, 9)],
      });
      assert.deepEqual(facts.pricingFacts?.score, { home: 1, away: 0 }, status);
      assert.equal(facts.unsettled, undefined, status);
    }
  });

  it("keeps the last clock of an interrupted match", () => {
    for (const status of ["INT", "SUSP", "LIVE"]) {
      const game = createGame();
      game.at(30, { goals: [0, 0] });
      const paused = game.at(50, { status, elapsed: 33, goals: [0, 0] });
      assert.deepEqual(paused.pricingFacts?.clock, { phase: "1H", minute: 30 }, status);
      assert.deepEqual(clockOf({ status, elapsed: 45 }), { phase: "1H", minute: 45 }, status);
      assert.deepEqual(clockOf({ status, elapsed: 46 }), { phase: "2H", minute: 46 }, status);
    }
  });

  it("keeps the last minute of the half when the provider sends none", () => {
    const game = createGame();
    game.at(30, { goals: [0, 0] });
    const next = game.at(31, { elapsed: null, goals: [0, 0] });
    assert.deepEqual(next.pricingFacts?.clock, { phase: "1H", minute: 30 });
    const second = game.at(50, { elapsed: null, goals: [0, 0] });
    assert.deepEqual(second.pricingFacts?.clock, { phase: "2H", minute: 46 });
  });

  it("uses the full-time score after regular time, and the running one only for FT", () => {
    const events = [goal(10, 9), goal(105, 9)];
    for (const status of ["ET", "BT", "P", "AET", "PEN", "FT"]) {
      const facts = createGame().at(110, { status, goals: [2, 0], fulltime: [1, 0], events });
      assert.deepEqual(goalsOf(facts), ["10 9"], status);
      assert.deepEqual(facts.pricingFacts?.score, { home: 1, away: 0 }, status);
    }
    const finished = createGame().at(110, { status: "FT", goals: [1, 0], events });
    assert.deepEqual(finished.pricingFacts?.score, { home: 1, away: 0 });
    const extraTime = createGame().at(110, { status: "ET", goals: [2, 0], events });
    assert.equal(extraTime.pricingFacts, undefined);
    assert.equal(extraTime.unsettled?.isScoreMissing, true);
  });

  it("keeps a stored 1-1 through extra time without a full-time score", () => {
    const game = createGame();
    const events = [goal(10, 9), goal(20, 109)];
    game.at(89, { goals: [1, 1], events });
    const extra = game.at(105, {
      status: "ET",
      goals: [2, 1],
      events: [...events, goal(105, 9)],
    });
    assert.deepEqual(extra.pricingFacts?.score, { home: 1, away: 1 });
    assert.deepEqual(goalsOf(extra), ["10 9", "20 109"]);
    assert.equal(extra.unsettled, undefined);
  });

  it("closes a match without a score on the stored one when its goals agree", () => {
    for (const status of ["ET", "BT", "P", "AET", "PEN", "FT"]) {
      const game = createGame();
      const events = [goal(10, 9), goal(20, 109)];
      game.at(89, { goals: [1, 1], events });
      const over = game.at(120, { status, events: [...events, card(90, 101), goal(105, 9)] });
      assert.deepEqual(over.pricingFacts?.score, { home: 1, away: 1 }, status);
      assert.deepEqual(over.pricingFacts?.clock, { phase: "FT", minute: 90 }, status);
      assert.deepEqual(goalsOf(over), ["10 9", "20 109"], status);
      assert.equal(redCards(over), 1, status);
      assert.equal(over.unsettled, undefined, status);
    }
  });

  it("does not ignore a late goal because the stored score is older", () => {
    for (const status of ["ET", "BT", "P", "AET", "PEN", "FT"]) {
      const game = createGame();
      const first = [goal(10, 9), goal(20, 109)];
      const all = [...first, goal([90, 2], 8)];
      const stored = game.at(89, { goals: [1, 1], events: first });
      for (const minute of [96, 97]) {
        const over = game.at(minute, { status, events: all });
        assert.deepEqual(over.pricingFacts, stored.pricingFacts, status);
        const isFinished = ["AET", "PEN", "FT"].includes(status);
        assert.equal(over.unsettled?.isScoreMissing, isFinished ? undefined : true, status);
      }
      const known = game.at(98, { status, goals: [2, 1], fulltime: [2, 1], events: all });
      assert.deepEqual(goalsOf(known), ["10 9", "20 109", "90+2 8"], status);
      assert.equal(known.pricingFacts?.ignoredGoalIds, undefined, status);
    }
  });

  it("does not ignore a waiting goal when a finished match repeats without a score", () => {
    for (const status of ["AET", "PEN", "FT"]) {
      const game = createGame();
      const all = [goal(10, 9), goal(88, 8)];
      const stored = game.at(87, { goals: [1, 0], events: all.slice(0, 1) });
      assert.ok(game.at(89, { goals: [1, 0], events: all }).unsettled, status);
      for (const minute of [120, 121]) {
        const over = game.at(minute, { status, events: all });
        assert.deepEqual(over.pricingFacts, stored.pricingFacts, status);
        assert.equal(over.unsettled, undefined, status);
      }
      const known = game.at(122, { status, goals: [2, 0], fulltime: [2, 0], events: all });
      assert.deepEqual(goalsOf(known), ["10 9", "88 8"], status);
    }
  });

  it("does not drop a goal that was waiting when extra time began", () => {
    const game = createGame();
    const first = [goal(10, 9), goal(20, 109), goal(30, 109)];
    game.at(80, { goals: [1, 2], events: first });
    game.at(89, { goals: [2, 2], events: first });
    const all = [...first, goal(89, 9)];
    const extra = game.at(95, { status: "ET", goals: [2, 2], events: all });
    assert.equal(extra.unsettled?.isScoreMissing, true);
    const known = game.at(97, { status: "ET", goals: [2, 2], fulltime: [2, 2], events: all });
    assert.deepEqual(goalsOf(known), ["10 9", "20 109", "30 109", "89 9"]);
    assert.equal(known.unsettled, undefined);
  });

  it("reads nothing before kickoff, and ends a wait when the match is called off", () => {
    for (const status of ["NS", "TBD", "PST", "CANC", "ABD", "AWD", "WO"]) {
      // `ABD` with a minute was abandoned after kickoff.
      const elapsed = status === "ABD" ? null : undefined;
      assert.deepEqual(createGame().at(1, { status, elapsed, goals: [3, 0] }), {}, status);
      const game = createGame();
      const stored = game.at(20, { goals: [1, 0], events: [goal(10, 9)] });
      game.at(30, { goals: [2, 0], events: [goal(10, 9)] });
      const after = game.at(40, { status, elapsed, goals: [3, 0] });
      assert.deepEqual(after.pricingFacts, stored.pricingFacts, status);
      assert.equal(after.haltedAtMs, stored.haltedAtMs, status);
      assert.equal("unsettled" in after, false, status);
    }
  });
});

describe("transitions", () => {
  it("settles at once when goals and score agree", () => {
    const facts = createGame().at(30, { goals: [1, 0], events: [goal(29, 9)] });
    assert.deepEqual(goalsOf(facts), ["29 9"]);
    assert.equal("unsettled" in facts, false);
  });

  it("keeps the stored facts whole while a goal is missing", () => {
    const game = createGame();
    const before = game.at(29, { goals: [0, 0] });
    const waiting = game.at(30, { goals: [1, 0], events: [card(30, 101)] });
    assert.deepEqual(waiting.pricingFacts, before.pricingFacts);
    assert.deepEqual(waiting.unsettled, {
      sinceMs: since(30),
      difference: { home: 1, away: 0 },
      seen: [{ side: "HOME", clock: { phase: "1H", minute: 30 } }],
    });
  });

  it("has no facts until a first response settles", () => {
    const game = createGame();
    const first = game.at(30, { goals: [1, 0] });
    assert.equal("pricingFacts" in first, false);
    assert.equal("haltedAtMs" in first, false);
    assert.deepEqual(goalsOf(game.at(35, { goals: [1, 0] })), ["30 ?HOME"]);
  });

  it("lets the score win after exactly 5 minutes", () => {
    const run = (waitMs: number) => {
      const stored = {
        ...referenceMatch(),
        ...resolveMatchFacts(null, item(30, { goals: [0, 1] }), START_MS),
      };
      return resolveMatchFacts(stored, item(35, { goals: [0, 1] }), START_MS + waitMs);
    };
    assert.ok(run(5 * MINUTE - 1).unsettled);
    assert.deepEqual(goalsOf(run(5 * MINUTE)), ["30 ?AWAY"]);
    assert.equal(run(5 * MINUTE).unsettled, undefined);
  });

  it("starts the 5 minutes again only when the difference changes", () => {
    const game = createGame();
    game.at(29, { goals: [0, 0] });
    game.at(30, { goals: [1, 0] });
    assert.equal(game.at(32, { goals: [1, 0] }).unsettled?.sinceMs, since(30));
    assert.equal(game.at(33, { goals: [1, 1] }).unsettled?.sinceMs, since(33));
    assert.ok(game.at(37, { goals: [1, 1] }).unsettled);
    assert.deepEqual(goalsOf(game.at(38, { goals: [1, 1] })), ["30 ?HOME", "33 ?AWAY"]);
  });

  it("does not wait once regular time is over", () => {
    for (const status of ["FT", "ET", "PEN"]) {
      const game = createGame();
      game.at(60, { goals: [0, 0] });
      game.at(88, { goals: [1, 0] });
      const ended = game.at(89, { status, goals: [1, 0], fulltime: [1, 0] });
      assert.deepEqual(goalsOf(ended), ["88 ?HOME"], status);
      assert.equal(ended.unsettled, undefined);
    }
  });

  it("removes inferred goals before it ignores listed ones, latest first", () => {
    const game = createGame();
    const events = [goal(10, 9), goal(20, 8)];
    game.at(21, { goals: [2, 0], events });
    game.at(30, { goals: [4, 0], events });
    assert.deepEqual(goalsOf(game.at(35, { goals: [4, 0], events })), [
      "10 9",
      "20 8",
      "30 ?HOME",
      "30 ?HOME",
    ]);
    game.at(36, { goals: [1, 0], events });
    const settled = game.at(41, { goals: [1, 0], events });
    assert.deepEqual(goalsOf(settled), ["10 9"]);
    assert.equal(settled.pricingFacts?.ignoredGoalIds?.length, 1);
    assert.match(settled.pricingFacts?.ignoredGoalIds?.[0] ?? "", /-20-/);
  });

  it("waits without an end while the score is missing", () => {
    const game = createGame();
    const before = game.at(20, { goals: [0, 0] });
    const missing = {
      sinceMs: since(21),
      difference: { home: 0, away: 0 },
      seen: [],
      isScoreMissing: true,
    };
    assert.deepEqual(game.at(21, {}).unsettled, missing);
    const later = game.at(40, { goals: [1, null] });
    assert.deepEqual(later.unsettled, missing);
    assert.deepEqual(later.pricingFacts, before.pricingFacts);
    assert.equal(game.at(41, { goals: [0, 0] }).unsettled, undefined);
  });

  it("keeps a wait through a missing score", () => {
    const game = createGame();
    game.at(29, { goals: [0, 0] });
    game.at(30, { goals: [1, 0] });
    assert.deepEqual(game.at(32, {}).unsettled, {
      sinceMs: since(30),
      difference: { home: 1, away: 0 },
      seen: [{ side: "HOME", clock: { phase: "1H", minute: 30 } }],
      isScoreMissing: true,
    });
    const back = game.at(33, { goals: [1, 0] });
    assert.equal(back.unsettled?.sinceMs, since(30));
    assert.equal(back.unsettled && "isScoreMissing" in back.unsettled, false);
    assert.deepEqual(goalsOf(game.at(35, { goals: [1, 0] })), ["30 ?HOME"]);
  });

  it("ends a wait when a finished match has no score", () => {
    for (const status of ["FT", "AET", "PEN"]) {
      const game = createGame();
      const before = game.at(80, { goals: [0, 0] });
      game.at(88, { goals: [1, 0] });
      const ended = game.at(95, { status });
      assert.deepEqual(ended.pricingFacts, before.pricingFacts, status);
      assert.equal("unsettled" in ended, false);
      assert.deepEqual(createGame().at(95, { status }), {});
    }
  });

  it("changes nothing when a snapshot repeats", () => {
    const game = createGame();
    const snapshot = { goals: [2, 0], events: [goal(10, 9), goal(20, 109)] } as const;
    const send = (minute: number) =>
      game.at(minute, { ...snapshot, elapsed: 30, events: [...snapshot.events] });
    send(30);
    const settled = send(35);
    assert.deepEqual(goalsOf(settled), ["10 9", "30 ?HOME"]);
    assert.deepEqual(send(36), settled);
    assert.deepEqual(send(40), settled);
  });
});

describe("sequences", () => {
  /** 1-0 without an event at 30', settled at 35'. */
  const withInferredGoal = () => {
    const game = createGame();
    game.at(29, { goals: [0, 0] });
    game.at(30, { goals: [1, 0] });
    game.at(35, { goals: [1, 0] });
    return game;
  };

  it("still takes cards and minutes beside an inferred goal", () => {
    const facts = withInferredGoal().at(38, { goals: [1, 0], events: [card(38, 101)] });
    assert.equal(redCards(facts), 1);
    assert.equal(facts.pricingFacts?.clock.minute, 38);
    assert.equal(facts.unsettled, undefined);
  });

  it("infers a second goal without adding a third", () => {
    const game = withInferredGoal();
    assert.equal(game.at(40, { goals: [2, 0] }).unsettled?.sinceMs, since(40));
    assert.deepEqual(goalsOf(game.at(45, { goals: [2, 0] })), ["30 ?HOME", "40 ?HOME"]);
  });

  it("gives an inferred goal its late scorer at once", () => {
    const facts = withInferredGoal().at(37, { goals: [1, 0], events: [goal(30, 9)] });
    assert.deepEqual(goalsOf(facts), ["30 9"]);
    assert.equal(facts.unsettled, undefined);
  });

  it("gives the first goal its scorer while the second one waits", () => {
    const game = withInferredGoal();
    game.at(40, { goals: [2, 0] });
    const waiting = game.at(42, { goals: [2, 0], events: [goal(30, 9)] });
    assert.equal(waiting.unsettled?.sinceMs, since(40));
    const settled = game.at(45, { goals: [2, 0], events: [goal(30, 9)] });
    assert.deepEqual(goalsOf(settled), ["30 9", "40 ?HOME"]);
  });

  it("keeps the first inferred goal when the second scorer arrives", () => {
    const game = withInferredGoal();
    game.at(40, { goals: [2, 0] });
    const facts = game.at(42, { goals: [2, 0], events: [goal(40, 9)] });
    assert.deepEqual(goalsOf(facts), ["30 ?HOME", "40 9"]);
    assert.equal(facts.unsettled, undefined);
  });

  it("keeps an inferred goal beside a new goal that comes with its score", () => {
    const facts = withInferredGoal().at(50, { goals: [2, 0], events: [goal(50, 9)] });
    assert.deepEqual(goalsOf(facts), ["30 ?HOME", "50 9"]);
    assert.equal(facts.unsettled, undefined);
  });

  it("does not give an inferred goal the scorer of a later goal listed before its score", () => {
    const game = withInferredGoal();
    const early = game.at(50, { goals: [1, 0], events: [goal(50, 9)] });
    assert.deepEqual(goalsOf(early), ["30 ?HOME"]);
    assert.deepEqual(early.unsettled?.difference, { home: -1, away: 0 });
    const settled = game.at(51, { goals: [2, 0], events: [goal(50, 9)] });
    assert.deepEqual(goalsOf(settled), ["30 ?HOME", "50 9"]);
    assert.equal(settled.unsettled, undefined);
  });

  it("allows a scorer up to two minutes after the score was seen", () => {
    const at = (minute: number) =>
      withInferredGoal().at(40, { goals: [1, 0], events: [goal(minute, 9)] });
    assert.deepEqual(goalsOf(at(32)), ["32 9"]);
    assert.ok(at(33).unsettled);
  });

  it("gives a goal first seen at half-time its stoppage-time scorer", () => {
    const game = createGame();
    game.at(44, { goals: [0, 0] });
    game.at(48, { status: "HT", elapsed: 45, extra: 4, goals: [1, 0] });
    const inferred = game.at(53, { status: "HT", elapsed: 45, extra: 4, goals: [1, 0] });
    assert.deepEqual(goalsOf(inferred), ["45+4 ?HOME"]);
    const listed = game.at(54, { status: "HT", elapsed: 45, goals: [1, 0], events: [goal([45, 4], 9)] });
    assert.deepEqual(goalsOf(listed), ["45+4 9"]);
    assert.equal(listed.unsettled, undefined);
  });

  it("lets a clock that stood at 45 take any stoppage-time scorer, but none of the second half", () => {
    const withGoalAtHalfTime = () => {
      const game = createGame();
      game.at(44, { goals: [0, 0] });
      game.at(48, { status: "HT", elapsed: 45, goals: [1, 0] });
      const inferred = game.at(53, { status: "HT", elapsed: 45, goals: [1, 0] });
      assert.deepEqual(goalsOf(inferred), ["45 ?HOME"]);
      return game;
    };
    const late = withGoalAtHalfTime().at(54, {
      status: "HT",
      elapsed: 45,
      goals: [1, 0],
      events: [goal([45, 9], 9)],
    });
    assert.deepEqual(goalsOf(late), ["45+9 9"]);
    assert.equal(late.unsettled, undefined);
    const secondHalf = withGoalAtHalfTime().at(64, { elapsed: 46, goals: [1, 0], events: [goal(46, 9)] });
    assert.deepEqual(goalsOf(secondHalf), ["45 ?HOME"]);
    assert.deepEqual(secondHalf.unsettled?.difference, { home: -1, away: 0 });
  });

  it("keeps first-half stoppage apart from the second half", () => {
    const game = createGame();
    const first = goal([45, 3], 9);
    game.at(46, { elapsed: 45, extra: 3, status: "1H", goals: [1, 0], events: [first] });
    game.at(62, { elapsed: 47, goals: [2, 0], events: [first] });
    const settled = game.at(67, { elapsed: 52, goals: [2, 0], events: [first] });
    assert.deepEqual(goalsOf(settled), ["45+3 9", "47 ?HOME"]);
    // Both goals get another scorer; each stays on its own goal.
    const corrected = game.at(68, {
      elapsed: 53,
      goals: [2, 0],
      events: [goal([45, 3], 8)],
    });
    assert.deepEqual(goalsOf(corrected), ["45+3 8", "47 ?HOME"]);
  });

  it("lets a clock that stood at 90 take any stoppage-time scorer", () => {
    const game = createGame();
    game.at(90, { goals: [1, 0] });
    assert.deepEqual(goalsOf(game.at(95, { elapsed: 90, goals: [1, 0] })), ["90 ?HOME"]);
    const listed = game.at(98, { elapsed: 90, goals: [1, 0], events: [goal([90, 7], 9)] });
    assert.deepEqual(goalsOf(listed), ["90+7 9"]);
    assert.equal(listed.unsettled, undefined);
  });

  it("does not give a goal seen at 45+1 the scorer of 45+6", () => {
    const game = createGame();
    game.at(46, { status: "1H", elapsed: 45, extra: 1, goals: [1, 0] });
    game.at(51, { status: "1H", elapsed: 45, extra: 6, goals: [1, 0] });
    const facts = game.at(52, {
      status: "1H",
      elapsed: 45,
      extra: 7,
      goals: [1, 0],
      events: [goal([45, 6], 9)],
    });
    assert.deepEqual(goalsOf(facts), ["45+1 ?HOME"]);
    assert.deepEqual(facts.unsettled?.difference, { home: -1, away: 0 });
  });

  it("gives inferred goals a usable minute at kickoff and at full time", () => {
    const game = createGame();
    game.at(0, { goals: [1, 0] });
    assert.deepEqual(goalsOf(game.at(5, { goals: [1, 0] })), ["1 ?HOME"]);
    game.at(96, { elapsed: 90, extra: 6, goals: [1, 0] });
    const finished = game.at(110, { status: "FT", goals: [1, 1] });
    assert.deepEqual(goalsOf(finished), ["1 ?HOME", "90+6 ?AWAY"]);
  });

  it("gives every inferred goal its own id, also in the same minute", () => {
    const game = createGame();
    game.at(45, { goals: [2, 0] });
    game.at(50, { status: "1H", elapsed: 45, goals: [2, 0] });
    game.at(51, { status: "HT", elapsed: 45, goals: [3, 0] });
    const facts = game.at(56, { status: "HT", elapsed: 45, goals: [3, 0] });
    assert.deepEqual(goalsOf(facts), ["45 ?HOME", "45 ?HOME", "45 ?HOME"]);
    assert.equal(new Set(facts.pricingFacts?.scoringTimeline.map(({ id }) => id)).size, 3);
  });

  it("gives two inferred goals two scorers that are both closest to the first one", () => {
    const game = createGame();
    game.at(30, { goals: [1, 0] });
    game.at(35, { goals: [1, 0] });
    game.at(40, { goals: [2, 0] });
    assert.deepEqual(goalsOf(game.at(45, { goals: [2, 0] })), ["30 ?HOME", "40 ?HOME"]);
    const events = [goal(29, 9), goal(30, 8)];
    const listed = game.at(46, { goals: [2, 0], events });
    assert.deepEqual(goalsOf(listed), ["29 9", "30 8"]);
    assert.equal(listed.unsettled, undefined);
  });

  it("keeps an inferred goal beside a listed one of the same minute", () => {
    const game = createGame();
    game.at(30, { goals: [2, 0], events: [goal(30, 9)] });
    game.at(35, { goals: [2, 0], events: [goal(30, 9)] });
    const facts = game.at(36, { goals: [2, 0], events: [goal(30, 9)] });
    assert.deepEqual(goalsOf(facts), ["30 9", "30 ?HOME"]);
    assert.equal(facts.unsettled, undefined);
  });

  it("removes the later of two inferred goals when the score falls", () => {
    const game = createGame();
    game.at(20, { goals: [1, 0] });
    game.at(25, { goals: [1, 0] });
    game.at(30, { goals: [2, 0] });
    game.at(35, { goals: [2, 0] });
    game.at(36, { goals: [1, 0] });
    assert.deepEqual(goalsOf(game.at(41, { goals: [1, 0] })), ["20 ?HOME"]);
  });

  it("waits when a goal is listed for the wrong side", () => {
    const facts = createGame().at(20, { goals: [1, 0], events: [goal(20, 109)] });
    assert.deepEqual(facts.unsettled?.difference, { home: 1, away: -1 });
  });

  it("keeps a corrected scorer on the own goal beside an inferred one", () => {
    const game = createGame();
    game.at(21, { goals: [1, 0], events: [goal(20, 9)] });
    game.at(30, { goals: [2, 0], events: [goal(20, 9)] });
    game.at(35, { goals: [2, 0], events: [goal(20, 9)] });
    const facts = game.at(36, { goals: [2, 0], events: [goal(20, 8)] });
    assert.deepEqual(goalsOf(facts), ["20 8", "30 ?HOME"]);
    assert.equal(facts.unsettled, undefined);
  });

  it("keeps a goal whose event disappears while the score stands, without its scorer", () => {
    const game = createGame();
    game.at(21, { goals: [1, 0], events: [goal(20, 9)] });
    assert.ok(game.at(25, { goals: [1, 0] }).unsettled);
    assert.deepEqual(goalsOf(game.at(30, { goals: [1, 0] })), ["20 ?HOME"]);
  });

  describe("cancelled goals", () => {
    /** The 20' goal is cancelled at 22' but still listed, so it is ignored at 27'. */
    const withIgnoredGoal = () => {
      const game = createGame();
      game.at(21, { goals: [1, 0], events: [goal(20, 9)] });
      game.at(22, { goals: [0, 0], events: [goal(20, 9)] });
      assert.deepEqual(goalsOf(game.at(27, { goals: [0, 0], events: [goal(20, 9)] })), []);
      return game;
    };

    it("does not bring an ignored goal back for a new goal of the same side", () => {
      const game = withIgnoredGoal();
      const old = goal(20, 9);
      game.at(60, { goals: [1, 0], events: [old] });
      assert.deepEqual(goalsOf(game.at(65, { goals: [1, 0], events: [old] })), ["60 ?HOME"]);
      const named = game.at(66, { goals: [1, 0], events: [old, goal(60, 8)] });
      assert.deepEqual(goalsOf(named), ["60 8"]);
      assert.equal(named.unsettled, undefined);
    });

    it("does not bring an ignored goal back for a goal of the other side", () => {
      const game = withIgnoredGoal();
      const facts = game.at(60, { goals: [0, 1], events: [goal(20, 9), goal(60, 109)] });
      assert.deepEqual(goalsOf(facts), ["60 109"]);
      game.at(70, { goals: [0, 2], events: [goal(20, 9), goal(60, 109)] });
      assert.deepEqual(
        goalsOf(game.at(75, { goals: [0, 2], events: [goal(20, 9), goal(60, 109)] })),
        ["60 109", "70 ?AWAY"]
      );
    });

    it("keeps ignoring a goal that leaves the list for a while", () => {
      const game = withIgnoredGoal();
      game.at(28, { goals: [0, 0] });
      const facts = game.at(29, { goals: [0, 0], events: [goal(20, 9)] });
      assert.deepEqual(goalsOf(facts), []);
      assert.equal(facts.unsettled, undefined);
    });

    /** 15' is cancelled but listed, 16' stands: the later one is ignored first. */
    const withWrongGoalIgnored = () => {
      const game = createGame();
      const both = [goal(15, 9), goal(16, 8)];
      game.at(17, { goals: [2, 0], events: both });
      game.at(18, { goals: [1, 0], events: both });
      assert.deepEqual(goalsOf(game.at(23, { goals: [1, 0], events: both })), ["15 9"]);
      return game;
    };

    it("brings an ignored goal back when the provider removes the other one", () => {
      const game = withWrongGoalIgnored();
      const facts = game.at(24, { goals: [1, 0], events: [goal(16, 8)] });
      assert.deepEqual(goalsOf(facts), ["16 8"]);
      assert.equal(facts.unsettled, undefined);
      assert.equal(facts.pricingFacts?.ignoredGoalIds, undefined);
    });

    it("also does so when a new goal arrives in the same snapshot", () => {
      const game = withWrongGoalIgnored();
      const facts = game.at(60, { goals: [2, 0], events: [goal(16, 8), goal(60, 7)] });
      assert.deepEqual(goalsOf(facts), ["16 8", "60 7"]);
      assert.equal(facts.unsettled, undefined);
    });

    it("brings the latest of several ignored goals back", () => {
      const game = createGame();
      const all = [goal(10, 9), goal(15, 8), goal(20, 7)];
      game.at(21, { goals: [1, 0], events: all });
      assert.deepEqual(goalsOf(game.at(26, { goals: [1, 0], events: all })), ["10 9"]);
      const facts = game.at(27, { goals: [1, 0], events: all.slice(1) });
      assert.deepEqual(goalsOf(facts), ["20 7"]);
      assert.equal(facts.pricingFacts?.ignoredGoalIds?.length, 1);
    });

    it("brings none back when the score falls with the removed goal", () => {
      const facts = withWrongGoalIgnored().at(24, { goals: [0, 0], events: [goal(16, 8)] });
      assert.deepEqual(goalsOf(facts), []);
      assert.equal(facts.unsettled, undefined);
    });

    it("does not when the stored goal got another scorer and a later minute", () => {
      const game = withWrongGoalIgnored();
      const facts = game.at(60, { goals: [2, 0], events: [goal(16, 8), goal(19, 7)] });
      assert.deepEqual(facts.unsettled?.difference, { home: 1, away: 0 });
    });

    it("does not when the stored goal only got another scorer", () => {
      const game = withWrongGoalIgnored();
      const facts = game.at(60, { goals: [2, 0], events: [goal(15, 7), goal(16, 8)] });
      assert.deepEqual(facts.unsettled?.difference, { home: 1, away: 0 });
    });

    it("follows a goal listed before its score, its cancellation, and a new goal", () => {
      const game = createGame();
      game.at(19, { goals: [0, 0] });
      assert.deepEqual(game.at(20, { goals: [0, 0], events: [goal(20, 9)] }).unsettled?.difference, {
        home: -1,
        away: 0,
      });
      assert.deepEqual(goalsOf(game.at(21, { goals: [1, 0], events: [goal(20, 9)] })), ["20 9"]);
      assert.ok(game.at(22, { goals: [0, 0], events: [goal(20, 9)] }).unsettled);
      const cancelled = game.at(23, { goals: [0, 0] });
      assert.deepEqual(goalsOf(cancelled), []);
      assert.equal(cancelled.unsettled, undefined);
      const next = game.at(30, { goals: [1, 0], events: [goal(30, 8)] });
      assert.deepEqual(goalsOf(next), ["30 8"]);
    });

    it("forgets a score that falls back before it settles", () => {
      const game = createGame();
      game.at(29, { goals: [0, 0] });
      game.at(30, { goals: [1, 0] });
      const back = game.at(32, { goals: [0, 0] });
      assert.deepEqual(goalsOf(back), []);
      assert.equal(back.unsettled, undefined);
      game.at(40, { goals: [1, 0] });
      assert.deepEqual(goalsOf(game.at(45, { goals: [1, 0] })), ["40 ?HOME"]);
    });

    it("gives a goal the minute of its last increase when the score fell in between", () => {
      const game = createGame();
      game.at(20, { goals: [1, 0] });
      game.at(22, { goals: [2, 0] });
      game.at(23, { goals: [1, 0] });
      game.at(26, { goals: [2, 0] });
      assert.deepEqual(goalsOf(game.at(31, { goals: [2, 0] })), ["20 ?HOME", "26 ?HOME"]);
    });

    it("drops the latest seen goal first", () => {
      const game = createGame();
      game.at(29, { goals: [0, 0] });
      game.at(30, { goals: [1, 0] });
      game.at(33, { goals: [2, 0] });
      game.at(34, { goals: [1, 0] });
      assert.deepEqual(goalsOf(game.at(39, { goals: [1, 0] })), ["30 ?HOME"]);
    });
  });
});

describe("halts and detection times", () => {
  const halt = (before: ApiFootballRawEvent[], after: ApiFootballRawEvent[], status?: string) => {
    const count = (events: ApiFootballRawEvent[], isHome: boolean) =>
      events.filter(({ type, team }) => type === "Goal" && (team?.id === HOME.id) === isHome).length;
    const score = (events: ApiFootballRawEvent[]): Score => [
      count(events, true),
      count(events, false),
    ];
    const game = createGame();
    const first = game.at(30, { goals: score(before), events: before });
    const second = game.at(40, {
      goals: score(after),
      fulltime: score(after),
      events: after,
      status,
    });
    assert.equal(second.unsettled, undefined);
    return second.haltedAtMs === since(40) ? "now" : second.haltedAtMs === first.haltedAtMs && "kept";
  };

  it("halts for goals and red cards that are added, removed, or changed", () => {
    const base = [goal(10, 9, 7)];
    for (const [name, after] of [
      ["goal added", [...base, goal(39, 109)]],
      ["goal removed", []],
      ["other side", [goal(10, 109)]],
      ["other scorer", [goal(10, 8, 7)]],
      ["other assist", [goal(10, 9, 6)]],
      ["assist added", [goal(10, 9)]],
      ["red card added", [...base, card(35, 101)]],
    ] as const) {
      assert.equal(halt(base, [...after]), "now", name);
    }
    assert.equal(halt([card(20, 101)], []), "now", "red card removed");
    assert.equal(halt([card(20, 101)], [card(20, 102)]), "now", "red card for another player");
  });

  it("halts for corrections that keep the id, as in responses without lineups", () => {
    const ownGoal = { ...goal(10, 9), detail: "Own Goal" };
    assert.equal(halt([goal(10, 9)], [ownGoal]), "now", "own goal");
    assert.equal(halt([ownGoal], [goal(10, 9)]), "now", "no own goal");
    assert.equal(halt([{ ...card(20, 101), team: HOME }], [card(20, 101)]), "now", "card team");
  });

  it("keeps the stored halt time for yellow cards, substitutions, and repeats", () => {
    const base = [goal(10, 9)];
    const change: ApiFootballRawEvent = { ...goal(35, 9, 12), type: "subst", detail: "Substitution 1" };
    assert.equal(halt(base, base), "kept");
    assert.equal(halt(base, [...base, card(35, 101, "Yellow Card")]), "kept");
    assert.equal(halt(base, [...base, change]), "kept");
  });

  it("does not halt a match after regular time", () => {
    for (const status of ["FT", "ET", "PEN"]) {
      assert.equal(halt([goal(10, 9)], [goal(10, 9), goal(39, 109)], status), "kept", status);
      const first = createGame().at(95, {
        status,
        goals: [1, 0],
        fulltime: [1, 0],
        events: [goal(10, 9)],
      });
      assert.equal(first.haltedAtMs, undefined);
    }
  });

  it("halts for a second yellow card as for a red one, and once when both arrive", () => {
    const yellow = (at: number, id = 101) => card(at, id, "Yellow Card");
    const first = [yellow(20)];
    assert.equal(halt(first, [...first, yellow(35)]), "now");
    assert.equal(halt([...first, yellow(35)], first), "now", "second yellow removed");
    assert.equal(halt(first, [...first, yellow(35, 102)]), "kept", "another player");
    for (const [name, after] of [
      ["same minute", [...first, yellow(35), card(35, 101)]],
      ["red listed first", [...first, card(35, 101), yellow(35)]],
      ["a minute later", [...first, yellow(35), card(36, 101)]],
      ["red instead of the second yellow", [...first, card(35, 101)]],
    ] as const) {
      assert.equal(halt([...first, yellow(35)], [...after]), "kept", name);
      assert.equal(halt(first, [...after]), "now", `${name}, at once`);
    }
  });

  it("knows a player without an id by name and team", () => {
    const yellow = (at: number, name: string, team = AWAY, id: number | null = null) => ({
      ...card(at, 101, "Yellow Card"),
      team,
      player: { id, name },
    });
    const first = [yellow(20, "Jo\u00e3o Silva")];
    assert.equal(halt(first, [...first, yellow(35, " joao  silva")]), "now");
    assert.equal(halt(first, [...first, yellow(35, "Jo\u00e3o Silva", HOME)]), "kept", "other team");
    assert.equal(halt(first, [...first, yellow(35, "Jo\u00e3o Silva", AWAY, 101)]), "now", "id on one card");
    const both = [...first, yellow(35, "Jo\u00e3o Silva")];
    const red = { ...card(35, 101), player: { id: 101, name: "Jo\u00e3o Silva" } };
    assert.equal(halt(both, [...both, red]), "kept", "the red card brings the id");
  });

  it("does not halt when a scorer named as the assister is corrected", () => {
    assert.equal(halt([goal(10, 9, 9)], [goal(10, 9)]), "kept");
  });

  it("halts a first response only when it already has a goal or a red card", () => {
    const first = (goals: Score, events: ApiFootballRawEvent[]) =>
      createGame().at(30, { goals, events }).haltedAtMs;
    assert.equal(first([0, 0], []), undefined);
    assert.equal(first([0, 0], [card(20, 101, "Yellow Card")]), undefined);
    assert.equal(first([1, 0], [goal(10, 9)]), since(30));
    assert.equal(first([0, 0], [card(20, 101)]), since(30));
  });

  it("halts when a wait ends with an inferred goal and when its scorer arrives", () => {
    const game = createGame();
    game.at(29, { goals: [0, 0] });
    assert.equal(game.at(30, { goals: [1, 0] }).haltedAtMs, undefined);
    assert.equal(game.at(35, { goals: [1, 0] }).haltedAtMs, since(35));
    assert.equal(game.at(36, { goals: [1, 0] }).haltedAtMs, since(35));
    assert.equal(game.at(37, { goals: [1, 0], events: [goal(30, 9)] }).haltedAtMs, since(37));
  });

  it("keeps the first detection time of each goal and event", () => {
    const game = createGame();
    const times = (facts: Facts) =>
      [...(facts.pricingFacts?.scoringTimeline ?? []), ...(facts.pricingFacts?.events ?? [])].map(
        ({ detectedAt }) => detectedAt
      );
    const first = [goal(10, 9), card(15, 101, "Yellow Card")];
    game.at(20, { goals: [1, 0], events: first });
    const events = [...first, goal(30, 109), card(31, 9)];
    assert.deepEqual(times(game.at(32, { goals: [1, 1], events })), [
      since(20),
      since(32),
      since(20),
      since(32),
    ]);
    assert.deepEqual(times(game.at(95, { status: "FT", goals: [1, 1], events })), [
      since(20),
      since(32),
      since(20),
      since(32),
    ]);
    const finished = createGame().at(95, { status: "FT", goals: [1, 1], events });
    assert.deepEqual(times(finished), [undefined, undefined, undefined, undefined]);
  });

  it("adds no detection time when a finished match runs again", () => {
    const game = createGame();
    game.at(95, { status: "FT", goals: [1, 0], events: [goal(10, 9)] });
    const facts = game.at(96, { elapsed: 90, extra: 6, goals: [1, 0], events: [goal(10, 9)] });
    assert.equal(facts.pricingFacts?.scoringTimeline[0].detectedAt, undefined);
  });
});

describe("played stoppage", () => {
  it("counts only at 45, at half-time, and at 90, and keeps the largest value", () => {
    const game = createGame();
    const send = (minute: number, snapshot: Snapshot) =>
      game.at(minute, { goals: [0, 0], fulltime: [0, 0], ...snapshot }).stoppagePlayed;
    assert.equal(send(30, { extra: 9 }), undefined);
    assert.deepEqual(send(45, { extra: 2 }), { firstHalf: 2 });
    assert.deepEqual(send(48, { status: "HT", elapsed: 45, extra: 4 }), { firstHalf: 4 });
    assert.deepEqual(send(49, { status: "HT", elapsed: 45, extra: 1 }), { firstHalf: 4 });
    assert.deepEqual(send(50, { status: "HT", elapsed: 45 }), { firstHalf: 4 });
    assert.deepEqual(send(70, { extra: 9 }), { firstHalf: 4 });
    assert.deepEqual(send(90, { extra: 5 }), { firstHalf: 4, secondHalf: 5 });
    assert.deepEqual(send(110, { status: "ET", elapsed: 105, extra: 9 }), {
      firstHalf: 4,
      secondHalf: 5,
    });
    assert.deepEqual(send(110, { status: "ET", elapsed: 90, extra: 9 }), {
      firstHalf: 4,
      secondHalf: 5,
    });
    assert.deepEqual(send(130, { status: "PEN", elapsed: 120 }), { firstHalf: 4, secondHalf: 5 });
  });

  it("is stored while the score waits", () => {
    const game = createGame();
    game.at(44, { goals: [0, 0] });
    assert.deepEqual(game.at(45, { goals: [1, 0], extra: 3 }).stoppagePlayed, { firstHalf: 3 });
  });
});

describe("client match", () => {
  const SERVER_ONLY = [
    "unsettled",
    "haltedAtMs",
    "detailFetchedAtMs",
    "providerStatus",
  ] as const;

  it("replaces the server-only fields by the waiting state and the age", () => {
    const shown = referenceMatch();
    delete shown.stoppagePlayed;
    const game = createGame();
    game.at(30, { goals: [0, 0] });
    const stored: Match = {
      ...shown,
      stoppagePlayed: { firstHalf: 2 },
      ...game.at(45, { goals: [1, 0], extra: 2, events: [goal(20, 101)] }),
      haltedAtMs: since(20),
      detailFetchedAtMs: since(45),
      providerStatus: "1H",
    };
    for (const key of SERVER_ONLY) assert.notEqual(stored[key], undefined, key);
    const before = structuredClone(stored);
    const client = toClientMatch(stored, since(45) + 1_500);
    assert.deepEqual(client, {
      ...shown,
      stoppagePlayed: stored.stoppagePlayed,
      pricingFacts: stored.pricingFacts,
      isScoreSettling: true,
      dataAgeMs: 1_500,
    });
    for (const key of SERVER_ONLY) assert.equal(key in client, false, key);
    assert.deepEqual(stored, before, "the stored match stays");
  });

  it("sends the settled facts without the goals that do not count", () => {
    const { pricingFacts } = createGame().at(30, { goals: [1, 0], events: [goal(20, 9)] });
    assert.ok(pricingFacts);
    const stored: Match = {
      ...referenceMatch(),
      pricingFacts: { ...pricingFacts, ignoredGoalIds: ["ignored"] },
    };
    assert.deepEqual(toClientMatch(stored, START_MS).pricingFacts, pricingFacts);
    assert.deepEqual(stored.pricingFacts?.ignoredGoalIds, ["ignored"], "the stored match stays");
  });

  it("sends the age of a halt while it lasts", () => {
    const stored: Match = { ...referenceMatch(), haltedAtMs: START_MS };
    assert.equal(toClientMatch(stored, START_MS).haltAgeMs, 0);
    assert.equal(toClientMatch(stored, START_MS + 29_999).haltAgeMs, 29_999);
    assert.equal("haltAgeMs" in toClientMatch(stored, START_MS + 30_000), false);
    assert.equal(toClientMatch(stored, START_MS - 1).haltAgeMs, 0, "server clocks may differ");
  });

  it("adds nothing to a match without a stored detail", () => {
    assert.deepEqual(toClientMatch({ id: "x" } as Match, START_MS), { id: "x" });
  });

  it("has no negative age when the clocks of two servers differ", () => {
    const stored: Match = { ...referenceMatch(), detailFetchedAtMs: START_MS };
    const client = toClientMatch(stored, START_MS - 1);
    assert.equal(client.dataAgeMs, 0);
    assert.equal("isScoreSettling" in client, false);
  });
});

describe("random provider delays", () => {
  it("settles on the score, and never waits over 5 minutes after the last change", () => {
    let settledCount = 0;
    let longestWait = 0;
    for (let seed = 1; seed <= 400; seed += 1) {
      const random = createRng(seed);
      const chance = (probability: number) => random() < probability;
      const upTo = (max: number) => Math.floor(random() * (max + 1));
      const plays = Array.from({ length: upTo(7) }, (_, index) => {
        const minute = 1 + upTo(88);
        const scorer = (chance(0.5) ? 1 : 101) + index;
        const cancelledAt = chance(0.25) ? minute + 1 + upTo(6) : Infinity;
        return {
          minute,
          scorer,
          scoreFrom: minute + upTo(2),
          scoreUntil: cancelledAt,
          listedFrom: minute + (chance(0.3) ? upTo(25) : upTo(1)),
          listedUntil: cancelledAt + (chance(0.4) ? upTo(12) : 0),
          correctedFrom: chance(0.2) ? minute + upTo(20) : Infinity,
        };
      });
      const game = createGame();
      let lastInput = "";
      let changedAt = 0;
      for (let half = 2; half <= 186; half += 1) {
        const minute = half / 2;
        const isFinished = minute > 92;
        const counted = plays.filter((p) => p.scoreFrom <= minute && minute < p.scoreUntil);
        const score: Score = [
          counted.filter(({ scorer }) => scorer < 100).length,
          counted.filter(({ scorer }) => scorer > 100).length,
        ];
        const isScoreKnown = isFinished || !chance(0.05);
        const events = plays
          .filter((p) => p.listedFrom <= minute && minute < p.listedUntil)
          .map((p) => goal(p.minute, p.correctedFrom <= minute ? p.scorer + 50 : p.scorer));
        const facts = game.at(minute, {
          status: isFinished ? "FT" : undefined,
          elapsed: Math.min(90, Math.floor(minute)),
          goals: isScoreKnown ? score : [null, null],
          fulltime: isFinished ? score : undefined,
          events,
        });
        const context = `seed ${seed}, minute ${minute}`;
        const input = JSON.stringify([score, events, isScoreKnown]);
        if (input !== lastInput) changedAt = minute;
        lastInput = input;
        if (facts.unsettled) {
          assert.equal(isFinished, false, context);
          if (isScoreKnown) {
            longestWait = Math.max(longestWait, minute - changedAt);
            assert.ok(minute - changedAt < 5, context);
          }
          continue;
        }
        settledCount += 1;
        const timeline = facts.pricingFacts?.scoringTimeline ?? [];
        const count = (side: string) => timeline.filter((entry) => entry.side === side).length;
        assert.deepEqual([count("HOME"), count("AWAY")], score, context);
        assert.equal(new Set(timeline.map(({ id }) => id)).size, timeline.length, context);
      }
    }
    assert.ok(settledCount > 20_000, `${settledCount} settled snapshots`);
    assert.ok(longestWait >= 4, "no long wait was tried");
  });
});

describe("limits of regular time and of the statuses", () => {
  it("ends an awarded match and one that was a walkover", () => {
    for (const status of ["AWD", "WO", "awd", " ft "]) {
      const facts = createGame().at(60, { status, goals: [1, 0], events: [goal(10, 9)] });
      assert.deepEqual(facts.pricingFacts?.clock, { phase: "FT", minute: 90 }, status);
      const game = createGame();
      game.at(30, { goals: [0, 0] });
      const withoutScore = game.at(60, { status });
      assert.equal(withoutScore.unsettled, undefined, status);
      assert.deepEqual(withoutScore.pricingFacts?.clock, { phase: "FT", minute: 90 }, status);
    }
  });

  it("keeps the clock of a match abandoned after kickoff", () => {
    const game = createGame();
    game.at(60, { goals: [1, 0], events: [goal(10, 9)] });
    const abandoned = game.at(70, { status: "abd", elapsed: 63, goals: [1, 1], events: [goal(10, 9), goal(62, 109)] });
    assert.deepEqual(abandoned.pricingFacts?.clock, { phase: "2H", minute: 60 });
    assert.deepEqual(goalsOf(abandoned), ["10 9", "62 109"]);
    for (const elapsed of [null, 0]) {
      assert.equal(createGame().at(5, { status: "ABD", elapsed, goals: [0, 0] }).pricingFacts, undefined);
    }
  });

  it("reads statuses in any letter case", () => {
    const clock = createGame().at(60, { status: " 2h ", goals: [0, 0] }).pricingFacts?.clock;
    assert.deepEqual(clock, { phase: "2H", minute: 60 });
  });

  it("settles again after a response with an impossible score", () => {
    const game = createGame();
    game.at(30, { goals: [0, 0] });
    for (const score of [[NaN, 0], [-1, 0]] as const) {
      const broken = game.at(31, { goals: score });
      assert.equal(broken.unsettled?.isScoreMissing, true);
      assert.deepEqual(broken.pricingFacts?.score, { home: 0, away: 0 });
    }
    const next = game.at(32, { goals: [0, 0] });
    assert.equal(next.unsettled, undefined);
    const finished = game.at(95, { status: "FT", fulltime: [NaN, 0], goals: [0, 0] });
    assert.equal(finished.unsettled, undefined);
    assert.equal(finished.pricingFacts?.clock.phase, "FT");
  });

  it("puts any first-half stoppage before minute 46", () => {
    const events = [goal(46, 9), goal([45, 16], 109), goal([45, 15], 8)];
    const facts = createGame().at(60, { goals: [2, 1], events });
    assert.deepEqual(goalsOf(facts), ["45+15 8", "45+16 109", "46 9"]);
  });

  it("gives a goal first seen at 45 its scorer from any stoppage minute", () => {
    const game = createGame();
    game.at(44, { goals: [0, 0] });
    game.at(45, { goals: [1, 0] });
    assert.deepEqual(goalsOf(game.at(50, { status: "1H", elapsed: 45, goals: [1, 0] })), ["45 ?HOME"]);
    const listed = game.at(62, { status: "1H", elapsed: 45, goals: [1, 0], events: [goal([45, 16], 9)] });
    assert.deepEqual(goalsOf(listed), ["45+16 9"]);
  });
});
