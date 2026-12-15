import {
  getPositionLine,
  type Match,
  type Player,
  type PositionLine,
} from "../types/index.ts";
import { canonicalizeTeamKey, resolveMatchClock } from "./matchSync.ts";
import { matchesPlayerSearchQuery } from "./playerDisplayName.ts";
import { resolvePlayerQuote, type PlayerQuote } from "./playerQuote.ts";

export type MarketPositionFilter = "ALL" | PositionLine;
export type MarketLeagueFilter =
  | "ALL"
  | "EPL"
  | "LALIGA"
  | "BUNDESLIGA"
  | "SERIEA"
  | "LIGUE1"
  | "AMATCH";
export type MarketSortMode = "GAINERS" | "LOSERS" | "PRICE" | "RATING";

export const DEFAULT_MARKET_PAGE_SIZE = 30;

export const MAJOR_LEAGUE_IDS = new Set<string>([
  "epl",
  "pl",
  "pl-2021",
  "cl",
  "ucl",
  "pd",
  "laliga",
  "bl1",
  "bundesliga",
  "sa",
  "serie",
  "seriea",
  "fl1",
  "ligue1",
  "ded",
  "ppl",
  "elc",
  "amatch",
  "wc",
  "ec",
  "nl",
  "ca",
]);

/**
 * 2026-27 season top-5 league club registry (single source of truth for
 * major-league eligibility and Market tab league filters).
 * Reflects 2025-26 -> 2026-27 promotions and relegations:
 * - EPL: +Coventry City, +Ipswich Town, +Hull City / -West Ham, -Burnley, -Wolves
 * - La Liga: +Racing Santander, +Deportivo La Coruna, +Malaga / -Girona, -Mallorca, -Real Oviedo (Leganes in 2nd tier)
 * - Bundesliga: +Schalke 04, +SV Elversberg, +SC Paderborn / -Heidenheim, -St. Pauli, -Wolfsburg
 * - Serie A: +Venezia, +Frosinone, +Monza / -Cremonese, -Hellas Verona, -Pisa
 * - Ligue 1: +Troyes, +Le Mans / -Metz, -Nantes
 */
export const MARKET_LEAGUE_SEASON = "2026-27";

interface SeasonLeagueClubSpec {
  teamKeys: ReadonlySet<string>;
  clubNames: ReadonlySet<string>;
}

const SEASON_2026_27_LEAGUE_CLUBS: Record<
  Exclude<MarketLeagueFilter, "ALL" | "AMATCH">,
  SeasonLeagueClubSpec
> = {
  EPL: {
    teamKeys: new Set([
      "ARS", "NEW", "TOT", "MCI", "LIV", "CHE", "MUN", "BHA", "CRY", "AVL",
      "EVE", "BRE", "FUL", "NFO", "BOU", "LEE", "SUN", "COV", "IPS", "HUL",
    ]),
    clubNames: new Set([
      "토트넘 홋스퍼", "Tottenham", "Tottenham Hotspur",
      "아스널", "아스날", "Arsenal",
      "뉴캐슬", "뉴캐슬 유나이티드", "Newcastle", "Newcastle United",
      "맨체스터 시티", "Manchester City",
      "리버풀", "Liverpool",
      "첼시", "Chelsea",
      "맨체스터 유나이티드", "Manchester United",
      "브라이튼", "Brighton",
      "크리스탈 팰리스", "Crystal Palace",
      "애스턴 빌라", "아스톤 빌라", "Aston Villa",
      "에버튼", "에버턴", "Everton",
      "브렌트퍼드", "브렌트포드", "Brentford",
      "풀럼", "Fulham",
      "노팅엄 포레스트", "Nottingham Forest",
      "본머스", "Bournemouth", "AFC Bournemouth",
      "리즈 유나이티드", "Leeds United",
      "선덜랜드", "Sunderland",
      "코번트리", "코번트리 시티", "Coventry City",
      "입스위치 타운", "Ipswich Town",
      "헐 시티", "Hull City",
    ]),
  },
  LALIGA: {
    teamKeys: new Set([
      "RMA", "BAR", "ATM", "RSO", "ATH", "VIL", "BET", "SEV", "VAL", "GET",
      "CEL", "OSA", "RAY", "ESP", "ALA", "ELC", "LEV", "RAC", "DEP", "MAL",
    ]),
    clubNames: new Set([
      "레알 마드리드", "Real Madrid",
      "FC 바르셀로나", "바르셀로나", "Barcelona",
      "아틀레티코 마드리드", "Atletico Madrid",
      "레알 소시에다드", "Real Sociedad",
      "아틀레틱 빌바오", "Athletic Club", "Athletic Bilbao",
      "비야레알", "Villarreal",
      "세비야", "Sevilla",
      "레알 베티스", "Real Betis",
      "발렌시아", "Valencia",
      "헤타페", "Getafe",
      "셀타 비고", "Celta Vigo",
      "오사수나", "Osasuna",
      "라요 바예카노", "Rayo Vallecano",
      "에스파뇰", "Espanyol",
      "알라베스", "Alaves",
      "엘체", "Elche",
      "레반테", "Levante",
      "라싱 산탄데르", "Racing Santander",
      "데포르티보 라 코루냐", "Deportivo La Coruna",
      "말라가", "Malaga",
    ]),
  },
  BUNDESLIGA: {
    teamKeys: new Set([
      "BAY", "LEV", "BVB", "RBL", "STU", "SGE", "M05", "BMG", "SCF",
      "HOF", "AUG", "HSV", "UNB", "SVW", "KOE", "S04", "ELV", "PAD",
    ]),
    clubNames: new Set([
      "바이에른 뮌헨", "Bayern Munich",
      "레버쿠젠", "Bayer Leverkusen",
      "도르트문트", "Borussia Dortmund",
      "마인츠", "Mainz 05",
      "슈투트가르트", "VfB Stuttgart",
      "묀헨글라트바흐", "Borussia Monchengladbach",
      "라이프치히", "RB 라이프치히", "RB Leipzig",
      "프라이부르크", "SC Freiburg",
      "아인트라흐트 프랑크푸르트", "Eintracht Frankfurt",
      "호펜하임", "Hoffenheim", "TSG Hoffenheim",
      "아우크스부르크", "Augsburg", "FC Augsburg",
      "함부르크", "Hamburger SV",
      "우니온 베를린", "Union Berlin",
      "베르더 브레멘", "Werder Bremen",
      "쾰른", "1. FC Koln",
      "샬케 04", "Schalke 04", "FC Schalke 04",
      "엘베르스베르크", "SV Elversberg",
      "파더보른", "SC Paderborn",
    ]),
  },
  SERIEA: {
    teamKeys: new Set([
      "INT", "JUV", "MIL", "NAP", "ATA", "ROM", "LAZ", "FIO", "BOL", "PAR",
      "GEN", "CAG", "TOR", "UDI", "COM", "LEC", "SAS", "VEN", "FRO", "MON",
    ]),
    clubNames: new Set([
      "인테르 밀란", "Inter",
      "유벤투스", "Juventus",
      "AC 밀란", "AC Milan",
      "나폴리", "Napoli",
      "파르마", "Parma",
      "아탈란타", "Atalanta",
      "AS 로마", "AS Roma",
      "라치오", "Lazio",
      "피오렌티나", "Fiorentina",
      "볼로냐", "Bologna",
      "제노아", "Genoa",
      "칼리아리", "Cagliari",
      "토리노", "Torino",
      "우디네세", "Udinese",
      "코모", "Como",
      "레체", "Lecce",
      "사수올로", "Sassuolo",
      "베네치아", "Venezia",
      "프로시노네", "Frosinone",
      "몬차", "Monza",
    ]),
  },
  LIGUE1: {
    teamKeys: new Set([
      "PSG", "MON", "OM", "OL", "LIL", "NIC", "REN", "LEN", "STR", "TOU",
      "SB29", "AUX", "ANG", "HAC", "LOR", "PFC", "TRO", "LEM",
    ]),
    clubNames: new Set([
      "파리 생제르맹", "Paris Saint Germain", "PSG",
      "AS 모나코", "Monaco",
      "스타드 렌", "Rennes",
      "마르세유", "Marseille",
      "리옹", "Lyon",
      "릴", "Lille",
      "니스", "Nice",
      "랑스", "Lens",
      "스트라스부르", "Strasbourg",
      "툴루즈", "Toulouse",
      "브레스트", "Brest",
      "오세르", "Auxerre",
      "앙제", "Angers",
      "르아브르", "Le Havre",
      "로리앙", "Lorient",
      "파리 FC", "Paris FC",
      "트루아", "Troyes",
      "르망", "Le Mans",
    ]),
  },
};

const INTERNATIONAL_CANONICAL_TEAM_KEYS = [
  "KOR", "JPN", "ENG", "ESP", "NOR", "POR", "FRA", "GER", "BRA", "ARG", "NED", "ITA",
] as const;

const MAJOR_CANONICAL_TEAM_KEYS = new Set<string>([
  ...SEASON_2026_27_LEAGUE_CLUBS.EPL.teamKeys,
  ...SEASON_2026_27_LEAGUE_CLUBS.LALIGA.teamKeys,
  ...SEASON_2026_27_LEAGUE_CLUBS.BUNDESLIGA.teamKeys,
  ...SEASON_2026_27_LEAGUE_CLUBS.SERIEA.teamKeys,
  ...SEASON_2026_27_LEAGUE_CLUBS.LIGUE1.teamKeys,
  ...INTERNATIONAL_CANONICAL_TEAM_KEYS,
]);

function matchesSeasonLeagueClub(
  player: Player,
  league: Exclude<MarketLeagueFilter, "ALL" | "AMATCH">
): boolean {
  const spec = SEASON_2026_27_LEAGUE_CLUBS[league];
  const club = (player.teamName || "").trim();
  if (spec.clubNames.has(club)) return true;
  const teamKey = canonicalizeTeamKey({
    id: player.teamId,
    name: player.teamName,
    shortName: player.teamShort,
  });
  return spec.teamKeys.has(teamKey);
}

const MAJOR_AMATCH_NATIONAL_TEAMS = new Set([
  "대한민국",
  "일본",
  "잉글랜드",
  "스페인",
  "노르웨이",
  "포르투갈",
]);

function resolveLinkedMatch(
  player: Player,
  matches: readonly Match[],
  belongsToMatch?: (p: Player, m?: Match | null) => boolean,
  matchById?: ReadonlyMap<string, Match>
): Match | undefined {
  const direct = matchById
    ? matchById.get(player.matchId)
    : matches.find((m) => m.id === player.matchId);
  if (direct) return direct;
  if (belongsToMatch) {
    return matches.find((m) => belongsToMatch(player, m));
  }
  return undefined;
}

function isMajorLeaguePlayerWithLinked(
  player: Player,
  linked: Match | undefined
): boolean {
  if (linked) {
    const lid = (linked.leagueId || "").trim().toLowerCase();
    if (MAJOR_LEAGUE_IDS.has(lid) || Boolean(linked.isInternational)) {
      return true;
    }
    // Explicitly tagged minor API league (e.g. `af-league-103`) -> exclude unless club itself is major
    if (lid.startsWith("af-league-")) {
      const teamKey = canonicalizeTeamKey({
        id: player.teamId,
        name: player.teamName,
        shortName: player.teamShort,
      });
      return MAJOR_CANONICAL_TEAM_KEYS.has(teamKey);
    }
  }

  // Curated core players (`p-...`) are always major-league/international tracked assets
  if (player.id.startsWith("p-")) {
    return true;
  }

  if (
    matchesSeasonLeagueClub(player, "EPL") ||
    matchesSeasonLeagueClub(player, "LALIGA") ||
    matchesSeasonLeagueClub(player, "BUNDESLIGA") ||
    matchesSeasonLeagueClub(player, "SERIEA") ||
    matchesSeasonLeagueClub(player, "LIGUE1")
  ) {
    return true;
  }

  const teamKey = canonicalizeTeamKey({
    id: player.teamId,
    name: player.teamName,
    shortName: player.teamShort,
  });
  return MAJOR_CANONICAL_TEAM_KEYS.has(teamKey);
}

/**
 * Determine whether a player belongs to a major tracked competition/club rather than
 * an incidental minor-league API fixture (e.g. Eliteserien "Viking", Malaysia "Sabah FA").
 */
export function isMajorLeaguePlayer(
  player: Player,
  matches: readonly Match[],
  belongsToMatch?: (p: Player, m?: Match | null) => boolean
): boolean {
  const linked = resolveLinkedMatch(player, matches, belongsToMatch);
  return isMajorLeaguePlayerWithLinked(player, linked);
}

function doesPlayerMatchMarketLeagueWithLinked(
  player: Player,
  league: MarketLeagueFilter,
  playerMatch: Match | undefined,
  isNationalTeamMatchFn?: (m?: Match | null) => boolean
): boolean {
  if (league === "ALL") return true;
  const lid = (playerMatch?.leagueId || "").toLowerCase();
  const club = (player.teamName || "").trim();

  if (league === "AMATCH") {
    return (
      Boolean(player.nationalTeam && player.nationalTeam !== "기타") &&
      (Boolean(isNationalTeamMatchFn?.(playerMatch)) ||
        Boolean(playerMatch?.isInternational) ||
        MAJOR_AMATCH_NATIONAL_TEAMS.has(player.nationalTeam))
    );
  }
  if (league === "EPL") {
    return lid === "epl" || lid === "pl" || lid === "pl-2021" || matchesSeasonLeagueClub(player, "EPL");
  }
  if (league === "LALIGA") {
    return lid === "laliga" || lid === "pd" || matchesSeasonLeagueClub(player, "LALIGA");
  }
  if (league === "BUNDESLIGA") {
    return lid === "bundesliga" || lid === "bl1" || matchesSeasonLeagueClub(player, "BUNDESLIGA");
  }
  if (league === "SERIEA") {
    return lid === "seriea" || lid === "serie" || lid === "sa" || matchesSeasonLeagueClub(player, "SERIEA");
  }
  if (league === "LIGUE1") {
    return lid === "ligue1" || lid === "fl1" || matchesSeasonLeagueClub(player, "LIGUE1");
  }
  return true;
}

export function doesPlayerMatchMarketLeague(
  player: Player,
  league: MarketLeagueFilter,
  matches: readonly Match[],
  belongsToMatch?: (p: Player, m?: Match | null) => boolean,
  isNationalTeamMatchFn?: (m?: Match | null) => boolean
): boolean {
  if (league === "ALL") return true;
  const playerMatch = resolveLinkedMatch(player, matches, belongsToMatch);
  return doesPlayerMatchMarketLeagueWithLinked(
    player,
    league,
    playerMatch,
    isNationalTeamMatchFn
  );
}

export interface MarketRankingResult {
  items: Player[];
  totalAllCount: number;
  minorExcludedCount: number;
}

/**
 * Filter and sort the Market tab player list:
 * - Searching (`searchQuery` non-empty) searches across ALL players (including minor leagues).
 * - Default browsing hides incidental minor-league API clutter unless `includeMinorLeagues` is enabled
 *   (user watchlist/held players are always kept visible).
 * - Sorts major/active players cleanly under the selected `sortMode`.
 */
export function buildMarketRankingList(params: {
  players: readonly Player[];
  matches: readonly Match[];
  quoteByPlayerId: ReadonlyMap<string, PlayerQuote>;
  searchQuery: string;
  posFilter: MarketPositionFilter;
  leagueFilter: MarketLeagueFilter;
  sortMode: MarketSortMode;
  onlySurge5: boolean;
  onlyWonderkid: boolean;
  onlyWatchlist: boolean;
  watchlist: readonly string[];
  heldPlayerIds?: ReadonlySet<string>;
  includeMinorLeagues?: boolean;
  belongsToMatch?: (p: Player, m?: Match | null) => boolean;
  isNationalTeamMatchFn?: (m?: Match | null) => boolean;
}): MarketRankingResult {
  const q = params.searchQuery.trim();
  const isSearching = q.length > 0;
  const includeMinor = Boolean(params.includeMinorLeagues) || isSearching || params.onlyWatchlist;
  const watchlistSet = new Set(params.watchlist);
  const matchById = new Map(params.matches.map((m) => [m.id, m] as const));
  const matchIsLiveById = new Map<string, boolean>();
  for (const m of params.matches) {
    matchIsLiveById.set(m.id, resolveMatchClock(m).isLive);
  }

  let minorExcludedCount = 0;
  const majorFlags = new Map<string, boolean>();
  const liveFlags = new Map<string, boolean>();
  const filtered: Player[] = [];

  for (const p of params.players) {
    const linked = resolveLinkedMatch(
      p,
      params.matches,
      params.belongsToMatch,
      matchById
    );
    const isMajor = isMajorLeaguePlayerWithLinked(p, linked);
    majorFlags.set(p.id, isMajor);
    liveFlags.set(
      p.id,
      linked ? matchIsLiveById.get(linked.id) ?? false : false
    );

    if (isSearching && !matchesPlayerSearchQuery(p, q)) {
      continue;
    }
    if (params.posFilter !== "ALL" && getPositionLine(p.position) !== params.posFilter) {
      continue;
    }
    if (
      !doesPlayerMatchMarketLeagueWithLinked(
        p,
        params.leagueFilter,
        linked,
        params.isNationalTeamMatchFn
      )
    ) {
      continue;
    }

    const quote =
      params.quoteByPlayerId.get(p.id) ??
      resolvePlayerQuote(p, resolveMatchClock(linked).status);
    if (params.onlySurge5 && quote.changePct < 5) {
      continue;
    }
    if (
      params.onlyWonderkid &&
      p.tier !== "C" &&
      (p.basePrice ?? p.initialPrice) >= 5000
    ) {
      continue;
    }
    const isWatched = watchlistSet.has(p.id);
    if (params.onlyWatchlist && !isWatched) {
      continue;
    }

    const isHeld = Boolean(params.heldPlayerIds?.has(p.id));
    if (!includeMinor && params.leagueFilter === "ALL" && !isMajor && !isWatched && !isHeld) {
      minorExcludedCount += 1;
      continue;
    }

    filtered.push(p);
  }

  const sorted = filtered.sort((a, b) => {
    // When minor leagues are included alongside major leagues (without active search), prioritize major/active assets first
    if (!isSearching && params.includeMinorLeagues) {
      const majDiff = (majorFlags.get(b.id) ? 1 : 0) - (majorFlags.get(a.id) ? 1 : 0);
      if (majDiff !== 0) return majDiff;
    }

    const quoteA =
      params.quoteByPlayerId.get(a.id) ?? resolvePlayerQuote(a, "UPCOMING");
    const quoteB =
      params.quoteByPlayerId.get(b.id) ?? resolvePlayerQuote(b, "UPCOMING");

    if (params.sortMode === "GAINERS") {
      const diff = quoteB.changePct - quoteA.changePct;
      if (diff !== 0) return diff;
      const liveDiff = (liveFlags.get(b.id) ? 1 : 0) - (liveFlags.get(a.id) ? 1 : 0);
      if (liveDiff !== 0) return liveDiff;
      return (quoteB.volume ?? 0) - (quoteA.volume ?? 0);
    }
    if (params.sortMode === "LOSERS") {
      const diff = quoteA.changePct - quoteB.changePct;
      if (diff !== 0) return diff;
      return (quoteB.volume ?? 0) - (quoteA.volume ?? 0);
    }
    if (params.sortMode === "PRICE") {
      return quoteB.currentPrice - quoteA.currentPrice;
    }
    const ratingA = quoteA.isPreMatch ? 0 : a.stats.rating;
    const ratingB = quoteB.isPreMatch ? 0 : b.stats.rating;
    const ratingDiff = ratingB - ratingA;
    if (ratingDiff !== 0) return ratingDiff;
    const liveDiff = (liveFlags.get(b.id) ? 1 : 0) - (liveFlags.get(a.id) ? 1 : 0);
    if (liveDiff !== 0) return liveDiff;
    return quoteB.changePct - quoteA.changePct;
  });

  return {
    items: sorted,
    totalAllCount: params.players.length,
    minorExcludedCount,
  };
}

export interface PaginatedMarketPlayers {
  visibleItems: Player[];
  totalCount: number;
  hasMore: boolean;
  remainingCount: number;
  nextVisibleCount: number;
}

export function paginateMarketPlayers(
  items: readonly Player[],
  visibleCount: number,
  pageSize = DEFAULT_MARKET_PAGE_SIZE
): PaginatedMarketPlayers {
  const safeLimit = Math.max(pageSize, visibleCount);
  const visibleItems = items.slice(0, safeLimit);
  const totalCount = items.length;
  const remainingCount = Math.max(0, totalCount - visibleItems.length);
  return {
    visibleItems,
    totalCount,
    hasMore: remainingCount > 0,
    remainingCount,
    nextVisibleCount: Math.min(totalCount, safeLimit + pageSize),
  };
}

export type HotSpotlightCategory =
  | "TOP_GAINER"
  | "TOP_VOLUME"
  | "TOP_RATING"
  | "TOP_ATTACK"
  | "TOP_BLUECHIP"
  | "MOMENTUM";

export interface HotSpotlightItem {
  player: Player;
  quote: PlayerQuote;
  category: HotSpotlightCategory;
  reasonLabel: string;
  tone: "emerald" | "sky" | "amber" | "violet" | "slate";
}

/**
 * Dynamically select up to 6 distinct Hot Player Spotlight cards from live data
 * (major-league/active players prioritized) with explicit quantitative evidence labels:
 * 1. Top Gainer (수익률 1위)
 * 2. Top Volume (거래량 1위)
 * 3. Top Match Rating (평점 1위)
 * 4. Top Attack Points — Goals/Assists (공격P 선두)
 * 5. Highest Market Cap / Blue-Chip Price (최고가 우량주)
 * 6. Top Runner-Up Momentum (급등 상위 / 거래 상위)
 */
export function selectHotSpotlightPlayers(params: {
  players: readonly Player[];
  matches: readonly Match[];
  quoteByPlayerId: ReadonlyMap<string, PlayerQuote>;
  count?: number;
  belongsToMatch?: (p: Player, m?: Match | null) => boolean;
}): HotSpotlightItem[] {
  const targetCount = Math.max(1, params.count ?? 6);
  if (params.players.length === 0) return [];

  const matchById = new Map(params.matches.map((m) => [m.id, m] as const));
  const majorPool = params.players.filter((p) =>
    isMajorLeaguePlayerWithLinked(
      p,
      resolveLinkedMatch(p, params.matches, params.belongsToMatch, matchById)
    )
  );
  const pool = majorPool.length >= targetCount ? majorPool : [...params.players];

  const enriched = pool.map((player) => {
    const linked = resolveLinkedMatch(
      player,
      params.matches,
      params.belongsToMatch,
      matchById
    );
    const quote =
      params.quoteByPlayerId.get(player.id) ??
      resolvePlayerQuote(player, resolveMatchClock(linked).status);
    const volume = quote.isPreMatch
      ? 0
      : Math.max(0, quote.volume ?? player.volume ?? 0);
    const goals = quote.isPreMatch ? 0 : player.stats?.goals ?? 0;
    const assists = quote.isPreMatch ? 0 : player.stats?.assists ?? 0;
    const attackScore = goals * 2 + assists;
    const rating = quote.isPreMatch ? 0 : player.stats?.rating ?? 0;
    const marketCap = quote.currentPrice * Math.max(1, player.totalShares ?? 1000);
    return { player, quote, volume, goals, assists, attackScore, rating, marketCap };
  });

  const picked = new Set<string>();
  const result: HotSpotlightItem[] = [];

  const pickBest = (
    candidates: typeof enriched,
    sortFn: (a: (typeof enriched)[number], b: (typeof enriched)[number]) => number,
    predicate: (item: (typeof enriched)[number]) => boolean,
    buildItem: (item: (typeof enriched)[number]) => HotSpotlightItem
  ): boolean => {
    let winner: (typeof enriched)[number] | undefined;
    for (const c of candidates) {
      if (picked.has(c.player.id) || !predicate(c)) continue;
      if (!winner || sortFn(c, winner) < 0) {
        winner = c;
      }
    }
    if (!winner) return false;
    picked.add(winner.player.id);
    result.push(buildItem(winner));
    return true;
  };

  // Slot 1: Top Gainer (수익률 1위)
  pickBest(
    enriched,
    (a, b) => b.quote.changePct - a.quote.changePct || b.volume - a.volume,
    (c) => c.quote.changePct > 0,
    (c) => ({
      player: c.player,
      quote: c.quote,
      category: "TOP_GAINER",
      reasonLabel: `수익률 1위 +${c.quote.changePct.toFixed(1)}%`,
      tone: "emerald",
    })
  );

  // Slot 2: Top Volume (거래량 1위)
  pickBest(
    enriched,
    (a, b) => b.volume - a.volume || b.quote.changePct - a.quote.changePct,
    (c) => c.volume > 0,
    (c) => ({
      player: c.player,
      quote: c.quote,
      category: "TOP_VOLUME",
      reasonLabel: `거래량 1위 · ${c.volume.toLocaleString()}`,
      tone: "sky",
    })
  );

  // Slot 3: Top Match Rating (평점 1위)
  pickBest(
    enriched,
    (a, b) => b.rating - a.rating || b.attackScore - a.attackScore,
    (c) => c.rating > 0,
    (c) => ({
      player: c.player,
      quote: c.quote,
      category: "TOP_RATING",
      reasonLabel: `평점 1위 ★${c.rating.toFixed(1)}`,
      tone: "amber",
    })
  );

  // Slot 4: Top Attack Points (득점/도움 선두)
  pickBest(
    enriched,
    (a, b) =>
      b.attackScore - a.attackScore ||
      b.goals - a.goals ||
      b.rating - a.rating,
    (c) => c.attackScore > 0,
    (c) => {
      const parts: string[] = [];
      if (c.goals > 0) parts.push(`${c.goals}골`);
      if (c.assists > 0) parts.push(`${c.assists}도움`);
      return {
        player: c.player,
        quote: c.quote,
        category: "TOP_ATTACK",
        reasonLabel: `공격P · ${parts.join(" ")}`,
        tone: "violet",
      };
    }
  );

  // Slot 5: Highest Price Blue-Chip (최고가 우량주)
  pickBest(
    enriched,
    (a, b) =>
      b.quote.currentPrice - a.quote.currentPrice || b.marketCap - a.marketCap,
    () => true,
    (c) => ({
      player: c.player,
      quote: c.quote,
      category: "TOP_BLUECHIP",
      reasonLabel: `최고가 · ${c.quote.currentPrice.toLocaleString()}P`,
      tone: "slate",
    })
  );

  // Slot 6+ (fill up to targetCount): Runner-Up Momentum Gainer -> Volume -> Rating fallback
  while (result.length < targetCount) {
    const added =
      pickBest(
        enriched,
        (a, b) => b.quote.changePct - a.quote.changePct || b.volume - a.volume,
        (c) => c.quote.changePct > 0,
        (c) => ({
          player: c.player,
          quote: c.quote,
          category: "MOMENTUM",
          reasonLabel: `급등 상위 +${c.quote.changePct.toFixed(1)}%`,
          tone: "emerald",
        })
      ) ||
      pickBest(
        enriched,
        (a, b) =>
          b.volume - a.volume ||
          b.rating - a.rating ||
          b.quote.currentPrice - a.quote.currentPrice,
        () => true,
        (c) => {
          const isIdlePre = c.volume <= 0 && (c.quote.isPreMatch || c.rating <= 0);
          return {
            player: c.player,
            quote: c.quote,
            category: "MOMENTUM",
            reasonLabel:
              c.volume > 0
                ? `거래 상위 · ${c.volume.toLocaleString()}`
                : isIdlePre
                ? "기준가 · 장전 대기"
                : `평점 ★${c.rating.toFixed(1)}`,
            tone: isIdlePre ? "slate" : "sky",
          };
        }
      );
    if (!added) break;
  }

  return result.slice(0, targetCount);
}
