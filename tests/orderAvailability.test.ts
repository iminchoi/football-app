import assert from "node:assert/strict";
import test from "node:test";
import { resolveTradingStatus } from "../src/lib/matchMarket.ts";
import { resolveMatchClock } from "../src/lib/matchSync.ts";
import { resolveOrderBlock, resolveOrderBlocks, resolveOrderEntry } from "../src/lib/orderAvailability.ts";
import { validateTradeOrder } from "../src/lib/orderGate.ts";
import type { Match, TradeType } from "../src/types/index.ts";
import { liveMatch } from "./support/matchPricingFixture.ts";

const live = (overrides: Partial<Match> = {}) =>
  liveMatch({ phase: "2H", minute: 60 }, {}, overrides);
const SIDES: readonly TradeType[] = ["BUY", "SELL"];

function blockOf(
  match: Match | undefined,
  overrides: Partial<Parameters<typeof resolveOrderBlock>[0]> = {}
) {
  return resolveOrderBlock({
    match,
    status: match?.status ?? "LIVE",
    side: "BUY",
    basePrice: 10_000,
    currentPrice: 10_500,
    ...overrides,
  });
}

test("a running match with settled facts takes orders of both sides", () => {
  for (const side of SIDES) assert.equal(blockOf(live(), { side }), null);
});

test("a finished match and one past regular time are closed, each with its own text", () => {
  const finished = blockOf(live({ status: "FT", rawStatus: "FINISHED" }));
  assert.equal(finished?.reason, "CLOSED");
  assert.equal(finished?.notice, "경기 종료 · 거래 마감");

  const extraTime = blockOf(live({ rawStatus: "ET" }), { status: "FT" });
  assert.equal(extraTime?.reason, "CLOSED");
  assert.equal(extraTime?.notice, "정규시간 종료 · 거래 마감");
});

test("without a match the given status decides", () => {
  assert.equal(blockOf(undefined, { status: "FT" })?.reason, "CLOSED");
  assert.equal(blockOf(undefined, { status: "UPCOMING", currentPrice: 10_000 }), null);
});

test("an interrupted match takes no orders", () => {
  for (const side of SIDES) {
    const block = blockOf(live({ rawStatus: "SUSPENDED" }), { side });
    assert.equal(block?.reason, "UNAVAILABLE");
    assert.match(block?.notice ?? "", /^경기 중단/);
  }
});

test("a match abandoned before kickoff takes no orders either", () => {
  const match = live({ status: "UPCOMING", rawStatus: "SUSPENDED", pricingFacts: undefined });
  assert.equal(blockOf(match, { currentPrice: 10_000 })?.reason, "UNAVAILABLE");
});

test("a real running match needs both full lineups", () => {
  const { awayTeam } = live();
  const block = blockOf(live({ awayTeam: { ...awayTeam, lineup: awayTeam.lineup?.slice(1) } }));
  assert.equal(block?.reason, "UNAVAILABLE");
  assert.match(block?.notice ?? "", /^선발 명단 확인 중/);
});

test("a demo match without lineups and one before kickoff take orders", () => {
  const { homeTeam } = live();
  const withoutLineup = { homeTeam: { ...homeTeam, lineup: undefined } };
  assert.equal(blockOf(live({ id: "m-demo", ...withoutLineup })), null);
  const upcoming = live({
    status: "UPCOMING",
    rawStatus: "TIMED",
    ...withoutLineup,
    pricingFacts: undefined,
    areRatesUnknown: true,
  });
  assert.equal(blockOf(upcoming, { currentPrice: 10_000 }), null);
});

test("a match that cannot be priced now takes no orders", () => {
  for (const match of [
    live({ areRatesUnknown: true }),
    live({ pricingFacts: undefined }),
  ]) {
    const block = blockOf(match);
    assert.equal(block?.reason, "UNAVAILABLE");
    assert.match(block?.notice ?? "", /^시세 확인 중/);
  }
});

test("a score that is being checked stops both sides", () => {
  for (const side of SIDES) {
    const block = blockOf(live({ isScoreSettling: true }), { side });
    assert.equal(block?.reason, "UNAVAILABLE");
    assert.equal(block?.notice, "득점 확인 중 · 확정되면 주문할 수 있습니다");
  }
});

test("a player who left the pitch can only be sold, also at the lower limit", () => {
  const buy = blockOf(live(), { isPriceFinal: true });
  assert.equal(buy?.reason, "FINAL");
  assert.equal(blockOf(live(), { isPriceFinal: true, side: "SELL" }), null);
  assert.equal(
    blockOf(live(), { isPriceFinal: true, side: "SELL", currentPrice: 7_000 }),
    null
  );
});

test("the price limits stop one side each and name the limit", () => {
  const top = blockOf(live(), { currentPrice: 13_000 });
  assert.equal(top?.reason, "LIMIT");
  assert.equal(top?.notice, "상한가(+30%, 13,000P) 도달 · 매수 제한");
  assert.equal(blockOf(live(), { currentPrice: 13_000, side: "SELL" }), null);
  assert.equal(blockOf(live(), { currentPrice: 12_990 }), null);

  const bottom = blockOf(live(), { currentPrice: 7_000, side: "SELL" });
  assert.equal(bottom?.reason, "LIMIT");
  assert.equal(bottom?.notice, "하한가(-30%, 7,000P) 도달 · 매도 제한");
  assert.equal(blockOf(live(), { currentPrice: 7_000 }), null);
  assert.equal(blockOf(live(), { currentPrice: 7_010, side: "SELL" }), null);
});

test("the closed state comes before every other reason", () => {
  const block = blockOf(
    live({ status: "FT", rawStatus: "FINISHED", isScoreSettling: true }),
    { currentPrice: 13_000, isPriceFinal: true }
  );
  assert.equal(block?.reason, "CLOSED");
});

/** What the chart's buttons, the order forms, and the order itself say about one match and player. */
function compareSides(match: Match, isPriceFinal = false) {
  const status = resolveTradingStatus(match);
  const input = { match, status, basePrice: 10_000, currentPrice: 10_500, isPriceFinal };
  const blocks = resolveOrderBlocks(input);
  return SIDES.map((side) => {
    assert.deepEqual(blocks[side], resolveOrderBlock({ ...input, side }), side);
    const gate = validateTradeOrder({
      side,
      matchStatus: status,
      basePrice: input.basePrice,
      currentPrice: input.currentPrice,
      quantity: 1,
      cash: 1_000_000,
      holdingQuantity: 1,
      isPriceFinal,
    });
    assert.equal(gate.allowed, blocks[side] === null, side);
    return blocks[side]?.reason ?? "OPEN";
  });
}

test("extra time closes both sides everywhere although the match still runs", () => {
  for (const rawStatus of ["ET", "BT", "P"]) {
    const match = live({ rawStatus });
    assert.equal(resolveMatchClock(match).status, "LIVE", "the clock alone would leave trading open");
    assert.deepEqual(compareSides(match), ["CLOSED", "CLOSED"], rawStatus);
    assert.deepEqual(compareSides(match, true), ["CLOSED", "CLOSED"], rawStatus);
  }
});

test("a player who left a running match can be sold but not bought everywhere", () => {
  assert.deepEqual(compareSides(live(), true), ["FINAL", "OPEN"]);
  assert.deepEqual(compareSides(live()), ["OPEN", "OPEN"]);
});

test("a list button follows the blocks of both sides", () => {
  const entryOf = (match: Match, overrides: Partial<Parameters<typeof resolveOrderEntry>[0]> = {}) => {
    const { side, label, isDisabled } = resolveOrderEntry({
      match,
      status: resolveTradingStatus(match),
      basePrice: 10_000,
      currentPrice: 10_500,
      ...overrides,
    });
    return [side, label, isDisabled];
  };
  const OPEN = ["BUY", "주문", false];
  const SELL_ONLY = ["SELL", "매도만", false];
  const CLOSED = ["BUY", "마감", true];

  assert.deepEqual(entryOf(live()), OPEN);
  assert.deepEqual(entryOf(live(), { currentPrice: 7_000 }), OPEN);
  assert.deepEqual(entryOf(live(), { currentPrice: 13_000 }), SELL_ONLY);
  assert.deepEqual(entryOf(live(), { isPriceFinal: true }), SELL_ONLY);
  assert.deepEqual(entryOf(live({ status: "FT", rawStatus: "FINISHED" })), CLOSED);
  for (const rawStatus of ["ET", "BT", "P"]) {
    assert.deepEqual(entryOf(live({ rawStatus }), { isPriceFinal: true }), CLOSED);
  }
  assert.deepEqual(entryOf(live({ rawStatus: "SUSPENDED" })), ["BUY", "대기", true]);
});
