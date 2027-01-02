import type { Match, MatchStatus, TradeType } from "../types/index.ts";
import { hasPricingData, isRegularTimeOver } from "./matchMarket.ts";
import { hasTwoFullLineups } from "./matchPricing.ts";
import { isApiBackedMatch, SUSPENDED_RAW_STATUS } from "./matchSync.ts";
import { roundToTen } from "./priceEngine.ts";
import { PRICE_LIMIT_PERCENT, WEIGHTS } from "./weights.ts";

export interface OrderBlock {
  reason: "CLOSED" | "UNAVAILABLE" | "FINAL" | "LIMIT";
  /** Text above the order button. */
  notice: string;
  /** Label of the disabled order button. */
  button: string;
}

export interface OrderBlockInput {
  /** The match that prices the player. */
  match: Match | undefined;
  /** Trading status of that match. */
  status: MatchStatus;
  side: TradeType;
  basePrice: number;
  currentPrice: number;
  isPriceFinal?: boolean;
}

const unavailable = (label: string, whenOpen: string): OrderBlock => ({
  reason: "UNAVAILABLE",
  notice: `${label} · ${whenOpen} 주문할 수 있습니다`,
  button: label,
});

/** What the server would refuse because of the match, or null. */
function resolveMatchBlock(match: Match, status: MatchStatus): OrderBlock | null {
  if (match.rawStatus === SUSPENDED_RAW_STATUS) return unavailable("경기 중단", "재개되면");
  if (status !== "LIVE") return null;
  if (isApiBackedMatch(match)) {
    if (!hasTwoFullLineups(match)) return unavailable("선발 명단 확인 중", "확인되면");
    if (!hasPricingData(match)) return unavailable("시세 확인 중", "확인되면");
  }
  return match.isScoreSettling ? unavailable("득점 확인 중", "확정되면") : null;
}

/**
 * Why an order form takes no order now, or null. Every order form uses this, so that all of
 * them show the same reason. The halt after a major event has a countdown and points and
 * shares depend on the quantity; the forms check those themselves.
 */
export function resolveOrderBlock(input: OrderBlockInput): OrderBlock | null {
  const { match, status, side } = input;
  if (status === "FT") {
    const label =
      match && isRegularTimeOver(match) ? "정규시간 종료 · 거래 마감" : "경기 종료 · 거래 마감";
    return { reason: "CLOSED", notice: label, button: label };
  }
  const matchBlock = match ? resolveMatchBlock(match, status) : null;
  if (matchBlock) return matchBlock;

  if (input.isPriceFinal) {
    if (side === "SELL") return null;
    return {
      reason: "FINAL",
      notice: "경기장을 떠나 시세가 확정된 선수 · 매도만 가능합니다",
      button: "매수 불가 · 매도만 가능",
    };
  }
  const isBuy = side === "BUY";
  const limit = roundToTen(
    input.basePrice * (1 + (isBuy ? WEIGHTS.CAP_LIMIT : -WEIGHTS.CAP_LIMIT))
  );
  const price = roundToTen(input.currentPrice);
  if (isBuy ? price < limit : price > limit) return null;
  const [name, sign, action] = isBuy ? ["상한가", "+", "매수"] : ["하한가", "-", "매도"];
  return {
    reason: "LIMIT",
    notice: `${name}(${sign}${PRICE_LIMIT_PERCENT}%, ${limit.toLocaleString()}P) 도달 · ${action} 제한`,
    button: `${name} 도달 · ${action} 제한`,
  };
}

/** The blocks of both sides, for buttons that lead to an order form. */
export function resolveOrderBlocks(
  input: Omit<OrderBlockInput, "side">
): Record<TradeType, OrderBlock | null> {
  return {
    BUY: resolveOrderBlock({ ...input, side: "BUY" }),
    SELL: resolveOrderBlock({ ...input, side: "SELL" }),
  };
}

/** A list row's button that leads to an order form. */
export interface OrderEntry {
  /** Side that the form opens on. */
  side: TradeType;
  label: string;
  isDisabled: boolean;
}

// Shared objects, so that memoized rows keep the same prop between price ticks.
const OPEN_ENTRY: OrderEntry = { side: "BUY", label: "주문", isDisabled: false };
const SELL_ONLY_ENTRY: OrderEntry = { side: "SELL", label: "매도만", isDisabled: false };
const CLOSED_ENTRY: OrderEntry = { side: "BUY", label: "마감", isDisabled: true };
const WAITING_ENTRY: OrderEntry = { side: "BUY", label: "대기", isDisabled: true };

export function resolveOrderEntry(input: Omit<OrderBlockInput, "side">): OrderEntry {
  const { BUY, SELL } = resolveOrderBlocks(input);
  if (!BUY) return OPEN_ENTRY;
  if (!SELL) return SELL_ONLY_ENTRY;
  return BUY.reason === "CLOSED" ? CLOSED_ENTRY : WAITING_ENTRY;
}
