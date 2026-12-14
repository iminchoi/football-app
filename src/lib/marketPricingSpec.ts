import {
  getPositionLine,
  type ChartEventType,
  type EventSentiment,
  type Position,
} from "../types/index.ts";
import { roundToTen } from "./priceEngine.ts";

export type PricedMatchEventType = Exclude<
  ChartEventType,
  "SUB_OUT" | "SUB_IN" | "SUB"
>;

export interface MatchEventPricingSpec {
  baseRate: number;
  sentiment: EventSentiment;
  description: string;
  bannerIcon: string;
  bannerSuffix: string;
}

/**
 * Single source of truth for real-match event price impact rates shared by
 * client store sync (`marketHelpers` / `syncMatchPlayers`) and server
 * `OrderPriceVerifier`.
 */
export const MATCH_EVENT_PRICING_SPEC: Record<
  PricedMatchEventType,
  MatchEventPricingSpec
> = {
  GOAL: {
    baseRate: 0.085,
    sentiment: "positive",
    description: "실경기 득점 성공",
    bannerIcon: "⚽",
    bannerSuffix: "실경기 득점 반영!",
  },
  ASSIST: {
    baseRate: 0.05,
    sentiment: "positive",
    description: "실경기 결정적 어시스트",
    bannerIcon: "🎯",
    bannerSuffix: "실경기 어시스트 반영!",
  },
  SAVE: {
    baseRate: 0.04,
    sentiment: "positive",
    description: "실경기 결정적 슈퍼세이브",
    bannerIcon: "🧤",
    bannerSuffix: "실경기 결정적 선방!",
  },
  CONCEDED: {
    baseRate: -0.03,
    sentiment: "negative",
    description: "실경기 실점 허용",
    bannerIcon: "🥅",
    bannerSuffix: "실경기 실점 반영",
  },
  DEFENSIVE_ACTION: {
    baseRate: 0.038,
    sentiment: "positive",
    description: "실경기 결정적 수비 차단",
    bannerIcon: "🛡️",
    bannerSuffix: "실경기 결정적 수비!",
  },
  KEY_PLAY: {
    baseRate: 0.035,
    sentiment: "positive",
    description: "실경기 결정적 기회 창출",
    bannerIcon: "🎯",
    bannerSuffix: "실경기 기회 창출!",
  },
  BIG_CHANCE_MISS: {
    baseRate: -0.028,
    sentiment: "negative",
    description: "실경기 빅찬스 미스",
    bannerIcon: "😣",
    bannerSuffix: "실경기 빅찬스 미스",
  },
  YELLOW_CARD: {
    baseRate: -0.03,
    sentiment: "negative",
    description: "실경기 옐로카드 경고",
    bannerIcon: "🟨",
    bannerSuffix: "실경기 옐로카드 경고",
  },
  RED_CARD: {
    baseRate: -0.1,
    sentiment: "negative",
    description: "실경기 레드카드 퇴장",
    bannerIcon: "🟥",
    bannerSuffix: "실경기 레드카드 퇴장",
  },
};

/**
 * League ids that earn the +1200 prestige bonus: Premier League and Champions
 * League, compared by exact id. `pl-2021` / `cl` come from the live providers,
 * `epl` / `ucl` from the demo fixtures. Every other league, and every
 * national-team competition, gets the neutral +400 so a player's base price
 * does not depend on whether a club or an international match listed him.
 */
export const PRESTIGE_LEAGUE_IDS: ReadonlySet<string> = new Set([
  "pl-2021",
  "cl",
  "epl",
  "ucl",
]);

/**
 * Deterministic auto base-price formula for dynamically listed API-Football
 * players. Shared 1:1 between client listing and server order price verification.
 * Live API players get this value once, at listing time (see `playerListing.ts`).
 */
export function computeAutoBasePrice(
  pos: Position,
  leagueId: string,
  age?: number,
  seedStr = ""
): number {
  let hash = 0;
  for (let i = 0; i < seedStr.length; i += 1) {
    hash = (hash * 31 + seedStr.charCodeAt(i)) | 0;
  }
  const absHash = Math.abs(hash);

  // Wonderkid rule: age <= 21 -> C-tier Wonderkid (< 5000)
  const isWonderkid = typeof age === "number" && age > 0 && age <= 21;
  if (isWonderkid) {
    return roundToTen(4300 + (absHash % 6) * 100);
  }

  const line = getPositionLine(pos);
  const roleBase =
    line === "FW" ? 11600 : line === "MF" ? 10400 : line === "DF" ? 9000 : 8400;

  const prestigeBonus = PRESTIGE_LEAGUE_IDS.has(leagueId.trim().toLowerCase())
    ? 1200
    : 400;

  const variance = ((absHash % 9) - 3) * 200;
  return roundToTen(Math.max(5200, roleBase + prestigeBonus + variance));
}
