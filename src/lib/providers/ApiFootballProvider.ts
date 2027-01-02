import type {
  ApiLineupPlayer,
  ApiMatchEvent,
  DetailedPosition,
  Match,
  MatchStatus,
  Position,
} from "../../types/index.ts";
import {
  fanOutTeamEventsToPlayers,
  type MatchParticipant,
} from "../priceEngine.ts";
import {
  diffScoreSnapshotsToTeamEvents,
  inferGoalContext,
} from "./scoreDiff.ts";
import {
  clearDefaultFixtureCacheRepositoryForTesting,
  deriveDateMatchesStatus,
  getDateListExpiryMs,
  getDetailExpiryMs,
  getDefaultFixtureCacheRepository,
  holdsNewerDetail,
  kstDateKey,
  mergeDateList,
  patchDateList,
  toDateListRecord,
  type CachedMatchesByDateRecord,
  type DateListInput,
  type FixtureCacheRepository,
} from "../repositories/fixtureCacheRepository.ts";
import type {
  MatchDataProvider,
  ProviderEvaluationResult,
  ScoreDerivedTeamEvent,
  ScoreSnapshot,
} from "./types.ts";
import { mapWithLimit } from "../concurrency.ts";
import { resolveMatchFacts } from "../matchFacts.ts";
import { isShootoutEvent, parseApiFootballTimeline } from "./apiFootballTimeline.ts";
import { isSupportedLeagueId } from "../matchDisplayFilter.ts";
import { isInMatchDateRange } from "../matchDateRange.ts";
import {
  enrichMatchFromFixture,
  formatDisplayLeagueMeta,
  keepMatchFacts,
  SUSPENDED_RAW_STATUS,
} from "../matchSync.ts";
import {
  getDefaultApiQuotaRepository,
  replacesQuota,
  type ApiQuotaRepository,
  type ApiQuotaSnapshot,
} from "../repositories/apiQuotaRepository.ts";
import {
  DATE_LIST_TTL_MS,
  DETAIL_RETRY_MS,
  getDateListTtlMs,
  getIdleDetailTtlMs,
  getLiveRefreshMs,
  IDLE_DETAIL_TTL_MS,
  isDetailExpected,
  isListDue,
  listDueFixtureIds,
  QUOTA_PROBE_MS,
  rememberAttempt,
} from "./refreshPlan.ts";
import {
  PLAYER_PROFILE_DAILY_CALL_LIMIT,
  PLAYER_PROFILE_MIN_REMAINING_QUOTA,
  getUtcDayKey,
  normalizeBirthDate,
  parseHeightCm,
  type PlayerProfileFields,
} from "../playerProfile.ts";
import {
  RADAR_MIN_REMAINING_QUOTA,
  type FixtureLineupStarts,
  type SeasonFixtureRecord,
  type LeagueSeasonPlayer,
  type LineupStart,
  type RadarPositionGroup,
  type SeasonStatEntry,
} from "../radarPercentile.ts";
import { resolveMatchTeamColors } from "../teamColors.ts";

export const API_FOOTBALL_BASE_URL = "https://v3.football.api-sports.io";
export const API_FOOTBALL_TIMEOUT_MS = 8000;
export const API_FOOTBALL_BATCH_IDS_LIMIT = 20;
export const API_FOOTBALL_SINGLE_ID_EAGER_LIMIT = 5;

export type ApiFootballErrorCode =
  | "PLAN_WINDOW"
  | "RATE_LIMIT"
  | "TIMEOUT"
  | "UPSTREAM_ERROR"
  /** Not sent: the remaining daily quota is below the caller's floor. */
  | "QUOTA_FLOOR_REACHED";

export class ApiFootballError extends Error {
  readonly code: ApiFootballErrorCode;
  readonly userMessage: string;

  constructor(
    code: ApiFootballErrorCode,
    userMessage: string,
    internalMessage?: string
  ) {
    super(internalMessage ?? userMessage);
    this.name = "ApiFootballError";
    this.code = code;
    this.userMessage = userMessage;
  }
}

/**
 * How long an answer is good. Running matches are requested by id in between, at the pace of
 * `getLiveRefreshMs`: about 212 calls per hour with up to 20 of them, of 7,500 per day.
 */
export const CACHE_TTL_MS = {
  /** Lists of today and yesterday; others stay longer (`getDateListTtlMs`). */
  DATE_LIST: DATE_LIST_TTL_MS.NEAR,
  /** Details in the last 2 hours before kickoff; earlier they stay longer (`getIdleDetailTtlMs`). */
  PRE_LINEUPS: IDLE_DETAIL_TTL_MS.NEAR,
  LOCKED_LINEUPS_OR_FT_EVENTS: 1_800_000,
} as const;

export const API_FOOTBALL_AVAILABLE_EVENT_TYPES = [
  "TEAM_GOAL",
  "TEAM_CONCEDED",
  "CLEAN_SHEET_45",
  "CLEAN_SHEET_75",
  "GOAL",
  "ASSIST",
  "YELLOW_CARD",
  "RED_CARD",
  "SUB_IN",
  "LINEUP_CONFIRMED",
] as const;

export interface ApiFootballRawFixtureItem {
  fixture?: {
    id?: number;
    date?: string;
    status?: {
      short?: string;
      long?: string;
      elapsed?: number | null;
      /** Stoppage minute while a match is live; at half-time the played length. Null once finished. */
      extra?: number | null;
    };
  };
  league?: {
    id?: number;
    name?: string;
    country?: string;
    logo?: string;
    /** Start year. */
    season?: number;
    /** `Regular Season - <n>` for league matches; play-offs carry other names. */
    round?: string;
  };
  teams?: {
    home?: { id?: number; name?: string; logo?: string };
    away?: { id?: number; name?: string; logo?: string };
  };
  goals?: {
    home?: number | null;
    away?: number | null;
  };
  score?: {
    halftime?: { home?: number | null; away?: number | null };
    fulltime?: { home?: number | null; away?: number | null };
  };
  events?: ApiFootballRawEvent[];
  lineups?: ApiFootballRawLineup[];
  players?: ApiFootballRawPlayerStatsTeam[];
}

export interface ApiFootballRawPlayerStatsTeam {
  team?: { id?: number; name?: string };
  players?: Array<{
    player?: { id?: number; name?: string };
    statistics?: Array<{
      games?: {
        minutes?: number | null;
        number?: number | null;
        position?: string | null;
        rating?: string | number | null;
        captain?: boolean | null;
        substitute?: boolean | null;
      };
      shots?: {
        total?: number | null;
        on?: number | null;
      };
      goals?: {
        total?: number | null;
        conceded?: number | null;
        assists?: number | null;
        saves?: number | null;
      };
      passes?: {
        total?: number | null;
        key?: number | null;
        accuracy?: string | number | null;
      };
      tackles?: {
        total?: number | null;
        blocks?: number | null;
        interceptions?: number | null;
      };
      duels?: {
        total?: number | null;
        won?: number | null;
      };
      dribbles?: {
        attempts?: number | null;
        success?: number | null;
        past?: number | null;
      };
      cards?: {
        yellow?: number | null;
        red?: number | null;
      };
    }>;
  }>;
}

interface ParsedApiFootballPlayerStats {
  rating?: number;
  isCaptain?: boolean;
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
  yellowCards?: number;
  redCards?: number;
}

export interface ApiFootballRawEvent {
  time?: { elapsed?: number | null; extra?: number | null };
  team?: { id?: number; name?: string };
  player?: { id?: number | null; name?: string | null };
  assist?: { id?: number | null; name?: string | null };
  type?: string;
  detail?: string;
  comments?: string | null;
}

export interface ApiFootballRawLineupPlayer {
  player?: {
    id?: number;
    name?: string;
    number?: number;
    pos?: string;
    grid?: string | null;
  };
}

export interface ApiFootballRawLineup {
  team?: { id?: number; name?: string };
  coach?: { id?: number; name?: string };
  formation?: string;
  startXI?: ApiFootballRawLineupPlayer[];
  substitutes?: ApiFootballRawLineupPlayer[];
}

export interface FetchMatchesForDateOptions {
  enrichTopDetailsCount?: number;
  /** An expired list is good enough while none of its matches can change (`isListDue`). */
  onlyWhileActive?: boolean;
  /** Serve a snapshot expired at most this long ago while refreshing it in the background. */
  staleWhileRevalidateMs?: number;
  /** Receives the background refresh so the host keeps it running after the response (e.g. `after`). */
  waitUntil?: (task: Promise<unknown>) => void;
}

export interface MatchesForDateResult {
  matches: Match[];
  fromCache: boolean;
  staleFallback: boolean;
  /** True when an expired snapshot was returned and a background refresh is running. */
  revalidating?: boolean;
}

interface CacheRecord<T> {
  value: T;
  expiresAt: number;
}

/** When a list in memory expires, seen at `nowMs`. One kept for good is compared with storage then. */
function getMemoryListExpiryMs(
  { value, expiresAt }: CacheRecord<CachedMatchesByDateRecord>,
  nowMs: number
): number {
  return Math.min(expiresAt, getDateListExpiryMs(value, nowMs) ?? expiresAt);
}

interface ApiFootballBody<T> {
  response: T;
  paging?: { current?: number; total?: number };
}

const MATCH_FACT_FIELDS = [
  "pricingFacts",
  "unsettled",
  "haltedAtMs",
  "stoppagePlayed",
  "detailFetchedAtMs",
] as const;

/** A detail just loaded; one that is not stored must not be put into stored lists. */
interface LoadedDetail {
  match: Match;
  isStored: boolean;
}

type SharedDetailRequests = WeakMap<
  FixtureCacheRepository,
  Map<number, Promise<Match | null>>
>;

/** When a detail in memory expires, seen at `nowMs`. */
function getMemoryDetailExpiryMs(
  { value, expiresAt }: CacheRecord<Match>,
  nowMs: number
): number {
  if (value.status === "FT") return expiresAt;
  const fetchedAtMs = value.detailFetchedAtMs ?? -Infinity;
  const detail = { match: value, fetchedAtMs, expiresAtMs: expiresAt };
  return getDetailExpiryMs(detail, nowMs) ?? expiresAt;
}

/** Profile calls this process sent on the UTC day `dayKey`, including failed ones. */
interface ProfileCallCounter {
  dayKey: string;
  count: number;
}

/** Orders stop below this many known remaining daily calls, so that scores stay up to date. */
const ORDER_MIN_REMAINING_QUOTA = 500;
const QUOTA_SYNC_MS = 10_000;
const QUOTA_STORAGE_TIMEOUT_MS = 2_000;
/** Two lists at once still leave a connection of a pool of 5 (`src/db/index.ts`) for others. */
const MAX_DETAIL_WRITES = 2;

const REMAINING_QUOTA_SYMBOL = Symbol.for("pitchtrade.apiFootballRemainingQuota");
const PROFILE_CALL_COUNTER_SYMBOL = Symbol.for(
  "pitchtrade.apiFootballProfileCallCounter"
);
/** When a call was last tried although none was left. */
const LAST_QUOTA_PROBE_SYMBOL = Symbol.for("pitchtrade.apiFootballLastQuotaProbe");

// Shared through `globalThis` so every route bundle sees the same quota state.
const quotaSlots = globalThis as Record<
  symbol,
  ApiQuotaSnapshot | ProfileCallCounter | number | undefined
>;

/** Just after midnight the provider may still report the day before by its own clock. */
const QUOTA_RESET_MARGIN_MS = 2 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

function getQuotaSnapshot(): ApiQuotaSnapshot | undefined {
  return quotaSlots[REMAINING_QUOTA_SYMBOL] as ApiQuotaSnapshot | undefined;
}

/** Keeps the better of two reports (`replacesQuota`); false when that is the known one. */
function rememberQuota(snapshot: ApiQuotaSnapshot): boolean {
  const known = getQuotaSnapshot();
  if (known && !replacesQuota(known, snapshot)) return false;
  quotaSlots[REMAINING_QUOTA_SYMBOL] = snapshot;
  return true;
}

/**
 * Record the daily remaining-call header and return what was recorded; ignores missing or
 * non-numeric values, answers out of order, and the first two minutes of a day, because a low number of the day
 * before would stop every call of the new one.
 */
export function recordApiFootballRemainingQuota(
  headerValue: string | null,
  nowMs: number
): ApiQuotaSnapshot | null {
  if (headerValue === null || !/^\d+$/.test(headerValue.trim())) return null;
  if (nowMs % DAY_MS < QUOTA_RESET_MARGIN_MS) return null;
  const snapshot = { remaining: Number(headerValue.trim()), observedAtMs: nowMs };
  return rememberQuota(snapshot) ? snapshot : null;
}

/** Remaining daily calls last reported today (UTC), or `null` when none was seen yet. */
export function getApiFootballRemainingQuota(nowMs: number): number | null {
  const snapshot = getQuotaSnapshot();
  return snapshot && getUtcDayKey(snapshot.observedAtMs) === getUtcDayKey(nowMs)
    ? snapshot.remaining
    : null;
}

/** Whether no call is left today and it is time to try one (`QUOTA_PROBE_MS`). */
function isQuotaProbeDue(nowMs: number): boolean {
  const lastProbeAtMs = (quotaSlots[LAST_QUOTA_PROBE_SYMBOL] as number | undefined) ?? -Infinity;
  const reportedAtMs = getQuotaSnapshot()?.observedAtMs ?? -Infinity;
  return (
    getApiFootballRemainingQuota(nowMs) === 0 &&
    nowMs - Math.max(lastProbeAtMs, reportedAtMs) >= QUOTA_PROBE_MS
  );
}

function getProfileCallsToday(nowMs: number): number {
  const counter = quotaSlots[PROFILE_CALL_COUNTER_SYMBOL] as
    | ProfileCallCounter
    | undefined;
  return counter && counter.dayKey === getUtcDayKey(nowMs) ? counter.count : 0;
}

function incrementProfileCallsToday(nowMs: number): void {
  quotaSlots[PROFILE_CALL_COUNTER_SYMBOL] = {
    dayKey: getUtcDayKey(nowMs),
    count: getProfileCallsToday(nowMs) + 1,
  };
}

export function clearApiFootballQuotaStateForTesting(): void {
  quotaSlots[REMAINING_QUOTA_SYMBOL] = undefined;
  quotaSlots[PROFILE_CALL_COUNTER_SYMBOL] = undefined;
  quotaSlots[LAST_QUOTA_PROBE_SYMBOL] = undefined;
}

/** One `/players/profiles` response item; `position` exists upstream but is unreliable and not typed. */
export interface ApiFootballRawPlayerProfileItem {
  player?: {
    id?: number;
    birth?: { date?: string | null } | null;
    nationality?: string | null;
    /** Whole centimeters as a string, e.g. `"175"`. */
    height?: string | null;
  } | null;
}

/** One `/leagues?id=` response item. */
interface ApiFootballRawLeagueItem {
  seasons?: Array<{
    year?: number;
    /** `YYYY-MM-DD`. */
    start?: string;
    end?: string;
    current?: boolean;
  }>;
}

/** One `/players?league=&season=` response item. */
interface ApiFootballRawSeasonPlayerItem {
  player?: { id?: number; name?: string | null };
  statistics?: Array<{
    team?: { id?: number | null; name?: string | null };
    league?: { id?: number | null };
    games?: {
      /** The provider's spelling. */
      appearences?: number | null;
      minutes?: number | null;
      position?: string | null;
      /** Decimal string, e.g. `"7.123456"`. */
      rating?: string | number | null;
    };
    shots?: { total?: number | null; on?: number | null };
    goals?: {
      total?: number | null;
      conceded?: number | null;
      assists?: number | null;
      saves?: number | null;
    };
    /** Season `accuracy` is a whole percentage, unlike the fixture-level pass count. */
    passes?: {
      total?: number | null;
      key?: number | null;
      accuracy?: string | number | null;
    };
    tackles?: {
      total?: number | null;
      blocks?: number | null;
      interceptions?: number | null;
    };
    duels?: { total?: number | null; won?: number | null };
    dribbles?: { success?: number | null };
    fouls?: { drawn?: number | null; committed?: number | null };
    penalty?: { saved?: number | null };
  }>;
}

export interface LeagueSeasonMeta {
  /** API-Football season (start year). */
  year: number;
  /** `YYYY-MM-DD`. */
  start: string;
  end: string;
}

export interface LeaguePlayersPage {
  players: LeagueSeasonPlayer[];
  page: number;
  totalPages: number;
  /** Items in the response, including those that normalize to no player. */
  itemCount: number;
}

export interface SeasonFetchOptions {
  /** Refuse to send the call below this many remaining daily calls. */
  minRemainingQuota?: number;
}

export type PlayerProfileSkipReason =
  | "NOT_CONFIGURED"
  | "LOW_REMAINING_QUOTA"
  | "DAILY_LIMIT";

export type PlayerProfileFetchResult =
  | { status: "FOUND"; fields: PlayerProfileFields }
  | { status: "NOT_FOUND" }
  | { status: "SKIPPED"; reason: PlayerProfileSkipReason };

function unusableSeasonResponse(detail: string): ApiFootballError {
  return new ApiFootballError(
    "UPSTREAM_ERROR",
    "API-Football 시즌 기록 응답이 올바르지 않습니다.",
    `API_FOOTBALL_SEASON_DATA:${detail}`
  );
}

/** Extract height, birth date, and nationality; `null` when the response has no player. */
export function extractPlayerProfileFields(
  items: readonly ApiFootballRawPlayerProfileItem[]
): PlayerProfileFields | null {
  const player = items.find((item) => item?.player)?.player;
  if (!player) return null;
  const nationality =
    typeof player.nationality === "string" ? player.nationality.trim() : "";
  return {
    heightCm: parseHeightCm(player.height),
    birthDate: normalizeBirthDate(player.birth?.date),
    nationality: nationality || null,
  };
}

const MAJOR_LEAGUE_ID_MAP: Record<
  number,
  { leagueId: string; name: string; country: string; order: number; isInternational?: boolean }
> = {
  39: { leagueId: "pl-2021", name: "프리미어리그", country: "잉글랜드", order: 1 },
  140: { leagueId: "pd", name: "라리가", country: "스페인", order: 2 },
  78: { leagueId: "bl1", name: "분데스리가", country: "독일", order: 3 },
  135: { leagueId: "sa", name: "세리에 A", country: "이탈리아", order: 4 },
  61: { leagueId: "fl1", name: "리그 1", country: "프랑스", order: 5 },
  1: { leagueId: "wc", name: "FIFA 월드컵", country: "국제 (A매치)", order: 6, isInternational: true },
  4: { leagueId: "ec", name: "UEFA 유로 챔피언십", country: "유럽 (A매치)", order: 6, isInternational: true },
  5: { leagueId: "nl", name: "UEFA 네이션스리그", country: "유럽 (A매치)", order: 6, isInternational: true },
  9: { leagueId: "ca", name: "코파 아메리카", country: "남미 (A매치)", order: 6, isInternational: true },
  10: { leagueId: "amatch", name: "A매치 국가대표 친선전", country: "국제 (A매치)", order: 6, isInternational: true },
  32: { leagueId: "wc", name: "FIFA 월드컵 유럽 예선", country: "유럽 (A매치)", order: 6, isInternational: true },
  29: { leagueId: "wc", name: "FIFA 월드컵 아시아 예선", country: "아시아 (A매치)", order: 6, isInternational: true },
  2: { leagueId: "cl", name: "UEFA 챔피언스리그", country: "유럽", order: 7 },
  88: { leagueId: "ded", name: "에레디비시", country: "네덜란드", order: 8 },
  94: { leagueId: "ppl", name: "프리메이라리가", country: "포르투갈", order: 9 },
  40: { leagueId: "elc", name: "챔피언십", country: "잉글랜드", order: 10 },
};

function toShortTla(name?: string): string {
  const clean = String(name || "CLB").trim();
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length >= 2 && words[0].length <= 3) {
    return (words[0] + words[1].slice(0, 2)).slice(0, 3).toUpperCase();
  }
  return clean.replace(/[^A-Za-z0-9가-힣]/g, "").slice(0, 3).toUpperCase() || "CLB";
}

function formatKstKickoff(utcDateStr?: string): string {
  if (!utcDateStr) return "00:00";
  try {
    const dt = new Date(utcDateStr);
    if (Number.isNaN(dt.getTime())) return "00:00";
    return dt.toLocaleTimeString("ko-KR", {
      timeZone: "Asia/Seoul",
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "00:00";
  }
}

export function mapApiFootballStatus(
  rawShort?: string,
  elapsed?: number | null
): {
  status: MatchStatus;
  rawStatus: string;
  phase: "PRE" | "1H" | "HT" | "2H" | "FT";
  minute?: number;
} {
  const code = String(rawShort || "NS").trim().toUpperCase();

  if (code === "FT" || code === "AET" || code === "PEN" || code === "AWD" || code === "WO") {
    return { status: "FT", rawStatus: "FINISHED", phase: "FT", minute: 90 };
  }
  if (code === "HT") {
    return { status: "LIVE", rawStatus: "HT", phase: "HT", minute: 45 };
  }
  if (code === "1H") {
    const min = Math.max(1, Math.min(45, Math.round(elapsed ?? 25)));
    return { status: "LIVE", rawStatus: "1H", phase: "1H", minute: min };
  }
  if (code === "2H") {
    const min = Math.max(46, Math.min(95, Math.round(elapsed ?? 65)));
    return { status: "LIVE", rawStatus: "2H", phase: "2H", minute: min };
  }
  if (code === "ET" || code === "BT" || code === "P") {
    const min = Math.max(90, Math.min(95, Math.round(elapsed ?? 90)));
    return { status: "LIVE", rawStatus: code, phase: "2H", minute: min };
  }
  // `ABD` with a minute was abandoned after kickoff, without one called off before.
  const isInterrupted = code === "INT" || code === "SUSP" || (code === "ABD" && Boolean(elapsed));
  if (isInterrupted || code === "LIVE") {
    const min = typeof elapsed === "number" ? Math.max(1, Math.min(95, Math.round(elapsed))) : undefined;
    return {
      status: "LIVE",
      rawStatus: isInterrupted ? SUSPENDED_RAW_STATUS : code,
      phase: (min ?? 0) <= 45 ? "1H" : "2H",
      minute: min,
    };
  }
  return {
    status: "UPCOMING",
    // The client learns from this that orders are refused.
    rawStatus: code === "ABD" ? SUSPENDED_RAW_STATUS : "SCHEDULED",
    phase: "PRE",
    minute: undefined,
  };
}

function parseNonNegativeInt(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
    return Math.round(val);
  }
  if (typeof val === "string" && val.trim() !== "") {
    const num = Number(val.trim());
    if (Number.isFinite(num) && num >= 0) return Math.round(num);
  }
  return undefined;
}

/**
 * Parse fixture-level `passes.accuracy`, which API-Football sends as the count of
 * accurate passes (e.g. `"19"` out of 22), not a percentage. Cached fixtures confirm
 * this: across 1,463 players with 5+ passes the value never exceeded `passes.total`.
 * A value above `passesTotal` is rejected as inconsistent.
 */
function parseAccuratePassCount(
  val: unknown,
  passesTotal: number | undefined
): number | undefined {
  const count = parseNonNegativeInt(val);
  if (count === undefined) return undefined;
  if (passesTotal !== undefined && count > passesTotal) return undefined;
  return count;
}

function parseFiniteNumber(val: unknown): number | null {
  if (typeof val !== "number" && typeof val !== "string") return null;
  if (typeof val === "string" && val.trim() === "") return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

const SEASON_POSITION_GROUPS: ReadonlySet<string> = new Set<RadarPositionGroup>([
  "Goalkeeper",
  "Defender",
  "Midfielder",
  "Attacker",
]);

function normalizeSeasonPlayer(
  item: ApiFootballRawSeasonPlayerItem,
  apiLeagueId: number
): LeagueSeasonPlayer | null {
  const externalPlayerId = item.player?.id;
  if (typeof externalPlayerId !== "number") return null;
  const count = (val: unknown) => parseNonNegativeInt(val) ?? null;
  const entries = (item.statistics ?? [])
    .filter((stat) => stat.league?.id === apiLeagueId)
    .map((stat): SeasonStatEntry => {
      const position = stat.games?.position ?? "";
      const accuracy = parseFiniteNumber(stat.passes?.accuracy);
      return {
        teamId: stat.team?.id ?? null,
        teamName: stat.team?.name?.trim() ?? "",
        apiPosition: SEASON_POSITION_GROUPS.has(position)
          ? (position as RadarPositionGroup)
          : null,
        appearances: count(stat.games?.appearences),
        minutes: count(stat.games?.minutes),
        goals: count(stat.goals?.total),
        assists: count(stat.goals?.assists),
        saves: count(stat.goals?.saves),
        conceded: count(stat.goals?.conceded),
        shotsTotal: count(stat.shots?.total),
        shotsOn: count(stat.shots?.on),
        passesTotal: count(stat.passes?.total),
        passesKey: count(stat.passes?.key),
        tacklesTotal: count(stat.tackles?.total),
        tacklesBlocks: count(stat.tackles?.blocks),
        tacklesInterceptions: count(stat.tackles?.interceptions),
        duelsTotal: count(stat.duels?.total),
        duelsWon: count(stat.duels?.won),
        dribblesSuccess: count(stat.dribbles?.success),
        foulsDrawn: count(stat.fouls?.drawn),
        foulsCommitted: count(stat.fouls?.committed),
        penaltySaved: count(stat.penalty?.saved),
        passAccuracyPct:
          accuracy !== null && accuracy >= 0 && accuracy <= 100 ? accuracy : null,
        rating: parseFiniteNumber(stat.games?.rating),
      };
    });
  if (entries.length === 0) return null;
  return {
    externalPlayerId,
    playerName: item.player?.name?.trim() || `선수 ${externalPlayerId}`,
    entries,
  };
}

/**
 * Starting positions of one fixture. Without a formation grid the lineup normalizer
 * assigns outfield positions by list order, so only goalkeepers are kept from it.
 */
/** The laws of the game let no match go on with fewer players in a team. */
const MIN_TEAM_PLAYERS = 7;

/**
 * Result and player totals of a finished fixture, or null when any part is missing, so that
 * a gap never counts as zero goals or minutes. The provider sends null for a player's zero
 * goals or assists and null minutes for an unused one. Id 0 stands for an unidentified
 * player. Seasons 2018 and 2019 list a few ids twice in one fixture; the first entry counts.
 */
export function extractSeasonFixtureRecord(
  item: ApiFootballRawFixtureItem
): SeasonFixtureRecord | null {
  const fixtureId = item.fixture?.id;
  const kickoffMs = Date.parse(item.fixture?.date ?? "");
  const round = item.league?.round;
  const homeId = item.teams?.home?.id;
  const awayId = item.teams?.away?.id;
  const homeGoals = item.score?.fulltime?.home;
  const awayGoals = item.score?.fulltime?.away;
  if (
    typeof fixtureId !== "number" ||
    Number.isNaN(kickoffMs) ||
    !round ||
    typeof homeId !== "number" ||
    typeof awayId !== "number" ||
    typeof homeGoals !== "number" ||
    typeof awayGoals !== "number"
  ) {
    return null;
  }

  const players = new Map<number, SeasonFixtureRecord["players"][number]>();
  for (const teamId of [homeId, awayId]) {
    const countBefore = players.size;
    const entries = (item.players ?? [])
      .filter(({ team }) => team?.id === teamId)
      .flatMap((team) => team.players ?? []);
    for (const { player, statistics } of entries) {
      const stat = statistics?.[0];
      const minutes = stat?.games?.minutes;
      if (!player?.id || players.has(player.id) || typeof minutes !== "number") continue;
      players.set(player.id, {
        id: player.id,
        minutes,
        goals: stat?.goals?.total ?? 0,
        assists: stat?.goals?.assists ?? 0,
      });
    }
    if (players.size - countBefore < MIN_TEAM_PLAYERS) return null;
  }
  return {
    fixtureId,
    kickoffMs,
    round,
    home: { teamId: homeId, goals: homeGoals },
    away: { teamId: awayId, goals: awayGoals },
    players: [...players.values()],
  };
}

function extractLineupStarts(item: ApiFootballRawFixtureItem): LineupStart[] {
  return (item.lineups ?? []).flatMap((lineup) =>
    (normalizeApiFootballLineupList(lineup.startXI, lineup.team?.name ?? "", false) ?? [])
      .filter((player) => player.grid !== undefined || player.position === "GK")
      .flatMap((player) => {
        const externalPlayerId = Number(player.externalId);
        return Number.isInteger(externalPlayerId)
          ? [{ externalPlayerId, position: player.position as DetailedPosition }]
          : [];
      })
  );
}

export function parseApiFootballGrid(
  rawGrid?: string | null
): { row: number; col: number; normalized: string } | null {
  if (typeof rawGrid !== "string") return null;
  const match = /^\s*(\d+)\s*:\s*(\d+)\s*$/.exec(rawGrid);
  if (!match) return null;
  const row = Number(match[1]);
  const col = Number(match[2]);
  if (!Number.isInteger(row) || !Number.isInteger(col) || row < 1 || col < 1) {
    return null;
  }
  return { row, col, normalized: `${row}:${col}` };
}

/**
 * Derive a detailed position from API-Football `grid` ("row:col").
 * API-Football convention: row 1 = GK -> maxRow = strikers; col 1 = left flank (LB/LAM/LW) -> col N = right flank (RB/RAM/RW).
 */
function derivePositionFromGrid(
  rawPos: string | undefined,
  row: number,
  col: number,
  rowSize: number,
  maxGridRow: number
): Position {
  const code = String(rawPos || "").trim().toUpperCase();
  if (row === 1 || code === "G" || code === "GK") return "GK";

  // Row 2: Defensive line (col 1 = LB on pitch left, col rowSize = RB on pitch right)
  if (row === 2) {
    if (rowSize >= 4) {
      if (col === 1) return "LB";
      if (col === rowSize) return "RB";
      return "CB";
    }
    if (rowSize === 2) {
      return col === 1 ? "LB" : "RB";
    }
    return "CB";
  }

  // Highest row (row >= 3): Front attacking line (col 1 = LW left, col rowSize = RW right)
  if (maxGridRow >= 3 && row >= maxGridRow) {
    if (rowSize >= 3) {
      if (col === 1) return "LW";
      if (col === rowSize) return "RW";
      return "ST";
    }
    return "ST";
  }

  // 5-row formations (e.g. 4-2-3-1, 4-1-4-1, 3-4-2-1): separate 2nd line (row 4 AM) from 3rd line (row 3 DM/CM)
  if (maxGridRow >= 5) {
    if (row === maxGridRow - 1) {
      if (rowSize === 1) return "CAM";
      if (rowSize === 2) return col === 1 ? "LAM" : "RAM";
      if (rowSize === 3) {
        if (col === 1) return "LAM";
        if (col === 3) return "RAM";
        return "CAM";
      }
      if (col === 1) return "LAM";
      if (col === rowSize) return "RAM";
      return "CM";
    }
    if (row === 3) {
      if (rowSize <= 2) return "DM";
      if (col === 1 || col === rowSize) return "CM";
      return "DM";
    }
  }

  // 4-row formations (e.g. 4-3-3, 4-4-2, 3-5-2): row 3 is central midfield
  if (row === 3) {
    if (rowSize === 1) return "DM";
    if (rowSize === 2) return "CM";
    if (rowSize === 3) return col === 2 ? "DM" : "CM";
    if (col === 1) return "LAM";
    if (col === rowSize) return "RAM";
    return "CM";
  }

  return "CM";
}

function mapPosCode(
  rawPos: string | undefined,
  counts: { df: number; mf: number; fw: number },
  parsedGrid: { row: number; col: number; normalized: string } | null,
  maxGridRow = 4,
  rowSizes?: ReadonlyMap<number, number>
): Position {
  if (parsedGrid) {
    const rowSize = rowSizes?.get(parsedGrid.row) ?? 1;
    return derivePositionFromGrid(
      rawPos,
      parsedGrid.row,
      parsedGrid.col,
      rowSize,
      maxGridRow
    );
  }

  const code = String(rawPos || "").trim().toUpperCase();
  if (code === "G" || code === "GK") return "GK";
  if (code === "D" || code === "DF") {
    const cycle: Position[] = ["LB", "CB", "CB", "RB"];
    const pos = cycle[counts.df % cycle.length];
    counts.df += 1;
    return pos;
  }
  if (code === "F" || code === "FW") {
    const cycle: Position[] = ["LW", "ST", "RW"];
    const pos = cycle[counts.fw % cycle.length];
    counts.fw += 1;
    return pos;
  }
  const cycle: Position[] = ["DM", "CM", "CAM"];
  const pos = cycle[counts.mf % cycle.length];
  counts.mf += 1;
  return pos;
}

export function normalizeApiFootballLineupList(
  rawList: ApiFootballRawLineupPlayer[] | undefined,
  teamName: string,
  isInternational: boolean,
  playerStatsById?: ReadonlyMap<number, ParsedApiFootballPlayerStats>
): ApiLineupPlayer[] | undefined {
  if (!Array.isArray(rawList) || rawList.length === 0) return undefined;
  const counts = { df: 0, mf: 0, fw: 0 };
  const rowSizes = new Map<number, number>();
  let maxGridRow = 0;
  const parsedGrids = rawList.map((item) => {
    const parsed = parseApiFootballGrid(item.player?.grid);
    if (parsed) {
      rowSizes.set(parsed.row, (rowSizes.get(parsed.row) ?? 0) + 1);
      if (parsed.row > maxGridRow) maxGridRow = parsed.row;
    }
    return parsed;
  });
  if (maxGridRow === 0) maxGridRow = 4;

  return rawList.map((item, idx) => {
    const p = item.player;
    const rawName = String(p?.name || `선수 ${idx + 1}`).trim();
    const numericId = typeof p?.id === "number" ? p.id : undefined;
    const externalId = numericId !== undefined ? String(numericId) : `${teamName}-${idx}`;
    const parsedGrid = parsedGrids[idx];
    const position = mapPosCode(p?.pos, counts, parsedGrid, maxGridRow, rowSizes);
    const statMeta = numericId !== undefined ? playerStatsById?.get(numericId) : undefined;

    return {
      id: `af-p-${externalId}`,
      externalId,
      name: rawName,
      position,
      ...(parsedGrid ? { grid: parsedGrid.normalized } : {}),
      ...(typeof p?.number === "number" ? { shirtNumber: p.number } : {}),
      ...(statMeta?.rating !== undefined ? { rating: statMeta.rating } : {}),
      ...(statMeta?.isCaptain ? { isCaptain: true } : {}),
      ...(statMeta?.minutesPlayed !== undefined ? { minutesPlayed: statMeta.minutesPlayed } : {}),
      ...(statMeta?.goals !== undefined ? { goals: statMeta.goals } : {}),
      ...(statMeta?.assists !== undefined ? { assists: statMeta.assists } : {}),
      ...(statMeta?.shotsTotal !== undefined ? { shotsTotal: statMeta.shotsTotal } : {}),
      ...(statMeta?.shotsOnTarget !== undefined ? { shotsOnTarget: statMeta.shotsOnTarget } : {}),
      ...(statMeta?.passesTotal !== undefined ? { passesTotal: statMeta.passesTotal } : {}),
      ...(statMeta?.passAccuracy !== undefined ? { passAccuracy: statMeta.passAccuracy } : {}),
      ...(statMeta?.keyPasses !== undefined ? { keyPasses: statMeta.keyPasses } : {}),
      ...(statMeta?.tackles !== undefined ? { tackles: statMeta.tackles } : {}),
      ...(statMeta?.interceptions !== undefined ? { interceptions: statMeta.interceptions } : {}),
      ...(statMeta?.blocks !== undefined ? { blocks: statMeta.blocks } : {}),
      ...(statMeta?.dribblesAttempted !== undefined
        ? { dribblesAttempted: statMeta.dribblesAttempted }
        : {}),
      ...(statMeta?.dribblesSuccess !== undefined
        ? { dribblesSuccess: statMeta.dribblesSuccess }
        : {}),
      ...(statMeta?.duelsTotal !== undefined ? { duelsTotal: statMeta.duelsTotal } : {}),
      ...(statMeta?.duelsWon !== undefined ? { duelsWon: statMeta.duelsWon } : {}),
      ...(statMeta?.saves !== undefined ? { saves: statMeta.saves } : {}),
      ...(statMeta?.goalsConceded !== undefined
        ? { goalsConceded: statMeta.goalsConceded }
        : {}),
      ...(statMeta?.yellowCards !== undefined && statMeta.yellowCards > 0
        ? { yellowCards: statMeta.yellowCards }
        : {}),
      ...(statMeta?.redCards !== undefined && statMeta.redCards > 0
        ? { redCards: statMeta.redCards }
        : {}),
      team: teamName,
      nationalTeam: isInternational ? teamName : "",
    };
  });
}

export function normalizeApiFootballEvents(
  rawEvents: ApiFootballRawEvent[] | undefined,
  matchId: string,
  homeTeamId?: number,
  homeTeamName?: string,
  awayTeamName?: string
): {
  apiEvents: ApiMatchEvent[];
  teamEvents: ScoreDerivedTeamEvent[];
} {
  if (!Array.isArray(rawEvents) || rawEvents.length === 0) {
    return { apiEvents: [], teamEvents: [] };
  }

  const apiEvents: ApiMatchEvent[] = [];
  const teamEvents: ScoreDerivedTeamEvent[] = [];
  const homeTeamNameLower = homeTeamName?.trim().toLowerCase();
  let runningHome = 0;
  let runningAway = 0;

  const sorted = rawEvents.filter((event) => !isShootoutEvent(event)).sort((a, b) => {
    const aMin = (a.time?.elapsed ?? 0) + (a.time?.extra ?? 0) * 0.01;
    const bMin = (b.time?.elapsed ?? 0) + (b.time?.extra ?? 0) * 0.01;
    return aMin - bMin;
  });

  sorted.forEach((ev, idx) => {
    const baseElapsed = ev.time?.elapsed ?? 45;
    const extraMin =
      typeof ev.time?.extra === "number" && ev.time.extra > 0 ? ev.time.extra : 0;
    const rawMinute = baseElapsed >= 90 ? baseElapsed + extraMin : baseElapsed;
    const elapsed = Math.max(1, Math.min(95, Math.round(rawMinute)));
    const typeUpper = String(ev.type || "").trim().toUpperCase();
    const detailUpper = String(ev.detail || "").trim().toUpperCase();
    const isHome =
      (homeTeamId !== undefined && ev.team?.id === homeTeamId) ||
      (homeTeamNameLower !== undefined &&
        ev.team?.name?.trim().toLowerCase() === homeTeamNameLower);
    const teamSide: "HOME" | "AWAY" = isHome ? "HOME" : "AWAY";
    const teamLabel = teamSide === "HOME" ? homeTeamName : awayTeamName;

    const playerId =
      ev.player?.id !== undefined && ev.player?.id !== null
        ? `af-p-${ev.player.id}`
        : undefined;
    const playerName = String(ev.player?.name || "").trim();

    if (typeUpper === "GOAL") {
      if (detailUpper.includes("MISSED PENALTY")) return;

      const scoringSide: "HOME" | "AWAY" = detailUpper.includes("OWN GOAL")
        ? teamSide === "HOME"
          ? "AWAY"
          : "HOME"
        : teamSide;
      const goalContext = inferGoalContext(scoringSide, runningHome, runningAway);
      if (scoringSide === "HOME") runningHome += 1;
      else runningAway += 1;
      const goalIndex = scoringSide === "HOME" ? runningHome : runningAway;

      if (!detailUpper.includes("OWN GOAL") && playerName) {
        const goalEvId = `${matchId}-af-goal-${elapsed}-${playerId ?? idx}`;
        apiEvents.push({
          id: goalEvId,
          minute: elapsed,
          type: "GOAL",
          playerId,
          playerName,
          teamName: teamLabel,
          source: "REAL",
          estimated: false,
          metadata: { estimated: false },
        });
        teamEvents.push({
          id: goalEvId,
          matchId,
          minute: elapsed,
          teamSide: scoringSide,
          scoringSide,
          goalIndex,
          kind: "GOAL",
          actorPlayerId: playerId,
          goalContext,
          source: "REAL",
          estimated: false,
          metadata: { estimated: false },
          description: `${playerName} 득점`,
        });
      } else {
        teamEvents.push({
          id: `${matchId}-af-tgoal-${elapsed}-${idx}`,
          matchId,
          minute: elapsed,
          teamSide: scoringSide,
          scoringSide,
          goalIndex,
          kind: "TEAM_GOAL",
          goalContext,
          source: "REAL",
          estimated: false,
          metadata: { estimated: false },
          description: "팀 득점",
        });
        teamEvents.push({
          id: `${matchId}-af-tconc-${elapsed}-${idx}`,
          matchId,
          minute: elapsed,
          teamSide: scoringSide === "HOME" ? "AWAY" : "HOME",
          scoringSide,
          goalIndex,
          kind: "TEAM_CONCEDED",
          goalContext,
          source: "REAL",
          estimated: false,
          metadata: { estimated: false },
          description: "팀 실점",
        });
      }

      const assistName = String(ev.assist?.name || "").trim();
      const assistId =
        ev.assist?.id !== undefined && ev.assist?.id !== null
          ? `af-p-${ev.assist.id}`
          : undefined;
      if (!detailUpper.includes("OWN GOAL") && assistName) {
        const assistEvId = `${matchId}-af-assist-${elapsed}-${assistId ?? idx}`;
        apiEvents.push({
          id: assistEvId,
          minute: elapsed,
          type: "ASSIST",
          playerId: assistId,
          playerName: assistName,
          teamName: teamLabel,
          source: "REAL",
          estimated: false,
          metadata: { estimated: false },
        });
        teamEvents.push({
          id: assistEvId,
          matchId,
          minute: elapsed,
          teamSide: scoringSide,
          scoringSide,
          goalIndex,
          kind: "ASSIST",
          actorPlayerId: assistId,
          source: "REAL",
          estimated: false,
          metadata: { estimated: false },
          description: `${assistName} 도움`,
        });
      }
      return;
    }

    if (typeUpper === "CARD" && playerName) {
      const isRed =
        detailUpper.includes("RED") || detailUpper.includes("SECOND YELLOW");
      const cardKind = isRed ? "RED_CARD" : "YELLOW_CARD";
      const cardEvId = `${matchId}-af-${cardKind.toLowerCase()}-${elapsed}-${playerId ?? idx}`;
      apiEvents.push({
        id: cardEvId,
        minute: elapsed,
        type: cardKind,
        playerId,
        playerName,
        teamName: teamLabel,
        source: "REAL",
        estimated: false,
        metadata: { estimated: false },
      });
      teamEvents.push({
        id: cardEvId,
        matchId,
        minute: elapsed,
        teamSide,
        kind: cardKind,
        actorPlayerId: playerId,
        source: "REAL",
        estimated: false,
        metadata: { estimated: false },
        description: isRed ? `${playerName} 퇴장` : `${playerName} 경고`,
      });
      return;
    }

    if (typeUpper === "SUBST") {
      const subInName = String(ev.assist?.name || "").trim();
      const subInId =
        ev.assist?.id !== undefined && ev.assist?.id !== null
          ? `af-p-${ev.assist.id}`
          : undefined;

      if (playerName) {
        const subOutEvId = `${matchId}-af-subout-${elapsed}-${playerId ?? idx}`;
        apiEvents.push({
          id: subOutEvId,
          minute: elapsed,
          type: "SUB_OUT",
          playerId,
          playerName,
          ...(playerId ? { playerOutId: playerId } : {}),
          playerOutName: playerName,
          ...(subInId ? { playerInId: subInId } : {}),
          ...(subInName ? { playerInName: subInName } : {}),
          teamName: teamLabel,
          source: "REAL",
          estimated: false,
          metadata: { estimated: false },
        });
      }

      if (subInName) {
        const subInEvId = `${matchId}-af-subin-${elapsed}-${subInId ?? idx}`;
        apiEvents.push({
          id: subInEvId,
          minute: elapsed,
          type: "SUB_IN",
          playerId: subInId,
          playerName: subInName,
          ...(playerId ? { playerOutId: playerId } : {}),
          ...(playerName ? { playerOutName: playerName } : {}),
          ...(subInId ? { playerInId: subInId } : {}),
          playerInName: subInName,
          teamName: teamLabel,
          source: "REAL",
          estimated: false,
          metadata: { estimated: false },
        });
        teamEvents.push({
          id: subInEvId,
          matchId,
          minute: elapsed,
          teamSide,
          kind: "SUB_IN",
          actorPlayerId: subInId,
          source: "REAL",
          estimated: false,
          metadata: { estimated: false },
          description: `${subInName} 교체 투입`,
        });
      }
    }
  });

  return { apiEvents, teamEvents };
}

export function normalizeApiFootballFixture(
  item: ApiFootballRawFixtureItem
): Match {
  const fixtureId = item.fixture?.id ?? 0;
  const matchId = `af-${fixtureId}`;
  const leagueNum = item.league?.id ?? 0;
  const mappedLeague = MAJOR_LEAGUE_ID_MAP[leagueNum];
  const isInternational = Boolean(
    mappedLeague?.isInternational ||
      item.league?.name?.toLowerCase().includes("world cup") ||
      item.league?.name?.toLowerCase().includes("euro") ||
      item.league?.name?.toLowerCase().includes("nations league") ||
      item.league?.name?.toLowerCase().includes("friendlies")
  );

  const mappedStatus = mapApiFootballStatus(
    item.fixture?.status?.short,
    item.fixture?.status?.elapsed
  );

  const providerStatus = item.fixture?.status?.short?.trim().toUpperCase();

  const homeTeamIdNum = item.teams?.home?.id;
  const awayTeamIdNum = item.teams?.away?.id;
  const homeTeamName = item.teams?.home?.name?.trim() || "홈팀";
  const awayTeamName = item.teams?.away?.name?.trim() || "원정팀";
  const homeTla = toShortTla(homeTeamName);
  const awayTla = toShortTla(awayTeamName);

  const homeScore =
    mappedStatus.status === "UPCOMING"
      ? undefined
      : item.goals?.home ?? item.score?.fulltime?.home ?? 0;
  const awayScore =
    mappedStatus.status === "UPCOMING"
      ? undefined
      : item.goals?.away ?? item.score?.fulltime?.away ?? 0;

  const playerStatsById = new Map<number, ParsedApiFootballPlayerStats>();
  if (Array.isArray(item.players)) {
    for (const teamBlock of item.players) {
      for (const entry of teamBlock.players ?? []) {
        const pid = entry.player?.id;
        if (typeof pid !== "number") continue;
        const stat = entry.statistics?.[0];
        if (!stat) continue;

        const games = stat.games;
        const rawRating = games?.rating;
        const parsedRating =
          typeof rawRating === "number"
            ? rawRating
            : typeof rawRating === "string" && rawRating.trim() !== ""
            ? Number(rawRating)
            : NaN;
        const rating =
          Number.isFinite(parsedRating) && parsedRating > 0
            ? Number(parsedRating.toFixed(1))
            : undefined;
        const isCaptain = Boolean(games?.captain);
        const minutesPlayed = parseNonNegativeInt(games?.minutes);
        const goals = parseNonNegativeInt(stat.goals?.total);
        const assists = parseNonNegativeInt(stat.goals?.assists);
        const saves = parseNonNegativeInt(stat.goals?.saves);
        const shotsTotal = parseNonNegativeInt(stat.shots?.total);
        const shotsOnTarget = parseNonNegativeInt(stat.shots?.on);
        const passesTotal = parseNonNegativeInt(stat.passes?.total);
        const keyPasses = parseNonNegativeInt(stat.passes?.key);
        const passAccuracy = parseAccuratePassCount(stat.passes?.accuracy, passesTotal);
        const goalsConceded = parseNonNegativeInt(stat.goals?.conceded);
        const tackles = parseNonNegativeInt(stat.tackles?.total);
        const blocks = parseNonNegativeInt(stat.tackles?.blocks);
        const interceptions = parseNonNegativeInt(stat.tackles?.interceptions);
        const duelsTotal = parseNonNegativeInt(stat.duels?.total);
        const duelsWon = parseNonNegativeInt(stat.duels?.won);
        const dribblesAttempted = parseNonNegativeInt(stat.dribbles?.attempts);
        const dribblesSuccess = parseNonNegativeInt(stat.dribbles?.success);
        const yellowCards = parseNonNegativeInt(stat.cards?.yellow);
        const redCards = parseNonNegativeInt(stat.cards?.red);

        const parsed: ParsedApiFootballPlayerStats = {
          ...(rating !== undefined ? { rating } : {}),
          ...(isCaptain ? { isCaptain: true } : {}),
          ...(minutesPlayed !== undefined ? { minutesPlayed } : {}),
          ...(goals !== undefined ? { goals } : {}),
          ...(assists !== undefined ? { assists } : {}),
          ...(saves !== undefined ? { saves } : {}),
          ...(goalsConceded !== undefined ? { goalsConceded } : {}),
          ...(shotsTotal !== undefined ? { shotsTotal } : {}),
          ...(shotsOnTarget !== undefined ? { shotsOnTarget } : {}),
          ...(passesTotal !== undefined ? { passesTotal } : {}),
          ...(keyPasses !== undefined ? { keyPasses } : {}),
          ...(passAccuracy !== undefined ? { passAccuracy } : {}),
          ...(tackles !== undefined ? { tackles } : {}),
          ...(blocks !== undefined ? { blocks } : {}),
          ...(interceptions !== undefined ? { interceptions } : {}),
          ...(duelsTotal !== undefined ? { duelsTotal } : {}),
          ...(duelsWon !== undefined ? { duelsWon } : {}),
          ...(dribblesAttempted !== undefined ? { dribblesAttempted } : {}),
          ...(dribblesSuccess !== undefined ? { dribblesSuccess } : {}),
          ...(yellowCards !== undefined && yellowCards > 0 ? { yellowCards } : {}),
          ...(redCards !== undefined && redCards > 0 ? { redCards } : {}),
        };

        if (Object.keys(parsed).length > 0) {
          playerStatsById.set(pid, parsed);
        }
      }
    }
  }

  let rawHomeLineup = item.lineups?.find(
    (l) =>
      (homeTeamIdNum !== undefined && l.team?.id === homeTeamIdNum) ||
      l.team?.name?.trim().toLowerCase() === homeTeamName.toLowerCase()
  );
  let rawAwayLineup = item.lineups?.find(
    (l) =>
      (awayTeamIdNum !== undefined && l.team?.id === awayTeamIdNum) ||
      l.team?.name?.trim().toLowerCase() === awayTeamName.toLowerCase()
  );
  if (Array.isArray(item.lineups) && item.lineups.length === 2) {
    if (!rawHomeLineup && rawAwayLineup) {
      rawHomeLineup = item.lineups.find((l) => l !== rawAwayLineup);
    } else if (!rawAwayLineup && rawHomeLineup) {
      rawAwayLineup = item.lineups.find((l) => l !== rawHomeLineup);
    } else if (!rawHomeLineup && !rawAwayLineup) {
      rawHomeLineup = item.lineups[0];
      rawAwayLineup = item.lineups[1];
    }
  }

  const homeLineup = normalizeApiFootballLineupList(
    rawHomeLineup?.startXI,
    homeTeamName,
    isInternational,
    playerStatsById
  );
  const homeBench = normalizeApiFootballLineupList(
    rawHomeLineup?.substitutes,
    homeTeamName,
    isInternational,
    playerStatsById
  );
  const awayLineup = normalizeApiFootballLineupList(
    rawAwayLineup?.startXI,
    awayTeamName,
    isInternational,
    playerStatsById
  );
  const awayBench = normalizeApiFootballLineupList(
    rawAwayLineup?.substitutes,
    awayTeamName,
    isInternational,
    playerStatsById
  );

  const usesDummyLineup =
    (!homeLineup || homeLineup.length === 0) &&
    (!awayLineup || awayLineup.length === 0);

  const { apiEvents } = normalizeApiFootballEvents(
    item.events,
    matchId,
    homeTeamIdNum,
    homeTeamName,
    awayTeamName
  );

  const kickoffTime =
    mappedStatus.status === "FT"
      ? "종료"
      : formatKstKickoff(item.fixture?.date);

  const resolvedTeamColors = resolveMatchTeamColors(
    { id: homeTeamIdNum ?? homeTla, name: homeTeamName, shortName: homeTla },
    { id: awayTeamIdNum ?? awayTla, name: awayTeamName, shortName: awayTla }
  );

  const leagueId = mappedLeague?.leagueId ?? `af-league-${leagueNum}`;
  const displayLeague = formatDisplayLeagueMeta(
    leagueId,
    mappedLeague?.name ?? item.league?.name ?? "유럽 리그",
    mappedLeague?.country ?? item.league?.country ?? "국제"
  );

  return {
    id: matchId,
    utcDate: item.fixture?.date,
    leagueId,
    leagueName: displayLeague.leagueName,
    leagueCountry: displayLeague.leagueCountry,
    leagueEmblem: item.league?.logo || undefined,
    isInternational,
    status: mappedStatus.status,
    rawStatus: mappedStatus.rawStatus,
    ...(providerStatus ? { providerStatus } : {}),
    minute: mappedStatus.minute,
    kickoffTime,
    providerMode: "DEEP_DATA",
    usesDummyLineup,
    ...(rawHomeLineup?.coach?.name
      ? { homeManager: rawHomeLineup.coach.name }
      : {}),
    ...(rawAwayLineup?.coach?.name
      ? { awayManager: rawAwayLineup.coach.name }
      : {}),
    homeTeam: {
      id: homeTla.toLowerCase(),
      name: homeTeamName,
      shortName: homeTla,
      color: resolvedTeamColors.homeColor,
      crest: item.teams?.home?.logo || undefined,
      score: homeScore,
      formation: rawHomeLineup?.formation || "4-3-3",
      ...(rawHomeLineup?.coach?.name ? { manager: rawHomeLineup.coach.name } : {}),
      ...(homeLineup ? { lineup: homeLineup } : {}),
      ...(homeBench ? { bench: homeBench } : {}),
    },
    awayTeam: {
      id: awayTla.toLowerCase(),
      name: awayTeamName,
      shortName: awayTla,
      color: resolvedTeamColors.awayColor,
      crest: item.teams?.away?.logo || undefined,
      score: awayScore,
      formation: rawAwayLineup?.formation || "4-2-3-1",
      ...(rawAwayLineup?.coach?.name ? { manager: rawAwayLineup.coach.name } : {}),
      ...(awayLineup ? { lineup: awayLineup } : {}),
      ...(awayBench ? { bench: awayBench } : {}),
    },
    highlightText:
      mappedStatus.status === "LIVE"
        ? "실시간 경기 진행 중 · API-Football 실데이터 시세 반영"
        : mappedStatus.status === "FT"
        ? `경기 종료 (${homeScore ?? 0} : ${awayScore ?? 0})`
        : `킥오프 ${kickoffTime} (KST)`,
    ...(apiEvents.length > 0 ? { events: apiEvents } : {}),
  };
}

/**
 * Real-data provider backed by API-Football v3 (`v3.football.api-sports.io`) with
 * differential server-side memory caching, 8s timeout, and stale-snapshot / fallback protection.
 */
const MAJOR_CIRCUIT_BREAKER_EVENT_TYPES = new Set<string>([
  "GOAL",
  "RED_CARD",
  "PENALTY",
]);

/**
 * Whether a list item still shows the status and score of a detail, and before the match its
 * kickoff, so that the detail can stand for it. `status` alone is too coarse: `NS` and `ABD` are
 * both `UPCOMING`, `1H` and `HT` both `LIVE`. A stored detail without a provider status is judged
 * by the rest.
 */
function isStateOf(detail: Match, item: ApiFootballRawFixtureItem): boolean {
  const listed = normalizeApiFootballFixture(item);
  return (
    detail.status === listed.status &&
    (detail.providerStatus ?? listed.providerStatus) === listed.providerStatus &&
    detail.homeTeam.score === listed.homeTeam.score &&
    detail.awayTeam.score === listed.awayTeam.score &&
    // Lists and details name the same time in different time zones.
    (listed.status !== "UPCOMING" ||
      Date.parse(detail.utcDate ?? "") === Date.parse(listed.utcDate ?? ""))
  );
}

/** Whether a detail response says which match it is and how it stands; the reader fills gaps. */
function hasMatchState({ fixture, league, teams }: ApiFootballRawFixtureItem): boolean {
  return Boolean(
    fixture?.status?.short &&
      Number.isFinite(Date.parse(fixture.date ?? "")) &&
      league?.id &&
      teams?.home?.name &&
      teams.away?.name
  );
}

/** Whether a list item already has what a detail response adds; before kickoff there are no events. */
function carriesDetail(item: ApiFootballRawFixtureItem): boolean {
  const providerStatus = item.fixture?.status?.short?.trim().toUpperCase();
  const isBeforeKickoff = providerStatus === "NS" || providerStatus === "TBD";
  return Boolean(item.lineups?.length) && (isBeforeKickoff || Boolean(item.events?.length));
}

/** Without these parts a detail response is broken; a match that has none sends empty lists. */
function isCompleteDetail(item: ApiFootballRawFixtureItem): boolean {
  return Array.isArray(item.lineups) && Array.isArray(item.events);
}

/**
 * Fixture-detail cache entries always come from a per-fixture detail response, also those
 * stored without the mark. An incomplete one is marked `false` and stays so.
 */
function markDetailFetched(match: Match): Match {
  return match.detailFetched === undefined ? { ...match, detailFetched: true } : match;
}

/** Events inherit their detection time from `prevMatches`; the last one that has it counts. */
function stampDetectedAtOnMatchEvents(
  nextMatch: Match,
  prevMatches: readonly (Match | null | undefined)[],
  nowMs: number
): Match {
  if (!Array.isArray(nextMatch.events) || nextMatch.events.length === 0) {
    return nextMatch;
  }

  const prevDetectedById = new Map<string, number>();
  for (const prevEv of prevMatches.flatMap((prevMatch) => prevMatch?.events ?? [])) {
    const ts = prevEv.detectedAt ?? prevEv.triggeredAt;
    if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
      prevDetectedById.set(prevEv.id, ts);
    }
  }

  const isLiveMatch = nextMatch.status === "LIVE";
  let changed = false;
  const stampedEvents = nextMatch.events.map((ev) => {
    if (!MAJOR_CIRCUIT_BREAKER_EVENT_TYPES.has(ev.type)) return ev;
    const existingTs = ev.detectedAt ?? ev.triggeredAt ?? prevDetectedById.get(ev.id);
    if (existingTs !== undefined) {
      if (ev.detectedAt === existingTs) return ev;
      changed = true;
      return { ...ev, detectedAt: existingTs };
    }
    if (!isLiveMatch) return ev;
    changed = true;
    return { ...ev, detectedAt: nowMs };
  });

  return changed ? { ...nextMatch, events: stampedEvents } : nextMatch;
}

export class ApiFootballProvider implements MatchDataProvider {
  readonly name = "ApiFootballProvider";
  readonly mode = "DEEP_DATA" as const;
  readonly availableEventTypes = API_FOOTBALL_AVAILABLE_EVENT_TYPES;
  readonly isSimulated = false;
  readonly usesDummyLineupFallback = false;

  private static readonly fixturesByDateCache = new Map<
    string,
    CacheRecord<CachedMatchesByDateRecord>
  >();
  /** `isStored` is false while storage could not take the detail. */
  private static readonly fixtureDetailCache = new Map<
    number,
    CacheRecord<Match> & { isStored?: boolean }
  >();
  private static readonly planWindowErrorCache = new Map<
    string,
    CacheRecord<ApiFootballError>
  >();
  private static readonly lineupsByFixtureCache = new Map<
    number,
    CacheRecord<ApiFootballRawLineup[]>
  >();
  private static readonly eventsByFixtureCache = new Map<
    number,
    CacheRecord<ApiFootballRawEvent[]>
  >();
  private static readonly playersByFixtureCache = new Map<
    number,
    CacheRecord<ApiFootballRawPlayerStatsTeam[]>
  >();
  private static batchIdsSupported: boolean | null = null;
  private static inFlightDateRequests = new WeakMap<
    FixtureCacheRepository,
    Map<string, Promise<MatchesForDateResult>>
  >();
  /** Requests for orders, which need data that is newer than their own start. */
  private static inFlightFreshDetails: SharedDetailRequests = new WeakMap();
  private static inFlightDetails: SharedDetailRequests = new WeakMap();
  /** Last request of each detail that brought nothing, by fixture id. */
  private static failedDetailsAtMs = new Map<number, number>();
  /** The same for `fetchFixtureDetail` and `fetchFreshFixtureDetail`. */
  private static readonly failedLookupsAtMs = new Map<number, number>();
  /** Last look at the number of remaining calls that other instances stored. */
  private static quotaRead: { atMs: number; work: Promise<void> } | null = null;
  /** Until then the provider refuses calls, so lists and details are not requested. */
  private static pausedUntilMs = 0;

  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly nowFn: () => number;
  private readonly cacheRepo: FixtureCacheRepository;
  private readonly quotaRepo: ApiQuotaRepository | null;

  constructor(options?: {
    apiKey?: string;
    fetchImpl?: typeof fetch;
    nowFn?: () => number;
    cacheRepo?: FixtureCacheRepository;
    quotaRepo?: ApiQuotaRepository;
  }) {
    this.apiKey = (options?.apiKey ?? process.env.API_FOOTBALL_KEY ?? "").trim();
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.cacheRepo = options?.cacheRepo ?? getDefaultFixtureCacheRepository();
    this.quotaRepo = options?.quotaRepo ?? getDefaultApiQuotaRepository();
  }

  static isConfigured(rawKey = process.env.API_FOOTBALL_KEY): boolean {
    const clean = (rawKey ?? "").trim();
    return clean.length >= 16 && /^[a-zA-Z0-9_-]+$/.test(clean);
  }

  static clearCachesForTesting(): void {
    ApiFootballProvider.fixturesByDateCache.clear();
    ApiFootballProvider.fixtureDetailCache.clear();
    ApiFootballProvider.planWindowErrorCache.clear();
    ApiFootballProvider.lineupsByFixtureCache.clear();
    ApiFootballProvider.eventsByFixtureCache.clear();
    ApiFootballProvider.playersByFixtureCache.clear();
    ApiFootballProvider.batchIdsSupported = null;
    ApiFootballProvider.inFlightDateRequests = new WeakMap();
    ApiFootballProvider.inFlightFreshDetails = new WeakMap();
    ApiFootballProvider.inFlightDetails = new WeakMap();
    ApiFootballProvider.failedDetailsAtMs.clear();
    ApiFootballProvider.failedLookupsAtMs.clear();
    ApiFootballProvider.pausedUntilMs = 0;
    ApiFootballProvider.quotaRead = null;
    clearDefaultFixtureCacheRepositoryForTesting();
    clearApiFootballQuotaStateForTesting();
  }

  /**
   * Look up `/players/profiles?player=<id>`. Skips the call without a key, when the
   * last reported remaining daily quota is below `PLAYER_PROFILE_MIN_REMAINING_QUOTA`,
   * or when today's profile calls reach `PLAYER_PROFILE_DAILY_CALL_LIMIT`. The daily
   * count is the larger of `persistedFetchesToday` (stored rows, survives restarts) and
   * this process's attempts (includes failed calls). Upstream errors throw `ApiFootballError`.
   */
  async fetchPlayerProfile(
    externalPlayerId: number,
    options: { persistedFetchesToday?: number } = {}
  ): Promise<PlayerProfileFetchResult> {
    if (!ApiFootballProvider.isConfigured(this.apiKey)) {
      return { status: "SKIPPED", reason: "NOT_CONFIGURED" };
    }
    await this.syncRemainingQuota();
    const nowMs = this.nowFn();
    const remaining = getApiFootballRemainingQuota(nowMs);
    if (remaining !== null && remaining < PLAYER_PROFILE_MIN_REMAINING_QUOTA) {
      return { status: "SKIPPED", reason: "LOW_REMAINING_QUOTA" };
    }
    const callsToday = Math.max(
      options.persistedFetchesToday ?? 0,
      getProfileCallsToday(nowMs)
    );
    if (callsToday >= PLAYER_PROFILE_DAILY_CALL_LIMIT) {
      return { status: "SKIPPED", reason: "DAILY_LIMIT" };
    }

    incrementProfileCallsToday(nowMs);
    const items = await this.requestJson<ApiFootballRawPlayerProfileItem[]>(
      `/players/profiles?player=${externalPlayerId}`
    );
    const fields = extractPlayerProfileFields(Array.isArray(items) ? items : []);
    return fields ? { status: "FOUND", fields } : { status: "NOT_FOUND" };
  }

  /** Current season of a league from `/leagues?id=`. */
  async fetchLeagueSeasonMeta(
    apiLeagueId: number,
    options: SeasonFetchOptions = {}
  ): Promise<LeagueSeasonMeta> {
    const { response: items } = await this.requestSeasonData<ApiFootballRawLeagueItem[]>(
      `/leagues?id=${apiLeagueId}`,
      options
    );
    const season = items[0]?.seasons?.find((s) => s.current === true);
    // A malformed year would fail a storage read, which ends the run for every league.
    const year = season?.year;
    if (!year || !Number.isInteger(year) || year < 0 || !season.start || !season.end) {
      throw unusableSeasonResponse(`LEAGUE_${apiLeagueId}_HAS_NO_CURRENT_SEASON`);
    }
    return { year, start: season.start, end: season.end };
  }

  /** One page of season statistics; entries of other competitions are dropped. */
  async fetchLeaguePlayersPage(
    apiLeagueId: number,
    season: number,
    page: number,
    options: SeasonFetchOptions = {}
  ): Promise<LeaguePlayersPage> {
    const { response, paging } = await this.requestSeasonData<ApiFootballRawSeasonPlayerItem[]>(
      `/players?league=${apiLeagueId}&season=${season}&page=${page}`,
      options
    );
    // Without a whole page count a partial league would look complete.
    const totalPages = paging?.total;
    if (totalPages === undefined || !Number.isInteger(totalPages) || totalPages < 0) {
      throw unusableSeasonResponse("PLAYERS_PAGING_INVALID");
    }
    return {
      players: response
        .map((item) => normalizeSeasonPlayer(item, apiLeagueId))
        .filter((player): player is LeagueSeasonPlayer => player !== null),
      page,
      totalPages,
      itemCount: response.length,
    };
  }

  /** Ids of the season's fixtures that ended in regular time (`FT`). */
  async fetchFinishedLeagueFixtureIds(
    apiLeagueId: number,
    season: number,
    options: SeasonFetchOptions = {}
  ): Promise<number[]> {
    const { response: items } = await this.requestSeasonData<ApiFootballRawFixtureItem[]>(
      `/fixtures?league=${apiLeagueId}&season=${season}&status=FT`,
      options
    );
    return items
      .map((item) => item.fixture?.id)
      .filter((id): id is number => typeof id === "number");
  }

  /**
   * Up to `API_FOOTBALL_BATCH_IDS_LIMIT` fixtures with their details, as sent; one missing
   * upstream is left out.
   */
  async fetchFixturesByIds(
    fixtureIds: readonly number[],
    options: SeasonFetchOptions = {}
  ): Promise<ApiFootballRawFixtureItem[]> {
    if (fixtureIds.length === 0) return [];
    if (fixtureIds.length > API_FOOTBALL_BATCH_IDS_LIMIT) {
      throw new RangeError(`At most ${API_FOOTBALL_BATCH_IDS_LIMIT} fixtures per call`);
    }
    const { response } = await this.requestSeasonData<ApiFootballRawFixtureItem[]>(
      `/fixtures?ids=${fixtureIds.join("-")}`,
      options
    );
    return response;
  }

  /**
   * Starting positions and records of up to `API_FOOTBALL_BATCH_IDS_LIMIT` fixtures. A
   * fixture without a published lineup has no starts; one missing upstream is left out.
   */
  async fetchFixtureLineupStartsBatch(
    fixtureIds: readonly number[],
    options: SeasonFetchOptions = {}
  ): Promise<FixtureLineupStarts[]> {
    const items = await this.fetchFixturesByIds(fixtureIds, options);
    return items.flatMap((item) => {
      const fixtureId = item.fixture?.id;
      if (typeof fixtureId !== "number") return [];
      const record = extractSeasonFixtureRecord(item);
      return [{ fixtureId, starts: extractLineupStarts(item), ...(record ? { record } : {}) }];
    });
  }

  /**
   * Learn the number of remaining calls that another instance stored, unless it was looked up
   * or reported here within the last 10 seconds. Without storage nothing changes.
   */
  async syncRemainingQuota(): Promise<void> {
    if (!this.quotaRepo) return;
    const now = this.nowFn();
    const isRecent = (atMs: number | undefined) =>
      atMs !== undefined && now >= atMs && now - atMs < QUOTA_SYNC_MS;
    const last = ApiFootballProvider.quotaRead;
    if (isRecent(last?.atMs)) return last?.work;
    if (isRecent(getQuotaSnapshot()?.observedAtMs)) return;
    const { quotaRepo } = this;
    const work = this.tryQuotaStorage(async () => {
      const stored = await quotaRepo.read();
      if (stored) rememberQuota(stored);
    });
    ApiFootballProvider.quotaRead = { atMs: now, work };
    return work;
  }

  private async shareQuota(snapshot: ApiQuotaSnapshot): Promise<void> {
    const { quotaRepo } = this;
    if (quotaRepo) await this.tryQuotaStorage(() => quotaRepo.record(snapshot));
  }

  /** The number is a help, not a condition: a failing or slow storage must not stop the feed. */
  private async tryQuotaStorage(act: () => Promise<void>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("no answer")), QUOTA_STORAGE_TIMEOUT_MS);
    });
    try {
      await Promise.race([act(), timeout]);
    } catch (err) {
      console.error("[api_provider_quotas] remaining calls were not shared", err);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * A call of a scheduled job, which stops with `QUOTA_FLOOR_REACHED` below its floor. With no
   * call left it may be the one that is tried; when that is refused, the job stops the same way.
   */
  private async requestSeasonData<T>(
    endpointWithQuery: string,
    options: SeasonFetchOptions
  ): Promise<ApiFootballBody<T>> {
    if (!ApiFootballProvider.isConfigured(this.apiKey)) {
      throw new Error("API_FOOTBALL_KEY_MISSING_OR_INVALID");
    }
    await this.syncRemainingQuota();
    const now = this.nowFn();
    const floor = options.minRemainingQuota ?? RADAR_MIN_REMAINING_QUOTA;
    const remaining = getApiFootballRemainingQuota(now);
    const isProbe = isQuotaProbeDue(now);
    const createFloorError = () =>
      new ApiFootballError(
        "QUOTA_FLOOR_REACHED",
        "오늘 남은 API-Football 호출 수가 적어 시즌 기록 수집을 멈췄습니다.",
        `API_FOOTBALL_QUOTA_FLOOR:${remaining}<${floor}`
      );
    if (remaining !== null && remaining < floor && !isProbe) throw createFloorError();
    try {
      return await this.requestBody<T>(endpointWithQuery);
    } catch (err) {
      const isRefused = err instanceof ApiFootballError && err.code === "RATE_LIMIT";
      throw isProbe && isRefused ? createFloorError() : err;
    }
  }

  /**
   * Call before every request. With no call left it throws, except for one try every
   * `QUOTA_PROBE_MS`, whoever asks first. True when the request is that try.
   */
  private claimCall(): boolean {
    const now = this.nowFn();
    if (getApiFootballRemainingQuota(now) !== 0) return false;
    if (!isQuotaProbeDue(now)) {
      throw new ApiFootballError(
        "RATE_LIMIT",
        "API-Football 일일/분당 호출 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.",
        "API_FOOTBALL_NO_CALLS_LEFT"
      );
    }
    quotaSlots[LAST_QUOTA_PROBE_SYMBOL] = now;
    return true;
  }

  private async requestJson<T>(endpointWithQuery: string): Promise<T> {
    return (await this.requestBody<T>(endpointWithQuery)).response;
  }

  private async requestBody<T>(endpointWithQuery: string): Promise<ApiFootballBody<T>> {
    const isProbe = this.claimCall();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_FOOTBALL_TIMEOUT_MS);
    let quota: ApiQuotaSnapshot | null = null;
    try {
      const res = await this.fetchImpl(
        `${API_FOOTBALL_BASE_URL}${endpointWithQuery}`,
        {
          method: "GET",
          headers: {
            "x-apisports-key": this.apiKey,
          },
          signal: controller.signal,
        }
      );
      quota = recordApiFootballRemainingQuota(
        res.headers.get("x-ratelimit-requests-remaining"),
        this.nowFn()
      );

      if (res.status === 429) {
        this.pauseRefresh();
        throw new ApiFootballError(
          "RATE_LIMIT",
          "API-Football 일일/분당 호출 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.",
          "API_FOOTBALL_RATE_LIMIT_429"
        );
      }
      if (!res.ok) {
        throw new ApiFootballError(
          "UPSTREAM_ERROR",
          `API-Football 서버 응답 오류(HTTP ${res.status})가 발생했습니다.`,
          `API_FOOTBALL_HTTP_${res.status}`
        );
      }

      // Some answers escape apostrophes in names (`D. O&apos;Shea`), live lineups among them.
      const text = (await res.text()).replaceAll("&apos;", "'");
      const body = JSON.parse(text) as {
        errors?: Record<string, unknown> | unknown[];
        paging?: { current?: number; total?: number };
        response?: T;
      };

      if (
        body.errors &&
        ((Array.isArray(body.errors) && body.errors.length > 0) ||
          (!Array.isArray(body.errors) && Object.keys(body.errors).length > 0))
      ) {
        const rawErrText = JSON.stringify(body.errors);
        const lowerErr = rawErrText.toLowerCase();
        const errObj = !Array.isArray(body.errors) ? body.errors : null;

        if (
          (errObj && "plan" in errObj) ||
          lowerErr.includes("free plans do not have access") ||
          lowerErr.includes("free plan")
        ) {
          throw new ApiFootballError(
            "PLAN_WINDOW",
            "API-Football 무료 플랜 조회 가능 기간(오늘 기준 3일) 밖의 날짜입니다. 데모/폴백 일정을 표시합니다.",
            `API_FOOTBALL_PLAN_WINDOW:${rawErrText}`
          );
        }

        if (
          (errObj && ("requests" in errObj || "rateLimit" in errObj)) ||
          lowerErr.includes("request limit") ||
          lowerErr.includes("too many requests")
        ) {
          this.pauseRefresh(errObj !== null && "requests" in errObj);
          throw new ApiFootballError(
            "RATE_LIMIT",
            "API-Football 일일/분당 호출 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.",
            `API_FOOTBALL_RATE_LIMIT:${rawErrText}`
          );
        }

        throw new ApiFootballError(
          "UPSTREAM_ERROR",
          "API-Football 데이터 조회 중 일시적인 오류가 발생했습니다.",
          `API_FOOTBALL_API_ERROR:${rawErrText}`
        );
      }

      if (!Array.isArray(body.response)) {
        // Read as an empty answer, it would be stored as a day without matches.
        throw new ApiFootballError(
          "UPSTREAM_ERROR",
          "API-Football 데이터 조회 중 일시적인 오류가 발생했습니다.",
          "API_FOOTBALL_NO_RESPONSE"
        );
      }
      return { response: body.response, paging: body.paging };
    } catch (err) {
      if (err instanceof ApiFootballError) {
        // A refused try says that there is still no call; other instances then wait as well.
        if (isProbe && err.code === "RATE_LIMIT") {
          quota ??= recordApiFootballRemainingQuota("0", this.nowFn());
        }
        throw err;
      }
      if (err instanceof Error && err.name === "AbortError") {
        throw new ApiFootballError(
          "TIMEOUT",
          "API-Football 응답 시간이 초과되었습니다(8초).",
          "API_FOOTBALL_TIMEOUT"
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (quota) await this.shareQuota(quota);
    }
  }

  /** The provider refuses calls: by its limit per minute, or because the day's calls are used up. */
  private pauseRefresh(isDayUsedUp = false): void {
    const now = this.nowFn();
    const isLong = isDayUsedUp || getApiFootballRemainingQuota(now) === 0;
    ApiFootballProvider.pausedUntilMs = now + (isLong ? 5 : 1) * 60_000;
  }

  /** Whether lists and details may be requested now, or one call may be tried. */
  private canRefresh(): boolean {
    const now = this.nowFn();
    return (
      ApiFootballProvider.isConfigured(this.apiKey) &&
      now >= ApiFootballProvider.pausedUntilMs &&
      (getLiveRefreshMs(getApiFootballRemainingQuota(now)) !== null || isQuotaProbeDue(now))
    );
  }

  private getLivePaceMs(): number {
    return getLiveRefreshMs(getApiFootballRemainingQuota(this.nowFn())) ?? 60_000;
  }

  private listDueDetails(
    matches: readonly Match[],
    options: FetchMatchesForDateOptions | undefined
  ): number[] {
    if (options?.enrichTopDetailsCount === 0) return [];
    const { failedDetailsAtMs } = ApiFootballProvider;
    return listDueFixtureIds(matches, this.nowFn(), this.getLivePaceMs(), failedDetailsAtMs);
  }

  /** Keep a date list in memory by the rules of the stored one, and return the list now there. */
  private rememberDateList(list: CachedMatchesByDateRecord, expiresAt: number): Match[] {
    const known = ApiFootballProvider.fixturesByDateCache.get(list.date);
    const value = mergeDateList(known?.value ?? null, list);
    const isKnownNewer = known !== undefined && known.value.fetchedAtMs > list.fetchedAtMs;
    ApiFootballProvider.fixturesByDateCache.set(list.date, {
      value,
      expiresAt: isKnownNewer ? known.expiresAt : expiresAt,
    });
    return value.matches;
  }

  /** Put details into the date lists in memory, unless a list shows newer data. */
  private patchCachedDateLists(details: readonly Match[]): void {
    for (const [date, rec] of ApiFootballProvider.fixturesByDateCache) {
      const value = patchDateList(rec.value, details);
      if (!value) continue;
      // A list kept for good expires again once one of its matches is running.
      const expiresAt =
        rec.value.expiresAtMs === null ? (value.expiresAtMs ?? rec.expiresAt) : rec.expiresAt;
      ApiFootballProvider.fixturesByDateCache.set(date, { value, expiresAt });
    }
  }

  /**
   * Store the detail response `item`, requested at `fetchedAtMs`. Returns the match now
   * known, which is a newer one when another request was faster.
   */
  private async storeFixtureDetail(
    item: ApiFootballRawFixtureItem,
    fetchedAtMs: number
  ): Promise<LoadedDetail | null> {
    const fId = item.fixture?.id;
    if (!fId || !hasMatchState(item)) return null;

    const loaded = await this.persistFixtureDetail(
      fId,
      item,
      { ...normalizeApiFootballFixture(item), detailFetched: isCompleteDetail(item) },
      fetchedAtMs
    );
    // The raw parts below stand in while details cannot be loaded; a late answer must not.
    if (loaded.match.detailFetchedAtMs !== fetchedAtMs) return loaded;

    const now = this.nowFn();
    const { status } = mapApiFootballStatus(
      item.fixture?.status?.short,
      item.fixture?.status?.elapsed
    );

    const lineups = Array.isArray(item.lineups) ? item.lineups : [];
    const lineupTtl =
      status === "UPCOMING"
        ? CACHE_TTL_MS.PRE_LINEUPS
        : CACHE_TTL_MS.LOCKED_LINEUPS_OR_FT_EVENTS;
    ApiFootballProvider.lineupsByFixtureCache.set(fId, {
      value: lineups,
      expiresAt: now + lineupTtl,
    });

    // A match called off is `UPCOMING` too, but can have events.
    if (status !== "UPCOMING" || item.events?.length) {
      const eventTtl =
        status === "LIVE"
          ? this.getLivePaceMs()
          : CACHE_TTL_MS.LOCKED_LINEUPS_OR_FT_EVENTS;
      ApiFootballProvider.eventsByFixtureCache.set(fId, {
        value: Array.isArray(item.events) ? item.events : [],
        expiresAt: now + eventTtl,
      });
    }

    if (Array.isArray(item.players) && item.players.length > 0) {
      ApiFootballProvider.playersByFixtureCache.set(fId, {
        value: item.players,
        expiresAt: now + CACHE_TTL_MS.LOCKED_LINEUPS_OR_FT_EVENTS,
      });
    }

    return loaded;
  }

  private getFixtureDetailTtlMs(match: Match): number {
    if (match.status === "FT") return CACHE_TTL_MS.LOCKED_LINEUPS_OR_FT_EVENTS;
    // The longest lifetime: `getDetailExpiryMs` shortens it at reading time.
    return getIdleDetailTtlMs(match, this.nowFn()) === null
      ? this.getLivePaceMs()
      : IDLE_DETAIL_TTL_MS.FAR;
  }

  /**
   * Continue the stored match with the response `item` (`match` once normalized) and keep the
   * result in storage and memory. While storage fails, the last known facts are continued
   * in memory, so that the match keeps its price and its halt; without any it has none,
   * because no other instance would know when they were first seen.
   */
  private async persistFixtureDetail(
    fixtureId: number,
    item: ApiFootballRawFixtureItem,
    match: Match,
    fetchedAtMs: number
  ): Promise<LoadedDetail> {
    const fetched: Match = { ...match, detailFetchedAtMs: fetchedAtMs };
    const remembered = ApiFootballProvider.fixtureDetailCache.get(fixtureId)?.value;
    const isComplete = isCompleteDetail(item);
    const isScoreKnown = parseApiFootballTimeline(item).isScoreKnown;
    const isFinal = match.status === "FT" && isComplete && isScoreKnown;
    const getTtlMs = (shown: Match): number =>
      Math.min(this.getFixtureDetailTtlMs(shown), isComplete ? Infinity : IDLE_DETAIL_TTL_MS.NEAR);
    const stored = await this.cacheRepo.updateFixtureDetail({
      fixtureId,
      fetchedAtMs,
      // Permanent retention of finished matches in the DB cache.
      ttlMs: isFinal ? null : getTtlMs(match),
      update: (previous) => {
        const now = this.nowFn();
        const facts = resolveMatchFacts(previous, item, now);
        // The facts of a finished match reach its end when they make up for a missing score.
        const lacksResult =
          match.status === "FT" && !isScoreKnown && facts.pricingFacts?.clock.phase !== "FT";
        return {
          ...stampDetectedAtOnMatchEvents(fetched, [remembered, previous], now),
          ...(lacksResult ? { detailFetched: false } : {}),
          ...facts,
        };
      },
    });
    const continueKnown = (row: Match | undefined): Match => {
      const previous =
        row && (!remembered || holdsNewerDetail(row, remembered.detailFetchedAtMs))
          ? row
          : remembered;
      const now = this.nowFn();
      return {
        ...stampDetectedAtOnMatchEvents(fetched, [remembered, row], now),
        ...(previous?.pricingFacts || previous?.unsettled
          ? resolveMatchFacts(previous, item, now)
          : {}),
      };
    };
    const row = stored ? undefined : (await this.cacheRepo.getStaleFixtureDetail(fixtureId))?.match;
    // What another instance stored meanwhile counts, as it does when storage answers.
    const newest = stored ?? (row && holdsNewerDetail(row, fetchedAtMs) ? row : null);
    const result = newest ?? continueKnown(row);
    const isStored = newest !== null;
    const current = ApiFootballProvider.fixtureDetailCache.get(fixtureId);
    if (current && holdsNewerDetail(current.value, result.detailFetchedAtMs)) {
      return { match: current.value, isStored: current.isStored !== false };
    }
    ApiFootballProvider.fixtureDetailCache.set(fixtureId, {
      value: result,
      // By the age of the data, like the stored row; the answer may have taken seconds.
      // One that is not stored is soon requested again, also when its match is finished.
      expiresAt:
        (result.detailFetchedAtMs ?? fetchedAtMs) +
        Math.min(getTtlMs(result), isStored ? Infinity : IDLE_DETAIL_TTL_MS.NEAR),
      isStored,
    });
    return { match: result, isStored };
  }

  /**
   * `fetchFixtureDetail` for an id that anybody may send: only a match of a supported league
   * that a date list or an earlier detail already shows, on a date that the app shows, is
   * loaded. Every other id would cost one of the day's calls, so it brings null without one.
   */
  async fetchKnownFixtureDetail(
    fixtureId: number
  ): Promise<{ match: Match | null; fromCache: boolean }> {
    return (await this.isKnownFixture(fixtureId))
      ? this.fetchFixtureDetail(fixtureId)
      : { match: null, fromCache: false };
  }

  /**
   * Looks in process memory, which also works without the database, and in storage. An old
   * detail can have a former date of a postponed match, so one place that knows it is enough.
   */
  private async isKnownFixture(fixtureId: number): Promise<boolean> {
    const matchId = `af-${fixtureId}`;
    const now = this.nowFn();
    const isShown = (match: Match | null | undefined): boolean => {
      const kickoffMs = Date.parse(match?.utcDate ?? "");
      return (
        isSupportedLeagueId(match?.leagueId) &&
        Number.isFinite(kickoffMs) &&
        isInMatchDateRange(kstDateKey(kickoffMs), kstDateKey(now))
      );
    };
    return (
      isShown(ApiFootballProvider.fixtureDetailCache.get(fixtureId)?.value) ||
      [...ApiFootballProvider.fixturesByDateCache.values()].some(({ value }) =>
        value.matches.some((match) => match.id === matchId && isShown(match))
      ) ||
      isShown((await this.cacheRepo.getStaleFixtureDetail(fixtureId))?.match) ||
      isShown(await this.cacheRepo.findListedMatch(matchId, now))
    );
  }

  /**
   * Fetch full detail (lineups, bench, formation, coach, events, player ratings)
   * for a single fixture with 3-tier lookup:
   * 1) in-memory cache -> 2) DB cache (`fixtures_cache`) -> 3) external API (`/fixtures?id={fixtureId}`).
   */
  async fetchFixtureDetail(
    fixtureId: number
  ): Promise<{ match: Match | null; fromCache: boolean }> {
    const now = this.nowFn();
    const cached = ApiFootballProvider.fixtureDetailCache.get(fixtureId);
    if (cached && now < getMemoryDetailExpiryMs(cached, now)) {
      return { match: markDetailFetched(cached.value), fromCache: true };
    }

    const dbCached = await this.cacheRepo.getFixtureDetail(fixtureId, now);
    if (dbCached) {
      ApiFootballProvider.fixtureDetailCache.set(fixtureId, {
        value: dbCached.match,
        expiresAt:
          dbCached.expiresAtMs ?? now + CACHE_TTL_MS.LOCKED_LINEUPS_OR_FT_EVENTS,
      });
      return { match: markDetailFetched(dbCached.match), fromCache: true };
    }

    await this.syncRemainingQuota();
    const { failedLookupsAtMs } = ApiFootballProvider;
    if (!this.canLookUp(fixtureId)) {
      if (cached) {
        return { match: markDetailFetched(cached.value), fromCache: true };
      }
      const staleDb = await this.cacheRepo.getStaleFixtureDetail(fixtureId);
      return {
        match: staleDb ? markDetailFetched(staleDb.match) : null,
        fromCache: Boolean(staleDb),
      };
    }

    try {
      const match = await this.shareDetailRequest(
        ApiFootballProvider.inFlightDetails,
        fixtureId,
        () => this.requestFixtureDetail(fixtureId)
      );
      if (match) return { match, fromCache: false };
      rememberAttempt(failedLookupsAtMs, fixtureId, now);
      if (cached) {
        return { match: markDetailFetched(cached.value), fromCache: true };
      }
      const staleDb = await this.cacheRepo.getStaleFixtureDetail(fixtureId);
      return {
        match: staleDb ? markDetailFetched(staleDb.match) : null,
        fromCache: Boolean(staleDb),
      };
    } catch (err) {
      rememberAttempt(failedLookupsAtMs, fixtureId, now);
      if (cached) {
        return { match: markDetailFetched(cached.value), fromCache: true };
      }
      const staleDb = await this.cacheRepo.getStaleFixtureDetail(fixtureId);
      if (staleDb) {
        return { match: markDetailFetched(staleDb.match), fromCache: true };
      }
      throw err;
    }
  }

  /** Whether a match that can wait may be requested: no pause, and no failure just before. */
  private canLookUp(fixtureId: number): boolean {
    const failedAtMs = ApiFootballProvider.failedLookupsAtMs.get(fixtureId) ?? -Infinity;
    return this.canRefresh() && this.nowFn() - failedAtMs >= DETAIL_RETRY_MS;
  }

  /** Request and store one detail; null when the provider does not know the fixture. */
  private async requestFixtureDetail(fixtureId: number): Promise<Match | null> {
    const requestedAtMs = this.nowFn();
    const [item] = await this.requestJson<ApiFootballRawFixtureItem[]>(
      `/fixtures?id=${encodeURIComponent(String(fixtureId))}`
    );
    const loaded = item ? await this.storeFixtureDetail(item, requestedAtMs) : null;
    if (!loaded) return null;
    this.patchCachedDateLists([loaded.match]);
    if (loaded.isStored) await this.cacheRepo.patchFixturesInCachedDates([loaded.match]);
    return loaded.match;
  }

  /**
   * The stored detail that an order may be priced on: a finished match, or data at most
   * `maxAgeMs` old, requested when needed. Null when that cannot be loaded or stored. The
   * order of the checks counts: a finished match needs no call, and with too few known
   * calls left even fresh data is refused; a new instance learns their number from its own
   * request. While the provider refuses calls none is sent, because each would only be refused
   * too. Process memory is not read, because another instance may have stored newer data.
   * A failed request is repeated at once only for a match that needs data younger than
   * `DETAIL_RETRY_MS`, which is a running one.
   */
  async fetchFreshFixtureDetail(fixtureId: number, maxAgeMs: number): Promise<Match | null> {
    const stored = (await this.cacheRepo.getStaleFixtureDetail(fixtureId))?.match;
    if (stored?.status === "FT") return stored;

    await this.syncRemainingQuota();
    const now = this.nowFn();
    const isKnown = getApiFootballRemainingQuota(now) !== null;
    if (this.hasTooFewCallsForOrders()) return null;
    if (stored && now - (stored.detailFetchedAtMs ?? -Infinity) <= maxAgeMs) return stored;
    if (!ApiFootballProvider.isConfigured(this.apiKey)) return null;
    if (now < ApiFootballProvider.pausedUntilMs) return null;
    if (maxAgeMs >= DETAIL_RETRY_MS && !this.canLookUp(fixtureId)) return null;
    const loaded = await this.shareDetailRequest(
      ApiFootballProvider.inFlightFreshDetails,
      fixtureId,
      () => this.loadAndReadStoredDetail(fixtureId)
    );
    if (!loaded) rememberAttempt(ApiFootballProvider.failedLookupsAtMs, fixtureId, now);
    // The last allowed call still counts; one that nobody allowed does not.
    return !isKnown && this.hasTooFewCallsForOrders() ? null : loaded;
  }

  private hasTooFewCallsForOrders(): boolean {
    const remaining = getApiFootballRemainingQuota(this.nowFn());
    return remaining !== null && remaining < ORDER_MIN_REMAINING_QUOTA;
  }

  /** Concurrent callers for the same fixture share one `load`. */
  private shareDetailRequest(
    requests: SharedDetailRequests,
    fixtureId: number,
    load: () => Promise<Match | null>
  ): Promise<Match | null> {
    const inFlight = requests.get(this.cacheRepo) ?? new Map<number, Promise<Match | null>>();
    requests.set(this.cacheRepo, inFlight);
    const existing = inFlight.get(fixtureId);
    if (existing) return existing;
    const work = load().finally(() => inFlight.delete(fixtureId));
    inFlight.set(fixtureId, work);
    return work;
  }

  /** Request a detail and read it back, so that a failed write does not count. */
  private async loadAndReadStoredDetail(fixtureId: number): Promise<Match | null> {
    const requestedAtMs = this.nowFn();
    try {
      await this.requestFixtureDetail(fixtureId);
    } catch (err) {
      console.error(`[API-Football] fixture ${fixtureId} was not loaded for an order`, err);
      return null;
    }
    const stored = (await this.cacheRepo.getStaleFixtureDetail(fixtureId))?.match;
    return stored && (stored.detailFetchedAtMs ?? -Infinity) >= requestedAtMs ? stored : null;
  }

  /**
   * Request and store the details of `fixtureIds`; one that cannot be loaded is left out, and
   * not tried again before the usual time. Stops at the first refusal of the provider.
   */
  private async fetchFixtureDetailsBatch(
    fixtureIds: readonly number[],
    singleIdCap: number
  ): Promise<Map<number, LoadedDetail>> {
    const result = new Map<number, LoadedDetail>();
    if (fixtureIds.length === 0) return result;
    const startedAtMs = this.nowFn();

    const storeAll = async (items: readonly ApiFootballRawFixtureItem[], fetchedAtMs: number) => {
      await mapWithLimit(items, MAX_DETAIL_WRITES, async (item) => {
        const loaded = await this.storeFixtureDetail(item, fetchedAtMs);
        if (loaded && item.fixture?.id) result.set(item.fixture.id, loaded);
      });
    };
    let needSingleFallback =
      fixtureIds.length === 1 || ApiFootballProvider.batchIdsSupported === false;

    if (!needSingleFallback) {
      for (let i = 0; i < fixtureIds.length; i += API_FOOTBALL_BATCH_IDS_LIMIT) {
        const idsParam = fixtureIds.slice(i, i + API_FOOTBALL_BATCH_IDS_LIMIT).join("-");
        try {
          const requestedAtMs = this.nowFn();
          const detailed = await this.requestJson<ApiFootballRawFixtureItem[]>(
            `/fixtures?ids=${idsParam}`
          );
          if (detailed.length > 0) {
            ApiFootballProvider.batchIdsSupported = true;
          }
          await storeAll(detailed, requestedAtMs);
        } catch (err) {
          if (err instanceof ApiFootballError && err.code === "PLAN_WINDOW") {
            // Free Plan blocks the `ids` batch parameter; immediately switch to `/fixtures?id={id}`.
            ApiFootballProvider.batchIdsSupported = false;
            needSingleFallback = true;
            break;
          }
          if (err instanceof ApiFootballError && err.code === "RATE_LIMIT") break;
          // After another error the next batch may still work.
        }
      }
    }

    if (needSingleFallback) {
      const remaining = fixtureIds
        .filter((fixtureId) => !result.has(fixtureId))
        .slice(0, Math.max(0, singleIdCap));
      for (const fixtureId of remaining) {
        try {
          const requestedAtMs = this.nowFn();
          const singleItems = await this.requestJson<ApiFootballRawFixtureItem[]>(
            `/fixtures?id=${fixtureId}`
          );
          await storeAll(singleItems.slice(0, 1), requestedAtMs);
        } catch (err) {
          if (err instanceof ApiFootballError && err.code === "RATE_LIMIT") {
            break;
          }
        }
      }
    }

    for (const fixtureId of fixtureIds) {
      if (result.has(fixtureId)) continue;
      rememberAttempt(ApiFootballProvider.failedDetailsAtMs, fixtureId, startedAtMs);
    }
    this.patchCachedDateLists([...result.values()].map(({ match }) => match));

    return result;
  }

  /** The good list of `targetDate` in memory, after new details for the matches `dueIds`. */
  private async refreshDetails(
    targetDate: string,
    list: CachedMatchesByDateRecord,
    dueIds: readonly number[]
  ): Promise<MatchesForDateResult> {
    if (dueIds.length === 0) return { matches: list.matches, fromCache: true, staleFallback: false };
    const details = this.canRefresh()
      ? await this.fetchFixtureDetailsBatch(dueIds, API_FOOTBALL_SINGLE_ID_EAGER_LIMIT)
      : new Map<number, LoadedDetail>();
    const stored = [...details.values()].filter(({ isStored }) => isStored);
    if (stored.length > 0) {
      await this.cacheRepo.patchFixturesInCachedDates(stored.map(({ match }) => match));
    }
    const { matches } = ApiFootballProvider.fixturesByDateCache.get(targetDate)?.value ?? list;
    return {
      matches,
      fromCache: details.size === 0,
      staleFallback: details.size < dueIds.length,
    };
  }

  /**
   * Alias for `fetchMatchesForDate` matching the `FixtureCacheRepository` naming contract.
   */
  async getMatchesByDate(
    targetDate: string,
    options?: FetchMatchesForDateOptions
  ): Promise<MatchesForDateResult> {
    return this.fetchMatchesForDate(targetDate, options);
  }

  /**
   * Fetch and normalize matches for `targetDate` (YYYY-MM-DD) with 3-tier caching:
   * 1) in-memory cache -> 2) DB cache (`fixtures_cache`, permanent for FT) -> 3) external API.
   * On 429 or timeout, returns the last cached snapshot if available (`staleFallback: true`).
   *
   * With `staleWhileRevalidateMs`, a snapshot that expired at most that long ago
   * is returned at once (`revalidating: true`) while one shared upstream refresh
   * runs in the background; it costs no extra upstream calls.
   */
  async fetchMatchesForDate(
    targetDate: string,
    options?: FetchMatchesForDateOptions
  ): Promise<MatchesForDateResult> {
    const staleWindowMs = options?.staleWhileRevalidateMs ?? 0;
    if (staleWindowMs > 0) {
      const staleMatches = await this.findRevalidatableDateSnapshot(
        targetDate,
        staleWindowMs,
        options
      );
      if (staleMatches) {
        // Errors are already resolved to stale data or surfaced to the next caller.
        const refresh = this.runSharedDateRequest(targetDate, options).catch(
          () => undefined
        );
        options?.waitUntil?.(refresh);
        return {
          matches: staleMatches,
          fromCache: true,
          staleFallback: false,
          revalidating: true,
        };
      }
    }
    return this.runSharedDateRequest(targetDate, options);
  }

  /**
   * Matches of a date snapshot (memory first, then the DB cache) that expired within
   * `staleWindowMs`, or of a good one with details that are due; null when it is fresh (the
   * normal path serves it), too old, or missing.
   */
  private async findRevalidatableDateSnapshot(
    targetDate: string,
    staleWindowMs: number,
    options: FetchMatchesForDateOptions | undefined
  ): Promise<Match[] | null> {
    const now = this.nowFn();
    const cached = ApiFootballProvider.fixturesByDateCache.get(targetDate);
    const list = cached?.value ?? (await this.cacheRepo.getStaleMatchesByDate(targetDate));
    if (!list) return null;
    const expiresAtMs = cached
      ? getMemoryListExpiryMs(cached, now)
      : getDateListExpiryMs(list, now);
    const isRevalidatable =
      expiresAtMs !== null && now >= expiresAtMs
        ? now - expiresAtMs <= staleWindowMs
        : this.listDueDetails(list.matches, options).length > 0;
    // Reuse a fresh DB snapshot in `fetchMatchesForDateInternal` instead of reading the same row twice.
    if (!isRevalidatable && !cached && (expiresAtMs === null || now < expiresAtMs)) {
      this.rememberDateList(
        list,
        list.expiresAtMs ?? now + CACHE_TTL_MS.LOCKED_LINEUPS_OR_FT_EVENTS
      );
    }
    return isRevalidatable ? list.matches : null;
  }

  /** Concurrent requests for the same date and options share one load. */
  private runSharedDateRequest(
    targetDate: string,
    options?: FetchMatchesForDateOptions
  ): Promise<MatchesForDateResult> {
    const requestKey = [
      targetDate,
      options?.enrichTopDetailsCount ?? "default",
      options?.onlyWhileActive ?? false,
    ].join(":");
    let repoInFlight = ApiFootballProvider.inFlightDateRequests.get(this.cacheRepo);
    const existingInFlight = repoInFlight?.get(requestKey);
    if (existingInFlight) {
      return existingInFlight;
    }
    if (!repoInFlight) {
      repoInFlight = new Map();
      ApiFootballProvider.inFlightDateRequests.set(this.cacheRepo, repoInFlight);
    }
    const inFlight = repoInFlight;
    const work = this.fetchMatchesForDateInternal(targetDate, options).finally(
      () => {
        if (inFlight.get(requestKey) === work) inFlight.delete(requestKey);
      }
    );
    inFlight.set(requestKey, work);
    return work;
  }

  private async fetchMatchesForDateInternal(
    targetDate: string,
    options?: FetchMatchesForDateOptions
  ): Promise<MatchesForDateResult> {
    const now = this.nowFn();
    const lists = ApiFootballProvider.fixturesByDateCache;
    const remembered = lists.get(targetDate);
    if (
      remembered &&
      now < getMemoryListExpiryMs(remembered, now) &&
      this.listDueDetails(remembered.value.matches, options).length === 0
    ) {
      return { matches: remembered.value.matches, fromCache: true, staleFallback: false };
    }

    // Another instance may have stored a newer list or newer details meanwhile.
    const [, dbCached] = await Promise.all([
      this.syncRemainingQuota(),
      this.cacheRepo.getMatchesByDate(targetDate, now),
    ]);
    if (dbCached) {
      this.rememberDateList(
        dbCached,
        dbCached.expiresAtMs ?? now + CACHE_TTL_MS.LOCKED_LINEUPS_OR_FT_EVENTS
      );
    }
    const cached = lists.get(targetDate);
    if (cached && now < getMemoryListExpiryMs(cached, now)) {
      const dueIds = this.listDueDetails(cached.value.matches, options);
      return this.refreshDetails(targetDate, cached.value, dueIds);
    }
    if (options?.onlyWhileActive) {
      const list = cached?.value ?? (await this.cacheRepo.getStaleMatchesByDate(targetDate));
      const isDue =
        list && isListDue({ ...list, expiresAtMs: getDateListExpiryMs(list, now) }, now, options);
      if (list && !isDue) {
        return { matches: list.matches, fromCache: true, staleFallback: false };
      }
    }

    const cachedPlanErr =
      ApiFootballProvider.planWindowErrorCache.get(targetDate);
    if (!cached && cachedPlanErr && now < cachedPlanErr.expiresAt) {
      throw cachedPlanErr.value;
    }

    if (!this.canRefresh()) {
      if (cached) {
        return { matches: cached.value.matches, fromCache: true, staleFallback: true };
      }
      const staleDb = await this.cacheRepo.getStaleMatchesByDate(targetDate);
      if (staleDb) {
        return {
          matches: staleDb.matches,
          fromCache: true,
          staleFallback: true,
        };
      }
      if (!ApiFootballProvider.isConfigured(this.apiKey)) {
        throw new Error("API_FOOTBALL_KEY_MISSING_OR_INVALID");
      }
      throw new ApiFootballError(
        "RATE_LIMIT",
        "API-Football 일일/분당 호출 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.",
        "API_FOOTBALL_RATE_LIMIT_PAUSE"
      );
    }

    try {
      const rawItems = await this.requestJson<ApiFootballRawFixtureItem[]>(
        `/fixtures?date=${encodeURIComponent(targetDate)}&timezone=Asia/Seoul`
      );

      const majorFiltered = rawItems.filter((item) => {
        const lid = item.league?.id;
        return lid !== undefined && MAJOR_LEAGUE_ID_MAP[lid] !== undefined;
      });
      // Only supported major competitions are collected; a date without any is
      // cached as an empty list so it is not re-requested before the TTL ends.
      const selectedRaw = majorFiltered;

      selectedRaw.sort((a, b) => {
        const orderA = MAJOR_LEAGUE_ID_MAP[a.league?.id ?? 0]?.order ?? 99;
        const orderB = MAJOR_LEAGUE_ID_MAP[b.league?.id ?? 0]?.order ?? 99;
        return orderA - orderB;
      });

      const explicitEnrichLimit = options?.enrichTopDetailsCount;
      const shouldEnrichDetails = explicitEnrichLimit !== 0;

      /** Stored and fetched details; each stands for its list item as a whole, with its own age. */
      const details = new Map<number, Match>();
      /** Fixtures whose detail is known only to this process. */
      const unstoredIds = new Set<number>();
      const fixtureIdsNeedingDetails: number[] = [];
      if (shouldEnrichDetails) {
        const missingMemoryCandidates: Array<{
          fixtureId: number;
          status: MatchStatus;
          item: ApiFootballRawFixtureItem;
          /** Its detail can have more than the list, or a fresh one contradicts the list. */
          isWanted: boolean;
        }> = [];
        for (const item of selectedRaw) {
          const fId = item.fixture?.id;
          if (!fId || carriesDetail(item)) continue;
          const st = mapApiFootballStatus(
            item.fixture?.status?.short,
            item.fixture?.status?.elapsed
          ).status;

          const remembered = ApiFootballProvider.fixtureDetailCache.get(fId);
          const isFresh = remembered && now < getMemoryDetailExpiryMs(remembered, now);
          if (isFresh && isStateOf(remembered.value, item)) {
            details.set(fId, remembered.value);
            if (remembered.isStored === false) unstoredIds.add(fId);
          } else {
            const isWanted =
              isFresh || isDetailExpected(normalizeApiFootballFixture(item), now);
            missingMemoryCandidates.push({ fixtureId: fId, status: st, item, isWanted });
          }
        }

        const dbDetailsMap =
          missingMemoryCandidates.length > 0 && this.cacheRepo.getFixtureDetails
            ? await this.cacheRepo.getFixtureDetails(
                missingMemoryCandidates.map((c) => c.fixtureId),
                now
              )
            : null;
        const dbDetailResults = dbDetailsMap
          ? missingMemoryCandidates.map((c) => dbDetailsMap.get(c.fixtureId) ?? null)
          : await Promise.all(
              missingMemoryCandidates.map((c) =>
                this.cacheRepo.getFixtureDetail(c.fixtureId, now)
              )
            );

        const prioritizedCandidates: Array<{
          fixtureId: number;
          priority: number;
        }> = [];
        for (let i = 0; i < missingMemoryCandidates.length; i += 1) {
          const { fixtureId: fId, status: st, item, isWanted } = missingMemoryCandidates[i];
          const dbDetail = dbDetailResults[i];
          if (dbDetail && isStateOf(dbDetail.match, item)) {
            details.set(fId, dbDetail.match);
            ApiFootballProvider.fixtureDetailCache.set(fId, {
              value: dbDetail.match,
              expiresAt:
                dbDetail.expiresAtMs ??
                now + CACHE_TTL_MS.LOCKED_LINEUPS_OR_FT_EVENTS,
            });
            continue;
          }
          if (!isWanted && !dbDetail) continue;
          prioritizedCandidates.push({
            fixtureId: fId,
            priority: st === "LIVE" ? 0 : st === "FT" ? 1 : 2,
          });
        }
        prioritizedCandidates.sort((a, b) => a.priority - b.priority);
        const bounded =
          explicitEnrichLimit !== undefined && explicitEnrichLimit > 0
            ? prioritizedCandidates.slice(0, explicitEnrichLimit)
            : prioritizedCandidates;
        fixtureIdsNeedingDetails.push(...bounded.map((c) => c.fixtureId));
      }

      const singleIdCap =
        explicitEnrichLimit !== undefined && explicitEnrichLimit > 0
          ? explicitEnrichLimit
          : API_FOOTBALL_SINGLE_ID_EAGER_LIMIT;

      const fetchedDetails = await this.fetchFixtureDetailsBatch(
        fixtureIdsNeedingDetails,
        singleIdCap
      );
      for (const [fixtureId, { match, isStored }] of fetchedDetails) {
        details.set(fixtureId, match);
        if (!isStored) unstoredIds.add(fixtureId);
      }
      const missingIds = fixtureIdsNeedingDetails.filter((id) => !fetchedDetails.has(id));
      /** Expired details of the matches that could not be loaded. */
      const oldDetails = new Map<number, Match>();
      for (const fixtureId of missingIds) {
        const old = (await this.cacheRepo.getStaleFixtureDetail(fixtureId))?.match;
        if (old) oldDetails.set(fixtureId, old);
      }

      const toListMatch = async (item: ApiFootballRawFixtureItem): Promise<Match> => {
        const fId = item.fixture?.id;
        const detail = fId ? details.get(fId) : undefined;
        if (detail) return markDetailFetched(detail);
        const oldDetail = fId ? oldDetails.get(fId) : undefined;
        if (oldDetail && isStateOf(oldDetail, item)) return markDetailFetched(oldDetail);

        if (carriesDetail(item)) {
          const own = await this.storeFixtureDetail(item, now);
          if (own && fId && !own.isStored) unstoredIds.add(fId);
          if (own) return own.match;
        }

        // No usable detail: the list item, with the last known lineups, events, and statistics.
        const known = fId
          ? {
              lineups: ApiFootballProvider.lineupsByFixtureCache.get(fId)?.value,
              events: ApiFootballProvider.eventsByFixtureCache.get(fId)?.value,
              players: ApiFootballProvider.playersByFixtureCache.get(fId)?.value,
            }
          : {};
        const mergedItem: ApiFootballRawFixtureItem = {
          ...item,
          ...(!item.lineups?.length && known.lineups?.length ? { lineups: known.lineups } : {}),
          ...(!item.events?.length && known.events?.length ? { events: known.events } : {}),
          ...(!item.players?.length && known.players?.length ? { players: known.players } : {}),
        };
        const match = normalizeApiFootballFixture(mergedItem);
        const previous =
          (fId ? ApiFootballProvider.fixtureDetailCache.get(fId)?.value : undefined) ??
          cached?.value.matches.find((m) => m.id === match.id);
        const listed = stampDetectedAtOnMatchEvents(match, [previous], now);
        // Without its lineups a match would disappear from the page.
        return oldDetail ? enrichMatchFromFixture(listed, oldDetail) : listed;
      };
      const normalized = await mapWithLimit(selectedRaw, MAX_DETAIL_WRITES, toListMatch);
      /** The matches for the stored list: one without a stored detail goes on with its last facts. */
      const storable = [...normalized];
      for (const fixtureId of unstoredIds) {
        const index = normalized.findIndex(({ id }) => id === `af-${fixtureId}`);
        if (index < 0) continue;
        const listed: Match = { ...normalized[index], detailFetched: false };
        for (const field of MATCH_FACT_FIELDS) delete listed[field];
        const row = (await this.cacheRepo.getStaleFixtureDetail(fixtureId))?.match;
        storable[index] = row ? keepMatchFacts(listed, row) : listed;
      }

      const ttl = getDateListTtlMs(targetDate, kstDateKey(now));
      const dateStatus = deriveDateMatchesStatus(normalized);
      // A finished match without its detail would otherwise never get lineups and events.
      const isFinal =
        dateStatus === "FT" && storable.every(({ detailFetched }) => detailFetched);
      const lacksDetails =
        missingIds.length > 0 ||
        storable.some(
          (match) =>
            match.detailFetched === false ||
            (!match.detailFetched && isDetailExpected(match, now))
        );

      ApiFootballProvider.planWindowErrorCache.delete(targetDate);
      const list: DateListInput = {
        date: targetDate,
        matches: storable,
        status: dateStatus,
        fetchedAtMs: now,
        // The longest lifetime: `getDateListExpiryMs` shortens it by the date at reading time.
        ttlMs: isFinal ? null : lacksDetails ? DATE_LIST_TTL_MS.NEAR : DATE_LIST_TTL_MS.FAR,
      };
      const record = toDateListRecord({ ...list, matches: normalized });
      const shown = this.rememberDateList(record, record.expiresAtMs ?? now + ttl);
      const stored = await this.cacheRepo.setMatchesByDate(list);

      return {
        matches: stored ? this.rememberDateList(stored, stored.expiresAtMs ?? now + ttl) : shown,
        fromCache: false,
        staleFallback: missingIds.length > 0,
      };
    } catch (err) {
      if (cached) {
        return {
          matches: cached.value.matches,
          fromCache: true,
          staleFallback: true,
        };
      }
      const staleDb = await this.cacheRepo.getStaleMatchesByDate(targetDate);
      if (staleDb) {
        return {
          matches: staleDb.matches,
          fromCache: true,
          staleFallback: true,
        };
      }
      if (err instanceof ApiFootballError && err.code === "PLAN_WINDOW") {
        ApiFootballProvider.planWindowErrorCache.set(targetDate, {
          value: err,
          expiresAt: now + CACHE_TTL_MS.DATE_LIST,
        });
      }
      throw err;
    }
  }

  async evaluateSnapshot(
    prev: ScoreSnapshot | null,
    curr: ScoreSnapshot,
    existingTeamEvents: ScoreDerivedTeamEvent[] = [],
    participants: MatchParticipant[] = []
  ): Promise<ProviderEvaluationResult> {
    const scoreDiffEvents = diffScoreSnapshotsToTeamEvents(
      prev,
      curr,
      existingTeamEvents
    );
    const hasRealGoalEvents = existingTeamEvents.some(
      (e) => e.kind === "GOAL" && e.source === "REAL"
    );

    const combinedEvents = hasRealGoalEvents
      ? [
          ...existingTeamEvents.filter(
            (e) => e.kind !== "CLEAN_SHEET_45" && e.kind !== "CLEAN_SHEET_75"
          ),
          ...scoreDiffEvents.filter(
            (e) => e.kind === "CLEAN_SHEET_45" || e.kind === "CLEAN_SHEET_75"
          ),
        ].sort((a, b) => a.minute - b.minute)
      : scoreDiffEvents;

    const playerEvents = fanOutTeamEventsToPlayers(
      participants,
      combinedEvents
    );

    return {
      providerMode: this.mode,
      teamEvents: combinedEvents,
      playerEvents,
      usesDummyLineupFallback: false,
      hasSimulatedEvents: false,
    };
  }
}
