import type {
  ActiveMatchContext,
  ChartEventType,
  Holding,
  Match,
  MatchEvent,
  PersistedPlayerPrice,
  Player,
} from "../../types/index.ts";
import {
  isApiBackedMatch,
  resolveMatchClock,
  resolveSyncedMatch,
  syncActiveMatchContext,
} from "../../lib/matchSync.ts";
import { formatPlayerDisplayName } from "../../lib/playerDisplayName.ts";
import {
  clampToPriceLimit,
  cleanEventDescription,
  derivePlayerMarketData,
  isNegativeEventType,
  normalizeMatchEvents,
  normalizeMatchEventType,
  roundToTen,
  sanitizeEventTypeForPosition,
} from "../../lib/priceEngine.ts";
import { WEIGHTS } from "../../lib/weights.ts";
import {
  doesPlayerBelongToMatch,
  doesPlayerBelongToTeam,
  isNationalTeamMatch,
  toPersistedPlayerPrice,
} from "./marketHelpers.ts";
import type { ForceGoalResult } from "./types.ts";

export interface AdminMatchEventInput {
  targetPlayerId?: string;
  eventType: ChartEventType;
  players: Player[];
  playerPrices: Record<string, PersistedPlayerPrice>;
  holdings: Record<string, Holding>;
  matches: Match[];
  todayMatches: Match[];
  activeMatchContext: ActiveMatchContext | null;
}

export interface AdminMatchEventComputation {
  patch: {
    players: Player[];
    playerPrices: Record<string, PersistedPlayerPrice>;
    matches: Match[];
    todayMatches: Match[];
    activeMatchContext: ActiveMatchContext | null;
  };
  result: ForceGoalResult;
}

const TRIGGER_SPEC_MAP: Record<
  ChartEventType,
  {
    computeBaseRate: () => number;
    title: string;
    feedText: string;
    sentiment: "positive" | "negative" | "neutral";
  }
> = {
  GOAL: {
    computeBaseRate: () => 0.068 + Math.random() * 0.018,
    title: "⚽ 득점",
    feedText: "⚽ [GOAL] 환상적인 원더골 작렬!! (시세 급등)",
    sentiment: "positive",
  },
  ASSIST: {
    computeBaseRate: () => 0.038 + Math.random() * 0.015,
    title: "🅰️ 도움",
    feedText: "🅰️ [ASSIST] 수비 라인을 허무는 결정적 어시스트 기록!",
    sentiment: "positive",
  },
  SAVE: {
    computeBaseRate: () => 0.032 + Math.random() * 0.014,
    title: "🧤 슈퍼 세이브",
    feedText: "🧤 [SAVE] 1대1 결정적 실점 위기를 막아내는 슈퍼 세이브!",
    sentiment: "positive",
  },
  CONCEDED: {
    computeBaseRate: () => -(0.025 + Math.random() * 0.012),
    title: "🥅 실점",
    feedText: "🥅 [CONCEDED] 상대 유효슈팅에 아쉬운 실점 허용",
    sentiment: "negative",
  },
  DEFENSIVE_ACTION: {
    computeBaseRate: () => 0.032 + Math.random() * 0.014,
    title: "🛡️ 결정적 수비",
    feedText: "🛡️ [DEFENSIVE] 1대1 돌파 저지 및 결정적 태클!",
    sentiment: "positive",
  },
  KEY_PLAY: {
    computeBaseRate: () => 0.028 + Math.random() * 0.012,
    title: "🎯 기회 창출",
    feedText: "🎯 [KEY PLAY] 수비 라인을 허무는 결정적 킬패스!",
    sentiment: "positive",
  },
  BIG_CHANCE_MISS: {
    computeBaseRate: () => -(0.024 + Math.random() * 0.012),
    title: "😣 빅찬스 미스",
    feedText: "😣 [MISS] 골키퍼와 1대1 빅찬스 슈팅 무산",
    sentiment: "negative",
  },
  YELLOW_CARD: {
    computeBaseRate: () => -(0.025 + Math.random() * 0.012),
    title: "🟨 경고",
    feedText: "🟨 거친 태클로 인한 옐로카드 경고 누적 주의",
    sentiment: "negative",
  },
  RED_CARD: {
    computeBaseRate: () => -(0.08 + Math.random() * 0.03),
    title: "🟥 퇴장",
    feedText: "🟥 위험한 파울로 인한 다이렉트 퇴장 선언! (시세 급락)",
    sentiment: "negative",
  },
  SUB_OUT: {
    computeBaseRate: () => -0.008 + Math.random() * 0.016,
    title: "🔄 교체 아웃",
    feedText: "🔄 전술 변화 및 체력 안배를 위한 교체 아웃",
    sentiment: "neutral",
  },
  SUB_IN: {
    computeBaseRate: () => 0,
    title: "🔄 교체 투입",
    feedText: "🔄 경기 후반 흐름 변화를 위한 교체 투입",
    sentiment: "neutral",
  },
  SUB: {
    computeBaseRate: () => 0,
    title: "🔄 선수 교체",
    feedText: "🔄 전술 변화에 따른 선수 교체",
    sentiment: "neutral",
  },
};

/**
 * Pure computation for admin-only simulated match events (`triggerMatchEvent`) in demo matches.
 */
export function computeTriggeredMatchEvent(
  input: AdminMatchEventInput
): AdminMatchEventComputation | null {
  const {
    targetPlayerId,
    eventType,
    players,
    playerPrices,
    holdings,
    matches,
    todayMatches,
    activeMatchContext,
  } = input;
  if (players.length === 0) return null;

  let target: Player | undefined;
  if (targetPlayerId) {
    target = players.find((p) => p.id === targetPlayerId);
  }

  if (!target) {
    const heldIds = Object.keys(holdings).filter(
      (id) => (holdings[id]?.quantity ?? 0) > 0
    );
    const demoPlayers = players.filter((p) => p.pricedMatchId === undefined);
    const heldCandidates = demoPlayers.filter((p) => heldIds.includes(p.id));
    const pool = heldCandidates.length > 0 ? heldCandidates : demoPlayers;
    const nonCapped = pool.filter((p) => {
      const base = roundToTen(p.basePrice ?? p.initialPrice ?? 10000);
      return p.currentPrice < roundToTen(base * (1 + WEIGHTS.CAP_LIMIT));
    });
    const pickFrom = nonCapped.length > 0 ? nonCapped : pool;
    target = pickFrom[Math.floor(Math.random() * pickFrom.length)];
  }

  if (!target) return null;

  const match =
    matches.find(
      (m) =>
        (m.status === "LIVE" || m.rawStatus === "IN_PLAY") &&
        doesPlayerBelongToMatch(target, m)
    ) ?? matches.find((m) => doesPlayerBelongToMatch(target, m));
  if (!match || isApiBackedMatch(match)) return null;

  const basePrice = roundToTen(
    target.basePrice ?? target.initialPrice ?? 10000
  );
  const openPrice = clampToPriceLimit(
    target.openPrice ?? target.priceHistory[0]?.price ?? basePrice,
    basePrice
  );
  const capPrice = roundToTen(basePrice * (1 + WEIGHTS.CAP_LIMIT));
  const floorPrice = roundToTen(basePrice * (1 - WEIGHTS.CAP_LIMIT));
  const prevPrice = clampToPriceLimit(target.currentPrice, basePrice);

  const sanitizedTriggerType: ChartEventType =
    eventType === "SUB_OUT" || eventType === "SUB_IN" || eventType === "SUB"
      ? eventType
      : sanitizeEventTypeForPosition(
          eventType,
          target.position,
          eventType === "YELLOW_CARD" ||
            eventType === "RED_CARD" ||
            eventType === "CONCEDED" ||
            eventType === "BIG_CHANCE_MISS"
            ? -1
            : 1
        );

  const meta = TRIGGER_SPEC_MAP[sanitizedTriggerType] ?? TRIGGER_SPEC_MAP.GOAL;
  const baseRate = meta.computeBaseRate();

  const lastHistoryMin =
    target.priceHistory[target.priceHistory.length - 1]?.minute ?? 60;
  const currentMinute = Math.min(
    92,
    Math.max(1, match?.minute ?? Math.min(90, lastHistoryMin + 2))
  );

  const rawImpactPct = Number((baseRate * 100).toFixed(1));
  const normalizedType = normalizeMatchEventType(
    sanitizedTriggerType,
    rawImpactPct,
    target.position
  );
  const newEv: MatchEvent = {
    id: `ev-${target.id}-${currentMinute}-${normalizedType}-${Date.now()}`,
    playerId: target.id,
    minute: currentMinute,
    type: normalizedType,
    description: cleanEventDescription(meta.feedText, normalizedType),
    priceImpactPercent: rawImpactPct,
  };

  const nextEvents = normalizeMatchEvents(
    [
      ...(target.events ?? []).filter((e) => e.minute < currentMinute),
      newEv,
    ],
    target.id,
    target.position
  );

  const derived = derivePlayerMarketData({
    playerId: target.id,
    openPrice,
    basePrice,
    events: nextEvents,
    currentMinute,
    matchStatus: "LIVE",
  });

  const nextPrice = derived.currentPrice;
  const capped =
    baseRate > 0
      ? nextPrice >= capPrice && prevPrice >= capPrice
      : nextPrice <= floorPrice && prevPrice <= floorPrice;

  const ratePct = Number(
    (prevPrice > 0 ? ((nextPrice - prevPrice) / prevPrice) * 100 : 0).toFixed(1)
  );

  const nextStats = {
    ...target.stats,
    goals:
      eventType === "GOAL"
        ? (target.stats?.goals ?? 0) + 1
        : target.stats?.goals ?? 0,
    assists:
      eventType === "ASSIST"
        ? (target.stats?.assists ?? 0) + 1
        : target.stats?.assists ?? 0,
    shotsOnTarget:
      eventType === "GOAL"
        ? (target.stats?.shotsOnTarget ?? 0) + 1
        : target.stats?.shotsOnTarget ?? 0,
    keyPasses:
      eventType === "ASSIST"
        ? (target.stats?.keyPasses ?? 0) + 1
        : target.stats?.keyPasses ?? 0,
    rating: Number(
      Math.min(
        9.9,
        Math.max(
          5.0,
          (target.stats?.rating ?? 7.5) +
            (normalizedType === "GOAL"
              ? 0.4
              : normalizedType === "ASSIST" ||
                normalizedType === "SAVE" ||
                normalizedType === "DEFENSIVE_ACTION" ||
                normalizedType === "KEY_PLAY"
              ? 0.3
              : normalizedType === "RED_CARD"
              ? -0.8
              : isNegativeEventType(normalizedType)
              ? -0.2
              : 0)
        )
      ).toFixed(1)
    ),
  };

  const updatedPlayer: Player = {
    ...target,
    basePrice,
    openPrice: derived.openPrice,
    initialPrice: basePrice,
    previousPrice: prevPrice,
    currentPrice: derived.currentPrice,
    highPrice: derived.highPrice,
    lowPrice: derived.lowPrice,
    volume: derived.volume,
    events: derived.events,
    priceHistory: derived.priceHistory,
    lastMajorEventAt:
      normalizedType === "GOAL" || normalizedType === "RED_CARD"
        ? Date.now()
        : target.lastMajorEventAt,
    lastEvent: {
      text: meta.feedText,
      sentiment: meta.sentiment,
      minute: currentMinute,
    },
    stats: nextStats,
  };

  const nextPlayers = players.map((p) =>
    p.id === updatedPlayer.id ? updatedPlayer : p
  );

  const nextPlayerPrices: Record<string, PersistedPlayerPrice> = {
    ...playerPrices,
    [updatedPlayer.id]: toPersistedPlayerPrice(derived, {
      previousPrice: prevPrice,
      closePrice: updatedPlayer.closePrice,
    }),
  };

  const updatedDisplayName = formatPlayerDisplayName(updatedPlayer, "full");
  const nextMatches = matches.map((m) => {
    if (!resolveMatchClock(m).isLive) return m;
    if (!doesPlayerBelongToMatch(updatedPlayer, m)) return m;
    const isAMatch = isNationalTeamMatch(m);
    const isHome = doesPlayerBelongToTeam(updatedPlayer, m.homeTeam, isAMatch);
    const isAway = doesPlayerBelongToTeam(updatedPlayer, m.awayTeam, isAMatch);
    if (!isHome && !isAway) return m;

    const appendedEvents = Array.isArray(m.events)
      ? [
          ...m.events,
          {
            id: newEv.id,
            minute: currentMinute,
            type: sanitizedTriggerType,
            playerId: updatedPlayer.id,
            playerName: updatedDisplayName,
            teamName: isHome ? m.homeTeam.name : m.awayTeam.name,
            source: "REAL" as const,
          },
        ]
      : m.events;

    return {
      ...m,
      ...(appendedEvents !== undefined ? { events: appendedEvents } : {}),
      homeTeam:
        eventType === "GOAL" && isHome
          ? { ...m.homeTeam, score: (m.homeTeam.score ?? 0) + 1 }
          : m.homeTeam,
      awayTeam:
        eventType === "GOAL" && isAway
          ? { ...m.awayTeam, score: (m.awayTeam.score ?? 0) + 1 }
          : m.awayTeam,
      highlightText:
        eventType === "GOAL"
          ? `⚽ ${updatedDisplayName} 추가골 작렬! (통산 ${updatedPlayer.stats.goals}골) · 실시간 시세 급등`
          : `${meta.title} · ${updatedDisplayName} (${currentMinute}') 실시간 시세 반영`,
    };
  });

  const nextTodayMatches = todayMatches.map((tm) =>
    resolveSyncedMatch(tm, nextMatches)
  );
  const nextActiveMatchContext = syncActiveMatchContext(
    activeMatchContext,
    nextMatches
  );

  return {
    patch: {
      players: nextPlayers,
      playerPrices: nextPlayerPrices,
      matches: nextMatches,
      todayMatches: nextTodayMatches,
      activeMatchContext: nextActiveMatchContext,
    },
    result: {
      player: updatedPlayer,
      prevPrice,
      nextPrice,
      ratePct,
      capped,
    },
  };
}
