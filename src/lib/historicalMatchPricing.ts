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
  canonicalizeTeamKey,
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
}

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
  return !params.storePlayer || params.storePlayer.matchId !== params.match.id;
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
        (spec.baseRate * tierCfg.volatilityMultiplier * 100).toFixed(1)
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
 * fixture from `match.events` alone, with the same id / name / team matching
 * as `computeMatchPlayerSync` and `OrderPriceVerifier`, and the frozen
 * `derivePlayerMarketData` engine. Pure: neither argument is mutated, and the
 * player's stored events (which describe today's fixture) are ignored.
 */
export function buildHistoricalPlayerSnapshot(match: Match, player: Player): Player {
  return toMatchPlayerSnapshot(match, player, collectMatchPlayerEvents(match, player), {
    currentMinute: 90,
    matchStatus: "FT",
  });
}

/**
 * Like `buildHistoricalPlayerSnapshot`, but priced as of `currentMinute` (and,
 * when given, wall-clock `asOfMs`): used to value holdings at a league's
 * `ends_at` while a fixture was still running. `derivePlayerMarketData` extends
 * the chart to the latest event minute, so later events are removed first:
 * events after `currentMinute`, and events whose `detectedAt` / `triggeredAt`
 * is after `asOfMs` when both are known.
 */
export function buildMatchPlayerSnapshotAtMinute(
  match: Match,
  player: Player,
  options: { currentMinute: number; matchStatus: "LIVE" | "FT"; asOfMs?: number }
): Player {
  const currentMinute = clampMatchEventMinute(options.currentMinute);
  const asOfMs = options.asOfMs;
  const collected = collectMatchPlayerEvents(match, player, (ev) => {
    if (clampMatchEventMinute(ev.minute) > currentMinute) return false;
    const ts = ev.detectedAt ?? ev.triggeredAt;
    if (
      asOfMs !== undefined &&
      typeof ts === "number" &&
      Number.isFinite(ts) &&
      ts > asOfMs
    ) {
      return false;
    }
    return true;
  });
  return toMatchPlayerSnapshot(match, player, collected, {
    currentMinute,
    matchStatus: options.matchStatus,
  });
}

/**
 * Snapshots keyed by view player id for every player of `match` whose card
 * should show the rebuilt FT price (see `shouldUseHistoricalPricing`). Empty
 * unless the match is finished.
 */
export function buildHistoricalSnapshotsForView(params: {
  match: Match;
  viewPlayers: readonly Player[];
  storePlayers: Player[];
  activeTodayMatches: readonly Match[];
}): Map<string, Player> {
  const result = new Map<string, Player>();
  const { match } = params;
  if (resolveMatchClock(match).status !== "FT") return result;
  const isInActivePool = isMatchInActivePool(match, params.activeTodayMatches);
  for (const viewPlayer of params.viewPlayers) {
    if (result.has(viewPlayer.id)) continue;
    const storeIdx = findStorePlayerIndex(params.storePlayers, viewPlayer);
    const storePlayer = storeIdx === -1 ? undefined : params.storePlayers[storeIdx];
    if (shouldUseHistoricalPricing({ match, isInActivePool, storePlayer })) {
      result.set(viewPlayer.id, buildHistoricalPlayerSnapshot(match, viewPlayer));
    }
  }
  return result;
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
  const status = resolveMatchClock(todayMatch).status;
  if (status === "FT") return null;
  return { match: todayMatch, quote: resolvePlayerQuote(storePlayer, status) };
}
