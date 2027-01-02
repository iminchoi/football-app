import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describeOutcome,
  isAsShown,
  listGoalChanges,
  summarizeLiveDay,
  type LiveMatchState,
  type LiveOrder,
  type LivePoll,
} from "../scripts/pricing/liveDay.ts";

const order = (overrides: Partial<LiveOrder> = {}): LiveOrder => ({
  matchId: "af-1",
  playerId: "af-p-9",
  shownPrice: 10_000,
  expected: "filled",
  httpStatus: 200,
  executedPrice: 10_000,
  ...overrides,
});
const state = (goals: number, pricedGoals: number | null = goals, isSettling = false): LiveMatchState => ({
  id: "af-1",
  label: `Home ${goals}-0 Away`,
  goals,
  pricedGoals,
  isSettling,
  isLive: true,
});
const poll = (atMs: number, match: LiveMatchState, orders: LiveOrder[] = []): LivePoll => ({
  atMs,
  loadMs: atMs / 100,
  bytes: 1_000,
  isStale: false,
  matches: [match],
  orders,
});

test("an order is as shown when the server did what the screen promised", () => {
  for (const [overrides, expected, outcome] of [
    [{}, true, "filled at the shown price"],
    [{ executedPrice: 10_100, priceAfterReload: 10_100 }, true, "filled at a newer price"],
    [{ executedPrice: 10_100, priceAfterReload: 10_050 }, false, "filled at another price"],
    [{ executedPrice: 10_100 }, false, "filled at another price"],
    [{ httpStatus: 503, code: "QUOTE_STALE", executedPrice: undefined }, false, "503 QUOTE_STALE"],
    [{ expected: "halted", httpStatus: 422, code: "ORDER_GATE_REJECTED" }, true, "422 ORDER_GATE_REJECTED"],
    [{ expected: "halted", httpStatus: 422, code: "SCORE_UNSETTLED" }, true, "422 SCORE_UNSETTLED"],
    [{ expected: "refused", httpStatus: 422, code: "ORDER_GATE_REJECTED" }, true, "422 ORDER_GATE_REJECTED"],
    [{ expected: "refused", httpStatus: 422, code: "LINEUP_UNCONFIRMED" }, true, "422 LINEUP_UNCONFIRMED"],
    [{ expected: "refused" }, false, "filled at the shown price"],
    // An outage, or a refusal for another reason, is not what the screen said.
    [{ expected: "refused", httpStatus: 500 }, false, "500 ?"],
    [{ expected: "halted", httpStatus: 503, code: "QUOTE_STALE" }, false, "503 QUOTE_STALE"],
    [{ expected: "refused", httpStatus: 409, code: "PRICE_MISMATCH" }, false, "409 PRICE_MISMATCH"],
    [{ expected: "refused", httpStatus: 422, code: "PLAYER_NOT_FOUND" }, false, "422 PLAYER_NOT_FOUND"],
  ] as const) {
    const made = order(overrides);
    assert.equal(isAsShown(made), expected, JSON.stringify(overrides));
    assert.equal(describeOutcome(made), outcome);
  }
});

test("a goal counts from the scoreboard to the price", () => {
  const changes = listGoalChanges([
    poll(0, state(0)),
    poll(20_000, state(1, 0, true)),
    // Neither enough goals while the score waits nor a settled older score is the price.
    poll(40_000, state(1, 1, true)),
    poll(50_000, state(1, 0)),
    poll(60_000, state(1, 1)),
    poll(80_000, state(2, 2)),
    // Taken back, and the watching ends before the price follows.
    poll(100_000, state(1, 2, true)),
  ]);
  assert.deepEqual(
    changes.map(({ atMs, difference, pricedAfterMs }) => [atMs, difference, pricedAfterMs]),
    [
      [20_000, 1, 40_000],
      [80_000, 1, 0],
      [100_000, -1, null],
    ]
  );
});

test("the first sight of a match is no goal, and matches are kept apart", () => {
  assert.deepEqual(listGoalChanges([poll(0, state(2)), poll(20_000, { ...state(1), id: "af-2" })]), []);
});

test("the summary counts orders, delays, and sizes", () => {
  const summary = summarizeLiveDay([
    poll(0, state(0), [order(), order({ httpStatus: 503, code: "QUOTE_STALE" })]),
    { ...poll(60_000, state(1)), isStale: true, bytes: 3_000 },
    poll(120_000, state(1), [order({ expected: "halted", httpStatus: 422, code: "ORDER_GATE_REJECTED" }), order()]),
  ]);
  assert.deepEqual(
    [summary.polls, summary.minutes, summary.liveMatches, summary.stalePolls, summary.orders],
    [3, 2, 1, 1, 4]
  );
  assert.deepEqual(summary.outcomes, {
    "filled -> filled at the shown price": 2,
    "filled -> 503 QUOTE_STALE": 1,
    "halted -> 422 ORDER_GATE_REJECTED": 1,
  });
  assert.equal(summary.staleQuoteShare, 0.25);
  assert.equal(summary.notAsShown.length, 1);
  assert.deepEqual(summary.loadMs, { median: 600, max: 1_200 });
  assert.deepEqual(summary.bytes, { median: 1_000, max: 3_000 });
  assert.deepEqual([summary.pricedAfterMs, summary.neverPriced], [{ median: 0, max: 0 }, 0]);
  assert.equal(summarizeLiveDay([]).staleQuoteShare, 0);
});
