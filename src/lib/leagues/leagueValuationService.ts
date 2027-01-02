import {
  INITIAL_MATCHES,
  INITIAL_PLAYERS,
  NATIONAL_TEAM_DUMMY_MATCHES,
} from "../../data/dummyData.ts";
import type { Match, Player, PricingClock } from "../../types/index.ts";
import { getTierConfig } from "../../utils/tier.ts";
import { normalizeCompetitionId } from "../competitions.ts";
import {
  buildHistoricalPlayerSnapshot,
  buildMatchPlayerSnapshotAtMinute,
} from "../historicalMatchPricing.ts";
import type { LeagueWalletSnapshot } from "../leagues.ts";
import { buildTeamLineupForMatch } from "../lineupBuilder.ts";
import { createMatchMarket, hasPricingData, resolvePricingClock } from "../matchMarket.ts";
import { hasTwoFullLineups } from "../matchPricing.ts";
import { MATCH_PRICING_CONFIG } from "../matchPricingConfig.ts";
import {
  isApiBackedMatch,
  isPlayerExcludedByConfirmedLineup,
  isWithinInPlayWindow,
  resolveMatchClock,
  SUSPENDED_RAW_STATUS,
} from "../matchSync.ts";
import {
  doesStaticPlayerBelongToMatch,
  doesStaticPlayerBelongToTeam,
  findPlayerInMatchRoster,
  isInternationalMatch,
  toMarketPlayer,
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
import { isScheduled } from "../providers/refreshPlan.ts";
import {
  DEFAULT_VALUATION_CACHE_ROW_LIMIT,
  getDefaultFixtureCacheRepository,
  type FixtureCacheRepository,
} from "../repositories/fixtureCacheRepository.ts";
import {
  attachPricingRates,
  getDefaultFixturePricingInputsRepository,
  type FixturePricingInputsRepository,
} from "../repositories/fixturePricingInputsRepository.ts";
import {
  getDefaultPlayerListingRepository,
  type PlayerListingRepository,
} from "../repositories/playerListingRepository.ts";

/**
 * Ranking prices for league holdings
 * (docs/superpowers/specs/2026-12-17-league-wallets-design.md, League lifecycle).
 *
 * Reads only `fixtures_cache`, `fixture_pricing_inputs`, `player_listings`, and the static demo catalog:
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
 *
 * An interrupted fixture keeps the price of its last settled minute. A real fixture without
 * the data for a price counts at the listed base price in the live ranking; finalization
 * waits for that data (`LeagueValuationPendingError`), and also for a fixture of the player's
 * team that was last read before `endsAt`.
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

/**
 * The fixture that prices a held player has no final state at the end of the league, so a
 * ranking now would fix a wrong result for good. Finalize the league again later.
 */
export class LeagueValuationPendingError extends Error {
  readonly matchId: string;

  constructor(matchId: string) {
    super(`Match ${matchId} has no settled result for the final ranking yet`);
    this.name = "LeagueValuationPendingError";
    this.matchId = matchId;
  }
}

export interface LeagueWalletValuator {
  valueWalletsLive(
    nowMs: number,
    request: LeagueValuationRequest
  ): Promise<LeagueValuationResult>;
  valueWalletsAt(
    endsAtMs: number,
    request: LeagueValuationRequest
  ): Promise<LeagueValuationResult>;
}

export interface LeagueValuationDeps {
  fixtureCache: FixtureCacheRepository;
  playerListings: PlayerListingRepository;
  pricingInputs: FixturePricingInputsRepository;
  staticPlayers: readonly Player[];
  staticMatches: readonly Match[];
  /** Cache rows read per valuation; defaults to `DEFAULT_VALUATION_CACHE_ROW_LIMIT`. */
  cacheRowLimit?: number;
}

const MINUTE_MS = 60_000;
const HALF_TIME_BREAK_MIN = 15;
/**
 * One cron period: the provider clock of data read this close to `endsAt` is moved to
 * `endsAt`; otherwise the clock is estimated from the kickoff.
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
 * Clock at `asOfMs` estimated from the kickoff, with a 15-minute half-time and the stoppage
 * time that was played, or average stoppage time while it is not known.
 */
export function estimatePricingClockAt(
  kickoffMs: number,
  asOfMs: number,
  stoppagePlayed: Match["stoppagePlayed"]
): PricingClock {
  const average = MATCH_PRICING_CONFIG.averageStoppageMinutes;
  const elapsed = Math.floor((asOfMs - kickoffMs) / MINUTE_MS);
  const firstHalfEnd = 45 + (stoppagePlayed?.firstHalf ?? average.firstHalf);
  if (elapsed <= firstHalfEnd) return toHalfClock("1H", elapsed);
  const minute = elapsed - (firstHalfEnd - 45) - HALF_TIME_BREAK_MIN;
  if (minute <= 45) return { phase: "HT", minute: 45 };
  const secondHalfEnd = 90 + (stoppagePlayed?.secondHalf ?? average.secondHalf);
  return minute <= secondHalfEnd ? toHalfClock("2H", minute) : { phase: "FT", minute: 90 };
}

/** Clock of a half at `minute`, where minutes past its end are stoppage time. */
function toHalfClock(phase: "1H" | "2H", minute: number): PricingClock {
  const end = phase === "1H" ? 45 : 90;
  return minute > end
    ? { phase, minute: end, stoppageMinute: minute - end }
    : { phase, minute: Math.max(end - 44, minute) };
}

/** `clock` as it was `minutes` earlier; before the second half it is half-time. */
function moveClockBack(clock: PricingClock, minutes: number): PricingClock {
  const { phase, minute, stoppageMinute = 0 } = clock;
  if (phase !== "1H" && phase !== "2H") return clock;
  const earlier = minute + stoppageMinute - minutes;
  return phase === "2H" && earlier <= 45
    ? { phase: "HT", minute: 45 }
    : toHalfClock(phase, earlier);
}

/** Clock of a started real match at `asOfMs`. */
function resolveClockAt(match: Match, kickoffMs: number, asOfMs: number): PricingClock {
  const readAtMs = match.detailFetchedAtMs;
  if (
    resolveMatchClock(match).isLive &&
    readAtMs !== undefined &&
    Math.abs(readAtMs - asOfMs) <= LIVE_CLOCK_CORRECTION_WINDOW_MS
  ) {
    const clock = resolvePricingClock(match, asOfMs);
    const minutesAhead = Math.floor(Math.max(0, readAtMs - asOfMs) / MINUTE_MS);
    if (clock) return moveClockBack(clock, minutesAhead);
  }
  return estimatePricingClockAt(kickoffMs, asOfMs, match.stoppagePlayed);
}

/**
 * Whether the stored state of `match` can stand for `endsAtMs`: it ended, or it was read then
 * or later, because a goal can fall in any minute before. One that was called off, moved to a
 * later time, or stopped long before is not expected to go on.
 */
function isReadForEndsAt(match: Match, endsAtMs: number): boolean {
  const { isUpcoming, isFinished } = resolveMatchClock(match);
  return (
    (isFinished && match.detailFetched !== false) ||
    (isUpcoming && (!isScheduled(match) || (kickoffMsOf(match) ?? 0) > endsAtMs)) ||
    (isInterrupted(match) && !isWithinInPlayWindow(match, endsAtMs)) ||
    (!isFinished && (match.detailFetchedAtMs ?? -Infinity) >= endsAtMs)
  );
}

/** How one fixture prices a player at the valuation time. */
type FixturePricing =
  /** `clock` is set for a real match priced at another time than now. */
  | { kind: "minute"; minute: number; clock?: PricingClock }
  /** `clock` is set for an interrupted match, which closes at its last minute for now. */
  | { kind: "close"; clock?: PricingClock };

const isInterrupted = (match: Match): boolean =>
  resolveMatchClock(match).isLive && match.rawStatus === SUSPENDED_RAW_STATUS;

const PHASE_ORDER: readonly PricingClock["phase"][] = ["PRE", "1H", "HT", "2H", "FT"];

/** Whether `a` is not later than `b`; a half starts after all stoppage time of the one before. */
function isNotLater(a: PricingClock, b: PricingClock): boolean {
  const phases = PHASE_ORDER.indexOf(a.phase) - PHASE_ORDER.indexOf(b.phase);
  const minutes = a.minute + (a.stoppageMinute ?? 0) - b.minute - (b.stoppageMinute ?? 0);
  return phases < 0 || (phases === 0 && minutes <= 0);
}

function classifyForLive(match: Match, nowMs: number): FixturePricing | null {
  const kickoffMs = kickoffMsOf(match);
  if (kickoffMs !== null && kickoffMs > nowMs) return null;
  const clock = resolveMatchClock(match);
  if (clock.status === "LIVE") {
    // A LIVE entry past the in-play window is a stale cache row of a finished fixture.
    if (kickoffMs === null || isWithinInPlayWindow(match, nowMs)) {
      const minute = resolvePricingClock(match, nowMs)?.minute ?? clock.minute;
      return { kind: "minute", minute: clampMatchEventMinute(minute) };
    }
    const stoppedAt = isInterrupted(match) ? match.pricingFacts?.clock : undefined;
    return { kind: "close", ...(stoppedAt ? { clock: stoppedAt } : {}) };
  }
  return clock.status === "FT" ? { kind: "close" } : null;
}

function classifyForEndsAt(match: Match, endsAtMs: number): FixturePricing | null {
  const { status, minute } = resolveMatchClock(match);
  const kickoffMs = kickoffMsOf(match);
  if (status === "UPCOMING" || (kickoffMs !== null && kickoffMs > endsAtMs)) return null;
  if (kickoffMs === null) {
    // Demo fixture without a kickoff time: its stored state stands for `endsAt`.
    return status === "FT"
      ? { kind: "close" }
      : { kind: "minute", minute: clampMatchEventMinute(minute) };
  }
  const stoppedAt = isInterrupted(match) ? match.pricingFacts?.clock : undefined;
  // Nobody knows when it stopped, so its last minute is not moved back from the reading time.
  const clock = stoppedAt
    ? estimatePricingClockAt(kickoffMs, endsAtMs, match.stoppagePlayed)
    : resolveClockAt(match, kickoffMs, endsAtMs);
  if (stoppedAt && isNotLater(stoppedAt, clock)) {
    return isWithinInPlayWindow(match, endsAtMs)
      ? { kind: "minute", minute: stoppedAt.minute, clock: stoppedAt }
      : { kind: "close", clock: stoppedAt };
  }
  return clock.phase === "FT" ? { kind: "close" } : { kind: "minute", minute: clock.minute, clock };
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
    const map = new Map<string, Player>();
    if (isApiBackedMatch(match)) return map;
    const cached = builtStaticRosterByMatchId.get(match.id);
    if (cached) return cached;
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
    return cached.length > 0 ? attachPricingRates(cached, deps.pricingInputs) : staticMatches;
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
      // The pool holds the demo matches only while no real match is stored.
      for (const m of pool) {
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

  /**
   * The latest real match up to `endsAtMs` in which the player may have played, unless an
   * earlier one than `picked`, when its stored data is too old to tell; else null.
   */
  async function findUnreadMatch(
    resolved: ResolvedHoldingPlayer,
    rosterHits: readonly RosterHit[],
    pool: readonly Match[],
    picked: Match | undefined,
    endsAtMs: number
  ): Promise<Match | null> {
    const teamIds = new Set(rosterHits.map(({ roster }) => roster.team.id));
    const mayListPlayer = (match: Match): boolean =>
      resolved.matches.includes(match) ||
      (!hasTwoFullLineups(match) &&
        (teamIds.has(match.homeTeam.id) || teamIds.has(match.awayTeam.id)));
    const candidates = pool
      .filter((match) => {
        const kickoffMs = kickoffMsOf(match);
        return (
          isApiBackedMatch(match) &&
          kickoffMs !== null &&
          kickoffMs <= endsAtMs &&
          (!picked || compareKickoffDesc(match, picked) <= 0) &&
          mayListPlayer(match)
        );
      })
      .sort(compareKickoffDesc);
    for (const match of candidates) {
      // A finished match in a date list shows neither goals nor lineups.
      const isListed = resolveMatchClock(match).isFinished && match.detailFetched === undefined;
      if (!isListed && isReadForEndsAt(match, endsAtMs)) continue;
      // The pool lacks the detail of a match that was moved to a date after the league.
      const fixtureId = Number(/^af-(\d+)$/.exec(match.id)?.[1]);
      const detail = fixtureId ? await deps.fixtureCache.getStaleFixtureDetail(fixtureId) : null;
      if (!detail || !isReadForEndsAt(detail.match, endsAtMs)) return match;
    }
    return null;
  }

  /** Null when a real match lacks the data for a price. */
  function priceInFixture(
    resolved: ResolvedHoldingPlayer,
    match: Match,
    pricing: FixturePricing,
    asOfMs: number
  ): number | null {
    const { player } = resolved;
    if (isApiBackedMatch(match)) {
      // Asked before the match is read as finished below: a finished one needs no facts.
      if (!hasPricingData(match)) return null;
      // Before settled facts were stored, the detection times of a finished match could be
      // those of a later import, which says nothing about when its goals were scored.
      const isLegacy = match.status === "FT" && !match.pricingFacts;
      const market =
        pricing.kind === "close" && !pricing.clock
          ? createMatchMarket(
              { ...match, status: "FT", rawStatus: "FINISHED" },
              { nowMs: asOfMs, ...(isLegacy ? {} : { asOfMs }) }
            )
          : createMatchMarket(match, {
              nowMs: asOfMs,
              ...(pricing.clock ? { clock: pricing.clock, asOfMs } : {}),
            });
      if (!market) return null;
      const basePrice = player.basePrice ?? player.initialPrice ?? player.currentPrice;
      const roster = findPlayerInMatchRoster(match, player.id, staticPlayerById.get(player.id));
      return market.quote(toMarketPlayer(player, roster), basePrice).currentPrice;
    }
    // Simulated demo fixtures carry no events; the order path quotes the stored price.
    if (
      resolved.hasStaticQuote &&
      !Array.isArray(match.events) &&
      player.matchId === match.id
    ) {
      return resolvePlayerQuote(player, pricing.kind === "close" ? "FT" : "LIVE")
        .currentPrice;
    }
    const snapshot =
      pricing.kind === "close"
        ? buildHistoricalPlayerSnapshot(match, player)
        : buildMatchPlayerSnapshotAtMinute(match, player, pricing.minute);
    return roundToTen(snapshot.currentPrice);
  }

  async function valueWallets(params: {
    mode: "LIVE" | "ENDS_AT";
    asOfMs: number;
    request: LeagueValuationRequest;
  }): Promise<LeagueValuationResult> {
    const { mode, asOfMs, request } = params;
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
    const listings = await deps.playerListings
      .getListingsByIds(Array.from(new Set([...playerIds, ...canonicalIdById.values()])).sort())
      .catch((err: unknown) => {
        // A final ranking without them would be wrong for good; a running one is read again.
        if (mode === "ENDS_AT") throw err;
        console.error("[leagues] listed prices could not be read", err);
        return new Map<string, PlayerListingRecord>();
      });

    const classify = (m: Match) =>
      mode === "LIVE" ? classifyForLive(m, asOfMs) : classifyForEndsAt(m, asOfMs);

    const priceByPlayerId = new Map<string, PlayerValuationPrice>();
    const unpricedPlayerIds: string[] = [];
    let heldPlayerIsLive = false;

    for (const playerId of playerIds) {
      const canonicalId = canonicalIdById.get(playerId);
      const listedBase =
        listings.get(playerId)?.basePrice ??
        (canonicalId !== undefined ? listings.get(canonicalId)?.basePrice : undefined);
      const rosterHits = rosterHitsById.get(playerId) ?? [];
      const resolved = resolveHoldingPlayer(playerId, pool, rosterHits, listings);
      const picked = resolved ? pickFixture(resolved.matches, classify) : null;
      if (mode === "ENDS_AT" && resolved) {
        const unread = await findUnreadMatch(resolved, rosterHits, pool, picked?.match, asOfMs);
        if (unread) throw new LeagueValuationPendingError(unread.id);
      }
      if (
        mode === "ENDS_AT" &&
        picked &&
        isApiBackedMatch(picked.match) &&
        (picked.match.unsettled || !hasPricingData(picked.match))
      ) {
        throw new LeagueValuationPendingError(picked.match.id);
      }
      const price =
        resolved && picked ? priceInFixture(resolved, picked.match, picked.pricing, asOfMs) : null;
      if (picked && price !== null) {
        const isMinute = picked.pricing.kind === "minute";
        if (mode === "LIVE" && isMinute) heldPlayerIsLive = true;
        priceByPlayerId.set(playerId, {
          playerId,
          price,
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
        pool.some((m) => inScope(m) && classifyForLive(m, asOfMs)?.kind === "minute"));

    return { holdingsValueByWalletId, priceByPlayerId, hasLiveMatch, unpricedPlayerIds };
  }

  return {
    valueWalletsLive(nowMs, request) {
      return valueWallets({ mode: "LIVE", asOfMs: nowMs, request });
    },
    valueWalletsAt(endsAtMs, request) {
      return valueWallets({ mode: "ENDS_AT", asOfMs: endsAtMs, request });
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
    pricingInputs: getDefaultFixturePricingInputsRepository(),
    staticPlayers: INITIAL_PLAYERS,
    staticMatches: STATIC_VALUATION_MATCHES,
  });
  valuatorByCache.set(fixtureCache, created);
  return created;
}
