import type {
  ApiLineupPlayer,
  ApiMatchEvent,
  Match,
  MatchEvent,
  Player,
  TeamInfo,
} from "../types/index.ts";
import { getTierConfig } from "../utils/tier.ts";
import {
  doesIdentityMatchPlayer,
  findLineupEntryForPlayer,
  findStorePlayerIndex,
} from "./lineupStatus.ts";
import {
  assignDistinctEventMinutes,
  MATCH_EVENT_PRICING_SPEC,
} from "./marketPricingSpec.ts";
import {
  createMatchMarket,
  resolveTradingStatus,
  toPlayerPriceFields,
  type MatchMarket,
} from "./matchMarket.ts";
import {
  canonicalizeTeamKey,
  isApiBackedMatch,
  isSameMatchFixture,
  resolveMatchClock,
  resolveMatchForPlayerView,
} from "./matchSync.ts";
import { resolvePlayerQuote, type PlayerQuote } from "./playerQuote.ts";
import {
  clampMatchEventMinute,
  derivePlayerMarketData,
  normalizeMatchEvents,
  normalizeMatchEventType,
  roundToTen,
} from "./priceEngine.ts";

/**
 * Display-only price snapshot of one player in a finished (`FT`) fixture that
 * the live market no longer tracks: a past date, or a fixture the stored player
 * was never synced to. The snapshot never enters `store.players` /
 * `store.matches`; those keep pricing today's fixtures (see docs/MISTAKES.md,
 * "과거·미래 날짜 일정 조회 결과를 ... 병합 금지").
 */
export interface HistoricalMatchView {
  match: Match;
  player: Player;
  /** The prices of the match cannot be read now, so those of `player` are not its own. */
  isPriceUnavailable?: boolean;
}

export const PRICE_UNAVAILABLE_TEXT = "시세를 불러오지 못했습니다";

/** True when `match` belongs to today's active pricing pool. */
export function isMatchInActivePool(
  match: Match,
  activeTodayMatches: readonly Match[]
): boolean {
  return activeTodayMatches.some(
    (m) => m.id === match.id || isSameMatchFixture(m, match)
  );
}

/**
 * Whether a player card in `match` should show the locally rebuilt FT snapshot
 * instead of the stored quote. Applies only to finished fixtures:
 * - outside today's pool, always (the store prices other fixtures);
 * - inside it, when the stored player is missing or bound to another fixture,
 *   so the stored quote does not describe this match.
 */
export function shouldUseHistoricalPricing(params: {
  match: Match;
  isInActivePool: boolean;
  storePlayer?: Player;
}): boolean {
  if (resolveMatchClock(params.match).status !== "FT") return false;
  if (!params.isInActivePool) return true;
  const { storePlayer } = params;
  return !storePlayer || (storePlayer.pricedMatchId ?? storePlayer.matchId) !== params.match.id;
}

function expandSubstitutionEvents(events: readonly ApiMatchEvent[]): ApiMatchEvent[] {
  return events.flatMap((ev) => {
    if (ev.type !== "SUB") return [ev];
    const pairs: ApiMatchEvent[] = [];
    if (ev.playerOutId || ev.playerOutName) {
      pairs.push({
        ...ev,
        id: `${ev.id}-out`,
        type: "SUB_OUT",
        playerId: ev.playerOutId,
        playerName: ev.playerOutName ?? ev.playerName,
      });
    }
    if (ev.playerInId || ev.playerInName) {
      pairs.push({
        ...ev,
        id: `${ev.id}-in`,
        type: "SUB_IN",
        playerId: ev.playerInId,
        playerName: ev.playerInName ?? ev.playerName,
      });
    }
    return pairs;
  });
}

function findPlayerSide(
  player: Player,
  match: Match
): { side: "HOME" | "AWAY" | null; entry?: ApiLineupPlayer } {
  const homeEntry = findLineupEntryForPlayer(player, match, "HOME");
  if (homeEntry) return { side: "HOME", entry: homeEntry };
  const awayEntry = findLineupEntryForPlayer(player, match, "AWAY");
  if (awayEntry) return { side: "AWAY", entry: awayEntry };

  const playerKey = canonicalizeTeamKey({
    id: player.teamId,
    name: player.teamName,
    shortName: player.teamShort,
  });
  if (playerKey === "UNKNOWN") return { side: null };
  if (canonicalizeTeamKey(match.homeTeam) === playerKey) return { side: "HOME" };
  if (canonicalizeTeamKey(match.awayTeam) === playerKey) return { side: "AWAY" };
  return { side: null };
}

function isEventForOtherSide(
  ev: ApiMatchEvent,
  ownTeam: TeamInfo | undefined,
  otherTeam: TeamInfo | undefined
): boolean {
  if (!ev.teamName || !ownTeam || !otherTeam) return false;
  const ownKey = canonicalizeTeamKey(ownTeam);
  const otherKey = canonicalizeTeamKey(otherTeam);
  if (ownKey === otherKey) return false;
  const evKey = canonicalizeTeamKey({ id: "", name: ev.teamName, shortName: "" });
  return evKey !== "UNKNOWN" && evKey === otherKey;
}

interface CollectedMatchPlayerEvents {
  basePrice: number;
  tier: Player["tier"];
  events: MatchEvent[];
  subInMinute?: number;
  subOutMinute?: number;
}

/**
 * Collects `player`'s pricing events from `match.events` with the same id /
 * name / team matching as `computeMatchPlayerSync` and `OrderPriceVerifier`.
 * `includeEvent` drops raw events before matching (for example, events after a
 * cut-off minute), so substitutions past that point are ignored as well.
 */
function collectMatchPlayerEvents(
  match: Match,
  player: Player,
  includeEvent: (ev: ApiMatchEvent) => boolean = () => true
): CollectedMatchPlayerEvents {
  const basePrice = roundToTen(
    player.basePrice ?? player.initialPrice ?? player.currentPrice ?? 10000
  );
  const tierCfg = getTierConfig(basePrice);
  const { side, entry } = findPlayerSide(player, match);
  const ownTeam =
    side === "HOME" ? match.homeTeam : side === "AWAY" ? match.awayTeam : undefined;
  const otherTeam =
    side === "HOME" ? match.awayTeam : side === "AWAY" ? match.homeTeam : undefined;

  const candidateIds = new Set<string>(
    [
      player.id,
      entry?.id !== undefined ? String(entry.id) : "",
      entry?.externalId !== undefined ? String(entry.externalId) : "",
    ]
      .map((v) => v.trim())
      .filter(Boolean)
  );
  const identity: Pick<Player, "id" | "name" | "englishName"> = {
    id: player.id,
    name: player.name,
    englishName: player.englishName ?? entry?.name ?? player.name,
  };

  // Cards and substitutions need a confirmed real lineup, as in live sync.
  const allowLineupEvents =
    match.providerMode !== "SCORE_ONLY" && !match.usesDummyLineup;

  const candidates: MatchEvent[] = [];
  const seenKeys = new Set<string>();
  let subInMinute = player.subInMinute;
  let subOutMinute = player.subOutMinute;

  for (const ev of expandSubstitutionEvents(match.events ?? [])) {
    if (typeof ev.minute !== "number" || !Number.isFinite(ev.minute) || ev.minute < 1) {
      continue;
    }
    if (!includeEvent(ev)) continue;
    const isLineupEvent =
      ev.type === "SUB_IN" ||
      ev.type === "SUB_OUT" ||
      ev.type === "YELLOW_CARD" ||
      ev.type === "RED_CARD";
    const isSimulatedOrEstimated =
      ev.source === "SIMULATED" ||
      ev.estimated === true ||
      ev.metadata?.estimated === true;
    if (isLineupEvent && (isSimulatedOrEstimated || !allowLineupEvents)) continue;
    if (isEventForOtherSide(ev, ownTeam, otherTeam)) continue;

    const evIdStr = ev.playerId !== undefined ? String(ev.playerId).trim() : "";
    const matchesTarget =
      (evIdStr !== "" &&
        (candidateIds.has(evIdStr) ||
          candidateIds.has(`af-p-${evIdStr}`) ||
          candidateIds.has(`api-p-${evIdStr}`))) ||
      doesIdentityMatchPlayer(identity, evIdStr || undefined, ev.playerName);
    if (!matchesTarget) continue;

    const minute = clampMatchEventMinute(ev.minute);
    if (ev.type === "SUB_IN") {
      subInMinute = subInMinute === undefined ? minute : Math.min(subInMinute, minute);
      continue;
    }
    if (ev.type === "SUB_OUT") {
      subOutMinute = subOutMinute === undefined ? minute : Math.max(subOutMinute, minute);
      continue;
    }

    const normalizedType =
      ev.type === "YELLOW_CARD" || ev.type === "RED_CARD"
        ? ev.type
        : normalizeMatchEventType(ev.type, 0, player.position);
    // Only an exact (minute, type) repeat is a duplicate; distinct events in
    // the same minute are kept and spread by `assignDistinctEventMinutes`.
    const key = `${minute}:${normalizedType}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const spec =
      MATCH_EVENT_PRICING_SPEC[
        normalizedType as keyof typeof MATCH_EVENT_PRICING_SPEC
      ] ?? MATCH_EVENT_PRICING_SPEC.GOAL;
    const nextEvent: MatchEvent = {
      id: ev.id || `ev-${player.id}-${minute}-${normalizedType}`,
      playerId: player.id,
      minute,
      type: normalizedType,
      description: spec.description,
      priceImpactPercent: Number(
        (spec.baseRate * 100).toFixed(1)
      ),
      source: ev.source ?? "REAL",
    };
    candidates.push(nextEvent);
  }

  return {
    basePrice,
    tier: tierCfg.tier,
    events: normalizeMatchEvents(
      assignDistinctEventMinutes(candidates),
      player.id,
      player.position
    ),
    subInMinute,
    subOutMinute,
  };
}

function toMatchPlayerSnapshot(
  match: Match,
  player: Player,
  collected: CollectedMatchPlayerEvents,
  clock: { currentMinute: number; matchStatus: "LIVE" | "FT" }
): Player {
  const { basePrice } = collected;
  const derived = derivePlayerMarketData({
    playerId: player.id,
    openPrice: basePrice,
    basePrice,
    events: collected.events,
    currentMinute: clock.currentMinute,
    matchStatus: clock.matchStatus,
  });

  return {
    ...player,
    matchId: match.id,
    basePrice,
    initialPrice: player.initialPrice ?? basePrice,
    tier: collected.tier,
    openPrice: derived.openPrice,
    closePrice: derived.closePrice ?? derived.currentPrice,
    currentPrice: derived.currentPrice,
    previousPrice: derived.previousPrice,
    highPrice: derived.highPrice,
    lowPrice: derived.lowPrice,
    volume: derived.volume,
    events: derived.events,
    priceHistory: derived.priceHistory,
    subInMinute: collected.subInMinute,
    subOutMinute: collected.subOutMinute,
    // Snapshots are valuation views; the circuit breaker stays on the live order path.
    lastMajorEventAt: undefined,
  };
}

/**
 * Rebuilds a player's final close, change, chart, and events for a finished
 * demo fixture from `match.events` alone, with the same id / name / team matching
 * as `computeMatchPlayerSync` and `OrderPriceVerifier`. Pure: neither argument is
 * mutated, and the player's stored events (which describe today's fixture) are
 * ignored. Real matches are priced by `createMatchMarket`.
 */
export function buildHistoricalPlayerSnapshot(match: Match, player: Player): Player {
  return toMatchPlayerSnapshot(match, player, collectMatchPlayerEvents(match, player), {
    currentMinute: 90,
    matchStatus: "FT",
  });
}

/**
 * Like `buildHistoricalPlayerSnapshot`, but priced at `minute` of a running demo
 * fixture. `derivePlayerMarketData` extends the chart to the latest event minute,
 * so later events are removed first.
 */
export function buildMatchPlayerSnapshotAtMinute(
  match: Match,
  player: Player,
  minute: number
): Player {
  const currentMinute = clampMatchEventMinute(minute);
  const collected = collectMatchPlayerEvents(
    match,
    player,
    (ev) => clampMatchEventMinute(ev.minute) <= currentMinute
  );
  return toMatchPlayerSnapshot(match, player, collected, { currentMinute, matchStatus: "LIVE" });
}

/** The player with the prices of a finished real match. */
function toRealMatchSnapshot(match: Match, player: Player, market: MatchMarket): Player {
  const basePrice = roundToTen(player.basePrice ?? player.initialPrice ?? player.currentPrice);
  return {
    ...player,
    matchId: match.id,
    basePrice,
    initialPrice: player.initialPrice ?? basePrice,
    tier: getTierConfig(basePrice).tier,
    ...toPlayerPriceFields(market.quote(player, basePrice)),
    lastMajorEventAt: undefined,
  };
}

/**
 * Snapshots keyed by view player id for every player of `match` whose card
 * should show the rebuilt FT price (see `shouldUseHistoricalPricing`), or null
 * for a player whose price cannot be computed now. Empty unless the match is finished.
 */
export function buildHistoricalSnapshotsForView(params: {
  match: Match;
  viewPlayers: readonly Player[];
  storePlayers: Player[];
  activeTodayMatches: readonly Match[];
}): Map<string, Player | null> {
  const result = new Map<string, Player | null>();
  const { match } = params;
  if (resolveMatchClock(match).status !== "FT") return result;
  const isInActivePool = isMatchInActivePool(match, params.activeTodayMatches);
  const isRealMatch = isApiBackedMatch(match);
  const market = isRealMatch ? createMatchMarket(match, { nowMs: Date.now() }) : null;
  for (const viewPlayer of params.viewPlayers) {
    if (result.has(viewPlayer.id)) continue;
    const storeIdx = findStorePlayerIndex(params.storePlayers, viewPlayer);
    const storePlayer = storeIdx === -1 ? undefined : params.storePlayers[storeIdx];
    if (!shouldUseHistoricalPricing({ match, isInActivePool, storePlayer })) continue;
    result.set(
      viewPlayer.id,
      !isRealMatch
        ? buildHistoricalPlayerSnapshot(match, viewPlayer)
        : market && toRealMatchSnapshot(match, viewPlayer, market)
    );
  }
  return result;
}

/** The view to open for a player of `match`, or null when the stored quote describes the match. */
export function toHistoricalMatchView(
  match: Match,
  player: Player,
  snapshots: ReadonlyMap<string, Player | null>
): HistoricalMatchView | null {
  const snapshot = snapshots.get(player.id);
  if (snapshot === undefined) return null;
  return snapshot ? { match, player: snapshot } : { match, player, isPriceUnavailable: true };
}

/**
 * The quote that actually executes for a player shown in a historical FT view:
 * the stored player's own fixture in today's pool, when it is still tradable
 * (not finished). Returns null when the player has no such fixture today.
 */
export function resolveTodayTradableQuote(params: {
  storePlayer?: Player;
  historicalMatch: Match;
  activeTodayMatches: readonly Match[];
  belongsToMatch?: (player: Player, match: Match) => boolean;
}): { match: Match; quote: PlayerQuote } | null {
  const { storePlayer, historicalMatch } = params;
  if (!storePlayer) return null;
  const pool = params.activeTodayMatches.filter(
    (m) => m.id !== historicalMatch.id && !isSameMatchFixture(m, historicalMatch)
  );
  const todayMatch = resolveMatchForPlayerView({
    player: storePlayer,
    storeMatches: pool,
    activeMatchContext: null,
    belongsToMatch: params.belongsToMatch,
  });
  if (!todayMatch) return null;
  const status = resolveTradingStatus(todayMatch);
  if (status === "FT") return null;
  return { match: todayMatch, quote: resolvePlayerQuote(storePlayer, status) };
}
