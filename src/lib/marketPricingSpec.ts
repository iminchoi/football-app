import {
  getPositionLine,
  type ChartEventType,
  type EventSentiment,
  type MatchEvent,
  type Position,
} from "../types/index.ts";
import { MAX_MATCH_EVENT_MINUTE, roundToTen } from "./priceEngine.ts";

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

/** Lower rank keeps its minute when several events share one; others move. */
const SAME_MINUTE_PRIORITY: Readonly<Record<string, number>> = {
  GOAL: 0,
  RED_CARD: 1,
  ASSIST: 2,
  YELLOW_CARD: 3,
};
const OTHER_EVENT_PRIORITY = 4;

function sameMinutePriority(type: string): number {
  return SAME_MINUTE_PRIORITY[type] ?? OTHER_EVENT_PRIORITY;
}

/** The provider minute of an event, before `assignDistinctEventMinutes` moved it. */
export function eventOriginalMinute(event: Pick<MatchEvent, "minute" | "metadata">): number {
  return event.metadata?.originalMinute ?? event.minute;
}

function placeEventAt(event: MatchEvent, originalMinute: number, minute: number): MatchEvent {
  const metadata: NonNullable<MatchEvent["metadata"]> = { ...event.metadata };
  delete metadata.originalMinute;
  if (minute !== originalMinute) metadata.originalMinute = originalMinute;
  const placed: MatchEvent = { ...event, minute };
  if (Object.keys(metadata).length > 0) placed.metadata = metadata;
  else delete placed.metadata;
  return placed;
}

/**
 * Gives every event its own minute so `derivePlayerMarketData` keeps them all:
 * the engine keys events by minute, so a second event in the same minute (a
 * goal and a yellow card at 21') would replace the first.
 *
 * Works from each event's provider minute (`eventOriginalMinute`), so running
 * it again on its own output, or on stored events plus one new event, yields
 * the same layout as one pass over all events. Client sync and the server
 * order verifier therefore price the same timeline.
 * - The highest-impact event of each minute (GOAL > RED_CARD > ASSIST >
 *   YELLOW_CARD > others; ties by type, then id) keeps that minute.
 * - Each remaining event, in that order, takes the nearest free minute after
 *   its own up to 95', else the nearest before it, and records its provider
 *   minute in `metadata.originalMinute`. An event with no free minute is dropped.
 * Callers remove exact (minute, type) duplicates first.
 */
export function assignDistinctEventMinutes(events: readonly MatchEvent[]): MatchEvent[] {
  const ranked = events
    .map((event) => ({ event, original: eventOriginalMinute(event) }))
    .sort(
      (a, b) =>
        a.original - b.original ||
        sameMinutePriority(a.event.type) - sameMinutePriority(b.event.type) ||
        a.event.type.localeCompare(b.event.type) ||
        a.event.id.localeCompare(b.event.id)
    );

  const occupied = new Set<number>();
  const placed: MatchEvent[] = [];
  const displaced: typeof ranked = [];
  for (const item of ranked) {
    if (occupied.has(item.original)) {
      displaced.push(item);
    } else {
      occupied.add(item.original);
      placed.push(placeEventAt(item.event, item.original, item.original));
    }
  }

  for (const { event, original } of displaced) {
    let slot: number | null = null;
    for (let m = original + 1; m <= MAX_MATCH_EVENT_MINUTE; m += 1) {
      if (!occupied.has(m)) {
        slot = m;
        break;
      }
    }
    for (let m = original - 1; slot === null && m >= 1; m -= 1) {
      if (!occupied.has(m)) slot = m;
    }
    if (slot === null) continue;
    occupied.add(slot);
    placed.push(placeEventAt(event, original, slot));
  }

  return placed.sort((a, b) => a.minute - b.minute);
}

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
