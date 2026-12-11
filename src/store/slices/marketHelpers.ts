import {
  getPositionLine,
  type ChartEventType,
  type EventSentiment,
  type Match,
  type MatchEvent,
  type PersistedPlayerPrice,
  type Player,
  type Position,
  type TeamInfo,
} from "../../types/index.ts";
import { sanitizeSimulatedTickEvents } from "../../lib/marketTick.ts";
import { canonicalizeTeamKey, resolveMatchClock } from "../../lib/matchSync.ts";
import { canonicalizeIncomingPlayerNames } from "../../lib/playerDisplayName.ts";
import {
  clampToPriceLimit,
  derivePlayerMarketData,
  extractInitialMatchEvents,
  normalizeMatchEvents,
  resolvePlayerMatchContext,
  roundToTen,
} from "../../lib/priceEngine.ts";
import { getTierConfig } from "../../utils/tier.ts";

// Alias map to normalize international API team names/TLA codes to Korean nationalTeam names
const NATIONAL_TEAM_ALIAS_MAP: Record<string, string> = {
  KOR: "대한민국",
  "SOUTH KOREA": "대한민국",
  "REPUBLIC OF KOREA": "대한민국",
  "KOREA REPUBLIC": "대한민국",
  대한민국: "대한민국",
  한국: "대한민국",
  JPN: "일본",
  JAPAN: "일본",
  일본: "일본",
  ENG: "잉글랜드",
  ENGLAND: "잉글랜드",
  잉글랜드: "잉글랜드",
  ESP: "스페인",
  SPAIN: "스페인",
  스페인: "스페인",
  NOR: "노르웨이",
  NORWAY: "노르웨이",
  노르웨이: "노르웨이",
  POR: "포르투갈",
  PRT: "포르투갈",
  PORTUGAL: "포르투갈",
  포르투갈: "포르투갈",
  ARG: "아르헨티나",
  ARGENTINA: "아르헨티나",
  아르헨티나: "아르헨티나",
  BEL: "벨기에",
  BELGIUM: "벨기에",
  벨기에: "벨기에",
  NED: "네덜란드",
  NLD: "네덜란드",
  NETHERLANDS: "네덜란드",
  네덜란드: "네덜란드",
  EGY: "이집트",
  EGYPT: "이집트",
  이집트: "이집트",
  URU: "우루과이",
  URY: "우루과이",
  URUGUAY: "우루과이",
  우루과이: "우루과이",
  FRA: "프랑스",
  FRANCE: "프랑스",
  프랑스: "프랑스",
  GER: "독일",
  DEU: "독일",
  GERMANY: "독일",
  독일: "독일",
  BRA: "브라질",
  BRAZIL: "브라질",
  브라질: "브라질",
  ITA: "이탈리아",
  ITALY: "이탈리아",
  이탈리아: "이탈리아",
};

const KNOWN_NATIONAL_TEAMS = new Set<string>(
  Object.values(NATIONAL_TEAM_ALIAS_MAP)
);

const NATIONAL_LEAGUE_IDS = new Set<string>([
  "amatch",
  "wc",
  "ec",
  "nl",
  "afcon",
  "asian_cup",
  "copa",
]);

export function resolveNationalTeamName(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  return (
    NATIONAL_TEAM_ALIAS_MAP[trimmed.toUpperCase()] ??
    NATIONAL_TEAM_ALIAS_MAP[trimmed] ??
    ""
  );
}

/** Return true when the team represents a known national team. */
export function isNationalTeamInfo(team?: TeamInfo | null): boolean {
  if (!team) return false;
  const byName = resolveNationalTeamName(team.name);
  const byShort = resolveNationalTeamName(team.shortName);
  const byId = resolveNationalTeamName(team.id);
  return Boolean(
    (byName && KNOWN_NATIONAL_TEAMS.has(byName)) ||
      (byShort && KNOWN_NATIONAL_TEAMS.has(byShort)) ||
      (byId && KNOWN_NATIONAL_TEAMS.has(byId))
  );
}

/** Return true when the fixture is an international (national team) match. */
export function isNationalTeamMatch(match?: Match | null): boolean {
  if (!match) return false;
  if (typeof match.isInternational === "boolean") {
    return match.isInternational;
  }
  const leagueIdLower = (match.leagueId || "").trim().toLowerCase();
  if (NATIONAL_LEAGUE_IDS.has(leagueIdLower)) return true;
  if (
    match.leagueName?.includes("A매치") ||
    match.leagueCountry?.includes("A매치") ||
    match.leagueName?.includes("월드컵") ||
    match.leagueName?.includes("네이션스리그")
  ) {
    return true;
  }
  return (
    isNationalTeamInfo(match.homeTeam) || isNationalTeamInfo(match.awayTeam)
  );
}

/**
 * Strictly separate national-team membership from club membership:
 * - International team: matches only `player.nationalTeam`.
 * - Club team: matches only club `teamId` / `teamShort` / `teamName` / canonical key.
 */
export function doesPlayerBelongToTeam(
  player: Player,
  team?: TeamInfo | null,
  forceAMatch?: boolean
): boolean {
  if (!team) return false;

  const isAMatchTeam =
    forceAMatch !== undefined ? forceAMatch : isNationalTeamInfo(team);

  const teamIdLower = (team.id || "").trim().toLowerCase();
  const teamShortUpper = (team.shortName || "").trim().toUpperCase();
  const teamNameTrimmed = (team.name || "").trim();

  if (isAMatchTeam) {
    const playerNational = (player.nationalTeam || "").trim();
    if (!playerNational) return false;

    const resolvedTeamByName = resolveNationalTeamName(teamNameTrimmed);
    const resolvedTeamByShort = resolveNationalTeamName(teamShortUpper);
    const resolvedTeamById = resolveNationalTeamName(teamIdLower);

    return (
      playerNational === teamNameTrimmed ||
      (Boolean(resolvedTeamByName) && playerNational === resolvedTeamByName) ||
      (Boolean(resolvedTeamByShort) && playerNational === resolvedTeamByShort) ||
      (Boolean(resolvedTeamById) && playerNational === resolvedTeamById)
    );
  }

  const playerTeamKey = canonicalizeTeamKey({
    id: player.teamId,
    name: player.teamName,
    shortName: player.teamShort,
  });
  const targetTeamKey = canonicalizeTeamKey(team);
  return (
    (Boolean(teamIdLower) && player.teamId.toLowerCase() === teamIdLower) ||
    (Boolean(teamShortUpper) &&
      player.teamShort.toUpperCase() === teamShortUpper) ||
    (Boolean(teamNameTrimmed) && player.teamName === teamNameTrimmed) ||
    (Boolean(playerTeamKey) &&
      playerTeamKey !== "UNKNOWN" &&
      playerTeamKey === targetTeamKey)
  );
}

/** Return true when the player belongs to either side of the given match. */
export function doesPlayerBelongToMatch(
  player: Player,
  match?: Match | null
): boolean {
  if (!match) return false;
  if (player.id.startsWith("pitch-")) {
    return player.matchId === match.id;
  }

  const isAMatch = isNationalTeamMatch(match);
  if (isAMatch) {
    return (
      doesPlayerBelongToTeam(player, match.homeTeam, true) ||
      doesPlayerBelongToTeam(player, match.awayTeam, true)
    );
  }

  return (
    doesPlayerBelongToTeam(player, match.homeTeam, false) ||
    doesPlayerBelongToTeam(player, match.awayTeam, false)
  );
}

export function filterPlayersForMatch(
  players: Player[],
  match: Match
): Player[] {
  return players.filter((player) => doesPlayerBelongToMatch(player, match));
}

export function toPersistedPlayerPrice(
  source: Pick<
    PersistedPlayerPrice,
    | "openPrice"
    | "closePrice"
    | "currentPrice"
    | "previousPrice"
    | "highPrice"
    | "lowPrice"
    | "volume"
    | "events"
    | "priceHistory"
  >,
  overrides?: { previousPrice?: number; closePrice?: number }
): PersistedPlayerPrice {
  return {
    openPrice: source.openPrice,
    closePrice:
      overrides && "closePrice" in overrides
        ? overrides.closePrice
        : source.closePrice,
    currentPrice: source.currentPrice,
    previousPrice: overrides?.previousPrice ?? source.previousPrice,
    highPrice: source.highPrice,
    lowPrice: source.lowPrice,
    volume: source.volume,
    events: source.events,
    priceHistory: source.priceHistory,
  };
}

export function shallowEqualPlayerStats(
  a: Player["stats"],
  b: Player["stats"]
): boolean {
  const keysA = Object.keys(a) as Array<keyof Player["stats"]>;
  const keysB = Object.keys(b) as Array<keyof Player["stats"]>;
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export const SYNC_MATCH_EVENT_SPEC: Record<
  Exclude<ChartEventType, "SUB_OUT" | "SUB_IN" | "SUB">,
  {
    baseRate: number;
    sentiment: EventSentiment;
    description: string;
    bannerIcon: string;
    bannerSuffix: string;
  }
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

export function computeAutoBasePrice(
  pos: Position,
  leagueId: string,
  age?: number,
  seedStr = ""
): number {
  let hash = 0;
  for (let i = 0; i < seedStr.length; i++) {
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

  const lid = leagueId.toLowerCase();
  const prestigeBonus =
    lid.includes("cl") ||
    lid.includes("pl") ||
    lid === "epl" ||
    lid === "wc" ||
    lid === "ec"
      ? 1200
      : 400;

  const variance = ((absHash % 9) - 3) * 200;
  return roundToTen(Math.max(5200, roleBase + prestigeBonus + variance));
}

/** Normalize initial player fixtures with tier config and SSOT `derivePlayerMarketData`. */
export function normalizeInitialPlayers(
  initialPlayers: Player[],
  initialMatches: Match[]
): Player[] {
  return initialPlayers.map((p) => {
    const canonicalNames = canonicalizeIncomingPlayerNames({
      id: p.id,
      name: p.name,
      englishName: p.englishName,
    });
    const basePrice = roundToTen(p.basePrice ?? p.initialPrice);
    const openPrice = clampToPriceLimit(
      p.openPrice ?? p.basePrice ?? p.initialPrice,
      basePrice
    );
    const tierCfg = getTierConfig(basePrice);
    const events = extractInitialMatchEvents({
      ...p,
      openPrice,
      basePrice,
    });
    const ctx = resolvePlayerMatchContext({ ...p, events }, initialMatches);
    const derived = derivePlayerMarketData({
      playerId: p.id,
      openPrice,
      basePrice,
      events,
      currentMinute: ctx.minute,
      matchStatus: ctx.status,
    });

    return {
      ...p,
      name: canonicalNames.name,
      englishName: canonicalNames.englishName,
      tier: p.tier ?? tierCfg.tier,
      totalShares: p.totalShares ?? tierCfg.totalShares,
      marketSupply: p.marketSupply ?? tierCfg.marketSupply,
      basePrice,
      openPrice: derived.openPrice,
      ...(derived.closePrice !== undefined
        ? { closePrice: derived.closePrice }
        : {}),
      initialPrice: basePrice,
      currentPrice: derived.currentPrice,
      previousPrice: derived.previousPrice,
      highPrice: derived.highPrice,
      lowPrice: derived.lowPrice,
      volume: derived.volume,
      events: derived.events,
      priceHistory: derived.priceHistory,
    };
  });
}

export function isCardOrSubEventType(type: ChartEventType): boolean {
  return (
    type === "YELLOW_CARD" ||
    type === "RED_CARD" ||
    type === "SUB_IN" ||
    type === "SUB_OUT" ||
    type === "SUB"
  );
}

export function sanitizePersistedEvents(
  events: MatchEvent[],
  allowCardAndSub: boolean
): MatchEvent[] {
  return events.filter((ev) => {
    if (!isCardOrSubEventType(ev.type)) return true;
    if (!allowCardAndSub) return false;
    if (ev.source === "SIMULATED") return false;
    if (ev.estimated === true || ev.metadata?.estimated === true) return false;
    return true;
  });
}

/** Overlay persisted `playerPrices` onto base players list using SSOT `derivePlayerMarketData`. */
export function applyPersistedPrices(
  basePlayers: Player[],
  playerPrices: Record<string, PersistedPlayerPrice>,
  matches: Match[]
): Player[] {
  if (!playerPrices || Object.keys(playerPrices).length === 0) {
    return basePlayers;
  }

  return basePlayers.map((player) => {
    const saved = playerPrices[player.id];
    if (!saved) return player;

    const basePrice = roundToTen(
      player.basePrice ?? player.initialPrice ?? 10000
    );
    const openPrice = clampToPriceLimit(
      saved.openPrice ?? player.openPrice ?? basePrice,
      basePrice
    );

    const directMatch = matches.find((m) => m.id === player.matchId);
    const directClock = directMatch ? resolveMatchClock(directMatch) : null;
    const allowCardAndSub =
      !player.id.startsWith("pitch-") &&
      (!directMatch ||
        (!directClock!.isUpcoming &&
          directMatch.providerMode !== "SCORE_ONLY" &&
          !directMatch.usesDummyLineup));
    const allowSavedCardAndSub =
      allowCardAndSub && !(directMatch && Array.isArray(directMatch.events));

    const savedEvents = sanitizePersistedEvents(
      Array.isArray(saved.events) && saved.events.length > 0
        ? normalizeMatchEvents(saved.events, player.id, player.position)
        : extractInitialMatchEvents(
            {
              ...player,
              events: undefined,
              openPrice,
              basePrice,
              priceHistory:
                Array.isArray(saved.priceHistory) &&
                saved.priceHistory.length > 0
                  ? saved.priceHistory
                  : player.priceHistory,
            },
            directClock?.status
          ),
      allowSavedCardAndSub
    );

    // Ensure base events (like 27' Goal) are preserved alongside any newly saved events
    const mergedEventMap = new Map<number, MatchEvent>();
    for (const ev of player.events ?? []) {
      mergedEventMap.set(ev.minute, ev);
    }
    for (const ev of savedEvents) {
      mergedEventMap.set(ev.minute, ev);
    }
    const events = sanitizeSimulatedTickEvents(
      sanitizePersistedEvents(
        normalizeMatchEvents(
          Array.from(mergedEventMap.values()),
          player.id,
          player.position
        ),
        allowCardAndSub
      ),
      player.id,
      player.position
    );

    const ctx = resolvePlayerMatchContext({ ...player, events }, matches);
    const derived = derivePlayerMarketData({
      playerId: player.id,
      // PRE fixtures quote the base price until kickoff
      openPrice: ctx.status === "UPCOMING" ? basePrice : openPrice,
      basePrice,
      events,
      currentMinute: ctx.minute,
      matchStatus: ctx.status,
    });

    return {
      ...player,
      basePrice,
      openPrice: derived.openPrice,
      ...(derived.closePrice !== undefined
        ? { closePrice: derived.closePrice }
        : {}),
      initialPrice: basePrice,
      currentPrice: derived.currentPrice,
      previousPrice: derived.previousPrice,
      highPrice: derived.highPrice,
      lowPrice: derived.lowPrice,
      volume: derived.volume,
      events: derived.events,
      priceHistory: derived.priceHistory,
    };
  });
}
