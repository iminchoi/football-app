/**
 * Server-side loader for one date's match list.
 *
 * Shared by `GET /api/matches?date=` and the home page, which renders today's
 * list on the server. Provider order: API-Football (`API_FOOTBALL_KEY`), then
 * football-data.org (`FOOTBALL_DATA_API_KEY`), then the demo fixtures.
 * Server-only: reads secret environment variables.
 */
import {
  normalizeDetailedPosition,
  type ApiLineupPlayer,
  type ApiMatchEvent,
  type Match,
  type MatchStatus,
  type Position,
} from "../../types/index.ts";
import {
  INITIAL_MATCHES,
  NATIONAL_TEAM_DUMMY_MATCHES,
} from "../../data/dummyData.ts";
import {
  deduplicateMatches,
  formatDisplayLeagueMeta,
  isKickoffWithinInPlayWindow,
  selectOvernightCarryoverMatches,
  shouldIncludePreviousDayCarryover,
} from "../matchSync.ts";
import {
  ApiFootballError,
  ApiFootballProvider,
  getActiveMatchDataProvider,
} from "../providers/index.ts";
import { isInMatchDateRange, MATCH_DATE_RANGE_DAYS } from "../matchDateRange.ts";
import { filterDisplayableMatches } from "../matchDisplayFilter.ts";
import { toClientMatch } from "../matchFacts.ts";
import { attachPricingRates } from "../repositories/fixturePricingInputsRepository.ts";
import { applyPlayerListings } from "../repositories/playerListingRepository.ts";
import { resolveMatchTeamColors } from "../teamColors.ts";

/** Body of `GET /api/matches?date=` and the home page's server-loaded list. */
export interface MatchesForDatePayload {
  source:
    | "API_FOOTBALL"
    | "MOCK_FALLBACK"
    | "API_ERROR_FALLBACK"
    | "AMATCH_FALLBACK"
    | "FOOTBALL_DATA_API"
    | "NETWORK_FALLBACK";
  /** Requested date, `YYYY-MM-DD` (KST). */
  date: string;
  matches: Match[];
  count?: number;
  fromCache?: boolean;
  staleFallback?: boolean;
  /** An expired cached list was served while a background refresh runs (`staleWhileRevalidateMs`). */
  revalidating?: boolean;
  /** User-facing note shown above the list (Korean). */
  message?: string;
  errorDetail?: unknown;
}

const FOOTBALL_DATA_BASE_URL = "https://api.football-data.org/v4/matches";

// Upper bound for each upstream call so a stalled provider cannot hang the route.
const UPSTREAM_TIMEOUT_MS = 8000;

const INTERNATIONAL_COMPETITION_CODES = new Set([
  "WC",
  "EC",
  "UNL",
  "NL",
  "CA",
  "AMATCH",
]);

const INTERNATIONAL_COMPETITION_IDS = new Set([
  "2000", // FIFA World Cup
  "2018", // UEFA European Championship
  "2154", // UEFA Nations League
  "2080", // Copa America
]);

// Supported major club leagues + international (A-Match) competitions by code and numeric ID
const TARGET_COMPETITION_CODES = new Set([
  "WC",  // FIFA World Cup / Qualifiers (2000)
  "EC",  // UEFA European Championship (2018)
  "UNL", // UEFA Nations League (2154)
  "NL",  // Nations League alias
  "CLI", // Copa Libertadores / International
  "CA",  // Copa America (2080)
  "PL",  // Premier League (2021)
  "PD",  // La Liga (2014)
  "BL1", // Bundesliga (2002)
  "SA",  // Serie A (2019)
  "FL1", // Ligue 1 (2015)
  "CL",  // UEFA Champions League (2001)
  "DED", // Eredivisie (2003)
  "PPL", // Primeira Liga (2017)
  "ELC", // Championship (2016)
]);

const TARGET_COMPETITION_IDS = new Set([
  "2000", // FIFA World Cup
  "2018", // UEFA European Championship
  "2154", // UEFA Nations League
  "2080", // Copa America
  "2021", // Premier League
  "2014", // La Liga
  "2002", // Bundesliga
  "2019", // Serie A
  "2015", // Ligue 1
  "2001", // UEFA Champions League
  "2003", // Eredivisie
  "2017", // Primeira Liga
  "2016", // Championship
]);

const LEAGUE_KO_MAP: Record<string, { name: string; country: string; order: number }> = {
  WC: { name: "FIFA 월드컵 / 예선", country: "국제 (A매치)", order: 0 },
  "2000": { name: "FIFA 월드컵 / 예선", country: "국제 (A매치)", order: 0 },
  EC: { name: "UEFA 유로 챔피언십", country: "유럽 (A매치)", order: 0 },
  "2018": { name: "UEFA 유로 챔피언십", country: "유럽 (A매치)", order: 0 },
  UNL: { name: "UEFA 네이션스리그", country: "유럽 (A매치)", order: 0 },
  NL: { name: "UEFA 네이션스리그", country: "유럽 (A매치)", order: 0 },
  "2154": { name: "UEFA 네이션스리그", country: "유럽 (A매치)", order: 0 },
  CA: { name: "코파 아메리카", country: "남미 (A매치)", order: 0 },
  "2080": { name: "코파 아메리카", country: "남미 (A매치)", order: 0 },
  PL: { name: "프리미어리그", country: "잉글랜드", order: 1 },
  "2021": { name: "프리미어리그", country: "잉글랜드", order: 1 },
  CL: { name: "UEFA 챔피언스리그", country: "유럽", order: 2 },
  "2001": { name: "UEFA 챔피언스리그", country: "유럽", order: 2 },
  PD: { name: "라리가", country: "스페인", order: 3 },
  "2014": { name: "라리가", country: "스페인", order: 3 },
  BL1: { name: "분데스리가", country: "독일", order: 4 },
  "2002": { name: "분데스리가", country: "독일", order: 4 },
  SA: { name: "세리에 A", country: "이탈리아", order: 5 },
  "2019": { name: "세리에 A", country: "이탈리아", order: 5 },
  FL1: { name: "리그 1", country: "프랑스", order: 6 },
  "2015": { name: "리그 1", country: "프랑스", order: 6 },
  DED: { name: "에레디비시", country: "네덜란드", order: 7 },
  "2003": { name: "에레디비시", country: "네덜란드", order: 7 },
  PPL: { name: "프리메이라리가", country: "포르투갈", order: 8 },
  "2017": { name: "프리메이라리가", country: "포르투갈", order: 8 },
  ELC: { name: "챔피언십", country: "잉글랜드", order: 9 },
  "2016": { name: "챔피언십", country: "잉글랜드", order: 9 },
};

function mapApiStatus(rawStatus: string): MatchStatus {
  const upper = rawStatus.trim().toUpperCase();
  if (
    upper === "IN_PLAY" ||
    upper === "PAUSED" ||
    upper === "HT" ||
    upper === "HALF_TIME" ||
    upper === "LIVE"
  ) {
    return "LIVE";
  }
  if (upper === "FINISHED" || upper === "AWARDED") {
    return "FT";
  }
  return "UPCOMING";
}

function normalizeFormationCode(
  rawFormation?: string,
  fallback: "4-3-3" | "4-2-3-1" = "4-3-3",
  preserveNumericDashed = false
): string {
  if (!rawFormation) return fallback;
  const cleaned = rawFormation.trim();
  if (cleaned === "4-2-3-1") return "4-2-3-1";
  if (cleaned === "4-3-3") return "4-3-3";
  if (preserveNumericDashed && /^\d+(?:-\d+){2,3}$/.test(cleaned)) {
    const parts = cleaned.split("-").map(Number);
    if (parts.reduce((sum, n) => sum + n, 0) === 10) {
      return cleaned;
    }
  }
  return fallback;
}

function normalizePosition(
  rawPos: string | undefined,
  counts: { df: number; mf: number; fw: number }
): Position {
  if (!rawPos) return "CM";
  const upper = rawPos.trim().toUpperCase();

  // If rawPos is generic "DF" / "DEFENCE" / "DEFENDER", distribute across LB, CB, CB, RB
  if (upper === "DF" || upper === "DEFENCE" || upper === "DEFENDER") {
    const dfCycle: Position[] = ["LB", "CB", "CB", "RB"];
    const pos = dfCycle[counts.df % dfCycle.length];
    counts.df += 1;
    return pos;
  }
  // If rawPos is generic "MF" / "MIDFIELD" / "MIDFIELDER", distribute across CM, DM, CAM
  if (upper === "MF" || upper === "MIDFIELD" || upper === "MIDFIELDER") {
    const mfCycle: Position[] = ["CM", "DM", "CAM", "LAM", "RAM"];
    const pos = mfCycle[counts.mf % mfCycle.length];
    counts.mf += 1;
    return pos;
  }
  // If rawPos is generic "FW" / "OFFENCE" / "FORWARD" / "ATTACK", distribute across LW, ST, RW
  if (
    upper === "FW" ||
    upper === "OFFENCE" ||
    upper === "FORWARD" ||
    upper === "ATTACK"
  ) {
    const fwCycle: Position[] = ["LW", "ST", "RW"];
    const pos = fwCycle[counts.fw % fwCycle.length];
    counts.fw += 1;
    return pos;
  }

  return normalizeDetailedPosition(rawPos);
}

function calculatePlayerAge(dateOfBirth?: string, rawAge?: number): number | undefined {
  if (typeof rawAge === "number" && Number.isFinite(rawAge) && rawAge > 0) {
    return rawAge;
  }
  if (!dateOfBirth) return undefined;
  const dob = new Date(dateOfBirth);
  if (Number.isNaN(dob.getTime())) return undefined;
  const now = new Date();
  let age = now.getFullYear() - dob.getFullYear();
  const monthDiff = now.getMonth() - dob.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && now.getDate() < dob.getDate())) {
    age--;
  }
  return age > 0 ? age : undefined;
}

interface FootballDataLineupPlayerRaw {
  id?: number | string;
  externalId?: string;
  name?: string;
  position?: string;
  grid?: string;
  shirtNumber?: number;
  team?: string;
  currentTeam?: { name?: string };
  nationalTeam?: string;
  nationality?: string;
  dateOfBirth?: string;
  age?: number;
  isCaptain?: boolean;
  subInMinute?: number;
  subOutMinute?: number;
  yellowCards?: number;
  redCards?: number;
  rating?: number;
  minutesPlayed?: number;
  goals?: number;
  assists?: number;
  shotsTotal?: number;
  shotsOnTarget?: number;
  passesTotal?: number;
  /** Count of accurate passes (API-Football fixture `passes.accuracy`), not a percentage. */
  passAccuracy?: number;
  keyPasses?: number;
  tackles?: number;
  interceptions?: number;
  blocks?: number;
  dribblesAttempted?: number;
  dribblesSuccess?: number;
  duelsTotal?: number;
  duelsWon?: number;
  saves?: number;
  /** Goals conceded while on the pitch (API-Football `goals.conceded`); meaningful for GK only. */
  goalsConceded?: number;
}

interface FootballDataTeamRaw {
  id?: number | string;
  name?: string;
  shortName?: string;
  tla?: string;
  crest?: string;
  formation?: string;
  manager?: string;
  coach?: { id?: number | string; name?: string; nationality?: string };
  lineup?: FootballDataLineupPlayerRaw[];
  bench?: FootballDataLineupPlayerRaw[];
}

interface FootballDataEventPersonRaw {
  id?: number | string;
  name?: string;
}

interface FootballDataGoalRaw {
  minute?: number;
  injuryTime?: number | null;
  type?: string;
  team?: { id?: number | string; name?: string };
  scorer?: FootballDataEventPersonRaw;
  assist?: FootballDataEventPersonRaw | null;
}

interface FootballDataBookingRaw {
  minute?: number;
  team?: { id?: number | string; name?: string };
  player?: FootballDataEventPersonRaw;
  card?: string;
}

interface FootballDataSubstitutionRaw {
  minute?: number;
  team?: { id?: number | string; name?: string };
  playerOut?: FootballDataEventPersonRaw;
  playerIn?: FootballDataEventPersonRaw;
}

interface FootballDataMatchRaw {
  id?: number | string;
  utcDate?: string;
  status?: string;
  minute?: number;
  area?: { name?: string };
  competition?: {
    id?: number | string;
    code?: string;
    name?: string;
    emblem?: string;
  };
  score?: {
    fullTime?: { home?: number | null; away?: number | null };
    halfTime?: { home?: number | null; away?: number | null };
  };
  homeTeam?: FootballDataTeamRaw;
  awayTeam?: FootballDataTeamRaw;
  goals?: FootballDataGoalRaw[];
  bookings?: FootballDataBookingRaw[];
  substitutions?: FootballDataSubstitutionRaw[];
}

function normalizeMatchEvents(
  rawMatch: FootballDataMatchRaw,
  matchId: string
): ApiMatchEvent[] | undefined {
  const events: ApiMatchEvent[] = [];

  if (Array.isArray(rawMatch.goals)) {
    rawMatch.goals.forEach((goal, idx) => {
      const minute = Math.min(90, Math.max(1, Number(goal.minute ?? 45)));
      const goalType = String(goal.type || "REGULAR").toUpperCase();
      if (goalType === "OWN") return;

      const scorerName = String(goal.scorer?.name || "").trim();
      if (scorerName) {
        const scorerId =
          goal.scorer?.id !== undefined ? String(goal.scorer.id) : undefined;
        events.push({
          id: `${matchId}-goal-${minute}-${scorerId ?? idx}`,
          minute,
          type: "GOAL",
          playerId: scorerId,
          playerName: scorerName,
          teamName: goal.team?.name,
          source: "REAL",
        });
      }

      const assistName = String(goal.assist?.name || "").trim();
      if (assistName) {
        const assistId =
          goal.assist?.id !== undefined ? String(goal.assist.id) : undefined;
        events.push({
          id: `${matchId}-assist-${minute}-${assistId ?? idx}`,
          minute,
          type: "ASSIST",
          playerId: assistId,
          playerName: assistName,
          teamName: goal.team?.name,
          source: "REAL",
        });
      }
    });
  }

  if (Array.isArray(rawMatch.bookings)) {
    rawMatch.bookings.forEach((booking, idx) => {
      const playerName = String(booking.player?.name || "").trim();
      if (!playerName) return;
      const minute = Math.min(95, Math.max(1, Number(booking.minute ?? 45)));
      const cardUpper = String(booking.card || "YELLOW").toUpperCase();
      const eventType =
        cardUpper.includes("RED") ? "RED_CARD" : "YELLOW_CARD";
      const playerId =
        booking.player?.id !== undefined
          ? String(booking.player.id)
          : undefined;

      events.push({
        id: `${matchId}-${eventType.toLowerCase()}-${minute}-${playerId ?? idx}`,
        minute,
        type: eventType,
        playerId,
        playerName,
        teamName: booking.team?.name,
        source: "REAL",
      });
    });
  }

  if (Array.isArray(rawMatch.substitutions)) {
    rawMatch.substitutions.forEach((sub, idx) => {
      const outName = String(sub.playerOut?.name || "").trim();
      const inName = String(sub.playerIn?.name || "").trim();
      const minute = Math.min(95, Math.max(1, Number(sub.minute ?? 60)));
      if (outName) {
        const outId =
          sub.playerOut?.id !== undefined
            ? String(sub.playerOut.id)
            : undefined;

        events.push({
          id: `${matchId}-subout-${minute}-${outId ?? idx}`,
          minute,
          type: "SUB_OUT",
          playerId: outId,
          playerName: outName,
          teamName: sub.team?.name,
          source: "REAL",
        });
      }
      if (inName) {
        const inId =
          sub.playerIn?.id !== undefined ? String(sub.playerIn.id) : undefined;

        events.push({
          id: `${matchId}-subin-${minute}-${inId ?? idx}`,
          minute,
          type: "SUB_IN",
          playerId: inId,
          playerName: inName,
          teamName: sub.team?.name,
          source: "REAL",
        });
      }
    });
  }

  const hasExplicitEventArrays =
    Array.isArray(rawMatch.goals) ||
    Array.isArray(rawMatch.bookings) ||
    Array.isArray(rawMatch.substitutions);

  return events.length > 0 || hasExplicitEventArrays ? events : undefined;
}

function normalizeLineupPlayers(
  rawList: FootballDataLineupPlayerRaw[] | undefined,
  teamName: string,
  isInternational: boolean
): ApiLineupPlayer[] | undefined {
  if (!Array.isArray(rawList) || rawList.length === 0) return undefined;

  const positionCounts = { df: 0, mf: 0, fw: 0 };

  return rawList.map((raw: FootballDataLineupPlayerRaw, idx: number) => {
    const rawId = raw.id ?? raw.externalId;
    const rawName = String(raw.name || `선수 ${idx + 1}`).trim();
    const rawIdStr = rawId !== undefined ? String(rawId) : "";
    const externalId =
      raw.externalId !== undefined
        ? String(raw.externalId)
        : rawId !== undefined
        ? rawIdStr
        : `ext-${teamName.toLowerCase()}-${
            rawName
              .toLowerCase()
              .replace(/[^a-z0-9가-힣]+/g, "-")
              .replace(/^-+|-+$/g, "") || idx
          }`;
    const normalizedId =
      rawId !== undefined &&
      (rawIdStr.startsWith("p-") ||
        rawIdStr.startsWith("af-p-") ||
        rawIdStr.startsWith("api-p-"))
        ? rawIdStr
        : `api-p-${externalId}`;

    const position = normalizePosition(raw.position, positionCounts);

    const clubOrTeamName = String(
      raw.team || raw.currentTeam?.name || teamName
    ).trim();
    const nationalTeam = isInternational
      ? teamName
      : String(raw.nationalTeam || raw.nationality || "").trim();
    const age = calculatePlayerAge(raw.dateOfBirth, raw.age);

    return {
      id: normalizedId,
      externalId,
      name: rawName,
      position,
      ...(typeof raw.grid === "string" && raw.grid.trim()
        ? { grid: raw.grid.trim() }
        : {}),
      shirtNumber:
        typeof raw.shirtNumber === "number" ? raw.shirtNumber : undefined,
      team: clubOrTeamName,
      nationalTeam,
      ...(age !== undefined ? { age } : {}),
      ...(raw.isCaptain !== undefined ? { isCaptain: raw.isCaptain } : {}),
      ...(raw.subInMinute !== undefined ? { subInMinute: raw.subInMinute } : {}),
      ...(raw.subOutMinute !== undefined ? { subOutMinute: raw.subOutMinute } : {}),
      ...(raw.yellowCards !== undefined ? { yellowCards: raw.yellowCards } : {}),
      ...(raw.redCards !== undefined ? { redCards: raw.redCards } : {}),
      ...(raw.rating !== undefined ? { rating: raw.rating } : {}),
      ...(raw.minutesPlayed !== undefined ? { minutesPlayed: raw.minutesPlayed } : {}),
      ...(raw.goals !== undefined ? { goals: raw.goals } : {}),
      ...(raw.assists !== undefined ? { assists: raw.assists } : {}),
      ...(raw.shotsTotal !== undefined ? { shotsTotal: raw.shotsTotal } : {}),
      ...(raw.shotsOnTarget !== undefined ? { shotsOnTarget: raw.shotsOnTarget } : {}),
      ...(raw.passesTotal !== undefined ? { passesTotal: raw.passesTotal } : {}),
      ...(raw.passAccuracy !== undefined ? { passAccuracy: raw.passAccuracy } : {}),
      ...(raw.keyPasses !== undefined ? { keyPasses: raw.keyPasses } : {}),
      ...(raw.tackles !== undefined ? { tackles: raw.tackles } : {}),
      ...(raw.interceptions !== undefined ? { interceptions: raw.interceptions } : {}),
      ...(raw.blocks !== undefined ? { blocks: raw.blocks } : {}),
      ...(raw.dribblesAttempted !== undefined
        ? { dribblesAttempted: raw.dribblesAttempted }
        : {}),
      ...(raw.dribblesSuccess !== undefined
        ? { dribblesSuccess: raw.dribblesSuccess }
        : {}),
      ...(raw.duelsTotal !== undefined ? { duelsTotal: raw.duelsTotal } : {}),
      ...(raw.duelsWon !== undefined ? { duelsWon: raw.duelsWon } : {}),
      ...(raw.saves !== undefined ? { saves: raw.saves } : {}),
      ...(raw.goalsConceded !== undefined ? { goalsConceded: raw.goalsConceded } : {}),
    };
  });
}

export function enrichMatchMetadata(match: Match, defaultInternational = false): Match {
  const isInternational =
    match.isInternational ??
    (defaultInternational ||
      INTERNATIONAL_COMPETITION_CODES.has(match.leagueId.toUpperCase()) ||
      match.leagueCountry.includes("A매치") ||
      match.leagueName.includes("A매치"));

  const preserveFormation = match.providerMode === "DEEP_DATA";
  const resolvedColors = resolveMatchTeamColors(match.homeTeam, match.awayTeam);
  const displayLeague = formatDisplayLeagueMeta(
    match.leagueId,
    match.leagueName,
    match.leagueCountry
  );
  return {
    ...match,
    leagueName: displayLeague.leagueName,
    leagueCountry: displayLeague.leagueCountry,
    isInternational,
    homeTeam: {
      ...match.homeTeam,
      color: resolvedColors.homeColor,
      formation: normalizeFormationCode(
        match.homeTeam.formation,
        "4-3-3",
        preserveFormation
      ),
      lineup: normalizeLineupPlayers(
        match.homeTeam.lineup,
        match.homeTeam.name,
        isInternational
      ),
      bench: normalizeLineupPlayers(
        match.homeTeam.bench,
        match.homeTeam.name,
        isInternational
      ),
    },
    awayTeam: {
      ...match.awayTeam,
      color: resolvedColors.awayColor,
      formation: normalizeFormationCode(
        match.awayTeam.formation,
        "4-2-3-1",
        preserveFormation
      ),
      lineup: normalizeLineupPlayers(
        match.awayTeam.lineup,
        match.awayTeam.name,
        isInternational
      ),
      bench: normalizeLineupPlayers(
        match.awayTeam.bench,
        match.awayTeam.name,
        isInternational
      ),
    },
  };
}

function formatKstTime(utcDateStr: string): string {
  try {
    const date = new Date(utcDateStr);
    return date.toLocaleTimeString("ko-KR", {
      timeZone: "Asia/Seoul",
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "00:00";
  }
}

const KST_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function getKstTodayStr(): string {
  return KST_DATE_FORMATTER.format(new Date()); // Returns YYYY-MM-DD in KST
}

export function isValidDateStr(str: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(str);
}

function shiftDateString(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}


export interface LoadMatchesForDateOptions {
  /**
   * Serve an API-Football list that expired at most this long ago at once and
   * refresh it in the background. Leave unset where the caller needs the latest
   * scores (refresh button, live polling).
   */
  staleWhileRevalidateMs?: number;
  /** Receives the background refresh so the host keeps it alive after the response. */
  waitUntil?: (task: Promise<unknown>) => void;
}

/**
 * Attach listed player base prices and stored kickoff pricing rates in parallel.
 * The two enrichers touch disjoint fields (lineup `basePrice` vs match `pricingRates`
 * / `areRatesUnknown`), so running them concurrently saves one DB round-trip per call.
 */
export async function attachListingsAndPricingRates(
  matches: readonly Match[]
): Promise<Match[]> {
  if (matches.length === 0) return [];
  const [withListings, withRates] = await Promise.all([
    applyPlayerListings(matches),
    attachPricingRates(matches),
  ]);
  return withListings.map((match, idx) => {
    const rated = withRates[idx];
    if (!rated) return match;
    const merged = { ...match };
    if (rated.pricingRates !== undefined) merged.pricingRates = rated.pricingRates;
    else delete merged.pricingRates;
    if (rated.areRatesUnknown !== undefined) {
      merged.areRatesUnknown = rated.areRatesUnknown;
    } else {
      delete merged.areRatesUnknown;
    }
    return merged;
  });
}

/**
 * Load the match list for `targetDate` (`YYYY-MM-DD`, KST). Never throws: falls back to demo fixtures.
 * With a provider key, a date outside `getMatchDateRange` gets an empty list and a message.
 * Live-API lineup players are listed (`player_listings`) and carry their stored `basePrice`;
 * started matches carry their pricing rates.
 * The matches are ready for the client (`toClientMatch`).
 */
export async function loadMatchesForDate(
  targetDate: string,
  options?: LoadMatchesForDateOptions
): Promise<MatchesForDatePayload> {
  const payload = await loadUnlistedMatchesForDate(targetDate, options);
  // Also drops minor-league rows already stored in `fixtures_cache` by older code.
  const displayable = filterDisplayableMatches(payload.matches);
  const listed = await attachListingsAndPricingRates(displayable);
  const nowMs = Date.now();
  return {
    ...payload,
    ...(payload.count !== undefined ? { count: displayable.length } : {}),
    matches: listed.map((match) => toClientMatch(match, nowMs)),
  };
}

async function loadUnlistedMatchesForDate(
  targetDate: string,
  options?: LoadMatchesForDateOptions
): Promise<MatchesForDatePayload> {
  const rawAfKey = process.env.API_FOOTBALL_KEY?.trim() ?? "";
  const isAfKeyConfigured = ApiFootballProvider.isConfigured(rawAfKey);
  const nowMs = Date.now();
  const includePreviousDayCarryover = shouldIncludePreviousDayCarryover(
    targetDate,
    getKstTodayStr(),
    nowMs
  );

  const toRefusal = (source: MatchesForDatePayload["source"]): MatchesForDatePayload | null =>
    isInMatchDateRange(targetDate, getKstTodayStr())
      ? null
      : {
          source,
          date: targetDate,
          message: `경기 일정은 ${MATCH_DATE_RANGE_DAYS.PAST}일 전부터 ${MATCH_DATE_RANGE_DAYS.FUTURE}일 뒤까지만 볼 수 있습니다.`,
          matches: [],
        };

  let afErrorMessage: string | null = null;

  // Priority 1: API-Football v3 (`process.env.API_FOOTBALL_KEY`) with server memory cache & fallback
  if (isAfKeyConfigured) {
    const refusal = toRefusal("API_FOOTBALL");
    if (refusal) return refusal;
    try {
      const afProvider = new ApiFootballProvider();
      const afOptions = {
        staleWhileRevalidateMs: options?.staleWhileRevalidateMs,
        waitUntil: options?.waitUntil,
      };
      // Late kickoffs from the previous KST day are still running after midnight; load in parallel.
      const [afResult, previousDay] = await Promise.all([
        afProvider.fetchMatchesForDate(targetDate, afOptions),
        includePreviousDayCarryover
          ? afProvider
              .fetchMatchesForDate(shiftDateString(targetDate, -1), {
                ...afOptions,
                onlyWhileActive: true,
              })
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      const todayIds = new Set(afResult.matches.map((m) => m.id));
      const carryover = previousDay
        ? selectOvernightCarryoverMatches(previousDay.matches, nowMs).filter(
            (m) => !todayIds.has(m.id)
          )
        : [];
      const combined = [...carryover, ...afResult.matches];
      return {
        source: "API_FOOTBALL",
        date: targetDate,
        count: combined.length,
        fromCache: afResult.fromCache,
        staleFallback: afResult.staleFallback,
        ...(afResult.revalidating ? { revalidating: true } : {}),
        matches: combined.map((m) =>
          enrichMatchMetadata(m, Boolean(m.isInternational))
        ),
      };
    } catch (err: unknown) {
      if (err instanceof ApiFootballError) {
        afErrorMessage = err.userMessage;
      } else {
        console.error("[loadMatchesForDate] API-Football error", err);
        afErrorMessage =
          "실시간 경기 데이터 조회에 실패해 기본 경기를 표시합니다.";
      }
      // Fall through cleanly to football-data.org / demo fallback on error
    }
  }

  const rawApiKey = process.env.FOOTBALL_DATA_API_KEY;
  const apiKey = rawApiKey?.trim() ?? "";

  const isValidKey = apiKey.length >= 16 && /^[a-zA-Z0-9]+$/.test(apiKey);

  if (!apiKey || !isValidKey) {
    const fallbackMessage = afErrorMessage
      ? afErrorMessage.endsWith("표시합니다.")
        ? afErrorMessage
        : `API-Football 조회 중 오류가 발생해 데모 경기 데이터를 표시합니다. (${afErrorMessage})`
      : rawAfKey && !isAfKeyConfigured
      ? ".env.local의 API_FOOTBALL_KEY 형식이 유효하지 않아 데모 경기 데이터를 표시합니다."
      : ".env.local에 API_FOOTBALL_KEY가 비어 있어 데모 경기 데이터를 표시합니다.";

    return {
      source: "MOCK_FALLBACK",
      date: targetDate,
      message: fallbackMessage,
      matches: INITIAL_MATCHES.map((m) => enrichMatchMetadata(m, false)),
    };
  }

  const refusal = toRefusal("FOOTBALL_DATA_API");
  if (refusal) return refusal;

  // Fetch window [targetDate - 1, targetDate + 1] so both UTC and KST matches on targetDate are never missed
  const utcDateFrom = shiftDateString(targetDate, -1);
  const utcDateTo = shiftDateString(targetDate, 1);

  const requestUrl = `${FOOTBALL_DATA_BASE_URL}?dateFrom=${utcDateFrom}&dateTo=${utcDateTo}`;
  const plFallbackUrl = `https://api.football-data.org/v4/competitions/PL/matches?dateFrom=${utcDateFrom}&dateTo=${utcDateTo}`;

  try {
    const res = await fetch(requestUrl, {
      method: "GET",
      headers: {
        "X-Auth-Token": apiKey,
      },
      next: { revalidate: 60 },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });

    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      return {
        source: "API_ERROR_FALLBACK",
        date: targetDate,
        message: `Football-Data API 응답 오류 (Status: ${res.status}). 데모 데이터를 대신 표시합니다.`,
        errorDetail: data,
        matches: INITIAL_MATCHES.map((m) => enrichMatchMetadata(m, false)),
      };
    }

    const rawMatches: FootballDataMatchRaw[] = Array.isArray(data.matches)
      ? (data.matches as FootballDataMatchRaw[])
      : [];

    // Check if Premier League (PL / 2021) is present in rawMatches; if not, also check /v4/competitions/PL/matches
    const hasPlInRaw = rawMatches.some(
      (m) =>
        String(m.competition?.code || "").toUpperCase() === "PL" ||
        String(m.competition?.id || "") === "2021"
    );

    if (!hasPlInRaw) {
      const plRes = await fetch(plFallbackUrl, {
        method: "GET",
        headers: { "X-Auth-Token": apiKey },
        next: { revalidate: 60 },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      }).catch(() => null);

      if (plRes && plRes.ok) {
        const plData = await plRes.json().catch(() => ({}));
        if (Array.isArray(plData.matches) && plData.matches.length > 0) {
          const existingIds = new Set(rawMatches.map((m) => m.id));
          for (const pm of plData.matches) {
            if (!existingIds.has(pm.id)) {
              rawMatches.push(pm);
            }
          }
        }
      }
    }

    // 1) Filter by date (either UTC date === targetDate OR KST date === targetDate),
    //    plus previous-day late kickoffs still in play after midnight KST
    const dateMatched = rawMatches.filter((m) => {
      if (!m.utcDate) return true;
      const utcDay = String(m.utcDate).slice(0, 10);
      if (utcDay === targetDate) return true;
      if (
        includePreviousDayCarryover &&
        (isKickoffWithinInPlayWindow(String(m.utcDate), nowMs) ||
          ["IN_PLAY", "PAUSED"].includes(String(m.status ?? "").toUpperCase()))
      ) {
        return true;
      }
      try {
        return KST_DATE_FORMATTER.format(new Date(m.utcDate)) === targetDate;
      } catch {
        return false;
      }
    });

    // 2) Filter by competition code ("PL", etc.) OR competition id ("2021", etc.)
    const majorLeagueMatches = dateMatched.filter((m) => {
      const code = String(m.competition?.code || "").toUpperCase();
      const idStr = String(m.competition?.id || "");
      return (
        TARGET_COMPETITION_CODES.has(code) || TARGET_COMPETITION_IDS.has(idStr)
      );
    });

    // Unsupported competitions are never shown, even when no major match exists that day.
    const finalRawMatches = majorLeagueMatches;

    // Sort so A-Match (order 0) and Premier League (PL / 2021, order 1) appear at the top
    finalRawMatches.sort((a, b) => {
      const codeA = String(a.competition?.code || a.competition?.id || "").toUpperCase();
      const codeB = String(b.competition?.code || b.competition?.id || "").toUpperCase();
      const orderA = LEAGUE_KO_MAP[codeA]?.order ?? 99;
      const orderB = LEAGUE_KO_MAP[codeB]?.order ?? 99;
      return orderA - orderB;
    });

    const activeProvider = getActiveMatchDataProvider();

    const normalizedMatches: Match[] = await Promise.all(
      finalRawMatches.map(async (m) => {
        const compCode = String(m.competition?.code || "").toUpperCase();
        const compIdStr = String(m.competition?.id || "");
        const koLeague =
          LEAGUE_KO_MAP[compCode] || LEAGUE_KO_MAP[compIdStr];
        const status = mapApiStatus(String(m.status || ""));

        const isInternational =
          INTERNATIONAL_COMPETITION_CODES.has(compCode) ||
          INTERNATIONAL_COMPETITION_IDS.has(compIdStr) ||
          Boolean(koLeague?.country?.includes("A매치"));

        const homeScore =
          m.score?.fullTime?.home ?? m.score?.halfTime?.home ?? undefined;
        const awayScore =
          m.score?.fullTime?.away ?? m.score?.halfTime?.away ?? undefined;

        const homeTla =
          m.homeTeam?.tla ||
          (m.homeTeam?.shortName || m.homeTeam?.name || "HOM")
            .slice(0, 3)
            .toUpperCase();
        const awayTla =
          m.awayTeam?.tla ||
          (m.awayTeam?.shortName || m.awayTeam?.name || "AWY")
            .slice(0, 3)
            .toUpperCase();

        const homeTeamName = m.homeTeam?.shortName || m.homeTeam?.name || "홈팀";
        const awayTeamName = m.awayTeam?.shortName || m.awayTeam?.name || "원정팀";

        // Normalize leagueId so PL / 2021 always groups cleanly under "pl-2021"
        const normalizedLeagueId =
          compCode === "PL" || compIdStr === "2021"
            ? "pl-2021"
            : String(compCode || compIdStr || "other").toLowerCase();

        const matchId = `fd-${m.id}`;
        const homeLineup = normalizeLineupPlayers(
          m.homeTeam?.lineup,
          homeTeamName,
          isInternational
        );
        const awayLineup = normalizeLineupPlayers(
          m.awayTeam?.lineup,
          awayTeamName,
          isInternational
        );
        const usesDummyLineup =
          (!homeLineup || homeLineup.length === 0) &&
          (!awayLineup || awayLineup.length === 0);

        let matchEvents = normalizeMatchEvents(m, matchId);
        if (
          (!matchEvents || matchEvents.length === 0) &&
          status !== "UPCOMING" &&
          ((homeScore ?? 0) > 0 || (awayScore ?? 0) > 0)
        ) {
          const snapshotEval = await activeProvider.evaluateSnapshot(
            null,
            {
              matchId,
              homeScore: homeScore ?? 0,
              awayScore: awayScore ?? 0,
              status,
              minute: status === "LIVE" ? m.minute ?? 45 : 90,
            }
          );
          if (snapshotEval.teamEvents.length > 0) {
            matchEvents = snapshotEval.teamEvents
              .filter((te) => te.kind === "GOAL" || te.kind === "ASSIST")
              .map((te) => ({
                id: te.id,
                minute: te.minute,
                type: te.kind === "GOAL" ? "GOAL" : "ASSIST",
                playerId: te.actorPlayerId,
                playerName: te.actorPlayerId ?? homeTeamName,
                teamName: te.teamSide === "HOME" ? homeTeamName : awayTeamName,
                source: te.source,
                estimated: te.estimated,
                metadata: te.metadata,
              }));
          }
        }

        const homeManager =
          m.homeTeam?.coach?.name?.trim() ||
          m.homeTeam?.manager?.trim() ||
          undefined;
        const awayManager =
          m.awayTeam?.coach?.name?.trim() ||
          m.awayTeam?.manager?.trim() ||
          undefined;
        const kstKickoff = status === "FT" ? "종료" : formatKstTime(m.utcDate || "");

        return {
          id: matchId,
          utcDate: m.utcDate,
          leagueId: normalizedLeagueId,
          leagueName: koLeague?.name || m.competition?.name || "유럽 리그",
          leagueCountry: koLeague?.country || m.area?.name || "국제",
          leagueEmblem: m.competition?.emblem || undefined,
          isInternational,
          status,
          rawStatus: String(m.status || ""),
          minute:
            status === "FT"
              ? 90
              : status === "LIVE"
              ? ["PAUSED", "HT", "HALF_TIME"].includes(
                  String(m.status || "").trim().toUpperCase()
                )
                ? 45
                : m.minute ?? 45
              : undefined,
          kickoffTime: kstKickoff,
          providerMode: activeProvider.mode,
          usesDummyLineup,
          ...(homeManager ? { homeManager } : {}),
          ...(awayManager ? { awayManager } : {}),
          homeTeam: {
            id: homeTla.toLowerCase(),
            name: homeTeamName,
            shortName: homeTla,
            color: resolveMatchTeamColors(
              { id: m.homeTeam?.id || homeTla, name: homeTeamName, shortName: homeTla },
              { id: m.awayTeam?.id || awayTla, name: awayTeamName, shortName: awayTla }
            ).homeColor,
            crest: m.homeTeam?.crest || undefined,
            score: homeScore ?? undefined,
            formation: normalizeFormationCode(m.homeTeam?.formation, "4-3-3"),
            ...(homeManager ? { manager: homeManager } : {}),
            lineup: homeLineup,
            bench: normalizeLineupPlayers(
              m.homeTeam?.bench,
              homeTeamName,
              isInternational
            ),
          },
          awayTeam: {
            id: awayTla.toLowerCase(),
            name: awayTeamName,
            shortName: awayTla,
            color: resolveMatchTeamColors(
              { id: m.homeTeam?.id || homeTla, name: homeTeamName, shortName: homeTla },
              { id: m.awayTeam?.id || awayTla, name: awayTeamName, shortName: awayTla }
            ).awayColor,
            crest: m.awayTeam?.crest || undefined,
            score: awayScore ?? undefined,
            formation: normalizeFormationCode(m.awayTeam?.formation, "4-2-3-1"),
            ...(awayManager ? { manager: awayManager } : {}),
            lineup: awayLineup,
            bench: normalizeLineupPlayers(
              m.awayTeam?.bench,
              awayTeamName,
              isInternational
            ),
          },
          highlightText:
            status === "LIVE"
              ? "실시간 경기 진행 중 · 선수 시세 실시간 변동"
              : status === "FT"
              ? `경기 종료 (${homeScore ?? 0} : ${awayScore ?? 0})`
              : `킥오프 ${kstKickoff} (KST)`,
          ...(matchEvents !== undefined ? { events: matchEvents } : {}),
        };
      })
    );

    const dedupedMatches = deduplicateMatches(
      normalizedMatches,
      targetDate === getKstTodayStr() ? targetDate : false
    );

    // Fallback to prepared National Team (A-Match) dummy matches during international breaks when API returns 0 matches
    if (dedupedMatches.length === 0) {
      return {
        source: "AMATCH_FALLBACK",
        date: targetDate,
        count: NATIONAL_TEAM_DUMMY_MATCHES.length,
        message:
          "클럽 리그 휴식기(A매치 주간)로 주요 국가대표 매치업 및 클럽-대표팀 통합 시세를 표시합니다.",
        matches: NATIONAL_TEAM_DUMMY_MATCHES.map((m) =>
          enrichMatchMetadata(m, true)
        ),
      };
    }

    return {
      source: "FOOTBALL_DATA_API",
      date: targetDate,
      count: dedupedMatches.length,
      matches: dedupedMatches,
    };
  } catch (error: unknown) {
    console.error("[loadMatchesForDate] football-data error", error);
    return {
      source: "NETWORK_FALLBACK",
      date: targetDate,
      message: "API 연동 중 네트워크 예외가 발생해 데모 경기를 표시합니다.",
      matches: INITIAL_MATCHES.map((m) => enrichMatchMetadata(m, false)),
    };
  }
}
