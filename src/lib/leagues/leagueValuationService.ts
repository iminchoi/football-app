import {
  INITIAL_MATCHES,
  INITIAL_PLAYERS,
  NATIONAL_TEAM_DUMMY_MATCHES,
} from "../../data/dummyData.ts";
import type { Match, Player } from "../../types/index.ts";
import { getTierConfig } from "../../utils/tier.ts";
import { normalizeCompetitionId } from "../competitions.ts";
import {
  buildHistoricalPlayerSnapshot,
  buildMatchPlayerSnapshotAtMinute,
} from "../historicalMatchPricing.ts";
import type { LeagueWalletSnapshot } from "../leagues.ts";
import { buildTeamLineupForMatch } from "../lineupBuilder.ts";
import {
  isApiBackedMatch,
  isPlayerExcludedByConfirmedLineup,
  isWithinInPlayWindow,
  resolveMatchClock,
} from "../matchSync.ts";
import {
  doesStaticPlayerBelongToMatch,
  doesStaticPlayerBelongToTeam,
  findPlayerInMatchRoster,
  isInternationalMatch,
  type MatchedLineupEntry,
} from "../orders/orderPriceVerifier.ts";
import {
  buildListingCandidate,
  computeListingBasePrice,
  isListableMatch,
  isListablePlayerId,
  type PlayerListingRecord,
} from "../playerListing.ts";
import { resolvePlayerQuote } from "../playerQuote.ts";
import { clampMatchEventMinute, roundToTen } from "../priceEngine.ts";
import {
  DEFAULT_VALUATION_CACHE_ROW_LIMIT,
  getDefaultFixtureCacheRepository,
  type FixtureCacheRepository,
} from "../repositories/fixtureCacheRepository.ts";
import {
  getDefaultPlayerListingRepository,
  type PlayerListingRepository,
} from "../repositories/playerListingRepository.ts";

/**
 * Ranking prices for league holdings
 * (docs/superpowers/specs/2026-12-17-league-wallets-design.md, League lifecycle).
 *
 * Reads only `fixtures_cache`, `player_listings`, and the static demo catalog:
 * it never calls a football API, and never uses a wallet's own traded price
 * (`avgBuyPrice`). When the cache holds no match at all (demo mode), the static
 * demo fixtures stand in for it, as in `OrderPriceVerifier`.
 *
 * Price order for one player:
 * - live ranking (`valueWalletsLive`): the price in a fixture live now, else
 *   the close of the latest finished fixture, else the listed base price;
 * - finalization (`valueWalletsAt`): fixtures that kicked off after `endsAt`
 *   are ignored; a fixture running at `endsAt` is priced at that minute; else
 *   the latest finished fixture's close; else the listed base price.
 */

export type HoldingPriceSource =
  | "LIVE_QUOTE"
  | "MATCH_AT_ENDS_AT"
  | "FT_CLOSE"
  | "LISTING_BASE"
  | "STATIC_BASE"
  | "UNPRICED";

export interface PlayerValuationPrice {
  playerId: string;
  price: number;
  source: HoldingPriceSource;
  matchId?: string;
  minute?: number;
}

export interface LeagueValuationRequest {
  wallets: readonly LeagueWalletSnapshot[];
  /** League competition scope; empty or absent means every competition. */
  competitionScope?: readonly string[];
}

export interface LeagueValuationResult {
  /** Sum of `price * quantity` per wallet, rounded to whole points. */
  holdingsValueByWalletId: Map<string, number>;
  priceByPlayerId: Map<string, PlayerValuationPrice>;
  /**
   * Live mode: a held player's fixture, or any fixture in the league's scope,
   * is live now. Always false when valuing at `endsAt`.
   */
  hasLiveMatch: boolean;
  /** Held players with no fixture, listing, or catalog entry; valued at 0. */
  unpricedPlayerIds: string[];
}

export interface LeagueWalletValuator {
  valueWalletsLive(
    nowMs: number,
    request: LeagueValuationRequest
  ): Promise<LeagueValuationResult>;
  valueWalletsAt(
    endsAtMs: number,
    request: LeagueValuationRequest & { nowMs?: number }
  ): Promise<LeagueValuationResult>;
}

export interface LeagueValuationDeps {
  fixtureCache: FixtureCacheRepository;
  playerListings: PlayerListingRepository;
  staticPlayers: readonly Player[];
  staticMatches: readonly Match[];
  /** Cache rows read per valuation; defaults to `DEFAULT_VALUATION_CACHE_ROW_LIMIT`. */
  cacheRowLimit?: number;
}

const MINUTE_MS = 60_000;
const HALF_TIME_BREAK_MIN = 15;
/**
 * Kickoff-to-`endsAt` span in which a fixture counts as running at `endsAt`:
 * 90 minutes of play, a 15-minute half-time break, and 10 minutes of stoppage.
 */
export const FINALIZE_IN_PROGRESS_WINDOW_MIN = 115;
/**
 * One cron period: a fixture still LIVE in the cache this soon after `endsAt`
 * is priced from its provider minute, moved back by the elapsed time.
 */
const LIVE_CLOCK_CORRECTION_WINDOW_MS = 5 * MINUTE_MS;

const KST_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Date lists are keyed by KST date, which is never earlier than the UTC date. */
function kstDateStr(ms: number): string {
  return KST_DATE_FORMATTER.format(new Date(ms));
}

function kickoffMsOf(match: Match): number | null {
  if (!match.utcDate) return null;
  const ms = Date.parse(match.utcDate);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Match minute at `asOfMs` estimated from kickoff alone: first half 1-45,
 * 45 during the 15-minute break, then `elapsed - 15` capped at 95.
 */
export function estimateMatchMinuteAt(kickoffMs: number, asOfMs: number): number {
  const elapsed = Math.floor((asOfMs - kickoffMs) / MINUTE_MS);
  if (elapsed <= 45) return Math.min(45, Math.max(1, elapsed));
  if (elapsed <= 45 + HALF_TIME_BREAK_MIN) return 45;
  return Math.min(95, Math.max(46, elapsed - HALF_TIME_BREAK_MIN));
}

/** How one fixture prices a player at the valuation time. */
type FixturePricing =
  | { kind: "minute"; minute: number }
  | { kind: "close" };

function classifyForLive(match: Match, nowMs: number): FixturePricing | null {
  const kickoffMs = kickoffMsOf(match);
  if (kickoffMs !== null && kickoffMs > nowMs) return null;
  const clock = resolveMatchClock(match);
  if (clock.status === "LIVE") {
    // A LIVE entry past the in-play window is a stale cache row of a finished fixture.
    if (kickoffMs === null || isWithinInPlayWindow(match, nowMs)) {
      return { kind: "minute", minute: clampMatchEventMinute(clock.minute) };
    }
    return { kind: "close" };
  }
  return clock.status === "FT" ? { kind: "close" } : null;
}

function classifyForEndsAt(
  match: Match,
  endsAtMs: number,
  nowMs: number
): FixturePricing | null {
  const clock = resolveMatchClock(match);
  const kickoffMs = kickoffMsOf(match);
  if (kickoffMs === null) {
    // Demo fixture without a kickoff time: its stored state stands for `endsAt`.
    if (clock.status === "FT") return { kind: "close" };
    if (clock.status === "LIVE") {
      return { kind: "minute", minute: clampMatchEventMinute(clock.minute) };
    }
    return null;
  }
  if (kickoffMs > endsAtMs || clock.status === "UPCOMING") return null;

  if (endsAtMs - kickoffMs <= FINALIZE_IN_PROGRESS_WINDOW_MIN * MINUTE_MS) {
    let minute = estimateMatchMinuteAt(kickoffMs, endsAtMs);
    const lagMs = nowMs - endsAtMs;
    if (clock.status === "LIVE" && lagMs >= 0 && lagMs <= LIVE_CLOCK_CORRECTION_WINDOW_MS) {
      minute = clock.isHalfTime
        ? 45
        : clampMatchEventMinute(clock.minute - Math.floor(lagMs / MINUTE_MS));
    }
    return { kind: "minute", minute };
  }
  if (clock.status === "FT") return { kind: "close" };
  // Still LIVE more than 115' after kickoff (extra time, or a stale row).
  return isWithinInPlayWindow(match, endsAtMs)
    ? { kind: "minute", minute: clampMatchEventMinute(clock.minute) }
    : { kind: "close" };
}

/** Latest kickoff first; fixtures without a kickoff time keep their pool order. */
function compareKickoffDesc(a: Match, b: Match): number {
  const ka = kickoffMsOf(a) ?? Number.NEGATIVE_INFINITY;
  const kb = kickoffMsOf(b) ?? Number.NEGATIVE_INFINITY;
  if (ka === kb) return 0;
  return kb > ka ? 1 : -1;
}

function pickFixture(
  matches: readonly Match[],
  classify: (m: Match) => FixturePricing | null
): { match: Match; pricing: FixturePricing } | null {
  const classified = matches
    .map((match) => ({ match, pricing: classify(match) }))
    .filter(
      (c): c is { match: Match; pricing: FixturePricing } => c.pricing !== null
    )
    .sort((a, b) => compareKickoffDesc(a.match, b.match));
  return (
    classified.find((c) => c.pricing.kind === "minute") ??
    classified.find((c) => c.pricing.kind === "close") ??
    null
  );
}

function buildRosterPlayer(
  match: Match,
  roster: MatchedLineupEntry,
  playerId: string,
  basePrice: number
): Player {
  const tierCfg = getTierConfig(basePrice);
  const name = roster.entry.name?.trim() || playerId;
  return {
    id: playerId,
    name,
    englishName: name,
    nationalTeam: roster.entry.nationalTeam?.trim() ?? "",
    matchId: match.id,
    teamId: roster.team.id,
    teamName: roster.entry.team || roster.team.name,
    teamShort: roster.team.shortName,
    teamColor: roster.team.color,
    position: roster.position,
    backNumber: roster.entry.shirtNumber ?? 0,
    tier: tierCfg.tier,
    totalShares: tierCfg.totalShares,
    marketSupply: tierCfg.marketSupply,
    basePrice,
    initialPrice: basePrice,
    currentPrice: basePrice,
    previousPrice: basePrice,
    events: [],
    priceHistory: [],
    lastEvent: { text: "", sentiment: "neutral", minute: 0 },
    stats: { rating: 0, goals: 0, assists: 0, shotsOnTarget: 0, keyPasses: 0 },
  };
}

interface RosterHit {
  match: Match;
  roster: MatchedLineupEntry;
}

interface ResolvedHoldingPlayer {
  player: Player;
  /** Fixtures in the pool this player plays in. */
  matches: Match[];
  /** Whether `player.currentPrice` / `closePrice` are the static catalog quote of `player.matchId`. */
  hasStaticQuote: boolean;
}

export function createLeagueValuationService(
  deps: LeagueValuationDeps
): LeagueWalletValuator {
  const staticPlayerById = new Map(deps.staticPlayers.map((p) => [p.id, p]));
  const staticMatches = Array.from(
    new Map(deps.staticMatches.map((m) => [m.id, m])).values()
  );
  const builtStaticRosterByMatchId = new Map<string, Map<string, Player>>();

  // Same deterministic synthetic roster as `OrderPriceVerifier` for `pitch-*` players.
  function getBuiltStaticRoster(match: Match): Map<string, Player> {
    const cached = builtStaticRosterByMatchId.get(match.id);
    if (cached) return cached;
    const map = new Map<string, Player>();
    if (!isApiBackedMatch(match)) {
      const matchers = {
        isNationalTeamMatch: isInternationalMatch,
        doesPlayerBelongToTeam: doesStaticPlayerBelongToTeam,
      };
      const players = [...deps.staticPlayers];
      const home = buildTeamLineupForMatch(match, "HOME", players, matchers);
      const away = buildTeamLineupForMatch(match, "AWAY", players, matchers);
      for (const p of [
        ...home.startingLineup,
        ...home.benchLineup,
        ...away.startingLineup,
        ...away.benchLineup,
      ]) {
        if (!map.has(p.id)) map.set(p.id, p);
      }
    }
    builtStaticRosterByMatchId.set(match.id, map);
    return map;
  }

  async function loadPool(asOfMs: number): Promise<Match[]> {
    const cached = deps.fixtureCache.listCachedMatchesForValuation
      ? await deps.fixtureCache.listCachedMatchesForValuation({
          maxDateStr: kstDateStr(asOfMs),
          limitRows: deps.cacheRowLimit ?? DEFAULT_VALUATION_CACHE_ROW_LIMIT,
        })
      : [];
    return cached.length > 0 ? cached : staticMatches;
  }

  /** Fixtures whose lineup lists `playerId`, latest kickoff first. */
  function findRosterHits(playerId: string, pool: readonly Match[]): RosterHit[] {
    return pool
      .map((match) => ({ match, roster: findPlayerInMatchRoster(match, playerId, undefined) }))
      .filter((h): h is RosterHit => h.roster !== null)
      .sort((a, b) => compareKickoffDesc(a.match, b.match));
  }

  function resolveHoldingPlayer(
    playerId: string,
    pool: readonly Match[],
    rosterHits: readonly RosterHit[],
    listings: ReadonlyMap<string, PlayerListingRecord>
  ): ResolvedHoldingPlayer | null {
    const staticPlayer = staticPlayerById.get(playerId);
    if (staticPlayer) {
      const matches = pool.filter(
        (m) =>
          findPlayerInMatchRoster(m, playerId, staticPlayer) !== null ||
          (doesStaticPlayerBelongToMatch(staticPlayer, m) &&
            !isPlayerExcludedByConfirmedLineup(staticPlayer, m))
      );
      return {
        player: {
          ...staticPlayer,
          basePrice: roundToTen(
            staticPlayer.basePrice ??
              staticPlayer.initialPrice ??
              staticPlayer.currentPrice
          ),
        },
        matches,
        hasStaticQuote: true,
      };
    }

    if (playerId.startsWith("pitch-")) {
      for (const m of staticMatches) {
        const found = getBuiltStaticRoster(m).get(playerId);
        if (found) return { player: found, matches: [m], hasStaticQuote: true };
      }
      return null;
    }

    const latest = rosterHits[0];
    if (!latest) return null;
    // Same base as `OrderPriceVerifier`: the listing stored under the lineup's
    // canonical id for live-provider fixtures, else the listing formula.
    const { canonicalId } = latest.roster;
    const listedBase =
      isListableMatch(latest.match) && isListablePlayerId(canonicalId)
        ? listings.get(canonicalId)?.basePrice
        : undefined;
    const basePrice = roundToTen(
      listedBase ??
        computeListingBasePrice(
          buildListingCandidate({
            match: latest.match,
            entry: latest.roster.entry,
            playerId: canonicalId,
            position: latest.roster.position,
          }).facts
        )
    );
    return {
      player: buildRosterPlayer(latest.match, latest.roster, playerId, basePrice),
      matches: rosterHits.map((h) => h.match),
      hasStaticQuote: false,
    };
  }

  function priceInFixture(
    resolved: ResolvedHoldingPlayer,
    match: Match,
    pricing: FixturePricing,
    asOfMs: number
  ): number {
    const { player } = resolved;
    // Simulated demo fixtures carry no events; the order path quotes the stored price.
    if (
      resolved.hasStaticQuote &&
      !isApiBackedMatch(match) &&
      !Array.isArray(match.events) &&
      player.matchId === match.id
    ) {
      return resolvePlayerQuote(player, pricing.kind === "close" ? "FT" : "LIVE")
        .currentPrice;
    }
    const snapshot =
      pricing.kind === "close"
        ? buildHistoricalPlayerSnapshot(match, player)
        : buildMatchPlayerSnapshotAtMinute(match, player, {
            currentMinute: pricing.minute,
            matchStatus: "LIVE",
            asOfMs,
          });
    return roundToTen(snapshot.currentPrice);
  }

  async function valueWallets(params: {
    mode: "LIVE" | "ENDS_AT";
    asOfMs: number;
    nowMs: number;
    request: LeagueValuationRequest;
  }): Promise<LeagueValuationResult> {
    const { mode, asOfMs, nowMs, request } = params;
    const playerIds = Array.from(
      new Set(
        request.wallets.flatMap((w) =>
          Object.values(w.holdings)
            .filter((h) => h && h.quantity > 0)
            .map((h) => h.playerId)
        )
      )
    ).sort();
    const scope = new Set(
      (request.competitionScope ?? []).map((id) => normalizeCompetitionId(id))
    );
    const inScope = (m: Match) =>
      scope.size === 0 || scope.has(normalizeCompetitionId(m.leagueId));

    const pool = await loadPool(asOfMs);
    const rosterHitsById = new Map<string, RosterHit[]>();
    for (const playerId of playerIds) {
      if (staticPlayerById.has(playerId) || playerId.startsWith("pitch-")) continue;
      rosterHitsById.set(playerId, findRosterHits(playerId, pool));
    }
    // Listings are keyed by canonical lineup id; a held id may be an alias of it.
    const canonicalIdById = new Map<string, string>();
    for (const [playerId, hits] of rosterHitsById) {
      if (hits[0]) canonicalIdById.set(playerId, hits[0].roster.canonicalId);
    }
    const listings = await deps.playerListings.getListingsByIds(
      Array.from(new Set([...playerIds, ...canonicalIdById.values()])).sort()
    );

    const classify = (m: Match) =>
      mode === "LIVE" ? classifyForLive(m, nowMs) : classifyForEndsAt(m, asOfMs, nowMs);

    const priceByPlayerId = new Map<string, PlayerValuationPrice>();
    const unpricedPlayerIds: string[] = [];
    let heldPlayerIsLive = false;

    for (const playerId of playerIds) {
      const canonicalId = canonicalIdById.get(playerId);
      const listedBase =
        listings.get(playerId)?.basePrice ??
        (canonicalId !== undefined ? listings.get(canonicalId)?.basePrice : undefined);
      const resolved = resolveHoldingPlayer(
        playerId,
        pool,
        rosterHitsById.get(playerId) ?? [],
        listings
      );
      const picked = resolved ? pickFixture(resolved.matches, classify) : null;
      if (resolved && picked) {
        const isMinute = picked.pricing.kind === "minute";
        if (mode === "LIVE" && isMinute) heldPlayerIsLive = true;
        priceByPlayerId.set(playerId, {
          playerId,
          price: priceInFixture(resolved, picked.match, picked.pricing, asOfMs),
          source: isMinute
            ? mode === "LIVE"
              ? "LIVE_QUOTE"
              : "MATCH_AT_ENDS_AT"
            : "FT_CLOSE",
          matchId: picked.match.id,
          ...(picked.pricing.kind === "minute" ? { minute: picked.pricing.minute } : {}),
        });
        continue;
      }
      if (listedBase !== undefined) {
        priceByPlayerId.set(playerId, {
          playerId,
          price: roundToTen(listedBase),
          source: "LISTING_BASE",
        });
        continue;
      }
      if (resolved) {
        priceByPlayerId.set(playerId, {
          playerId,
          price: roundToTen(resolved.player.basePrice ?? resolved.player.currentPrice),
          source: "STATIC_BASE",
        });
        continue;
      }
      unpricedPlayerIds.push(playerId);
      priceByPlayerId.set(playerId, { playerId, price: 0, source: "UNPRICED" });
    }

    const holdingsValueByWalletId = new Map<string, number>();
    for (const wallet of request.wallets) {
      let total = 0;
      for (const holding of Object.values(wallet.holdings)) {
        if (!holding || holding.quantity <= 0) continue;
        total += (priceByPlayerId.get(holding.playerId)?.price ?? 0) * holding.quantity;
      }
      holdingsValueByWalletId.set(wallet.walletId, Math.round(total));
    }

    const hasLiveMatch =
      mode === "LIVE" &&
      (heldPlayerIsLive ||
        pool.some((m) => inScope(m) && classifyForLive(m, nowMs)?.kind === "minute"));

    return { holdingsValueByWalletId, priceByPlayerId, hasLiveMatch, unpricedPlayerIds };
  }

  return {
    valueWalletsLive(nowMs, request) {
      return valueWallets({ mode: "LIVE", asOfMs: nowMs, nowMs, request });
    },
    valueWalletsAt(endsAtMs, request) {
      return valueWallets({
        mode: "ENDS_AT",
        asOfMs: endsAtMs,
        nowMs: request.nowMs ?? Date.now(),
        request,
      });
    },
  };
}

const STATIC_VALUATION_MATCHES: readonly Match[] = [
  ...INITIAL_MATCHES,
  ...NATIONAL_TEAM_DUMMY_MATCHES,
];
const valuatorByCache = new WeakMap<FixtureCacheRepository, LeagueWalletValuator>();

/** Valuator over the default fixture cache, listings, and demo catalog (one per cache instance). */
export function getDefaultLeagueValuationService(): LeagueWalletValuator {
  const fixtureCache = getDefaultFixtureCacheRepository();
  const cached = valuatorByCache.get(fixtureCache);
  if (cached) return cached;
  const created = createLeagueValuationService({
    fixtureCache,
    playerListings: getDefaultPlayerListingRepository(),
    staticPlayers: INITIAL_PLAYERS,
    staticMatches: STATIC_VALUATION_MATCHES,
  });
  valuatorByCache.set(fixtureCache, created);
  return created;
}
