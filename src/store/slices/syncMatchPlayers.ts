import {
  normalizeDetailedPosition,
  type ActiveMatchContext,
  type ApiLineupPlayer,
  type Match,
  type MatchEvent,
  type PersistedPlayerPrice,
  type Player,
  type Position,
  type TeamInfo,
} from "../../types/index.ts";
import {
  doesIdentityMatchPlayer,
  hasConflictingAuthoritativeIds,
} from "../../lib/lineupStatus.ts";
import {
  assignDistinctEventMinutes,
  eventOriginalMinute,
} from "../../lib/marketPricingSpec.ts";
import { sanitizeSimulatedTickEvents } from "../../lib/marketTick.ts";
import {
  canonicalizeTeamKey,
  deduplicateMatches,
  enrichMatchFromFixture,
  getCanonicalTeamPairKey,
  isApiBackedMatch,
  stampProviderClock,
  isSameMatchFixture,
  resolveMatchClock,
  resolveMatchForPlayerView,
  resolveSyncedMatch,
  syncActiveMatchContext,
  toKstDateStr,
} from "../../lib/matchSync.ts";
import {
  canonicalizeIncomingPlayerNames,
  collectPlayerIdentityKeys,
} from "../../lib/playerDisplayName.ts";
import {
  buildCanonicalLineupPlayerId,
  isListablePlayerId,
} from "../../lib/playerListing.ts";
import { resolveClubPrimaryColor } from "../../lib/teamColors.ts";
import {
  clampMatchEventMinute,
  clampToPriceLimit,
  derivePlayerMarketData,
  normalizeMatchEvents,
  normalizeMatchEventType,
  roundToTen,
} from "../../lib/priceEngine.ts";
import { getTierConfig } from "../../utils/tier.ts";
import {
  computeAutoBasePrice,
  doesPlayerBelongToMatch,
  doesPlayerBelongToTeam,
  isNationalTeamInfo,
  isNationalTeamMatch,
  resolveNationalTeamName,
  sanitizePersistedEvents,
  shallowEqualPlayerStats,
  SYNC_MATCH_EVENT_SPEC,
  toPersistedPlayerPrice,
} from "./marketHelpers.ts";
import { createRealMatchPricing, isEqualData } from "./realMatchPlayers.ts";

export interface MatchPlayerSyncInput {
  incomingMatches: Match[];
  players: Player[];
  playerPrices: Record<string, PersistedPlayerPrice>;
  matches: Match[];
  todayMatches: Match[];
  activeMatchContext: ActiveMatchContext | null;
  todayStr?: string;
  /** Current time; defaults to `Date.now()`. */
  nowMs?: number;
}

export interface MatchPlayerSyncPatch {
  players?: Player[];
  playerPrices?: Record<string, PersistedPlayerPrice>;
  matches?: Match[];
  todayMatches?: Match[];
  activeMatchContext?: ActiveMatchContext | null;
}

/** True when prices or statistics may differ; a running clock also needs the newer data age. */
function hasDetailChange(incoming: Match, previous: Match): boolean {
  const hasNewLineup = (side: "homeTeam" | "awayTeam") =>
    (["lineup", "bench"] as const).some((key) => {
      const entries = incoming[side][key];
      return entries !== undefined && !isEqualData(entries, previous[side][key]);
    });
  return (
    hasNewLineup("homeTeam") ||
    hasNewLineup("awayTeam") ||
    (resolveMatchClock(incoming).isLive && incoming.dataAtMs !== previous.dataAtMs) ||
    incoming.haltedAtMs !== previous.haltedAtMs ||
    Boolean(incoming.areRatesUnknown) !== Boolean(previous.areRatesUnknown) ||
    (["pricingFacts", "pricingRates", "stoppagePlayed", "scoringTimeline"] as const).some(
      (key) => !isEqualData(incoming[key], previous[key])
    )
  );
}

/**
 * A row of a date list may be newer than the last detail and carry no facts, and its rates may
 * have been unreadable: the match then goes on with what is known, at the age of that data. A
 * score that was being checked is settled only by facts.
 */
function keepPricingData(incoming: Match, previous: Match): Match {
  const { pricingFacts, stoppagePlayed, pricingRates, areRatesUnknown, dataAtMs } = previous;
  if (!incoming.pricingFacts && pricingFacts) {
    return {
      ...incoming,
      pricingFacts,
      stoppagePlayed,
      pricingRates,
      areRatesUnknown,
      dataAtMs,
      ...(previous.isScoreSettling && resolveMatchClock(incoming).isLive
        ? { isScoreSettling: true }
        : {}),
    };
  }
  const hadRates = !areRatesUnknown && !resolveMatchClock(previous).isUpcoming;
  return incoming.areRatesUnknown && hadRates
    ? { ...incoming, pricingRates, areRatesUnknown }
    : incoming;
}

/**
 * Pure transformation for `syncPlayersFromMatches`: dynamically lists lineup
 * players, merges API fixtures over mock duplicates, prices the players of real
 * matches, and applies the events of demo matches idempotently, without mutating
 * caller state.
 */
export function computeMatchPlayerSync(
  input: MatchPlayerSyncInput
): MatchPlayerSyncPatch | null {
  if (!Array.isArray(input.incomingMatches) || input.incomingMatches.length === 0) {
    return null;
  }
  const nowMs = input.nowMs ?? Date.now();
  const storedMatchById = new Map(input.matches.map((m) => [m.id, m]));
  const incomingMatches = input.incomingMatches.map((m) =>
    isApiBackedMatch(m) ? stampProviderClock(m, storedMatchById.get(m.id), nowMs) : m
  );

  const nextPlayers = [...input.players];
  const nextPlayerPrices: Record<string, PersistedPlayerPrice> = {
    ...input.playerPrices,
  };
  const playerIndexById = new Map<string, number>();
  // Reverse index for the roster identity lookup. Each player is filed under every
  // value that can make that lookup's predicate true: its id, trimmed name,
  // trimmed-lowercase name/englishName, and normalized identity keys. The lowest
  // passing index among the looked-up buckets therefore equals the first match of
  // a full scan. Keys are only ever added; a stale key yields a candidate that
  // fails the predicate.
  const playerIndicesByKey = new Map<string, number[]>();
  const addIndexKey = (key: string, index: number) => {
    const bucket = playerIndicesByKey.get(key);
    if (bucket) bucket.push(index);
    else playerIndicesByKey.set(key, [index]);
  };
  const indexPlayerIdentity = (p: Player, index: number) => {
    if (p.id.startsWith("pitch-")) return;
    const trimmedName = (p.name || "").trim();
    addIndexKey(`id:${p.id}`, index);
    addIndexKey(`nm:${trimmedName}`, index);
    addIndexKey(`lc:${trimmedName.toLowerCase()}`, index);
    if (p.englishName) {
      addIndexKey(`lc:${p.englishName.trim().toLowerCase()}`, index);
    }
    for (const key of collectPlayerIdentityKeys(p)) {
      addIndexKey(`nk:${key}`, index);
    }
  };
  for (let i = 0; i < nextPlayers.length; i++) {
    const p = nextPlayers[i];
    if (!p.id.startsWith("pitch-") && !playerIndexById.has(p.id)) {
      playerIndexById.set(p.id, i);
    }
    indexPlayerIdentity(p, i);
  }
  /**
   * Lowest index whose player passes `isMatch`, among players that could match
   * `doesIdentityMatchPlayer(p, incomingId, rawName)` or `p.name.trim() === canonicalName`
   * (mirrors the id prefix and name rules in `src/lib/lineupStatus.ts`).
   */
  const findLowestIdentityMatchIndex = (
    incomingId: string | undefined,
    rawName: string,
    canonicalName: string,
    isMatch: (p: Player) => boolean
  ): number => {
    const keys = [`nm:${canonicalName}`];
    if (incomingId) {
      keys.push(
        `id:${incomingId}`,
        `id:api-p-${incomingId}`,
        `id:af-p-${incomingId}`
      );
      if (incomingId.startsWith("api-p-")) {
        keys.push(`id:${incomingId.slice("api-p-".length)}`);
      }
      if (incomingId.startsWith("af-p-")) {
        keys.push(`id:${incomingId.slice("af-p-".length)}`);
      }
    }
    const nameLower = rawName.trim().toLowerCase();
    if (nameLower) {
      keys.push(`lc:${nameLower}`);
      // The candidate's own keys plus its dictionary entry's keys cover both
      // branches of `doesPlayerNameMatch`.
      for (const key of collectPlayerIdentityKeys({ name: rawName })) {
        keys.push(`nk:${key}`);
      }
    }
    let lowest = -1;
    for (const key of keys) {
      const bucket = playerIndicesByKey.get(key);
      if (!bucket) continue;
      for (const i of bucket) {
        if ((lowest === -1 || i < lowest) && isMatch(nextPlayers[i])) {
          lowest = i;
        }
      }
    }
    return lowest;
  };
  let playersChanged = false;

  const realMatchById = new Map(
    [...input.matches, ...incomingMatches]
      .filter(isApiBackedMatch)
      .map((m) => [m.id, m] as const)
  );
  /** A player listed in two real matches follows the running one, else the first one. */
  const shouldFollowRealMatch = (currentMatchId: string, match: Match): boolean => {
    const current = realMatchById.get(currentMatchId);
    return !current || (resolveMatchClock(match).isLive && !resolveMatchClock(current).isLive);
  };
  const isListedBy = ({ lineup = [], bench = [] }: TeamInfo, player: Player): boolean =>
    [...lineup, ...bench].some(({ id, externalId, name }) =>
      doesIdentityMatchPlayer(player, id ?? externalId, name)
    );
  /** Lineup entries of real matches by match id and player index. */
  const realEntries = new Map<string, Map<number, ApiLineupPlayer>>();

  const normalizeRole = (rawPos?: string): Position => {
    return normalizeDetailedPosition(rawPos);
  };

  for (const match of incomingMatches) {
    const isAMatch = isNationalTeamMatch(match);
    const isRealApiFixture = isApiBackedMatch(match);
    const matchClock = resolveMatchClock(match);
    const allowLineupEvents =
      !matchClock.isUpcoming &&
      match.providerMode !== "SCORE_ONLY" &&
      !match.usesDummyLineup;
    const sides: TeamInfo[] = [match.homeTeam, match.awayTeam].filter(Boolean);
    const matchedRosterPlayerIndices = new Set<number>();
    const entries = new Map<number, ApiLineupPlayer>();
    if (isRealApiFixture) realEntries.set(match.id, entries);
    // Statistics count only for a running or finished match with its own lineup.
    const addEntry = (index: number, item: ApiLineupPlayer) =>
      entries.set(index, allowLineupEvents ? item : { name: item.name });

    for (const team of sides) {
      const rosterItems = [
        ...(Array.isArray(team.lineup) ? team.lineup : []),
        ...(Array.isArray(team.bench) ? team.bench : []),
      ];

      rosterItems.forEach((item, idx) => {
        if (!item || !item.name) return;
        const rawName = item.name.trim();
        const itemIdStr = item.id !== undefined ? String(item.id).trim() : "";
        const extIdStr =
          item.externalId !== undefined ? String(item.externalId).trim() : "";
        const canonicalNames = canonicalizeIncomingPlayerNames({
          id: itemIdStr || extIdStr || undefined,
          name: rawName,
          englishName: rawName,
        });

        const incomingId = itemIdStr || extIdStr || undefined;
        const listedBasePrice =
          typeof item.basePrice === "number" &&
          Number.isFinite(item.basePrice) &&
          item.basePrice > 0
            ? roundToTen(item.basePrice)
            : undefined;
        const oppositeTeam =
          team === match.homeTeam ? match.awayTeam : match.homeTeam;
        const isEligibleMatch = (p: Player): boolean => {
          if (p.id.startsWith("pitch-")) return false;
          if (incomingId && hasConflictingAuthoritativeIds(p.id, incomingId)) {
            return false;
          }
          // A namesake on the other side; without one there, the player has changed clubs.
          return !(
            doesPlayerBelongToTeam(p, oppositeTeam, isAMatch) &&
            !doesPlayerBelongToTeam(p, team, isAMatch) &&
            (p.matchId === match.id || isListedBy(oppositeTeam, p))
          );
        };

        let existingIdx = -1;
        if (incomingId) {
          const directCandidates = [
            incomingId,
            `api-p-${incomingId}`,
            `af-p-${incomingId}`,
          ];
          for (const cid of directCandidates) {
            const hitIdx = playerIndexById.get(cid);
            if (hitIdx !== undefined && isEligibleMatch(nextPlayers[hitIdx])) {
              existingIdx = hitIdx;
              break;
            }
          }
        }
        if (existingIdx === -1) {
          existingIdx = findLowestIdentityMatchIndex(
            incomingId,
            rawName,
            canonicalNames.name,
            (p) => {
              if (!isEligibleMatch(p)) return false;
              if (doesIdentityMatchPlayer(p, incomingId, rawName)) {
                return true;
              }
              if (p.name.trim() === canonicalNames.name) return true;
              return false;
            }
          );
        }

        const resolvedNat = isAMatch
          ? resolveNationalTeamName(item.nationalTeam || team.name) ||
            item.nationalTeam ||
            team.name
          : resolveNationalTeamName(item.nationalTeam) ||
            item.nationalTeam ||
            "";

        if (existingIdx !== -1) {
          matchedRosterPlayerIndices.add(existingIdx);
          addEntry(existingIdx, item);
          // Existing store player: preserve currentPrice, priceHistory, marketSupply; update names & team/nationalTeam if changed
          const existing = nextPlayers[existingIdx];
          let updated = existing;

          // The server's stored listing price (`player_listings`) is authoritative;
          // it differs from the store only after a provisional listing was recomputed.
          if (
            listedBasePrice !== undefined &&
            isListablePlayerId(existing.id) &&
            existing.basePrice !== listedBasePrice
          ) {
            const tierCfg = getTierConfig(listedBasePrice);
            updated = {
              ...updated,
              basePrice: listedBasePrice,
              initialPrice: listedBasePrice,
              tier: tierCfg.tier,
              totalShares: tierCfg.totalShares,
              marketSupply: tierCfg.marketSupply,
            };
          }

          const shouldRebindToMatch =
            !isAMatch &&
            existing.matchId !== match.id &&
            (isRealApiFixture
              ? shouldFollowRealMatch(existing.matchId, match)
              : matchClock.isLive && Array.isArray(match.events));
          if (shouldRebindToMatch) {
            updated = { ...updated, matchId: match.id };
          }

          const existingCanonicalNames = canonicalizeIncomingPlayerNames({
            id: existing.id,
            name: existing.name,
            englishName: existing.englishName || canonicalNames.englishName,
          });
          if (
            existing.name !== existingCanonicalNames.name ||
            existing.englishName !== existingCanonicalNames.englishName
          ) {
            updated = {
              ...updated,
              name: existingCanonicalNames.name,
              englishName: existingCanonicalNames.englishName,
            };
          }

          if (resolvedNat && existing.nationalTeam !== resolvedNat) {
            updated = { ...updated, nationalTeam: resolvedNat };
          }

          if (!isAMatch) {
            const nextClubName = item.team?.trim() || team.name;
            const nextTeamShort = team.shortName || existing.teamShort;
            // Never pass match-scoped `team.color` (may be away clash alternate) as stored primary club color.
            const canonicalClubColor = resolveClubPrimaryColor({
              id: team.id || existing.teamId,
              name: nextClubName,
              shortName: nextTeamShort,
            });
            if (
              nextClubName &&
              !isNationalTeamInfo(team) &&
              (existing.teamName !== nextClubName ||
                existing.teamShort !== nextTeamShort ||
                existing.teamColor !== canonicalClubColor)
            ) {
              updated = {
                ...updated,
                teamId: team.id || existing.teamId,
                teamName: nextClubName,
                teamShort: nextTeamShort,
                teamColor: canonicalClubColor,
              };
            }
          } else if (
            item.team &&
            item.team.trim() !== team.name.trim() &&
            !resolveNationalTeamName(item.team)
          ) {
            const explicitClub = item.team.trim();
            if (existing.teamName !== explicitClub) {
              updated = {
                ...updated,
                teamName: explicitClub,
                teamColor: resolveClubPrimaryColor({ name: explicitClub }),
              };
            }
          }

          if (
            updated.matchId === match.id &&
            item.isCaptain !== undefined &&
            existing.isCaptain !== item.isCaptain
          ) {
            updated = { ...updated, isCaptain: item.isCaptain };
          }
          if (updated.matchId === match.id && !isRealApiFixture) {
            if (!allowLineupEvents) {
              const sanitizedExistingEvents = Array.isArray(updated.events)
                ? sanitizePersistedEvents(updated.events, false)
                : updated.events;
              const eventsHadBlockedCardOrSub =
                Array.isArray(updated.events) &&
                Array.isArray(sanitizedExistingEvents) &&
                sanitizedExistingEvents.length !== updated.events.length;
              if (
                existing.subInMinute !== undefined ||
                existing.subOutMinute !== undefined ||
                (existing.yellowCards ?? 0) !== 0 ||
                (existing.redCards ?? 0) !== 0 ||
                eventsHadBlockedCardOrSub
              ) {
                updated = {
                  ...updated,
                  subInMinute: undefined,
                  subOutMinute: undefined,
                  yellowCards: 0,
                  redCards: 0,
                  ...(eventsHadBlockedCardOrSub
                    ? { events: sanitizedExistingEvents }
                    : {}),
                  stats: {
                    ...updated.stats,
                    yellowCards: 0,
                    redCards: 0,
                  },
                };
              }
            } else {
              if (
                typeof item.subInMinute === "number" &&
                item.subInMinute >= 1 &&
                existing.subInMinute !== item.subInMinute
              ) {
                updated = { ...updated, subInMinute: item.subInMinute };
              }
              if (
                typeof item.subOutMinute === "number" &&
                item.subOutMinute >= 1 &&
                existing.subOutMinute !== item.subOutMinute
              ) {
                updated = { ...updated, subOutMinute: item.subOutMinute };
              }
              if (
                typeof item.yellowCards === "number" &&
                item.yellowCards > 0 &&
                existing.yellowCards !== item.yellowCards
              ) {
                updated = { ...updated, yellowCards: item.yellowCards };
              }
              if (
                typeof item.redCards === "number" &&
                item.redCards > 0 &&
                existing.redCards !== item.redCards
              ) {
                updated = { ...updated, redCards: item.redCards };
              }
              const nextRealStats: Player["stats"] = {
                ...updated.stats,
                ...(typeof item.rating === "number"
                  ? { rating: item.rating }
                  : {}),
                ...(typeof item.minutesPlayed === "number"
                  ? { minutesPlayed: item.minutesPlayed }
                  : {}),
                ...(typeof item.goals === "number"
                  ? { goals: item.goals }
                  : {}),
                ...(typeof item.assists === "number"
                  ? { assists: item.assists }
                  : {}),
                ...(typeof item.shotsTotal === "number"
                  ? { shotsTotal: item.shotsTotal }
                  : {}),
                ...(typeof item.shotsOnTarget === "number"
                  ? { shotsOnTarget: item.shotsOnTarget }
                  : {}),
                ...(typeof item.passesTotal === "number"
                  ? { passesTotal: item.passesTotal }
                  : {}),
                ...(typeof item.passAccuracy === "number"
                  ? { passAccuracy: item.passAccuracy }
                  : {}),
                ...(typeof item.keyPasses === "number"
                  ? { keyPasses: item.keyPasses }
                  : {}),
                ...(typeof item.tackles === "number"
                  ? { tackles: item.tackles }
                  : {}),
                ...(typeof item.interceptions === "number"
                  ? { interceptions: item.interceptions }
                  : {}),
                ...(typeof item.blocks === "number"
                  ? { blocks: item.blocks }
                  : {}),
                ...(typeof item.dribblesAttempted === "number"
                  ? { dribblesAttempted: item.dribblesAttempted }
                  : {}),
                ...(typeof item.dribblesSuccess === "number"
                  ? { dribblesSuccess: item.dribblesSuccess }
                  : {}),
                ...(typeof item.duelsTotal === "number"
                  ? { duelsTotal: item.duelsTotal }
                  : {}),
                ...(typeof item.duelsWon === "number"
                  ? { duelsWon: item.duelsWon }
                  : {}),
                ...(typeof item.saves === "number"
                  ? { saves: item.saves }
                  : {}),
                ...(typeof item.goalsConceded === "number"
                  ? { goalsConceded: item.goalsConceded }
                  : {}),
              };
              if (!shallowEqualPlayerStats(nextRealStats, updated.stats)) {
                updated = { ...updated, stats: nextRealStats };
              }
            }
          }

          if (updated !== existing) {
            nextPlayers[existingIdx] = updated;
            if (
              updated.name !== existing.name ||
              updated.englishName !== existing.englishName
            ) {
              indexPlayerIdentity(updated, existingIdx);
            }
            playersChanged = true;
          }
          return;
        }

        // New player: dynamically list in store using getTierConfig(basePrice) & merge with persisted playerPrices
        const position = normalizeRole(
          typeof item.position === "string" ? item.position : "MF"
        );
        const newId = buildCanonicalLineupPlayerId(item, team.id, idx);

        const basePrice =
          listedBasePrice ??
          computeAutoBasePrice(
            position,
            match.leagueId,
            item.age,
            `${newId}-${rawName}`
          );
        const tierCfg = getTierConfig(basePrice);
        const savedPrice = isRealApiFixture ? undefined : nextPlayerPrices[newId];
        const openPrice = clampToPriceLimit(
          savedPrice?.openPrice ?? basePrice,
          basePrice
        );

        const resolvedStatus = matchClock.status;
        const curMin = matchClock.isUpcoming
          ? 0
          : Math.min(90, Math.max(0, matchClock.minute));
        const initialEvents =
          savedPrice?.events && savedPrice.events.length > 0
            ? sanitizeSimulatedTickEvents(
                sanitizePersistedEvents(
                  normalizeMatchEvents(savedPrice.events, newId, position),
                  allowLineupEvents && !Array.isArray(match.events)
                ),
                newId,
                position
              )
            : [];

        const derived = derivePlayerMarketData({
          playerId: newId,
          openPrice,
          basePrice,
          events: initialEvents,
          currentMinute: curMin,
          matchStatus: resolvedStatus,
        });

        const clubName = !isAMatch
          ? item.team?.trim() || team.name
          : item.team && item.team.trim() !== team.name.trim()
          ? item.team.trim()
          : team.name;

        const newListedPlayer: Player = {
          id: newId,
          name: canonicalNames.name,
          englishName: canonicalNames.englishName,
          nationalTeam: resolvedNat || (isAMatch ? team.name : "기타"),
          matchId: match.id,
          teamId: team.id,
          teamName: clubName,
          teamShort: team.shortName,
          teamColor: resolveClubPrimaryColor({
            id: team.id,
            name: clubName,
            shortName: team.shortName,
          }),
          position,
          backNumber: item.shirtNumber ?? (idx % 25) + 1,
          tier: tierCfg.tier,
          totalShares: tierCfg.totalShares,
          marketSupply: tierCfg.marketSupply,
          basePrice,
          openPrice: derived.openPrice,
          closePrice: derived.closePrice,
          initialPrice: basePrice,
          currentPrice: derived.currentPrice,
          previousPrice: derived.previousPrice,
          highPrice: derived.highPrice,
          lowPrice: derived.lowPrice,
          volume: derived.volume,
          events: derived.events,
          priceHistory: derived.priceHistory,
          lastEvent: {
            text:
              tierCfg.tier === "C"
                ? "⚡ 원더키드 신규 상장 · 실시간 라인업 연동"
                : "📋 실시간 라인업 자동 상장 종목",
            sentiment: "positive",
            minute: match.minute ?? 0,
          },
          stats: {
            rating: item.rating ?? 7.3,
            goals: allowLineupEvents ? item.goals ?? 0 : 0,
            assists: allowLineupEvents ? item.assists ?? 0 : 0,
            shotsOnTarget: allowLineupEvents ? item.shotsOnTarget ?? 0 : 0,
            keyPasses: allowLineupEvents ? item.keyPasses ?? 0 : 0,
            ...(allowLineupEvents && typeof item.shotsTotal === "number"
              ? { shotsTotal: item.shotsTotal }
              : {}),
            ...(allowLineupEvents && typeof item.passesTotal === "number"
              ? { passesTotal: item.passesTotal }
              : {}),
            ...(allowLineupEvents && typeof item.passAccuracy === "number"
              ? { passAccuracy: item.passAccuracy }
              : {}),
            ...(allowLineupEvents && typeof item.minutesPlayed === "number"
              ? { minutesPlayed: item.minutesPlayed }
              : {}),
            ...(allowLineupEvents && typeof item.tackles === "number"
              ? { tackles: item.tackles }
              : {}),
            ...(allowLineupEvents && typeof item.interceptions === "number"
              ? { interceptions: item.interceptions }
              : {}),
            ...(allowLineupEvents && typeof item.blocks === "number"
              ? { blocks: item.blocks }
              : {}),
            ...(allowLineupEvents && typeof item.dribblesAttempted === "number"
              ? { dribblesAttempted: item.dribblesAttempted }
              : {}),
            ...(allowLineupEvents && typeof item.dribblesSuccess === "number"
              ? { dribblesSuccess: item.dribblesSuccess }
              : {}),
            ...(allowLineupEvents && typeof item.duelsTotal === "number"
              ? { duelsTotal: item.duelsTotal }
              : {}),
            ...(allowLineupEvents && typeof item.duelsWon === "number"
              ? { duelsWon: item.duelsWon }
              : {}),
            ...(allowLineupEvents && typeof item.saves === "number"
              ? { saves: item.saves }
              : {}),
            ...(allowLineupEvents && typeof item.goalsConceded === "number"
              ? { goalsConceded: item.goalsConceded }
              : {}),
            ...(allowLineupEvents &&
            typeof item.yellowCards === "number" &&
            item.yellowCards > 0
              ? { yellowCards: item.yellowCards }
              : {}),
            ...(allowLineupEvents &&
            typeof item.redCards === "number" &&
            item.redCards > 0
              ? { redCards: item.redCards }
              : {}),
          },
          ...(item.isCaptain !== undefined ? { isCaptain: item.isCaptain } : {}),
          ...(allowLineupEvents &&
          typeof item.subInMinute === "number" &&
          item.subInMinute >= 1
            ? { subInMinute: item.subInMinute }
            : {}),
          ...(allowLineupEvents &&
          typeof item.subOutMinute === "number" &&
          item.subOutMinute >= 1
            ? { subOutMinute: item.subOutMinute }
            : {}),
          ...(allowLineupEvents &&
          typeof item.yellowCards === "number" &&
          item.yellowCards > 0
            ? { yellowCards: item.yellowCards }
            : {}),
          ...(allowLineupEvents &&
          typeof item.redCards === "number" &&
          item.redCards > 0
            ? { redCards: item.redCards }
            : {}),
        };

        playerIndexById.set(newId, nextPlayers.length);
        matchedRosterPlayerIndices.add(nextPlayers.length);
        addEntry(nextPlayers.length, item);
        indexPlayerIdentity(newListedPlayer, nextPlayers.length);
        nextPlayers.push(newListedPlayer);
        if (!isRealApiFixture) nextPlayerPrices[newId] = toPersistedPlayerPrice(derived);
        playersChanged = true;
      });
    }

    // Bind the events of a demo match (goals, assists, cards, substitutions) idempotently to its players
    if (
      !isRealApiFixture &&
      !matchClock.isUpcoming &&
      Array.isArray(match.events) &&
      match.events.length > 0
    ) {
      const expandedEvents = match.events.flatMap((ev) => {
        if (ev.type === "SUB") {
          const pairs: NonNullable<typeof match.events> = [];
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
        }
        return [ev];
      });

      const homeTeamKey = canonicalizeTeamKey(match.homeTeam);
      const awayTeamKey = canonicalizeTeamKey(match.awayTeam);
      const matchPlayerIndexSet = new Set<number>();
      const matchPlayerIndices: number[] = [];
      for (let i = 0; i < nextPlayers.length; i++) {
        const p = nextPlayers[i];
        if (!p.id.startsWith("pitch-") && p.matchId === match.id) {
          matchPlayerIndexSet.add(i);
          matchPlayerIndices.push(i);
        }
      }
      for (const idx of matchedRosterPlayerIndices) {
        if (
          !matchPlayerIndexSet.has(idx) &&
          nextPlayers[idx] &&
          !nextPlayers[idx].id.startsWith("pitch-")
        ) {
          matchPlayerIndexSet.add(idx);
          matchPlayerIndices.push(idx);
        }
      }

      for (const ev of expandedEvents) {
        if (
          typeof ev.minute !== "number" ||
          !Number.isFinite(ev.minute) ||
          ev.minute < 1
        ) {
          continue;
        }
        const isSimulatedOrEstimated =
          ev.source === "SIMULATED" ||
          ev.estimated === true ||
          ev.metadata?.estimated === true;
        if (
          (isSimulatedOrEstimated || !allowLineupEvents) &&
          (ev.type === "SUB_IN" ||
            ev.type === "SUB_OUT" ||
            ev.type === "YELLOW_CARD" ||
            ev.type === "RED_CARD")
        ) {
          continue;
        }

        const evIdStr = ev.playerId ? String(ev.playerId).trim() : "";
        const evTeamKey = ev.teamName
          ? canonicalizeTeamKey({ id: "", name: ev.teamName, shortName: "" })
          : "";
        const evTeamSide: "HOME" | "AWAY" | undefined =
          evTeamKey && evTeamKey !== "UNKNOWN" && homeTeamKey !== awayTeamKey
            ? evTeamKey === homeTeamKey
              ? "HOME"
              : evTeamKey === awayTeamKey
              ? "AWAY"
              : undefined
            : undefined;

        let targetIdx = -1;
        for (const candidateIdx of matchPlayerIndices) {
          const p = nextPlayers[candidateIdx];
          if (evTeamSide) {
            const ownTeam =
              evTeamSide === "HOME" ? match.homeTeam : match.awayTeam;
            const oppTeam =
              evTeamSide === "HOME" ? match.awayTeam : match.homeTeam;
            if (
              doesPlayerBelongToTeam(p, oppTeam, isAMatch) &&
              !doesPlayerBelongToTeam(p, ownTeam, isAMatch)
            ) {
              continue;
            }
          }
          if (
            doesIdentityMatchPlayer(p, evIdStr || undefined, ev.playerName)
          ) {
            targetIdx = candidateIdx;
            break;
          }
        }

        if (targetIdx === -1) continue;

        const target = nextPlayers[targetIdx];
        const minute = clampMatchEventMinute(ev.minute);

        if (ev.type === "SUB_IN" || ev.type === "SUB_OUT") {
          const alreadySubbed =
            (ev.type === "SUB_IN" && target.subInMinute === minute) ||
            (ev.type === "SUB_OUT" && target.subOutMinute === minute);
          if (alreadySubbed) continue;

          const updatedPlayer: Player = {
            ...target,
            ...(ev.type === "SUB_IN"
              ? {
                  subInMinute:
                    target.subInMinute === undefined
                      ? minute
                      : Math.min(target.subInMinute, minute),
                }
              : {
                  subOutMinute:
                    target.subOutMinute === undefined
                      ? minute
                      : Math.max(target.subOutMinute, minute),
                }),
            lastEvent: {
              text:
                ev.type === "SUB_IN"
                  ? `🔄 ${minute}' 교체 투입`
                  : `🔄 ${minute}' 교체 아웃`,
              sentiment: "neutral",
              minute,
            },
          };
          nextPlayers[targetIdx] = updatedPlayer;
          playersChanged = true;
          continue;
        }

        const normalizedType =
          ev.type === "YELLOW_CARD" || ev.type === "RED_CARD"
            ? ev.type
            : normalizeMatchEventType(ev.type, 0, target.position);
        const existingEvents = target.events ?? [];
        // Compare provider minutes: a stored event may sit on a moved minute.
        const alreadyApplied = existingEvents.some(
          (e) => eventOriginalMinute(e) === minute && e.type === normalizedType
        );
        if (alreadyApplied) continue;

        const basePrice = roundToTen(
          target.basePrice ?? target.initialPrice ?? 10000
        );
        const openPrice = clampToPriceLimit(
          target.openPrice ?? target.priceHistory[0]?.price ?? basePrice,
          basePrice
        );

        const spec =
          SYNC_MATCH_EVENT_SPEC[
            normalizedType as keyof typeof SYNC_MATCH_EVENT_SPEC
          ] ?? SYNC_MATCH_EVENT_SPEC.GOAL;
        const impactPct = Number(
          (spec.baseRate * 100).toFixed(1)
        );

        const newMatchEvent: MatchEvent = {
          id: ev.id || `ev-${target.id}-${minute}-${normalizedType}`,
          playerId: target.id,
          minute,
          type: normalizedType,
          description: spec.description,
          priceImpactPercent: impactPct,
          source: ev.source ?? "REAL",
        };

        // One event per minute, or the engine keeps only the last of a minute.
        const nextEvents = normalizeMatchEvents(
          assignDistinctEventMinutes([...existingEvents, newMatchEvent]),
          target.id,
          target.position
        );
        const derived = derivePlayerMarketData({
          playerId: target.id,
          openPrice,
          basePrice,
          events: nextEvents,
          currentMinute: Math.max(minute, match.minute ?? minute),
          matchStatus: match.status,
        });

        const nextStats = { ...target.stats };
        if (ev.type === "GOAL") {
          nextStats.goals += 1;
          nextStats.shotsOnTarget += 1;
          nextStats.rating = Number(
            Math.min(9.9, nextStats.rating + 0.4).toFixed(1)
          );
        } else if (ev.type === "ASSIST") {
          nextStats.assists += 1;
          nextStats.keyPasses += 1;
          nextStats.rating = Number(
            Math.min(9.9, nextStats.rating + 0.3).toFixed(1)
          );
        } else if (ev.type === "YELLOW_CARD") {
          const yellowEventCount = nextEvents.filter(
            (e) => e.type === "YELLOW_CARD" && e.source !== "SIMULATED"
          ).length;
          nextStats.yellowCards = Math.max(
            nextStats.yellowCards ?? target.yellowCards ?? 0,
            yellowEventCount
          );
          nextStats.rating = Number(
            Math.max(4.5, nextStats.rating - 0.2).toFixed(1)
          );
        } else if (ev.type === "RED_CARD") {
          const redEventCount = nextEvents.filter(
            (e) => e.type === "RED_CARD" && e.source !== "SIMULATED"
          ).length;
          nextStats.redCards = Math.max(
            nextStats.redCards ?? target.redCards ?? 0,
            redEventCount
          );
          nextStats.rating = Number(
            Math.max(3.5, nextStats.rating - 0.8).toFixed(1)
          );
        }

        const updatedPlayer: Player = {
          ...target,
          openPrice: derived.openPrice,
          ...(derived.closePrice !== undefined
            ? { closePrice: derived.closePrice }
            : {}),
          previousPrice: derived.previousPrice,
          currentPrice: derived.currentPrice,
          highPrice: derived.highPrice,
          lowPrice: derived.lowPrice,
          volume: derived.volume,
          events: derived.events,
          priceHistory: derived.priceHistory,
          ...(ev.type === "YELLOW_CARD"
            ? { yellowCards: nextStats.yellowCards }
            : {}),
          ...(ev.type === "RED_CARD" ? { redCards: nextStats.redCards } : {}),
          lastEvent: {
            text: `${spec.bannerIcon} ${minute}' ${spec.bannerSuffix}`,
            sentiment: spec.sentiment,
            minute,
          },
          stats: nextStats,
        };

        nextPlayers[targetIdx] = updatedPlayer;
        nextPlayerPrices[updatedPlayer.id] = toPersistedPlayerPrice(derived);
        playersChanged = true;
      }
    }
  }

  // Merge incomingMatches into state.matches through a single deduplicated path
  // so live API fixtures supersede local mock duplicates for the same canonical match
  // without letting past/future date views clobber today's live fixtures.
  const todayStr = input.todayStr ?? toKstDateStr(new Date());
  const existingMatchMap = new Map(
    input.matches.map((m) => [m.id, m] as const)
  );
  const existingIdsByPairKey = new Map<string, Set<string>>();
  const registerPairKey = (match: Match) => {
    const pk = getCanonicalTeamPairKey(match);
    const bucket = existingIdsByPairKey.get(pk);
    if (bucket) bucket.add(match.id);
    else existingIdsByPairKey.set(pk, new Set([match.id]));
  };
  for (const m of input.matches) {
    registerPairKey(m);
  }
  const replacedIdMap = new Map<string, string>();
  let matchesChanged = false;
  for (const received of incomingMatches) {
    const prev = existingMatchMap.get(received.id);
    const inc = prev ? keepPricingData(received, prev) : received;
    if (!prev) {
      const pairKey = getCanonicalTeamPairKey(inc);
      const candidateIds = existingIdsByPairKey.get(pairKey);
      if (isApiBackedMatch(inc)) {
        let mergedInc = inc;
        if (candidateIds) {
          for (const existingId of Array.from(candidateIds)) {
            const existingMatch = existingMatchMap.get(existingId);
            if (
              existingMatch &&
              !isApiBackedMatch(existingMatch) &&
              isSameMatchFixture(existingMatch, inc, todayStr)
            ) {
              mergedInc = enrichMatchFromFixture(mergedInc, existingMatch);
              existingMatchMap.delete(existingId);
              candidateIds.delete(existingId);
              replacedIdMap.set(existingId, mergedInc.id);
            }
          }
        }
        existingMatchMap.set(mergedInc.id, mergedInc);
        registerPairKey(mergedInc);
      } else {
        let mergedIntoExistingApi = false;
        if (candidateIds) {
          for (const existingId of Array.from(candidateIds)) {
            const existingMatch = existingMatchMap.get(existingId);
            if (
              existingMatch &&
              isApiBackedMatch(existingMatch) &&
              isSameMatchFixture(existingMatch, inc, todayStr)
            ) {
              existingMatchMap.set(
                existingId,
                enrichMatchFromFixture(existingMatch, inc)
              );
              replacedIdMap.set(inc.id, existingId);
              mergedIntoExistingApi = true;
              break;
            }
          }
        }
        if (!mergedIntoExistingApi) {
          existingMatchMap.set(inc.id, inc);
          registerPairKey(inc);
        }
      }
      matchesChanged = true;
    } else {
      const incomingIsApi = isApiBackedMatch(inc);
      // Preserve today's live local mock fixture when a past/future date view
      // syncs a date-shifted (FT/UPCOMING) fallback copy sharing the same ID.
      if (
        !incomingIsApi &&
        prev.dateKey === "TODAY" &&
        resolveMatchClock(prev).isLive &&
        !resolveMatchClock(inc).isLive
      ) {
        continue;
      }
      const nextMinute = incomingIsApi
        ? inc.minute ?? prev.minute
        : inc.status === "FT"
        ? 90
        : prev.status === inc.status
        ? prev.minute ?? inc.minute
        : inc.minute ?? prev.minute;
      const nextHomeScore = incomingIsApi
        ? inc.homeTeam.score ?? prev.homeTeam.score
        : prev.status === inc.status
        ? prev.homeTeam.score ?? inc.homeTeam.score
        : inc.homeTeam.score ?? prev.homeTeam.score;
      const nextAwayScore = incomingIsApi
        ? inc.awayTeam.score ?? prev.awayTeam.score
        : prev.status === inc.status
        ? prev.awayTeam.score ?? inc.awayTeam.score
        : inc.awayTeam.score ?? prev.awayTeam.score;

      if (
        prev.isInternational !== inc.isInternational ||
        prev.status !== inc.status ||
        prev.rawStatus !== inc.rawStatus ||
        prev.minute !== nextMinute ||
        prev.clockSyncedAtMs !== inc.clockSyncedAtMs ||
        prev.isScoreSettling !== inc.isScoreSettling ||
        (!prev.detailFetched && inc.detailFetched) ||
        prev.homeTeam.score !== nextHomeScore ||
        prev.awayTeam.score !== nextAwayScore ||
        (inc.events?.length ?? 0) !== (prev.events?.length ?? 0) ||
        (!prev.homeTeam.lineup && inc.homeTeam.lineup) ||
        (!prev.awayTeam.lineup && inc.awayTeam.lineup) ||
        (incomingIsApi && hasDetailChange(inc, prev))
      ) {
        existingMatchMap.set(
          inc.id,
          enrichMatchFromFixture(
            {
              ...inc,
              minute: nextMinute,
              homeTeam: {
                ...inc.homeTeam,
                score: nextHomeScore,
              },
              awayTeam: {
                ...inc.awayTeam,
                score: nextAwayScore,
              },
            },
            prev
          )
        );
        matchesChanged = true;
      }
    }
  }

  if (replacedIdMap.size > 0) {
    for (let i = 0; i < nextPlayers.length; i++) {
      const remappedMatchId = replacedIdMap.get(nextPlayers[i].matchId);
      if (remappedMatchId) {
        nextPlayers[i] = { ...nextPlayers[i], matchId: remappedMatchId };
        playersChanged = true;
      }
    }
  }

  const nextMatches = matchesChanged
    ? Array.from(existingMatchMap.values())
    : input.matches;

  // Real matches: prices, statistics, and cards follow from the merged match.
  const priceInMatch = createRealMatchPricing(nowMs);
  nextPlayers.forEach((player, index) => {
    const match = resolveMatchForPlayerView({
      player,
      storeMatches: nextMatches,
      belongsToMatch: doesPlayerBelongToMatch,
    });
    if (!match || !isApiBackedMatch(match)) return;
    const isSettled =
      player === input.players[index] &&
      player.pricedMatchId === match.id &&
      match === storedMatchById.get(match.id);
    if (isSettled) return;
    const saved = nextPlayerPrices[player.id];
    const priced = priceInMatch(player, match, saved, realEntries.get(match.id)?.get(index));
    if (priced.player === input.players[index] && priced.saved === saved) return;
    nextPlayers[index] = priced.player;
    nextPlayerPrices[player.id] = priced.saved;
    playersChanged = true;
  });

  if (!playersChanged && !matchesChanged) {
    return null;
  }

  const nextTodayMatches = matchesChanged
    ? deduplicateMatches(
        input.todayMatches.map((tm) =>
          resolveSyncedMatch(tm, nextMatches, todayStr)
        ),
        todayStr
      )
    : input.todayMatches;
  const nextActiveMatchContext = matchesChanged
    ? syncActiveMatchContext(
        input.activeMatchContext,
        nextMatches,
        replacedIdMap
      )
    : input.activeMatchContext;

  return {
    ...(playersChanged
      ? { players: nextPlayers, playerPrices: nextPlayerPrices }
      : {}),
    ...(matchesChanged
      ? {
          matches: nextMatches,
          todayMatches: nextTodayMatches,
          activeMatchContext: nextActiveMatchContext,
        }
      : {}),
  };
}
