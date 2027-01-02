import {
  normalizeDetailedPosition,
  type ActiveMatchContext,
  type ApiLineupPlayer,
  type Match,
  type MatchEvent,
  type MatchStatus,
  type Player,
  type Position,
  type TeamInfo,
} from "../../types/index.ts";
import { normalizeCompetitionId } from "../competitions.ts";
import { buildTeamLineupForMatch } from "../lineupBuilder.ts";
import { doesIdentityMatchPlayer } from "../lineupStatus.ts";
import {
  assignDistinctEventMinutes,
  computeAutoBasePrice,
  eventOriginalMinute,
  MATCH_EVENT_PRICING_SPEC,
} from "../marketPricingSpec.ts";
import { createMatchMarket, resolveTradingStatus, type MarketPlayer } from "../matchMarket.ts";
import { hasTwoFullLineups } from "../matchPricing.ts";
import {
  canonicalizeTeamKey,
  enrichMatchFromFixture,
  isApiBackedMatch,
  isPlayerExcludedByConfirmedLineup,
  isWithinInPlayWindow,
  resolveMatchClock,
} from "../matchSync.ts";
import { resolvePlayerQuote } from "../playerQuote.ts";
import {
  clampMatchEventMinute,
  derivePlayerMarketData,
  normalizeMatchEventType,
  normalizeMatchEvents,
  roundToTen,
} from "../priceEngine.ts";
import {
  buildCanonicalLineupPlayerId,
  buildListingCandidate,
  computeListingBasePrice,
  isListableMatch,
  isListablePlayerId,
  isSamePlayerId,
} from "../playerListing.ts";
import {
  kstDateKey,
  type CachedFixtureDetailRecord,
  type CachedMatchesByDateRecord,
  type FixtureCacheRepository,
} from "../repositories/fixtureCacheRepository.ts";
import {
  attachPricingRates,
  type FixturePricingInputsRepository,
} from "../repositories/fixturePricingInputsRepository.ts";
import {
  canChangeNow,
  getDateListTtlMs,
  IDLE_DETAIL_TTL_MS,
} from "../providers/refreshPlan.ts";
import type { PlayerListingRepository } from "../repositories/playerListingRepository.ts";
import { WEIGHTS } from "../weights.ts";

/** Maximum allowed quote slippage vs server-computed price. */
export const MAX_PRICE_SLIPPAGE_RATIO = 0.02;
export const MAX_PRICE_SLIPPAGE_MIN_POINTS = 200;
/** Tolerance for 10P rounding differences on pinned base prices. */
export const BASE_PRICE_TOLERANCE_POINTS = 10;
/** Oldest data of a running match that an order may be priced on. */
export const MAX_ORDER_DATA_AGE_MS = 20_000;
/** Fresh data is needed from this long before the scheduled kickoff, as a match may start early. */
export const KICKOFF_GUARD_MS = 60_000;

/**
 * Provider statuses of a match that has stopped without an end. `Match.status` reads `LIVE`, or
 * `UPCOMING` for one abandoned without a minute.
 */
const INTERRUPTED_STATUSES: ReadonlySet<string> = new Set(["INT", "SUSP", "ABD"]);

const CIRCUIT_BREAKER_EVENT_TYPES = new Set<string>([
  "GOAL",
  "RED_CARD",
  "PENALTY",
]);

export { computeAutoBasePrice };

export interface VerifyOrderPriceRequest {
  playerId: string;
  playerName?: string;
  teamShort?: string;
  matchStatus: MatchStatus;
  basePrice: number;
  currentPrice: number;
  lastMajorEventAt?: number;
  matchContext?: ActiveMatchContext | null;
  nowMs?: number;
}

export interface VerifiedOrderQuote {
  ok: true;
  /** The one id of the player in listings, holdings, and the ledger; the request may use an alias. */
  canonicalPlayerId: string;
  matchStatus: MatchStatus;
  basePrice: number;
  currentPrice: number;
  lastMajorEventAt?: number;
  /** The player has left the pitch: only sales are allowed. */
  isPriceFinal?: boolean;
  /** Canonical competition id derived strictly from the server-verified match (never client input). */
  verifiedLeagueId?: string;
  priceSource:
    | "fixture_cache_deterministic"
    | "static_match_deterministic"
    | "static_match_simulated_bounded"
    | "pre_match_pinned";
}

export interface RejectedOrderQuote {
  ok: false;
  status: 409 | 422 | 503;
  code:
    | "PRICE_MISMATCH"
    | "PLAYER_NOT_FOUND"
    | "QUOTE_STALE"
    | "SCORE_UNSETTLED"
    | "LINEUP_UNCONFIRMED";
  message: string;
  executedPrice?: number;
}

const QUOTE_STALE: RejectedOrderQuote = {
  ok: false,
  status: 503,
  code: "QUOTE_STALE",
  message: "실시간 시세를 갱신하고 있습니다. 잠시 후 다시 시도해주세요.",
};
const SCORE_UNSETTLED: RejectedOrderQuote = {
  ok: false,
  status: 422,
  code: "SCORE_UNSETTLED",
  message: "득점을 확인하고 있습니다. 잠시 후 다시 시도해주세요.",
};
/** Until then the price is the base price, and a goal already scored would be a free profit. */
const LINEUP_UNCONFIRMED: RejectedOrderQuote = {
  ok: false,
  status: 422,
  code: "LINEUP_UNCONFIRMED",
  message: "선발 명단을 확인하고 있습니다. 잠시 후 다시 시도해주세요.",
};

export type OrderPriceVerificationResult =
  | VerifiedOrderQuote
  | RejectedOrderQuote;

export interface OrderPriceVerifier {
  verify(
    req: VerifyOrderPriceRequest
  ): Promise<OrderPriceVerificationResult>;
}

export interface OrderPriceVerifierDeps {
  fixtureCache?: FixtureCacheRepository;
  /** Stored rates of real matches. */
  pricingInputs: FixturePricingInputsRepository;
  /** Stored base prices of live-API players; without it the listing formula is used. */
  playerListings?: PlayerListingRepository;
  staticPlayers: readonly Player[];
  staticMatches: readonly Match[];
  resolveKstTodayStr?: () => string;
  /**
   * The stored API-Football fixture, at most `maxAgeMs` old unless it is finished, or null
   * when that cannot be had. Without it, stored matches are used whatever their age.
   */
  refreshFixture?: (fixtureId: number, maxAgeMs: number) => Promise<Match | null>;
  /** Whether matches come from API-Football. A missing list for today is then an outage, not demo mode. */
  hasRealFeed?: boolean;
}

function shiftDateString(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function extractNumericFixtureId(matchId?: string): number | null {
  if (!matchId) return null;
  const m = /^(?:af-)?(\d{1,12})$/.exec(matchId.trim());
  if (!m) return null;
  const parsed = Number(m[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Id of a real match that may be tradable and running by now, whatever its stored status says; else null. */
function getRunningFixtureId(match: Match | null, nowMs: number): number | null {
  if (!match) return null;
  const isBeforeKickoff = nowMs < Date.parse(match.utcDate ?? "") - KICKOFF_GUARD_MS;
  return isClosed(match) || (isBeforeKickoff && !resolveMatchClock(match).isLive)
    ? null
    : extractNumericFixtureId(match.id);
}

/**
 * Age from which an order requests the match again, for one with `getRunningFixtureId`. One
 * that cannot change from minute to minute is requested as seldom as for a page, because every
 * signed-in user can send orders for it: interrupted, left running by the feed, called off, or
 * never started. The last two are asked for as often as the list of their date.
 */
function getRefreshAgeMs(match: Match, nowMs: number): number {
  if (canChangeNow(match, nowMs)) return MAX_ORDER_DATA_AGE_MS;
  const kickoffMs = Date.parse(match.utcDate ?? "");
  return resolveMatchClock(match).isLive || Number.isNaN(kickoffMs)
    ? IDLE_DETAIL_TTL_MS.NEAR
    : getDateListTtlMs(kstDateKey(kickoffMs), kstDateKey(nowMs));
}

const isOlderThan = (match: Match, maxAgeMs: number, nowMs: number): boolean =>
  nowMs - (match.detailFetchedAtMs ?? -Infinity) > maxAgeMs;

const isClosed = (match: Match): boolean => resolveTradingStatus(match) === "FT";

function isInPlay(match: Match): boolean {
  return (
    resolveMatchClock(match).isLive || INTERRUPTED_STATUSES.has(match.providerStatus ?? "")
  );
}

const isLiveApiPlayerId = (playerId: string): boolean =>
  isListablePlayerId(playerId) || /^\d+$/.test(playerId);

/** The newer of a list row and the stored detail; a newer row takes the lineups of the detail. */
function mergeStoredMatch(
  row: Match,
  listedAtMs: number,
  detail: CachedFixtureDetailRecord | null | undefined
): Match {
  if (!detail) return row;
  const rowAtMs = row.detailFetchedAtMs ?? listedAtMs;
  return rowAtMs > detail.fetchedAtMs ? enrichMatchFromFixture(row, detail.match) : detail.match;
}

type ReadList = (date: string) => Promise<CachedMatchesByDateRecord | null>;

function clampToCap(price: number, basePrice: number): number {
  const safeBase = roundToTen(basePrice);
  const minP = roundToTen(safeBase * (1 - WEIGHTS.CAP_LIMIT));
  const maxP = roundToTen(safeBase * (1 + WEIGHTS.CAP_LIMIT));
  return Math.max(minP, Math.min(maxP, roundToTen(price)));
}

export function isInternationalMatch(match: Match): boolean {
  if (match.isInternational) return true;
  const lid = (match.leagueId || "").toLowerCase();
  return (
    lid === "amatch" ||
    lid === "wc" ||
    lid === "ec" ||
    lid === "unl" ||
    lid === "ca"
  );
}

export function doesStaticPlayerBelongToTeam(
  player: Player,
  team: TeamInfo,
  isAMatch: boolean
): boolean {
  if (isAMatch) {
    const nat = (player.nationalTeam || "").trim();
    if (!nat) return false;
    const natKey = canonicalizeTeamKey({ id: "", name: nat, shortName: "" });
    const teamKey = canonicalizeTeamKey(team);
    return (
      (natKey !== "UNKNOWN" && natKey === teamKey) ||
      nat.toLowerCase() === (team.name || "").trim().toLowerCase()
    );
  }
  const pKey = canonicalizeTeamKey({
    id: player.teamId,
    name: player.teamName,
    shortName: player.teamShort,
  });
  const tKey = canonicalizeTeamKey(team);
  if (pKey !== "UNKNOWN" && tKey !== "UNKNOWN" && pKey === tKey) {
    return true;
  }
  return (
    player.teamId.toLowerCase() === team.id.toLowerCase() ||
    player.teamShort.toLowerCase() === team.shortName.toLowerCase()
  );
}

export function doesStaticPlayerBelongToMatch(player: Player, match: Match): boolean {
  if (player.matchId === match.id) return true;
  const isAMatch = isInternationalMatch(match);
  return (
    doesStaticPlayerBelongToTeam(player, match.homeTeam, isAMatch) ||
    doesStaticPlayerBelongToTeam(player, match.awayTeam, isAMatch)
  );
}

export interface MatchedLineupEntry {
  entry: ApiLineupPlayer;
  team: TeamInfo;
  canonicalId: string;
  position: Position;
}

/**
 * The lineup entry of the player. An equal id wins; without one a built-in player is found by
 * name, first in their own team, because the other team may have a namesake.
 */
export function findPlayerInMatchRoster(
  match: Match,
  targetPlayerId: string,
  staticPlayer: Player | undefined
): MatchedLineupEntry | null {
  const cleanId = targetPlayerId.trim();
  const sides: TeamInfo[] = [match.homeTeam, match.awayTeam].filter(Boolean);
  const isAMatch = isInternationalMatch(match);
  let namedEntry: (MatchedLineupEntry & { isOwnTeam: boolean }) | null = null;

  for (const team of sides) {
    const isOwnTeam =
      staticPlayer !== undefined && doesStaticPlayerBelongToTeam(staticPlayer, team, isAMatch);
    const roster = [
      ...(Array.isArray(team.lineup) ? team.lineup : []),
      ...(Array.isArray(team.bench) ? team.bench : []),
    ];

    for (let idx = 0; idx < roster.length; idx += 1) {
      const entry = roster[idx];
      const canonicalId = buildCanonicalLineupPlayerId(entry, team.id, idx);
      const rawIdStr = entry.id !== undefined ? String(entry.id) : "";
      const extIdStr =
        entry.externalId !== undefined ? String(entry.externalId) : "";

      const idMatches =
        isSamePlayerId(canonicalId, cleanId) ||
        isSamePlayerId(rawIdStr, cleanId) ||
        isSamePlayerId(extIdStr, cleanId);

      const staticIdentityMatches =
        Boolean(staticPlayer) &&
        doesIdentityMatchPlayer(
          staticPlayer!,
          rawIdStr || extIdStr || undefined,
          entry.name
        );

      if (idMatches || staticIdentityMatches) {
        const position = normalizeDetailedPosition(
          typeof entry.position === "string" ? entry.position : "CM"
        );
        const matched = { entry, team, canonicalId, position };
        if (idMatches) return matched;
        if (!namedEntry || (isOwnTeam && !namedEntry.isOwnTeam)) {
          namedEntry = { ...matched, isOwnTeam };
        }
      }
    }
  }

  return namedEntry;
}

/**
 * The player as `match` lists them, for a quote. A built-in player keeps the club of the
 * catalog after a transfer, which may be the opponent, so the lineup decides on team and id.
 */
export function toMarketPlayer(player: MarketPlayer, roster: MatchedLineupEntry | null): MarketPlayer {
  if (!roster) return player;
  const { entry, team, canonicalId } = roster;
  return {
    id: String(entry.id ?? canonicalId),
    name: entry.name,
    position: player.position,
    // Decides between namesakes whose lineup entries carry no id.
    teamId: team.id,
    teamName: team.name,
    teamShort: team.shortName,
  };
}

function deriveEventsFromServerMatch(params: {
  match: Match;
  playerId: string;
  canonicalLineupId?: string;
  rawLineupEntryId?: string;
  playerName: string;
  englishName?: string;
  position: Position;
  seedEvents: readonly MatchEvent[];
}): {
  events: MatchEvent[];
  lastMajorEventAt?: number;
} {
  const { match, playerId, position } = params;
  let events: MatchEvent[] = [...params.seedEvents];
  let latestMajorTs = 0;

  const candidateIds = new Set<string>(
    [playerId, params.canonicalLineupId, params.rawLineupEntryId]
      .filter((v): v is string => Boolean(v && v.trim()))
      .map((v) => v.trim())
  );

  const syntheticTarget: Pick<Player, "id" | "name" | "englishName"> = {
    id: playerId,
    name: params.playerName,
    englishName: params.englishName ?? params.playerName,
  };

  for (const ev of match.events ?? []) {
    if (ev.type === "SUB" || ev.type === "SUB_IN" || ev.type === "SUB_OUT") {
      continue;
    }

    const evTs = ev.detectedAt ?? ev.triggeredAt ?? 0;
    if (
      CIRCUIT_BREAKER_EVENT_TYPES.has(ev.type) &&
      Number.isFinite(evTs) &&
      evTs > latestMajorTs
    ) {
      latestMajorTs = evTs;
    }

    const evIdStr = ev.playerId !== undefined ? String(ev.playerId).trim() : "";
    const matchesTarget =
      (evIdStr !== "" &&
        (candidateIds.has(evIdStr) ||
          candidateIds.has(`af-p-${evIdStr}`) ||
          candidateIds.has(`api-p-${evIdStr}`))) ||
      doesIdentityMatchPlayer(
        syntheticTarget,
        evIdStr || undefined,
        ev.playerName
      );

    if (!matchesTarget) continue;

    const minute = clampMatchEventMinute(ev.minute || 1);
    const normalizedType =
      ev.type === "YELLOW_CARD" || ev.type === "RED_CARD"
        ? ev.type
        : normalizeMatchEventType(ev.type, 0, position);

    const alreadyApplied = events.some(
      (e) => eventOriginalMinute(e) === minute && e.type === normalizedType
    );
    if (alreadyApplied) continue;

    const spec =
      MATCH_EVENT_PRICING_SPEC[
        normalizedType as keyof typeof MATCH_EVENT_PRICING_SPEC
      ] ?? MATCH_EVENT_PRICING_SPEC.GOAL;
    const impactPct = Number(
      (spec.baseRate * 100).toFixed(1)
    );

    const nextEv: MatchEvent = {
      id: ev.id || `ev-${playerId}-${minute}-${normalizedType}`,
      playerId,
      minute,
      type: normalizedType,
      description: spec.description,
      priceImpactPercent: impactPct,
      source: ev.source ?? "REAL",
      ...(Number.isFinite(evTs) && evTs > 0 ? { triggeredAt: evTs } : {}),
    };

    events = [...events, nextEv];
  }

  return {
    // Same one-event-per-minute layout as client sync, so both price alike.
    events: normalizeMatchEvents(
      assignDistinctEventMinutes(events),
      playerId,
      position
    ),
    ...(latestMajorTs > 0 ? { lastMajorEventAt: latestMajorTs } : {}),
  };
}

function resolveVerifiedLeagueId(serverMatch: Match | null): string | undefined {
  const raw = serverMatch?.leagueId?.trim();
  if (!raw) return undefined;
  const normalized = normalizeCompetitionId(raw);
  return normalized || undefined;
}

/**
 * Merge server-detected major event timestamp with an optional client hint.
 * Clamps trusted server timestamps to `nowMs` so small cross-instance NTP skew
 * preserves the 30-second circuit breaker, while rejecting future client
 * timestamps (`> nowMs`) so a forged hint can never bypass it.
 */
function mergeLastMajorEventAt(
  serverTs: number | undefined,
  clientTs: number | undefined,
  nowMs: number
): number | undefined {
  const s =
    typeof serverTs === "number" &&
    Number.isFinite(serverTs) &&
    serverTs > 0
      ? Math.min(serverTs, nowMs)
      : 0;
  const c =
    typeof clientTs === "number" &&
    Number.isFinite(clientTs) &&
    clientTs > 0 &&
    clientTs <= nowMs
      ? clientTs
      : 0;
  const maxVal = Math.max(s, c);
  return maxVal > 0 ? maxVal : undefined;
}

export function createOrderPriceVerifier(
  deps: OrderPriceVerifierDeps
): OrderPriceVerifier {
  const staticPlayersList = [...deps.staticPlayers];
  const staticPlayerById = new Map<string, Player>();
  for (const p of staticPlayersList) {
    staticPlayerById.set(p.id, p);
  }

  const staticMatchById = new Map<string, Match>();
  for (const m of deps.staticMatches) {
    staticMatchById.set(m.id, m);
  }

  // Lazy per-match cache of deterministic `buildTeamLineupForMatch` rosters for static matches
  const builtStaticRosterByMatchId = new Map<string, Map<string, Player>>();

  function getBuiltRosterForStaticMatch(match: Match): Map<string, Player> {
    const map = new Map<string, Player>();
    if (isApiBackedMatch(match)) return map;
    const cached = builtStaticRosterByMatchId.get(match.id);
    if (cached) return cached;

    const home = buildTeamLineupForMatch(match, "HOME", staticPlayersList, {
      isNationalTeamMatch: isInternationalMatch,
      doesPlayerBelongToTeam: doesStaticPlayerBelongToTeam,
    });
    const away = buildTeamLineupForMatch(match, "AWAY", staticPlayersList, {
      isNationalTeamMatch: isInternationalMatch,
      doesPlayerBelongToTeam: doesStaticPlayerBelongToTeam,
    });
    for (const p of [
      ...home.startingLineup,
      ...home.benchLineup,
      ...away.startingLineup,
      ...away.benchLineup,
    ]) {
      if (!map.has(p.id)) {
        map.set(p.id, p);
      }
    }
    builtStaticRosterByMatchId.set(match.id, map);
    return map;
  }

  function findSyntheticPitchPlayer(
    playerId: string
  ): { player: Player; match: Match } | null {
    for (const match of deps.staticMatches) {
      const player = getBuiltRosterForStaticMatch(match).get(playerId);
      if (player) return { player, match };
    }
    return null;
  }

  const getKstToday = deps.resolveKstTodayStr ?? (() => kstDateKey(Date.now()));

  // Live-API roster players trade at their stored listing price; listing here
  // too covers a fixture the order reaches before any match-list request did.
  async function resolveListedBasePrice(
    match: Match,
    roster: MatchedLineupEntry
  ): Promise<number> {
    const candidate = buildListingCandidate({
      match,
      entry: roster.entry,
      playerId: roster.canonicalId,
      position: roster.position,
    });
    if (
      deps.playerListings &&
      isListableMatch(match) &&
      isListablePlayerId(roster.canonicalId)
    ) {
      const stored = await deps.playerListings.ensureListings([candidate]);
      const record = stored.get(roster.canonicalId);
      if (record) return record.basePrice;
    }
    return computeListingBasePrice(candidate.facts);
  }

  /** Reads each date list at most once. */
  function createListReader(): ReadList {
    const lists = new Map<string, Promise<CachedMatchesByDateRecord | null>>();
    return (date) => {
      const list = lists.get(date) ?? deps.fixtureCache?.getStaleMatchesByDate(date);
      if (!list) return Promise.resolve(null);
      lists.set(date, list);
      return list;
    };
  }

  async function readStoredDetail(
    matchId: string | undefined
  ): Promise<CachedFixtureDetailRecord | null> {
    const fixtureId = extractNumericFixtureId(matchId);
    return fixtureId === null
      ? null
      : ((await deps.fixtureCache?.getStaleFixtureDetail(fixtureId)) ?? null);
  }

  /** Stored details of `matches` by fixture id. */
  async function readStoredDetails(
    matches: readonly Match[]
  ): Promise<ReadonlyMap<number | null, CachedFixtureDetailRecord>> {
    const fixtureIds = matches.flatMap(({ id }) => extractNumericFixtureId(id) ?? []);
    return (await deps.fixtureCache?.getStaleFixtureDetails(fixtureIds)) ?? new Map();
  }

  /** The stored match `matchId`, else the first one with the live-API player `playerId`. */
  async function findMatchInFixtureCache(
    { matchId, playerId = "" }: { matchId?: string; playerId?: string },
    readList: ReadList,
    nowMs: number
  ): Promise<Match | null> {
    const fixtureId = extractNumericFixtureId(matchId);
    const isWanted = (match: Match): boolean =>
      matchId !== undefined
        ? match.id === matchId ||
          (fixtureId !== null && extractNumericFixtureId(match.id) === fixtureId)
        : isLiveApiPlayerId(playerId) &&
          findPlayerInMatchRoster(match, playerId, undefined) !== null;

    const detail = await readStoredDetail(matchId);
    const today = getKstToday();
    for (const date of [today, shiftDateString(today, -1), shiftDateString(today, 1)]) {
      const list = await readList(date);
      const row = list?.matches.find(isWanted);
      if (list && row) return mergeStoredMatch(row, list.fetchedAtMs, detail);
    }
    if (detail) return detail.match;

    if (fixtureId !== null) {
      return (await deps.fixtureCache?.findListedMatch(`af-${fixtureId}`, nowMs)) ?? null;
    }
    // Matches further away, for players held longer than a day.
    const recentMatches = (await deps.fixtureCache?.listRecentCachedMatches?.(100)) ?? [];
    return recentMatches.find(isWanted) ?? null;
  }

  /** How the player takes part in `match`, or null when they do not. */
  function findPlayerIn(match: Match, playerId: string, staticPlayer: Player | undefined) {
    const roster = findPlayerInMatchRoster(match, playerId, staticPlayer);
    const pitchPlayer =
      !roster && !staticPlayer
        ? getBuiltRosterForStaticMatch(match).get(playerId) ?? null
        : null;
    const isSquadPlayer =
      staticPlayer !== undefined &&
      doesStaticPlayerBelongToMatch(staticPlayer, match) &&
      !isPlayerExcludedByConfirmedLineup(staticPlayer, match);
    return roster || pitchPlayer || isSquadPlayer ? { roster, pitchPlayer } : null;
  }

  /**
   * The player's matches around now in the stored lists, as far as the stored details do not
   * know better: `running` holds the ones that may be running, the likeliest first, and
   * `others` the rest, the closed ones first.
   */
  async function findCurrentMatches(
    playerId: string,
    staticPlayer: Player | undefined,
    readList: ReadList,
    nowMs: number
  ): Promise<{
    running: Match[];
    others: Match[];
    hasTodayList: boolean;
    hasTodayRealFeed: boolean;
  }> {
    const today = getKstToday();
    const tomorrow = shiftDateString(today, 1);
    const guardedMs = nowMs + KICKOFF_GUARD_MS;
    // A match kept from yesterday, or one that starts at midnight. One that has just ended stays
    // closed as long as the page shows it (`selectOvernightCarryoverMatches`), and the stored
    // list may be older than the kickoff, so the status does not matter.
    const isAroundNow = (match: Match): boolean =>
      resolveMatchClock(match).isLive ||
      isWithinInPlayWindow(match, nowMs) ||
      isWithinInPlayWindow(match, guardedMs);
    const [todayList, ...otherLists] = await Promise.all(
      [
        today,
        shiftDateString(today, -1),
        ...(kstDateKey(guardedMs) === tomorrow ? [tomorrow] : []),
      ].map(readList)
    );
    // A stored detail cannot bring back a match of another day that is over in its list.
    const isOver = (match: Match): boolean =>
      resolveMatchClock(match).isFinished && !isAroundNow(match);
    const lists = [todayList, ...otherLists].flatMap((list) =>
      list
        ? {
            fetchedAtMs: list.fetchedAtMs,
            isToday: list === todayList,
            matches: list === todayList ? list.matches : list.matches.filter((m) => !isOver(m)),
          }
        : []
    );
    const details = await readStoredDetails(lists.flatMap(({ matches }) => matches));
    const matches = lists.flatMap((list) => {
      const merged = list.matches.map((match) =>
        mergeStoredMatch(match, list.fetchedAtMs, details.get(extractNumericFixtureId(match.id)))
      );
      return list.isToday ? merged : merged.filter(isAroundNow);
    });
    const hasTodayList = todayList !== null;

    // Those that name the player come before those of their squad.
    const found = matches.flatMap((match) => {
      const player = findPlayerIn(match, playerId, staticPlayer);
      return player ? [{ match, isNamed: player.roster !== null }] : [];
    });
    const ownMatches = [true, false].flatMap((isNamed) =>
      found.filter((entry) => entry.isNamed === isNamed).map(({ match }) => match)
    );
    const mayRun = (match: Match): boolean => getRunningFixtureId(match, nowMs) !== null;
    const isLive = (match: Match): boolean => resolveMatchClock(match).isLive;
    return {
      running: ownMatches
        .filter(mayRun)
        .sort((a, b) => Number(isLive(b)) - Number(isLive(a))),
      others: ownMatches
        .filter((match) => !mayRun(match))
        .sort((a, b) => Number(isClosed(b)) - Number(isClosed(a))),
      hasTodayList,
      hasTodayRealFeed: hasTodayList || matches.length > 0,
    };
  }

  return {
    async verify(
      req: VerifyOrderPriceRequest
    ): Promise<OrderPriceVerificationResult> {
      const nowMs = req.nowMs ?? Date.now();
      const playerId = req.playerId.trim();
      const clientBase = roundToTen(req.basePrice);
      const clientCurrent = roundToTen(req.currentPrice);
      const requestedMatchId = req.matchContext?.matchId?.trim();

      const staticPlayer = staticPlayerById.get(playerId);
      const readList = createListReader();
      const current = await findCurrentMatches(playerId, staticPlayer, readList, nowMs);
      // Demo matches and demo players have no price next to real matches.
      const isRealFeed = Boolean(deps.hasRealFeed) || current.hasTodayRealFeed;

      // Asking once per order keeps the answer when that call was the last one allowed.
      const freshMatches = new Map<number, Match | null>();
      const loadFresh = async (fixtureId: number, match: Match): Promise<Match | null> => {
        const known = freshMatches.get(fixtureId);
        if (known !== undefined) return known;
        const load = async (maxAgeMs: number): Promise<Match | null> =>
          (await deps.refreshFixture?.(fixtureId, maxAgeMs)) ?? null;
        let fresh = await load(getRefreshAgeMs(match, nowMs));
        // The stored detail can run while the list shows a match that was called off.
        if (fresh && canChangeNow(fresh, nowMs) && isOlderThan(fresh, MAX_ORDER_DATA_AGE_MS, nowMs)) {
          fresh = await load(MAX_ORDER_DATA_AGE_MS);
        }
        freshMatches.set(fixtureId, fresh);
        return fresh;
      };
      const refreshIfRunning = async (match: Match | null): Promise<Match | null> => {
        const fixtureId = getRunningFixtureId(match, nowMs);
        return deps.refreshFixture && match && fixtureId !== null
          ? loadFresh(fixtureId, match)
          : match;
      };

      // 1. Resolve the match that prices the player, verifying that they take part in it.
      let serverMatch: Match | null = null;
      let matchFromCache = false;
      let rosterMatch: MatchedLineupEntry | null = null;
      let syntheticPitchPlayer: Player | null = null;
      let closedMatch: Match | null = null;

      // A running match sets the price, whichever match the request names.
      for (const candidate of current.running) {
        const fresh = await refreshIfRunning(candidate);
        if (!fresh) return QUOTE_STALE;
        const participant = findPlayerIn(fresh, playerId, staticPlayer);
        if (participant && isInPlay(fresh)) {
          serverMatch = fresh;
          matchFromCache = true;
          rosterMatch = participant.roster;
          break;
        }
        if (participant && isClosed(fresh)) closedMatch ??= fresh;
      }

      const { others } = current;
      const currentMatch = current.running[0] ?? others[0] ?? null;
      // Their match may be running without this server knowing it.
      if (deps.hasRealFeed && !current.hasTodayList && !currentMatch) return QUOTE_STALE;

      // A match that is over closes trading, also when the request names one that is to come.
      closedMatch ??= others.find(isClosed) ?? null;
      if (!serverMatch && closedMatch) {
        serverMatch = closedMatch;
        matchFromCache = true;
        rosterMatch = findPlayerInMatchRoster(closedMatch, playerId, staticPlayer);
      }

      if (!serverMatch && requestedMatchId) {
        let candidateMatch = isRealFeed ? null : (staticMatchById.get(requestedMatchId) ?? null);
        let candidateFromCache = false;

        if (!candidateMatch) {
          // An id that nothing stored knows is never loaded: any number would cost a call.
          candidateMatch = await findMatchInFixtureCache(
            { matchId: requestedMatchId },
            readList,
            nowMs
          );
          candidateFromCache = candidateMatch !== null;
          // Without real matches only the price of a demo match would be left.
          if (!candidateMatch && !isRealFeed && extractNumericFixtureId(requestedMatchId) !== null) {
            return QUOTE_STALE;
          }
          // A list from before the lineups were known cannot tell who plays.
          if (candidateMatch && !hasTwoFullLineups(candidateMatch)) {
            candidateMatch = await refreshIfRunning(candidateMatch);
            if (!candidateMatch) return QUOTE_STALE;
          }
        }

        const candidatePlayer =
          candidateMatch && findPlayerIn(candidateMatch, playerId, staticPlayer);
        if (candidatePlayer) {
          serverMatch = candidateMatch;
          matchFromCache = candidateFromCache;
          rosterMatch = candidatePlayer.roster;
          syntheticPitchPlayer = candidatePlayer.pitchPlayer;
        }
      }

      // Authoritative match lookup for static players (independent of client req.matchStatus):
      // - In real-API mode, use today's/overnight real fixture;
      //   if none matches, leave unmatched (authoritative UPCOMING at basePrice).
      // - In demo mode, enforce the player's own static fixture.
      if (!serverMatch && staticPlayer) {
        if (isRealFeed) {
          if (currentMatch) {
            serverMatch = currentMatch;
            matchFromCache = true;
            rosterMatch = findPlayerInMatchRoster(currentMatch, playerId, staticPlayer);
          }
        } else if (staticPlayer.matchId) {
          const ownStaticMatch =
            staticMatchById.get(staticPlayer.matchId) ?? null;
          if (ownStaticMatch) {
            serverMatch = ownStaticMatch;
            rosterMatch = findPlayerInMatchRoster(
              ownStaticMatch,
              playerId,
              staticPlayer
            );
          }
        }
      }

      if (!serverMatch && !isRealFeed && playerId.startsWith("pitch-")) {
        const pitchLookup = findSyntheticPitchPlayer(playerId);
        if (pitchLookup) {
          serverMatch = pitchLookup.match;
          syntheticPitchPlayer = pitchLookup.player;
        }
      }

      if (!serverMatch && isLiveApiPlayerId(playerId)) {
        serverMatch = currentMatch ?? (await findMatchInFixtureCache({ playerId }, readList, nowMs));
        matchFromCache = serverMatch !== null;
        rosterMatch = serverMatch && findPlayerInMatchRoster(serverMatch, playerId, undefined);
      }

      // A match that may be running is priced on fresh data only. The checks follow this order:
      // fresh data, player still in the match, trading closed (FT lock below), interrupted, unsettled.
      const fresh = await refreshIfRunning(serverMatch);
      if (serverMatch && !fresh) return QUOTE_STALE;
      if (fresh !== serverMatch) {
        const participant = fresh && findPlayerIn(fresh, playerId, staticPlayer);
        serverMatch = participant ? fresh : null;
        rosterMatch = participant?.roster ?? null;
      }
      if (serverMatch && !isClosed(serverMatch)) {
        if (INTERRUPTED_STATUSES.has(serverMatch.providerStatus ?? "")) return QUOTE_STALE;
        // Left running by the feed, so it was not requested again; it may be going on.
        if (
          deps.refreshFixture &&
          matchFromCache &&
          resolveMatchClock(serverMatch).isLive &&
          isOlderThan(serverMatch, MAX_ORDER_DATA_AGE_MS, nowMs)
        ) {
          return QUOTE_STALE;
        }
        if (serverMatch.unsettled) return SCORE_UNSETTLED;
      }

      // 2. Reject unknown players not backed by server static catalog, cached fixture roster, or deterministic pitch lineup
      if (!staticPlayer && !rosterMatch && !syntheticPitchPlayer) {
        return {
          ok: false,
          status: 422,
          code: "PLAYER_NOT_FOUND",
          message:
            "서버에서 확인되지 않은 선수 또는 경기입니다. 시세를 새로고침 후 다시 시도해주세요.",
        };
      }

      // A built-in player keeps the id of the catalog.
      const canonicalPlayerId =
        staticPlayer || !rosterMatch ? playerId : rosterMatch.canonicalId;
      const resolvedPlayerForBase = staticPlayer ?? syntheticPitchPlayer;
      const authoritativeBasePrice = resolvedPlayerForBase
        ? roundToTen(
            resolvedPlayerForBase.basePrice ??
              resolvedPlayerForBase.initialPrice ??
              resolvedPlayerForBase.currentPrice
          )
        : await resolveListedBasePrice(serverMatch!, rosterMatch!);

      // 3. Resolve authoritative match status (server overrides client spoofing)
      const isRealModeUnmatchedStatic =
        Boolean(staticPlayer) && !serverMatch && isRealFeed;
      const authoritativeMatchStatus: MatchStatus = serverMatch
        ? resolveTradingStatus(serverMatch)
        : isRealModeUnmatchedStatic
        ? "UPCOMING"
        : req.matchContext?.status === "FT"
        ? "FT"
        : req.matchContext?.status === "PRE"
        ? "UPCOMING"
        : req.matchStatus;

      const verifiedLeagueId = resolveVerifiedLeagueId(serverMatch);

      // FT lock: forward authoritative FT status to orderGate (422 ORDER_GATE_REJECTED)
      if (authoritativeMatchStatus === "FT") {
        return {
          ok: true,
          canonicalPlayerId,
          matchStatus: "FT",
          basePrice: authoritativeBasePrice,
          currentPrice: authoritativeBasePrice,
          ...(verifiedLeagueId ? { verifiedLeagueId } : {}),
          priceSource: matchFromCache
            ? "fixture_cache_deterministic"
            : "static_match_deterministic",
        };
      }

      // Verify client basePrice matches server basePrice within 10P rounding
      if (
        Math.abs(clientBase - authoritativeBasePrice) >
        BASE_PRICE_TOLERANCE_POINTS
      ) {
        return {
          ok: false,
          status: 409,
          code: "PRICE_MISMATCH",
          executedPrice: authoritativeBasePrice,
          message: `요청 기준가(${clientBase.toLocaleString()}P)가 서버 기준가(${authoritativeBasePrice.toLocaleString()}P)와 일치하지 않습니다. 시세를 새로고침 후 다시 시도해주세요.`,
        };
      }

      // UPCOMING (PRE): quote is strictly pinned to basePrice
      if (authoritativeMatchStatus === "UPCOMING") {
        if (
          Math.abs(clientCurrent - authoritativeBasePrice) >
          BASE_PRICE_TOLERANCE_POINTS
        ) {
          return {
            ok: false,
            status: 409,
            code: "PRICE_MISMATCH",
            executedPrice: authoritativeBasePrice,
            message: `경기 시작 전(PRE) 주문 시세가 서버 기준가(${authoritativeBasePrice.toLocaleString()}P)와 일치하지 않습니다.`,
          };
        }

        return {
          ok: true,
          canonicalPlayerId,
          matchStatus: "UPCOMING",
          basePrice: authoritativeBasePrice,
          currentPrice: authoritativeBasePrice,
          ...(verifiedLeagueId ? { verifiedLeagueId } : {}),
          priceSource: "pre_match_pinned",
        };
      }

      const allowedSlippage = Math.max(
        MAX_PRICE_SLIPPAGE_MIN_POINTS,
        roundToTen(authoritativeBasePrice * MAX_PRICE_SLIPPAGE_RATIO)
      );

      // LIVE: a real match, priced by the same code as on every screen
      if (serverMatch && isApiBackedMatch(serverMatch)) {
        if (!hasTwoFullLineups(serverMatch)) return LINEUP_UNCONFIRMED;
        const [ratedMatch] = await attachPricingRates([serverMatch], deps.pricingInputs);
        const market = createMatchMarket(ratedMatch, { nowMs });
        if (!market) return QUOTE_STALE;
        const { currentPrice, isPriceFinal } = market.quote(
          toMarketPlayer(
            staticPlayer ?? { id: playerId, name: playerId, position: rosterMatch?.position ?? "CM" },
            rosterMatch
          ),
          authoritativeBasePrice
        );
        if (Math.abs(clientCurrent - currentPrice) > allowedSlippage) {
          return {
            ok: false,
            status: 409,
            code: "PRICE_MISMATCH",
            executedPrice: currentPrice,
            message: `요청 시세(${clientCurrent.toLocaleString()}P)가 최신 서버 시세(${currentPrice.toLocaleString()}P)와 크게 다릅니다. 시세를 확인 후 다시 주문해주세요.`,
          };
        }
        return {
          ok: true,
          canonicalPlayerId,
          matchStatus: "LIVE",
          basePrice: authoritativeBasePrice,
          currentPrice,
          isPriceFinal,
          // The client's hint is ignored: a wrong device clock could only make the halt longer.
          lastMajorEventAt: mergeLastMajorEventAt(serverMatch.haltedAtMs, undefined, nowMs),
          ...(verifiedLeagueId ? { verifiedLeagueId } : {}),
          priceSource: "fixture_cache_deterministic",
        };
      }

      // LIVE — Branch A: event-backed demo match
      if (serverMatch && Array.isArray(serverMatch.events)) {
        const playerPos: Position =
          rosterMatch?.position ??
          resolvedPlayerForBase?.position ??
          "CM";
        const playerName =
          rosterMatch?.entry.name ??
          resolvedPlayerForBase?.name ??
          playerId;

        // Keep the player's own events on fixtures shared by several demo matches, as the client's sync does.
        const seedEvents = staticPlayer?.events ?? [];

        const { events, lastMajorEventAt: serverMajorTs } =
          deriveEventsFromServerMatch({
            match: serverMatch,
            playerId,
            canonicalLineupId: rosterMatch?.canonicalId,
            rawLineupEntryId:
              rosterMatch?.entry.id !== undefined
                ? String(rosterMatch.entry.id)
                : undefined,
            playerName,
            englishName: resolvedPlayerForBase?.englishName,
            position: playerPos,
            seedEvents,
          });

        const clock = resolveMatchClock(serverMatch);
        const derived = derivePlayerMarketData({
          playerId,
          openPrice: authoritativeBasePrice,
          basePrice: authoritativeBasePrice,
          events,
          currentMinute: clampMatchEventMinute(clock.minute || 45),
          matchStatus: "LIVE",
        });

        const authoritativeCurrentPrice = clampToCap(
          derived.currentPrice,
          authoritativeBasePrice
        );

        if (
          Math.abs(clientCurrent - authoritativeCurrentPrice) > allowedSlippage
        ) {
          return {
            ok: false,
            status: 409,
            code: "PRICE_MISMATCH",
            executedPrice: authoritativeCurrentPrice,
            message: `요청 시세(${clientCurrent.toLocaleString()}P)가 최신 서버 시세(${authoritativeCurrentPrice.toLocaleString()}P)와 크게 다릅니다. 시세를 확인 후 다시 주문해주세요.`,
          };
        }

        return {
          ok: true,
          canonicalPlayerId,
          matchStatus: "LIVE",
          basePrice: authoritativeBasePrice,
          currentPrice: authoritativeCurrentPrice,
          lastMajorEventAt: mergeLastMajorEventAt(
            serverMajorTs,
            req.lastMajorEventAt,
            nowMs
          ),
          ...(verifiedLeagueId ? { verifiedLeagueId } : {}),
          priceSource: "static_match_deterministic",
        };
      }

      // LIVE — Branch B: demo match without explicit match.events (simulated demo match or synthetic pitch-* player)
      // Enforce authoritative server quote + slippage guard and ALWAYS execute at server price (zero client-price arbitrage).
      const authoritativeCurrentPrice = clampToCap(
        resolvedPlayerForBase
          ? resolvePlayerQuote(resolvedPlayerForBase, "LIVE").currentPrice
          : authoritativeBasePrice,
        authoritativeBasePrice
      );

      if (
        Math.abs(clientCurrent - authoritativeCurrentPrice) > allowedSlippage
      ) {
        return {
          ok: false,
          status: 409,
          code: "PRICE_MISMATCH",
          executedPrice: authoritativeCurrentPrice,
          message: `요청 시세(${clientCurrent.toLocaleString()}P)가 서버 기준 시세(${authoritativeCurrentPrice.toLocaleString()}P)와 다릅니다. 최신 시세로 갱신 후 다시 주문해주세요.`,
        };
      }

      return {
        ok: true,
        canonicalPlayerId,
        matchStatus: "LIVE",
        basePrice: authoritativeBasePrice,
        currentPrice: authoritativeCurrentPrice,
        lastMajorEventAt: mergeLastMajorEventAt(
          undefined,
          req.lastMajorEventAt,
          nowMs
        ),
        ...(verifiedLeagueId ? { verifiedLeagueId } : {}),
        priceSource: "static_match_simulated_bounded",
      };
    },
  };
}
