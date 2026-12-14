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
import { getTierConfig } from "../../utils/tier.ts";
import { buildTeamLineupForMatch } from "../lineupBuilder.ts";
import { doesIdentityMatchPlayer } from "../lineupStatus.ts";
import {
  computeAutoBasePrice,
  MATCH_EVENT_PRICING_SPEC,
} from "../marketPricingSpec.ts";
import {
  PINNED_TODAY_FIXTURE_IDS,
  canonicalizeTeamKey,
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
import type { FixtureCacheRepository } from "../repositories/fixtureCacheRepository.ts";
import { WEIGHTS } from "../weights.ts";

/** Maximum allowed quote slippage vs server-computed price. */
export const MAX_PRICE_SLIPPAGE_RATIO = 0.02;
export const MAX_PRICE_SLIPPAGE_MIN_POINTS = 200;
/** Tolerance for 10P rounding differences on pinned base prices. */
export const BASE_PRICE_TOLERANCE_POINTS = 10;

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
  matchStatus: MatchStatus;
  basePrice: number;
  currentPrice: number;
  lastMajorEventAt?: number;
  priceSource:
    | "fixture_cache_deterministic"
    | "static_match_deterministic"
    | "static_match_simulated_bounded"
    | "pre_match_pinned";
}

export interface RejectedOrderQuote {
  ok: false;
  status: 409 | 422;
  code: "PRICE_MISMATCH" | "PLAYER_NOT_FOUND";
  message: string;
  executedPrice?: number;
}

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
  staticPlayers: readonly Player[];
  staticMatches: readonly Match[];
  resolveKstTodayStr?: () => string;
}

const KST_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function defaultKstTodayStr(): string {
  return KST_DATE_FORMATTER.format(new Date());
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

function clampToCap(price: number, basePrice: number): number {
  const safeBase = roundToTen(basePrice);
  const minP = roundToTen(safeBase * (1 - WEIGHTS.CAP_LIMIT));
  const maxP = roundToTen(safeBase * (1 + WEIGHTS.CAP_LIMIT));
  return Math.max(minP, Math.min(maxP, roundToTen(price)));
}

function isInternationalMatch(match: Match): boolean {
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

function doesStaticPlayerBelongToTeam(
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

function doesStaticPlayerBelongToMatch(player: Player, match: Match): boolean {
  if (player.matchId === match.id) return true;
  const isAMatch = isInternationalMatch(match);
  return (
    doesStaticPlayerBelongToTeam(player, match.homeTeam, isAMatch) ||
    doesStaticPlayerBelongToTeam(player, match.awayTeam, isAMatch)
  );
}

function buildCanonicalLineupPlayerId(
  item: ApiLineupPlayer,
  teamId: string,
  idx: number
): string {
  const itemIdStr = item.id !== undefined ? String(item.id) : "";
  const extIdStr = item.externalId !== undefined ? String(item.externalId) : "";
  const rawName = (item.name || "").trim();

  if (itemIdStr && !itemIdStr.startsWith("pitch-")) {
    if (
      itemIdStr.startsWith("p-") ||
      itemIdStr.startsWith("api-p-") ||
      itemIdStr.startsWith("af-p-")
    ) {
      return itemIdStr;
    }
    return `api-p-${itemIdStr}`;
  }
  if (extIdStr) {
    return `api-p-${extIdStr}`;
  }
  return `api-p-${teamId}-${idx}-${rawName
    .toLowerCase()
    .replace(/[^a-z0-9가-힣]+/g, "-")}`;
}

interface MatchedLineupEntry {
  entry: ApiLineupPlayer;
  team: TeamInfo;
  canonicalId: string;
  position: Position;
}

function findPlayerInMatchRoster(
  match: Match,
  targetPlayerId: string,
  staticPlayer: Player | undefined
): MatchedLineupEntry | null {
  const cleanId = targetPlayerId.trim();
  const sides: TeamInfo[] = [match.homeTeam, match.awayTeam].filter(Boolean);

  for (const team of sides) {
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
        canonicalId === cleanId ||
        rawIdStr === cleanId ||
        extIdStr === cleanId ||
        (rawIdStr && `af-p-${rawIdStr}` === cleanId) ||
        (rawIdStr && `api-p-${rawIdStr}` === cleanId);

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
        return {
          entry,
          team,
          canonicalId,
          position,
        };
      }
    }
  }

  return null;
}

function deriveEventsFromServerMatch(params: {
  match: Match;
  playerId: string;
  canonicalLineupId?: string;
  rawLineupEntryId?: string;
  playerName: string;
  englishName?: string;
  position: Position;
  basePrice: number;
  seedEvents: readonly MatchEvent[];
}): {
  events: MatchEvent[];
  lastMajorEventAt?: number;
} {
  const { match, playerId, position, basePrice } = params;
  const tierCfg = getTierConfig(basePrice);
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
      (e) => e.minute === minute && e.type === normalizedType
    );
    if (alreadyApplied) continue;

    const spec =
      MATCH_EVENT_PRICING_SPEC[
        normalizedType as keyof typeof MATCH_EVENT_PRICING_SPEC
      ] ?? MATCH_EVENT_PRICING_SPEC.GOAL;
    const impactPct = Number(
      (spec.baseRate * tierCfg.volatilityMultiplier * 100).toFixed(1)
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

    events =
      normalizedType === "YELLOW_CARD" || normalizedType === "RED_CARD"
        ? [...events, nextEv].sort((a, b) => a.minute - b.minute)
        : normalizeMatchEvents([...events, nextEv], playerId, position);
  }

  return {
    events,
    ...(latestMajorTs > 0 ? { lastMajorEventAt: latestMajorTs } : {}),
  };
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
    const cached = builtStaticRosterByMatchId.get(match.id);
    if (cached) return cached;

    const map = new Map<string, Player>();
    if (!isApiBackedMatch(match)) {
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
    }
    builtStaticRosterByMatchId.set(match.id, map);
    return map;
  }

  function findSyntheticPitchPlayer(
    match: Match | null,
    playerId: string
  ): { player: Player; match: Match } | null {
    if (match && !isApiBackedMatch(match)) {
      const found = getBuiltRosterForStaticMatch(match).get(playerId);
      if (found) return { player: found, match };
    }
    if (playerId.startsWith("pitch-")) {
      for (const m of deps.staticMatches) {
        if (m === match) continue;
        const found = getBuiltRosterForStaticMatch(m).get(playerId);
        if (found) return { player: found, match: m };
      }
    }
    return null;
  }

  const getKstToday = deps.resolveKstTodayStr ?? defaultKstTodayStr;

  async function findMatchInFixtureCache(
    matchId: string | undefined,
    playerId: string,
    nowMs: number
  ): Promise<{ match: Match; fromCache: true } | null> {
    const cache = deps.fixtureCache;
    if (!cache) return null;

    const numericId = extractNumericFixtureId(matchId);
    if (numericId !== null) {
      const fresh = await cache.getFixtureDetail(numericId, nowMs);
      if (fresh) return { match: fresh.match, fromCache: true };
      const stale = await cache.getStaleFixtureDetail(numericId);
      if (stale) return { match: stale.match, fromCache: true };
    }

    const today = getKstToday();
    const datesToCheck = [
      today,
      shiftDateString(today, -1),
      shiftDateString(today, 1),
    ];

    for (const dateStr of datesToCheck) {
      const dateRec = await cache.getStaleMatchesByDate(dateStr);
      if (!dateRec) continue;

      if (matchId) {
        const byMatchId = dateRec.matches.find((m) => m.id === matchId);
        if (byMatchId) return { match: byMatchId, fromCache: true };
      }

      if (playerId.startsWith("af-p-") || playerId.startsWith("api-p-")) {
        for (const m of dateRec.matches) {
          if (findPlayerInMatchRoster(m, playerId, undefined)) {
            return { match: m, fromCache: true };
          }
        }
      }
    }

    // Fallback scan across all recently cached fixtures/dates (covers > ±1 day holdings)
    if (cache.listRecentCachedMatches) {
      const recentMatches = await cache.listRecentCachedMatches(100);
      if (matchId) {
        const byMatchId = recentMatches.find((m) => m.id === matchId);
        if (byMatchId) return { match: byMatchId, fromCache: true };
      }
      if (playerId.startsWith("af-p-") || playerId.startsWith("api-p-")) {
        for (const m of recentMatches) {
          if (findPlayerInMatchRoster(m, playerId, undefined)) {
            return { match: m, fromCache: true };
          }
        }
      }
    }

    return null;
  }

  const pinnedFixtureIdSet = new Set<string>(PINNED_TODAY_FIXTURE_IDS);

  async function findActiveRealMatchForStaticPlayer(
    staticPlayer: Player,
    nowMs: number
  ): Promise<{
    match: Match | null;
    rosterMatch: MatchedLineupEntry | null;
    hasTodayRealFeed: boolean;
  }> {
    const cache = deps.fixtureCache;
    if (!cache) {
      return { match: null, rosterMatch: null, hasTodayRealFeed: false };
    }

    const today = getKstToday();
    const todayRec = await cache.getStaleMatchesByDate(today);
    const yesterdayRec = await cache.getStaleMatchesByDate(
      shiftDateString(today, -1)
    );
    const overnightLive = (yesterdayRec?.matches ?? []).filter(
      (m) => resolveMatchClock(m).isLive && isWithinInPlayWindow(m, nowMs)
    );
    const activeMatches = [...(todayRec?.matches ?? []), ...overnightLive];
    const hasTodayRealFeed = Boolean(todayRec || overnightLive.length > 0);
    if (activeMatches.length === 0) {
      return { match: null, rosterMatch: null, hasTodayRealFeed };
    }

    const hydrateMatch = async (m: Match): Promise<Match> => {
      const numericId = extractNumericFixtureId(m.id);
      if (numericId === null) return m;
      const fresh = await cache.getFixtureDetail(numericId, nowMs);
      if (fresh) return fresh.match;
      const stale = await cache.getStaleFixtureDetail(numericId);
      if (stale) return stale.match;
      return m;
    };

    const statusPriority = (m: Match): number => {
      const st = resolveMatchClock(m).status;
      return st === "LIVE" ? 0 : st === "FT" ? 1 : 2;
    };
    const ordered = [...activeMatches].sort(
      (a, b) => statusPriority(a) - statusPriority(b)
    );

    const hydrated: Match[] = [];
    for (const rawMatch of ordered) {
      const m = await hydrateMatch(rawMatch);
      hydrated.push(m);
      const roster = findPlayerInMatchRoster(m, staticPlayer.id, staticPlayer);
      if (roster) {
        return { match: m, rosterMatch: roster, hasTodayRealFeed };
      }
    }

    for (const m of hydrated) {
      if (
        doesStaticPlayerBelongToMatch(staticPlayer, m) &&
        !isPlayerExcludedByConfirmedLineup(staticPlayer, m)
      ) {
        return { match: m, rosterMatch: null, hasTodayRealFeed };
      }
    }

    return { match: null, rosterMatch: null, hasTodayRealFeed };
  }

  function findPinnedMatchForStaticPlayer(
    staticPlayer: Player
  ): { match: Match; rosterMatch: MatchedLineupEntry | null } | null {
    for (const pinnedId of PINNED_TODAY_FIXTURE_IDS) {
      const pinnedMatch = staticMatchById.get(pinnedId);
      if (!pinnedMatch) continue;
      const roster = findPlayerInMatchRoster(
        pinnedMatch,
        staticPlayer.id,
        staticPlayer
      );
      if (roster) {
        return { match: pinnedMatch, rosterMatch: roster };
      }
      if (
        staticPlayer.matchId === pinnedMatch.id ||
        (doesStaticPlayerBelongToMatch(staticPlayer, pinnedMatch) &&
          !isPlayerExcludedByConfirmedLineup(staticPlayer, pinnedMatch))
      ) {
        return { match: pinnedMatch, rosterMatch: null };
      }
    }
    return null;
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
      const activeRealForStatic = staticPlayer
        ? await findActiveRealMatchForStaticPlayer(staticPlayer, nowMs)
        : null;
      const hasTodayRealFeed = Boolean(activeRealForStatic?.hasTodayRealFeed);

      // 1. Resolve candidate match from requestedMatchId, verifying player ownership!
      let serverMatch: Match | null = null;
      let matchFromCache = false;
      let rosterMatch: MatchedLineupEntry | null = null;
      let syntheticPitchPlayer: Player | null = null;

      if (requestedMatchId) {
        // When today's real API feed is live on the server, unpinned static demo
        // fixtures are inactive and must not be accepted as a spoofed matchContext.
        const staticCandidate = staticMatchById.get(requestedMatchId) ?? null;
        let candidateMatch: Match | null =
          staticCandidate &&
          (!hasTodayRealFeed || pinnedFixtureIdSet.has(requestedMatchId))
            ? staticCandidate
            : null;
        let candidateFromCache = false;

        if (!candidateMatch) {
          const cached = await findMatchInFixtureCache(
            requestedMatchId,
            playerId,
            nowMs
          );
          if (cached) {
            candidateMatch = cached.match;
            candidateFromCache = true;
          }
        }

        if (candidateMatch) {
          const candidateRoster = findPlayerInMatchRoster(
            candidateMatch,
            playerId,
            staticPlayer
          );
          const candidatePitch =
            !candidateRoster && !staticPlayer
              ? findSyntheticPitchPlayer(candidateMatch, playerId)
              : null;
          const belongsToCandidate =
            candidateRoster !== null ||
            candidatePitch !== null ||
            (Boolean(staticPlayer) &&
              doesStaticPlayerBelongToMatch(staticPlayer!, candidateMatch) &&
              !isPlayerExcludedByConfirmedLineup(
                staticPlayer!,
                candidateMatch
              ));

          if (belongsToCandidate) {
            serverMatch = candidateMatch;
            matchFromCache = candidateFromCache;
            rosterMatch = candidateRoster;
            syntheticPitchPlayer = candidatePitch?.player ?? null;
          }
        }
      }

      // Authoritative match lookup for static players (independent of client req.matchStatus):
      // - In real-API mode (today's real feed cached), prefer today's/overnight real fixture,
      //   then pinned today fixtures (m-new-ars); if in neither, leave unmatched (authoritative UPCOMING).
      // - In demo mode (no real today feed), enforce the player's own static fixture.
      if (!serverMatch && staticPlayer) {
        if (hasTodayRealFeed) {
          if (activeRealForStatic?.match) {
            serverMatch = activeRealForStatic.match;
            matchFromCache = true;
            rosterMatch = activeRealForStatic.rosterMatch;
          } else {
            const pinned = findPinnedMatchForStaticPlayer(staticPlayer);
            if (pinned) {
              serverMatch = pinned.match;
              rosterMatch = pinned.rosterMatch;
            }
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

      if (!serverMatch && !staticPlayer && playerId.startsWith("pitch-")) {
        const pitchLookup = findSyntheticPitchPlayer(null, playerId);
        if (pitchLookup) {
          serverMatch = pitchLookup.match;
          syntheticPitchPlayer = pitchLookup.player;
        }
      }

      if (
        !serverMatch &&
        (playerId.startsWith("af-p-") || playerId.startsWith("api-p-"))
      ) {
        const cached = await findMatchInFixtureCache(undefined, playerId, nowMs);
        if (cached) {
          const cachedRoster = findPlayerInMatchRoster(
            cached.match,
            playerId,
            staticPlayer
          );
          if (cachedRoster) {
            serverMatch = cached.match;
            matchFromCache = true;
            rosterMatch = cachedRoster;
          }
        }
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

      const resolvedPlayerForBase = staticPlayer ?? syntheticPitchPlayer;
      const authoritativeBasePrice = resolvedPlayerForBase
        ? roundToTen(
            resolvedPlayerForBase.basePrice ??
              resolvedPlayerForBase.initialPrice ??
              resolvedPlayerForBase.currentPrice
          )
        : computeAutoBasePrice(
            rosterMatch!.position,
            serverMatch!.leagueId,
            rosterMatch!.entry.age,
            `${rosterMatch!.canonicalId}-${(rosterMatch!.entry.name || "").trim()}`
          );

      // 3. Resolve authoritative match status (server overrides client spoofing)
      const isRealModeUnmatchedStatic =
        Boolean(staticPlayer) && !serverMatch && hasTodayRealFeed;
      const authoritativeMatchStatus: MatchStatus = serverMatch
        ? resolveMatchClock(serverMatch).status
        : isRealModeUnmatchedStatic
        ? "UPCOMING"
        : req.matchContext?.status === "FT"
        ? "FT"
        : req.matchContext?.status === "PRE"
        ? "UPCOMING"
        : req.matchStatus;

      // FT lock: forward authoritative FT status to orderGate (422 ORDER_GATE_REJECTED)
      if (authoritativeMatchStatus === "FT") {
        return {
          ok: true,
          matchStatus: "FT",
          basePrice: authoritativeBasePrice,
          currentPrice: authoritativeBasePrice,
          lastMajorEventAt: mergeLastMajorEventAt(
          undefined,
          req.lastMajorEventAt,
          nowMs
        ),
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
          matchStatus: "UPCOMING",
          basePrice: authoritativeBasePrice,
          currentPrice: authoritativeBasePrice,
          priceSource: "pre_match_pinned",
        };
      }

      const allowedSlippage = Math.max(
        MAX_PRICE_SLIPPAGE_MIN_POINTS,
        roundToTen(authoritativeBasePrice * MAX_PRICE_SLIPPAGE_RATIO)
      );

      // LIVE — Branch A: Deterministic event-backed match (API-Football cache or event-backed static match)
      const isDeterministicMatch =
        serverMatch !== null &&
        (matchFromCache || Array.isArray(serverMatch.events));

      if (isDeterministicMatch && serverMatch) {
        const playerPos: Position =
          rosterMatch?.position ??
          resolvedPlayerForBase?.position ??
          "CM";
        const playerName =
          rosterMatch?.entry.name ??
          resolvedPlayerForBase?.name ??
          playerId;

        // Preserve canonical staticPlayer events on static multi-match fixtures (matches useTradeStore syncPlayersFromMatches);
        // keep external API-Football fixtures strictly scoped to that fixture's own events.
        const seedEvents =
          !matchFromCache && staticPlayer ? staticPlayer.events ?? [] : [];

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
            basePrice: authoritativeBasePrice,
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
          matchStatus: "LIVE",
          basePrice: authoritativeBasePrice,
          currentPrice: authoritativeCurrentPrice,
          lastMajorEventAt: mergeLastMajorEventAt(
            serverMajorTs,
            req.lastMajorEventAt,
            nowMs
          ),
          priceSource: matchFromCache
            ? "fixture_cache_deterministic"
            : "static_match_deterministic",
        };
      }

      // LIVE — Branch B: Static match without explicit match.events (simulated demo match or synthetic pitch-* player)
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
        matchStatus: "LIVE",
        basePrice: authoritativeBasePrice,
        currentPrice: authoritativeCurrentPrice,
        lastMajorEventAt: mergeLastMajorEventAt(
          undefined,
          req.lastMajorEventAt,
          nowMs
        ),
        priceSource: "static_match_simulated_bounded",
      };
    },
  };
}
