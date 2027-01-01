/** Record and summary of `scripts/measureLiveDay.ts`. */

export type OrderExpectation = "filled" | "halted" | "refused";

export interface LiveOrder {
  matchId: string;
  playerId: string;
  /** Price on the screen when the order was sent. */
  shownPrice: number;
  expected: OrderExpectation;
  httpStatus: number;
  /** Error code of a refused order. */
  code?: string;
  executedPrice?: number;
  /** For another price than the shown one: the price on the screen after asking again. */
  priceAfterReload?: number;
}

export interface LiveMatchState {
  id: string;
  /** Such as `Home 1-0 Away`. */
  label: string;
  /** Goals on the scoreboard, both teams. */
  goals: number;
  /** Goals that the prices know, or null without settled facts. */
  pricedGoals: number | null;
  isSettling: boolean;
  isLive: boolean;
}

export interface LivePoll {
  atMs: number;
  loadMs: number;
  bytes: number;
  isStale: boolean;
  matches: LiveMatchState[];
  orders: LiveOrder[];
}

export interface GoalChange {
  label: string;
  atMs: number;
  /** Negative for a goal that was taken back. */
  difference: number;
  /** From the first sight on the scoreboard to the price; null when it was not seen. */
  pricedAfterMs: number | null;
}

/** What the screen promises: `refused` for a block, `halted` after a goal or red card. */
export function describeOutcome(order: LiveOrder): string {
  if (order.httpStatus !== 200) return `${order.httpStatus} ${order.code ?? "?"}`;
  if (order.executedPrice === order.shownPrice) return "filled at the shown price";
  return order.executedPrice === order.priceAfterReload
    ? "filled at a newer price"
    : "filled at another price";
}

/** Codes of the 422 answers for an order that the screen blocks or halts. */
const EXPECTED_REFUSALS: ReadonlySet<string | undefined> = new Set([
  "ORDER_GATE_REJECTED",
  "SCORE_UNSETTLED",
  "LINEUP_UNCONFIRMED",
]);

/** Whether the server did what the screen said, a newer price included. */
export function isAsShown(order: LiveOrder): boolean {
  if (order.expected !== "filled") {
    return order.httpStatus === 422 && EXPECTED_REFUSALS.has(order.code);
  }
  return (
    order.httpStatus === 200 &&
    (order.executedPrice === order.shownPrice || order.executedPrice === order.priceAfterReload)
  );
}

/** Every change of a scoreboard while the match was watched, with the time until it was priced. */
export function listGoalChanges(polls: readonly LivePoll[]): GoalChange[] {
  const changes: GoalChange[] = [];
  const last = new Map<string, LiveMatchState>();
  const open = new Map<string, GoalChange>();
  for (const { atMs, matches } of polls) {
    for (const match of matches) {
      const previous = last.get(match.id);
      last.set(match.id, match);
      if (previous && previous.goals !== match.goals) {
        const change: GoalChange = {
          label: match.label,
          atMs,
          difference: match.goals - previous.goals,
          pricedAfterMs: null,
        };
        changes.push(change);
        open.set(match.id, change);
      }
      const change = open.get(match.id);
      if (change && !match.isSettling && match.pricedGoals === match.goals) {
        change.pricedAfterMs = atMs - change.atMs;
        open.delete(match.id);
      }
    }
  }
  return changes;
}

const median = (values: readonly number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

export function summarizeLiveDay(polls: readonly LivePoll[]) {
  const orders = polls.flatMap((poll) => poll.orders);
  const outcomes: Record<string, number> = {};
  for (const order of orders) {
    const key = `${order.expected} -> ${describeOutcome(order)}`;
    outcomes[key] = (outcomes[key] ?? 0) + 1;
  }
  const goals = listGoalChanges(polls);
  const pricedAfterMs = goals.flatMap((goal) => goal.pricedAfterMs ?? []);
  const share = (count: number) => (orders.length === 0 ? 0 : count / orders.length);
  return {
    polls: polls.length,
    minutes: polls.length === 0 ? 0 : (polls[polls.length - 1].atMs - polls[0].atMs) / 60_000,
    liveMatches: new Set(
      polls.flatMap(({ matches }) => matches.filter(({ isLive }) => isLive).map(({ id }) => id))
    ).size,
    stalePolls: polls.filter(({ isStale }) => isStale).length,
    loadMs: { median: median(polls.map((poll) => poll.loadMs)), max: Math.max(0, ...polls.map((poll) => poll.loadMs)) },
    bytes: { median: median(polls.map((poll) => poll.bytes)), max: Math.max(0, ...polls.map((poll) => poll.bytes)) },
    orders: orders.length,
    outcomes,
    notAsShown: orders.filter((order) => !isAsShown(order)),
    staleQuoteShare: share(orders.filter(({ code }) => code === "QUOTE_STALE").length),
    goals,
    pricedAfterMs: { median: median(pricedAfterMs), max: Math.max(0, ...pricedAfterMs) },
    neverPriced: goals.filter((goal) => goal.pricedAfterMs === null).length,
  };
}
