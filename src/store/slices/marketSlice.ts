import type { StateCreator } from "zustand";
import {
  buildActiveMatchContext,
  normalizeDetailedPosition,
  type ChartEventType,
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
  evaluateSimulatedTickEvent,
  mergeSimulatedTickEvents,
  sanitizeSimulatedTickEvents,
} from "../../lib/marketTick.ts";
import {
  canonicalizeTeamKey,
  deduplicateMatches,
  enrichMatchFromFixture,
  getCanonicalTeamPairKey,
  isApiBackedMatch,
  isSameMatchFixture,
  resolveFetchedMatchesForDate,
  resolveMatchClock,
  resolveMatchForPlayerView,
  resolveSyncedMatch,
  syncActiveMatchContext,
  toLocalDateStr,
} from "../../lib/matchSync.ts";
import {
  canonicalizeIncomingPlayerNames,
  formatPlayerDisplayName,
} from "../../lib/playerDisplayName.ts";
import {
  clampMatchEventMinute,
  clampToPriceLimit,
  cleanEventDescription,
  derivePlayerMarketData,
  isNegativeEventType,
  normalizeMatchEvents,
  normalizeMatchEventType,
  resolvePlayerMatchContext,
  roundToTen,
  sanitizeEventTypeForPosition,
} from "../../lib/priceEngine.ts";
import { WEIGHTS } from "../../lib/weights.ts";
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
import type { MarketSlice, TradeStoreState } from "./types.ts";

export const DEFAULT_EXPANDED_MATCH_IDS: readonly string[] = [
  "m-new-ars",
  "m-tot-ars",
  "m-mci-liv",
  "m-kor-jpn",
];

export interface MarketSliceDeps {
  initialMatches: Match[];
  initialPlayers: Player[];
  initialExpandedMatchIds?: readonly string[];
}

export function createMarketSlice(
  deps: MarketSliceDeps
): StateCreator<TradeStoreState, [], [], MarketSlice> {
  const { initialMatches, initialPlayers, initialExpandedMatchIds } = deps;
  let inFlightTodayMatchesPromise: Promise<void> | null = null;

  return (set, get) => ({
    matches: initialMatches,
    todayMatches: [],
    isLoadingTodayMatches: true,
    hasFetchedTodayMatches: false,
    players: initialPlayers,
    playerPrices: {},
    activeTab: "MATCHES",
    expandedMatchIds: [...(initialExpandedMatchIds ?? DEFAULT_EXPANDED_MATCH_IDS)],
    activeMatchContext: null,

    setActiveTab: (tab) => set({ activeTab: tab }),

    toggleExpandMatch: (matchId) => {
      const { expandedMatchIds } = get();
      if (expandedMatchIds.includes(matchId)) {
        set({
          expandedMatchIds: expandedMatchIds.filter((id) => id !== matchId),
        });
      } else {
        set({ expandedMatchIds: [...expandedMatchIds, matchId] });
      }
    },

    selectPlayer: (player, matchContext = null) => {
      // Resolve against the canonical stored record (which may be bound to a
      // different matchId than the clicked copy) so the context always matches
      // the fixture that drives this player's quote.
      const resolvedId = get().ensurePlayerInStore(player);
      const { matches, todayMatches, players, holdings } = get();
      const storedPlayer = players.find((p) => p.id === resolvedId) ?? player;
      const pool = matches.length > 0 ? matches : todayMatches;
      const clickedMatchContext =
        matchContext ??
        (player.matchId && player.matchId !== storedPlayer.matchId
          ? (() => {
              const clickedMatch = pool.find((m) => m.id === player.matchId);
              return clickedMatch
                ? buildActiveMatchContext(clickedMatch)
                : null;
            })()
          : null);
      const effectiveContext =
        clickedMatchContext ?? holdings[resolvedId]?.matchContext ?? null;
      const resolvedMatch = resolveMatchForPlayerView({
        player: storedPlayer,
        storeMatches: pool,
        activeMatchContext: effectiveContext,
        belongsToMatch: doesPlayerBelongToMatch,
      });
      set({
        activeMatchContext: resolvedMatch
          ? buildActiveMatchContext(resolvedMatch)
          : effectiveContext,
      });
      return resolvedId;
    },

    ensurePlayerInStore: (newPlayer) => {
      const { players, playerPrices } = get();
      const canonicalNames = canonicalizeIncomingPlayerNames({
        id: newPlayer.id,
        name: newPlayer.name,
        englishName: newPlayer.englishName,
      });
      const existingIdx = players.findIndex(
        (p) =>
          p.id === newPlayer.id ||
          (!newPlayer.id.startsWith("pitch-") &&
            !p.id.startsWith("pitch-") &&
            !hasConflictingAuthoritativeIds(p.id, newPlayer.id) &&
            (p.name.trim() === newPlayer.name.trim() ||
              p.name.trim() === canonicalNames.name ||
              doesIdentityMatchPlayer(p, newPlayer.id, newPlayer.name)))
      );

      if (existingIdx !== -1) {
        // Existing player: never fabricate events or overwrite another match's state on click
        const existing = players[existingIdx];
        if (
          existing.matchId &&
          newPlayer.matchId &&
          existing.matchId !== newPlayer.matchId
        ) {
          return existing.id;
        }
        const incomingNat =
          resolveNationalTeamName(newPlayer.nationalTeam) ||
          newPlayer.nationalTeam ||
          existing.nationalTeam;
        const isIncomingNatTeam = isNationalTeamInfo({
          id: newPlayer.teamId,
          name: newPlayer.teamName,
          shortName: newPlayer.teamShort,
          color: newPlayer.teamColor,
        });

        const nextTeamName =
          !isIncomingNatTeam && newPlayer.teamName
            ? newPlayer.teamName
            : existing.teamName;
        const nextTeamId =
          !isIncomingNatTeam && newPlayer.teamId
            ? newPlayer.teamId
            : existing.teamId;
        const nextTeamShort =
          !isIncomingNatTeam && newPlayer.teamShort
            ? newPlayer.teamShort
            : existing.teamShort;
        const nextTeamColor =
          !isIncomingNatTeam && newPlayer.teamColor
            ? newPlayer.teamColor
            : existing.teamColor;

        const existingCanonicalNames = canonicalizeIncomingPlayerNames({
          id: existing.id,
          name: existing.name,
          englishName: existing.englishName || canonicalNames.englishName,
        });
        if (
          existing.name !== existingCanonicalNames.name ||
          existing.englishName !== existingCanonicalNames.englishName ||
          existing.teamName !== nextTeamName ||
          existing.teamId !== nextTeamId ||
          existing.nationalTeam !== incomingNat
        ) {
          const nextPlayers = [...players];
          nextPlayers[existingIdx] = {
            ...existing,
            name: existingCanonicalNames.name,
            englishName: existingCanonicalNames.englishName,
            teamName: nextTeamName,
            teamId: nextTeamId,
            teamShort: nextTeamShort,
            teamColor: nextTeamColor,
            nationalTeam: incomingNat,
          };
          set({ players: nextPlayers });
        }
        return existing.id;
      }

      const base = roundToTen(
        newPlayer.basePrice ?? newPlayer.initialPrice ?? 10000
      );
      const tierCfg = getTierConfig(base);
      const savedPrice = playerPrices[newPlayer.id];
      const openPrice = clampToPriceLimit(
        savedPrice?.openPrice ?? newPlayer.openPrice ?? base,
        base
      );

      const directMatch = get().matches.find((m) => m.id === newPlayer.matchId);
      const allowNewPlayerCardAndSub =
        !newPlayer.id.startsWith("pitch-") &&
        (!directMatch ||
          (!resolveMatchClock(directMatch).isUpcoming &&
            directMatch.providerMode !== "SCORE_ONLY" &&
            !directMatch.usesDummyLineup));

      // Clicking or listing a player must never synthesize or leak stale card/sub events.
      const useSavedEvents =
        !newPlayer.id.startsWith("pitch-") &&
        Boolean(savedPrice?.events && savedPrice.events.length > 0);
      const rawInitialEvents = useSavedEvents
        ? normalizeMatchEvents(
            savedPrice!.events!,
            newPlayer.id,
            newPlayer.position
          )
        : Array.isArray(newPlayer.events) && newPlayer.events.length > 0
        ? normalizeMatchEvents(
            newPlayer.events,
            newPlayer.id,
            newPlayer.position
          )
        : [];
      const allowInitialCardAndSub =
        allowNewPlayerCardAndSub &&
        !(useSavedEvents && directMatch && Array.isArray(directMatch.events));
      const initialEvents = sanitizePersistedEvents(
        rawInitialEvents,
        allowInitialCardAndSub
      );

      const ctx = resolvePlayerMatchContext(
        { ...newPlayer, events: initialEvents },
        get().matches
      );
      const derived = derivePlayerMarketData({
        playerId: newPlayer.id,
        // PRE fixtures quote the base price until kickoff
        openPrice: ctx.status === "UPCOMING" ? base : openPrice,
        basePrice: base,
        events: initialEvents,
        currentMinute: ctx.minute,
        matchStatus: ctx.status,
      });

      const normalized: Player = {
        ...newPlayer,
        name: canonicalNames.name,
        englishName: canonicalNames.englishName,
        nationalTeam:
          resolveNationalTeamName(newPlayer.nationalTeam) ||
          newPlayer.nationalTeam ||
          "",
        ...(!allowNewPlayerCardAndSub
          ? {
              subInMinute: undefined,
              subOutMinute: undefined,
              yellowCards: 0,
              redCards: 0,
              stats: {
                ...newPlayer.stats,
                yellowCards: 0,
                redCards: 0,
              },
            }
          : {}),
        tier: tierCfg.tier,
        totalShares: tierCfg.totalShares,
        marketSupply: tierCfg.marketSupply,
        basePrice: base,
        openPrice: derived.openPrice,
        ...(derived.closePrice !== undefined
          ? { closePrice: derived.closePrice }
          : {}),
        initialPrice: base,
        currentPrice: derived.currentPrice,
        previousPrice: derived.previousPrice,
        highPrice: derived.highPrice,
        lowPrice: derived.lowPrice,
        volume: derived.volume,
        events: derived.events,
        priceHistory: derived.priceHistory,
      };

      set({
        players: [...players, normalized],
        playerPrices: {
          ...playerPrices,
          [normalized.id]: toPersistedPlayerPrice(normalized),
        },
      });
      return normalized.id;
    },

    setTodayMatches: (matches) => {
      set({
        todayMatches: deduplicateMatches(matches, toLocalDateStr(new Date())),
        isLoadingTodayMatches: false,
        hasFetchedTodayMatches: true,
      });
    },

    fetchTodayMatches: async () => {
      if (inFlightTodayMatchesPromise) {
        return inFlightTodayMatchesPromise;
      }
      set({ isLoadingTodayMatches: true });

      const todayStr = toLocalDateStr(new Date());
      const fallbackMatches = get().matches;

      inFlightTodayMatchesPromise = fetch(
        `/api/matches?date=${encodeURIComponent(todayStr)}`,
        { cache: "no-store" }
      )
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          const resolved = resolveFetchedMatchesForDate({
            source: data?.source,
            matches: Array.isArray(data?.matches)
              ? (data.matches as Match[])
              : null,
            fallbackMatches,
            fixturePool: initialMatches,
            requestedDateStr: todayStr,
            todayStr,
          });
          get().syncPlayersFromMatches(resolved);
          const syncedToday = resolved.map((m) =>
            resolveSyncedMatch(m, get().matches, todayStr)
          );
          set({
            todayMatches: syncedToday,
            isLoadingTodayMatches: false,
            hasFetchedTodayMatches: true,
          });
        })
        .catch(() => {
          const fallbackToday = resolveFetchedMatchesForDate({
            source: "CLIENT_FALLBACK",
            matches: null,
            fallbackMatches,
            fixturePool: initialMatches,
            requestedDateStr: todayStr,
            todayStr,
          });
          get().syncPlayersFromMatches(fallbackToday);
          const syncedFallback = fallbackToday.map((m) =>
            resolveSyncedMatch(m, get().matches, todayStr)
          );
          set({
            todayMatches: syncedFallback,
            isLoadingTodayMatches: false,
            hasFetchedTodayMatches: true,
          });
        })
        .finally(() => {
          inFlightTodayMatchesPromise = null;
        });

      return inFlightTodayMatchesPromise;
    },

    syncPlayersFromMatches: (incomingMatches) => {
      if (!Array.isArray(incomingMatches) || incomingMatches.length === 0) {
        return;
      }

      const state = get();
      const nextPlayers = [...state.players];
      const nextPlayerPrices: Record<string, PersistedPlayerPrice> = {
        ...state.playerPrices,
      };
      const playerIndexById = new Map<string, number>();
      for (let i = 0; i < nextPlayers.length; i++) {
        const p = nextPlayers[i];
        if (!p.id.startsWith("pitch-") && !playerIndexById.has(p.id)) {
          playerIndexById.set(p.id, i);
        }
      }
      let playersChanged = false;

      const normalizeRole = (rawPos?: string): Position => {
        return normalizeDetailedPosition(rawPos);
      };

      for (const match of incomingMatches) {
        const isAMatch = isNationalTeamMatch(match);
        const matchClock = resolveMatchClock(match);
        const allowLineupEvents =
          !matchClock.isUpcoming &&
          match.providerMode !== "SCORE_ONLY" &&
          !match.usesDummyLineup;
        const sides: TeamInfo[] = [match.homeTeam, match.awayTeam].filter(
          Boolean
        );

        for (const team of sides) {
          const rosterItems = [
            ...(Array.isArray(team.lineup) ? team.lineup : []),
            ...(Array.isArray(team.bench) ? team.bench : []),
          ];

          rosterItems.forEach((item, idx) => {
            if (!item || !item.name) return;
            const rawName = item.name.trim();
            const itemIdStr =
              item.id !== undefined ? String(item.id).trim() : "";
            const extIdStr =
              item.externalId !== undefined
                ? String(item.externalId).trim()
                : "";
            const canonicalNames = canonicalizeIncomingPlayerNames({
              id: itemIdStr || extIdStr || undefined,
              name: rawName,
              englishName: rawName,
            });

            const incomingId = itemIdStr || extIdStr || undefined;
            const oppositeTeam =
              team === match.homeTeam ? match.awayTeam : match.homeTeam;
            const isEligibleMatch = (p: Player): boolean => {
              if (p.id.startsWith("pitch-")) return false;
              if (
                incomingId &&
                hasConflictingAuthoritativeIds(p.id, incomingId)
              ) {
                return false;
              }
              if (
                p.matchId === match.id &&
                doesPlayerBelongToTeam(p, oppositeTeam, isAMatch) &&
                !doesPlayerBelongToTeam(p, team, isAMatch)
              ) {
                return false;
              }
              return true;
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
                if (
                  hitIdx !== undefined &&
                  isEligibleMatch(nextPlayers[hitIdx])
                ) {
                  existingIdx = hitIdx;
                  break;
                }
              }
            }
            if (existingIdx === -1) {
              existingIdx = nextPlayers.findIndex((p) => {
                if (!isEligibleMatch(p)) return false;
                if (doesIdentityMatchPlayer(p, incomingId, rawName)) {
                  return true;
                }
                if (p.name.trim() === canonicalNames.name) return true;
                return false;
              });
            }

            const resolvedNat = isAMatch
              ? resolveNationalTeamName(item.nationalTeam || team.name) ||
                item.nationalTeam ||
                team.name
              : resolveNationalTeamName(item.nationalTeam) ||
                item.nationalTeam ||
                "";

            if (existingIdx !== -1) {
              // Existing store player: preserve currentPrice, priceHistory, marketSupply; update names & team/nationalTeam if changed
              const existing = nextPlayers[existingIdx];
              let updated = existing;

              const existingCanonicalNames = canonicalizeIncomingPlayerNames({
                id: existing.id,
                name: existing.name,
                englishName:
                  existing.englishName || canonicalNames.englishName,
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
                // Club match: update club team info if player transferred
                const nextClubName = item.team?.trim() || team.name;
                if (
                  nextClubName &&
                  existing.teamName !== nextClubName &&
                  !isNationalTeamInfo(team)
                ) {
                  updated = {
                    ...updated,
                    teamId: team.id || existing.teamId,
                    teamName: nextClubName,
                    teamShort: team.shortName || existing.teamShort,
                    teamColor: team.color || existing.teamColor,
                  };
                }
              } else if (
                item.team &&
                item.team.trim() !== team.name.trim() &&
                !resolveNationalTeamName(item.team)
              ) {
                // A-Match where API also supplied explicit club name
                const explicitClub = item.team.trim();
                if (existing.teamName !== explicitClub) {
                  updated = {
                    ...updated,
                    teamName: explicitClub,
                  };
                }
              }

              if (existing.matchId === match.id) {
                if (
                  item.isCaptain !== undefined &&
                  existing.isCaptain !== item.isCaptain
                ) {
                  updated = { ...updated, isCaptain: item.isCaptain };
                }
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
                  };
                  if (!shallowEqualPlayerStats(nextRealStats, updated.stats)) {
                    updated = { ...updated, stats: nextRealStats };
                  }
                }
              }

              if (updated !== existing) {
                nextPlayers[existingIdx] = updated;
                playersChanged = true;
              }
              return;
            }

            // New player: dynamically list in store using getTierConfig(basePrice) & merge with persisted playerPrices
            const position = normalizeRole(
              typeof item.position === "string" ? item.position : "MF"
            );
            const newId =
              itemIdStr && !itemIdStr.startsWith("pitch-")
                ? itemIdStr.startsWith("p-") ||
                  itemIdStr.startsWith("api-p-") ||
                  itemIdStr.startsWith("af-p-")
                  ? itemIdStr
                  : `api-p-${itemIdStr}`
                : extIdStr
                ? `api-p-${extIdStr}`
                : `api-p-${team.id}-${idx}-${rawName
                    .toLowerCase()
                    .replace(/[^a-z0-9가-힣]+/g, "-")}`;

            const basePrice = computeAutoBasePrice(
              position,
              match.leagueId,
              item.age,
              `${newId}-${rawName}`
            );
            const tierCfg = getTierConfig(basePrice);
            const savedPrice = nextPlayerPrices[newId];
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
              teamColor: team.color,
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
                ...(allowLineupEvents &&
                typeof item.dribblesAttempted === "number"
                  ? { dribblesAttempted: item.dribblesAttempted }
                  : {}),
                ...(allowLineupEvents &&
                typeof item.dribblesSuccess === "number"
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
              ...(item.isCaptain !== undefined
                ? { isCaptain: item.isCaptain }
                : {}),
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
            nextPlayers.push(newListedPlayer);
            nextPlayerPrices[newId] = toPersistedPlayerPrice(derived);
            playersChanged = true;
          });
        }

        // Bind real match events (goals, assists, cards, substitutions) idempotently to player SSOT events
        if (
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
          const matchPlayerIndices: number[] = [];
          for (let i = 0; i < nextPlayers.length; i++) {
            const p = nextPlayers[i];
            if (!p.id.startsWith("pitch-") && p.matchId === match.id) {
              matchPlayerIndices.push(i);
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
              evTeamKey &&
              evTeamKey !== "UNKNOWN" &&
              homeTeamKey !== awayTeamKey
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
                doesIdentityMatchPlayer(
                  p,
                  evIdStr || undefined,
                  ev.playerName
                )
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
            const alreadyApplied = existingEvents.some(
              (e) => e.minute === minute && e.type === normalizedType
            );
            if (alreadyApplied) continue;

            const basePrice = roundToTen(
              target.basePrice ?? target.initialPrice ?? 10000
            );
            const openPrice = clampToPriceLimit(
              target.openPrice ?? target.priceHistory[0]?.price ?? basePrice,
              basePrice
            );
            const tierCfg = getTierConfig(basePrice);

            const spec =
              SYNC_MATCH_EVENT_SPEC[
                normalizedType as keyof typeof SYNC_MATCH_EVENT_SPEC
              ] ?? SYNC_MATCH_EVENT_SPEC.GOAL;
            const impactPct = Number(
              (spec.baseRate * tierCfg.volatilityMultiplier * 100).toFixed(1)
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

            const nextEvents =
              normalizedType === "YELLOW_CARD" || normalizedType === "RED_CARD"
                ? [...existingEvents, newMatchEvent].sort(
                    (a, b) => a.minute - b.minute
                  )
                : normalizeMatchEvents(
                    [...existingEvents, newMatchEvent],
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
              ...(ev.type === "RED_CARD"
                ? { redCards: nextStats.redCards }
                : {}),
              lastEvent: {
                text: `${spec.bannerIcon} ${minute}' ${spec.bannerSuffix}`,
                sentiment: spec.sentiment,
                minute,
              },
              stats: nextStats,
            };

            nextPlayers[targetIdx] = updatedPlayer;
            nextPlayerPrices[updatedPlayer.id] =
              toPersistedPlayerPrice(derived);
            playersChanged = true;
          }
        }
      }

      // Merge incomingMatches into state.matches through a single deduplicated path
      // so live API fixtures supersede local mock duplicates for the same canonical match
      // without letting past/future date views clobber today's live fixtures.
      const todayStr = toLocalDateStr(new Date());
      const existingMatchMap = new Map(
        state.matches.map((m) => [m.id, m] as const)
      );
      const existingIdsByPairKey = new Map<string, Set<string>>();
      const registerPairKey = (match: Match) => {
        const pk = getCanonicalTeamPairKey(match);
        const bucket = existingIdsByPairKey.get(pk);
        if (bucket) bucket.add(match.id);
        else existingIdsByPairKey.set(pk, new Set([match.id]));
      };
      for (const m of state.matches) {
        registerPairKey(m);
      }
      const replacedIdMap = new Map<string, string>();
      let matchesChanged = false;
      for (const inc of incomingMatches) {
        const prev = existingMatchMap.get(inc.id);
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
            prev.homeTeam.score !== nextHomeScore ||
            prev.awayTeam.score !== nextAwayScore ||
            (inc.events?.length ?? 0) !== (prev.events?.length ?? 0) ||
            (!prev.homeTeam.lineup && inc.homeTeam.lineup) ||
            (!prev.awayTeam.lineup && inc.awayTeam.lineup)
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

      if (playersChanged || matchesChanged) {
        const nextMatches = matchesChanged
          ? Array.from(existingMatchMap.values())
          : state.matches;
        const nextTodayMatches = matchesChanged
          ? deduplicateMatches(
              state.todayMatches.map((tm) =>
                resolveSyncedMatch(tm, nextMatches, todayStr)
              ),
              todayStr
            )
          : state.todayMatches;
        const nextActiveMatchContext = matchesChanged
          ? syncActiveMatchContext(
              state.activeMatchContext,
              nextMatches,
              replacedIdMap
            )
          : state.activeMatchContext;

        set({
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
        });
      }
    },

    tickMarket: () => {
      const { matches, todayMatches, activeMatchContext, players, playerPrices } =
        get();

      const wrappedMatchIds = new Set<string>();
      const updatedMatches = matches.map((m) => {
        const clock = resolveMatchClock(m);
        if (!clock.isLive || clock.isHalfTime) return m;
        const prevMin = m.minute ?? 45;
        const didWrap = prevMin >= 90;
        if (didWrap) wrappedMatchIds.add(m.id);
        const nextMin = didWrap ? 46 : prevMin + 1;
        return { ...m, minute: nextMin };
      });

      const nextPlayerPrices: Record<string, PersistedPlayerPrice> = {
        ...playerPrices,
      };

      const updatedPlayers = players.map((player) => {
        const basePrice = roundToTen(
          player.basePrice ?? player.initialPrice ?? 10000
        );
        const openPrice = clampToPriceLimit(
          player.openPrice ?? player.priceHistory[0]?.price ?? basePrice,
          basePrice
        );
        const safeCurrentPrice = clampToPriceLimit(
          player.currentPrice,
          basePrice
        );

        // The player's own fixture is authoritative: a PRE/HT/FT fixture must
        // never inherit ticks from another live fixture of the same team.
        const match = resolveMatchForPlayerView({
          player,
          storeMatches: updatedMatches,
          belongsToMatch: doesPlayerBelongToMatch,
        });
        const matchClock = match ? resolveMatchClock(match) : null;
        const isLive = Boolean(matchClock?.isLive);
        const isHalfTime = Boolean(matchClock?.isHalfTime);
        const isFT = Boolean(matchClock?.isFinished);

        // Guard: Only fluctuate prices for actively playing LIVE matches
        // (HT/PAUSED, FT, and UPCOMING stay fixed)
        if (!isLive || isHalfTime) {
          if (isHalfTime) {
            return player;
          }
          if (!isFT) {
            // PRE: pin open/current to the base price so list, portfolio,
            // chart baseline, and order execution quote the same value.
            const alreadyPinnedPre =
              player.basePrice === basePrice &&
              player.initialPrice === basePrice &&
              player.openPrice === basePrice &&
              player.currentPrice === basePrice &&
              player.previousPrice === basePrice &&
              player.highPrice === basePrice &&
              player.lowPrice === basePrice &&
              player.volume === 0 &&
              (player.events?.length ?? 0) === 0 &&
              player.priceHistory.length === 1 &&
              player.priceHistory[0].minute === 0 &&
              player.priceHistory[0].price === basePrice &&
              nextPlayerPrices[player.id]?.currentPrice === basePrice &&
              nextPlayerPrices[player.id]?.openPrice === basePrice;
            if (alreadyPinnedPre) {
              return player;
            }
            const prePrice: PersistedPlayerPrice = {
              openPrice: basePrice,
              currentPrice: basePrice,
              previousPrice: basePrice,
              highPrice: basePrice,
              lowPrice: basePrice,
              volume: 0,
              events: [],
              priceHistory: [
                {
                  minute: 0,
                  timeLabel: "0'",
                  price: basePrice,
                  changePercentFromOpen: 0,
                },
              ],
            };
            nextPlayerPrices[player.id] = prePrice;
            return {
              ...player,
              basePrice,
              initialPrice: basePrice,
              ...prePrice,
            };
          }
          const nextClosePrice = player.closePrice ?? safeCurrentPrice;
          if (
            player.basePrice === basePrice &&
            player.openPrice === openPrice &&
            player.closePrice === nextClosePrice &&
            player.initialPrice === basePrice &&
            player.currentPrice === safeCurrentPrice
          ) {
            return player;
          }
          return {
            ...player,
            basePrice,
            openPrice,
            closePrice: nextClosePrice,
            initialPrice: basePrice,
            currentPrice: safeCurrentPrice,
          };
        }

        // Balanced, mean-reverting synthetic tick evaluation (preserves REAL events & v2.5 weights)
        const tierCfg = getTierConfig(basePrice);
        const currentMinute = Math.max(
          1,
          Math.min(95, match?.minute ?? player.lastEvent.minute ?? 46)
        );
        const didMinuteWrap = Boolean(match && wrappedMatchIds.has(match.id));

        const allowRandomEvents =
          !player.id.startsWith("pitch-") &&
          match?.providerMode !== "SCORE_ONLY" &&
          !Array.isArray(match?.events);

        const tickEval = evaluateSimulatedTickEvent({
          playerId: player.id,
          position: player.position,
          basePrice,
          currentPrice: safeCurrentPrice,
          currentMinute,
          existingEvents: player.events ?? [],
          tierVolatilityMultiplier: tierCfg.volatilityMultiplier,
          allowRandomEvents,
        });

        const nextEvents = mergeSimulatedTickEvents({
          existingEvents: player.events ?? [],
          newSimulatedEvent: tickEval.event,
          playerId: player.id,
          position: player.position,
          currentMinute,
          didMinuteWrap,
        });

        const derived = derivePlayerMarketData({
          playerId: player.id,
          openPrice,
          basePrice,
          events: nextEvents,
          currentMinute,
          matchStatus: "LIVE",
        });

        const nextPrice = derived.currentPrice;
        const nextStats = { ...player.stats };
        if (tickEval.event && tickEval.statEffect === "goal") {
          nextStats.goals += 1;
        } else if (tickEval.event && tickEval.statEffect === "assist") {
          nextStats.assists += 1;
        } else if (
          tickEval.event &&
          tickEval.statEffect === "shot" &&
          nextPrice > safeCurrentPrice
        ) {
          nextStats.shotsOnTarget += 1;
        } else if (
          tickEval.event &&
          tickEval.statEffect === "keyPass" &&
          nextPrice > safeCurrentPrice
        ) {
          nextStats.keyPasses += 1;
        }

        const ratingDelta = tickEval.event
          ? nextPrice > safeCurrentPrice
            ? 0.1
            : nextPrice < safeCurrentPrice
            ? -0.1
            : 0
          : 0;
        nextStats.rating = Number(
          Math.min(9.9, Math.max(5.5, nextStats.rating + ratingDelta)).toFixed(1)
        );

        nextPlayerPrices[player.id] = toPersistedPlayerPrice(derived, {
          previousPrice: safeCurrentPrice,
          closePrice: player.closePrice,
        });

        return {
          ...player,
          basePrice,
          openPrice: derived.openPrice,
          initialPrice: basePrice,
          previousPrice: safeCurrentPrice,
          currentPrice: derived.currentPrice,
          highPrice: derived.highPrice,
          lowPrice: derived.lowPrice,
          volume: derived.volume,
          events: derived.events,
          priceHistory: derived.priceHistory,
          lastEvent: tickEval.displayText
            ? {
                text: tickEval.displayText,
                sentiment: (nextPrice > safeCurrentPrice
                  ? "positive"
                  : nextPrice < safeCurrentPrice
                  ? "negative"
                  : "neutral") as Player["lastEvent"]["sentiment"],
                minute: currentMinute,
              }
            : player.lastEvent,
          stats: nextStats,
        };
      });

      const tickTodayStr = toLocalDateStr(new Date());
      const nextTodayMatches = todayMatches.map((tm) =>
        resolveSyncedMatch(tm, updatedMatches, tickTodayStr)
      );
      const nextActiveMatchContext = syncActiveMatchContext(
        activeMatchContext,
        updatedMatches
      );

      set({
        matches: updatedMatches,
        todayMatches: nextTodayMatches,
        activeMatchContext: nextActiveMatchContext,
        players: updatedPlayers,
        playerPrices: nextPlayerPrices,
      });
    },

    triggerForceGoalEvent: (targetPlayerId) => {
      const { user } = get();
      if (user?.role !== "admin" || process.env.NODE_ENV === "production") {
        return null;
      }
      return get().triggerMatchEvent(targetPlayerId, "GOAL");
    },

    triggerMatchEvent: (targetPlayerId, eventType = "GOAL") => {
      const { user, players, playerPrices, holdings, matches } = get();
      if (user?.role !== "admin" || process.env.NODE_ENV === "production") {
        return null;
      }
      if (players.length === 0) return null;

      let target: Player | undefined;
      if (targetPlayerId) {
        target = players.find((p) => p.id === targetPlayerId);
      }

      if (!target) {
        const heldIds = Object.keys(holdings).filter(
          (id) => (holdings[id]?.quantity ?? 0) > 0
        );
        const heldCandidates = players.filter((p) => heldIds.includes(p.id));
        const pool = heldCandidates.length > 0 ? heldCandidates : players;
        const nonCapped = pool.filter((p) => {
          const base = roundToTen(p.basePrice ?? p.initialPrice ?? 10000);
          return p.currentPrice < roundToTen(base * (1 + WEIGHTS.CAP_LIMIT));
        });
        const pickFrom = nonCapped.length > 0 ? nonCapped : pool;
        target = pickFrom[Math.floor(Math.random() * pickFrom.length)];
      }

      if (!target) return null;

      const basePrice = roundToTen(
        target.basePrice ?? target.initialPrice ?? 10000
      );
      const openPrice = clampToPriceLimit(
        target.openPrice ?? target.priceHistory[0]?.price ?? basePrice,
        basePrice
      );
      const tierCfg = getTierConfig(basePrice);
      const capPrice = roundToTen(basePrice * (1 + WEIGHTS.CAP_LIMIT));
      const floorPrice = roundToTen(basePrice * (1 - WEIGHTS.CAP_LIMIT));
      const prevPrice = clampToPriceLimit(target.currentPrice, basePrice);

      const sanitizedTriggerType: ChartEventType =
        eventType === "SUB_OUT" || eventType === "SUB_IN" || eventType === "SUB"
          ? eventType
          : sanitizeEventTypeForPosition(
              eventType,
              target.position,
              eventType === "YELLOW_CARD" ||
                eventType === "RED_CARD" ||
                eventType === "CONCEDED" ||
                eventType === "BIG_CHANCE_MISS"
                ? -1
                : 1
            );

      const triggerSpecMap: Record<
        ChartEventType,
        {
          computeBaseRate: () => number;
          title: string;
          feedText: string;
          sentiment: "positive" | "negative" | "neutral";
        }
      > = {
        GOAL: {
          computeBaseRate: () => 0.068 + Math.random() * 0.018,
          title: "⚽ 득점",
          feedText: "⚽ [GOAL] 환상적인 원더골 작렬!! (시세 급등)",
          sentiment: "positive",
        },
        ASSIST: {
          computeBaseRate: () => 0.038 + Math.random() * 0.015,
          title: "🅰️ 도움",
          feedText: "🅰️ [ASSIST] 수비 라인을 허무는 결정적 어시스트 기록!",
          sentiment: "positive",
        },
        SAVE: {
          computeBaseRate: () => 0.032 + Math.random() * 0.014,
          title: "🧤 슈퍼 세이브",
          feedText: "🧤 [SAVE] 1대1 결정적 실점 위기를 막아내는 슈퍼 세이브!",
          sentiment: "positive",
        },
        CONCEDED: {
          computeBaseRate: () => -(0.025 + Math.random() * 0.012),
          title: "🥅 실점",
          feedText: "🥅 [CONCEDED] 상대 유효슈팅에 아쉬운 실점 허용",
          sentiment: "negative",
        },
        DEFENSIVE_ACTION: {
          computeBaseRate: () => 0.032 + Math.random() * 0.014,
          title: "🛡️ 결정적 수비",
          feedText: "🛡️ [DEFENSIVE] 1대1 돌파 저지 및 결정적 태클!",
          sentiment: "positive",
        },
        KEY_PLAY: {
          computeBaseRate: () => 0.028 + Math.random() * 0.012,
          title: "🎯 기회 창출",
          feedText: "🎯 [KEY PLAY] 수비 라인을 허무는 결정적 킬패스!",
          sentiment: "positive",
        },
        BIG_CHANCE_MISS: {
          computeBaseRate: () => -(0.024 + Math.random() * 0.012),
          title: "😣 빅찬스 미스",
          feedText: "😣 [MISS] 골키퍼와 1대1 빅찬스 슈팅 무산",
          sentiment: "negative",
        },
        YELLOW_CARD: {
          computeBaseRate: () => -(0.025 + Math.random() * 0.012),
          title: "🟨 경고",
          feedText: "🟨 거친 태클로 인한 옐로카드 경고 누적 주의",
          sentiment: "negative",
        },
        RED_CARD: {
          computeBaseRate: () => -(0.08 + Math.random() * 0.03),
          title: "🟥 퇴장",
          feedText: "🟥 위험한 파울로 인한 다이렉트 퇴장 선언! (시세 급락)",
          sentiment: "negative",
        },
        SUB_OUT: {
          computeBaseRate: () => -0.008 + Math.random() * 0.016,
          title: "🔄 교체 아웃",
          feedText: "🔄 전술 변화 및 체력 안배를 위한 교체 아웃",
          sentiment: "neutral",
        },
        SUB_IN: {
          computeBaseRate: () => 0,
          title: "🔄 교체 투입",
          feedText: "🔄 경기 후반 흐름 변화를 위한 교체 투입",
          sentiment: "neutral",
        },
        SUB: {
          computeBaseRate: () => 0,
          title: "🔄 선수 교체",
          feedText: "🔄 전술 변화에 따른 선수 교체",
          sentiment: "neutral",
        },
      };

      const meta = triggerSpecMap[sanitizedTriggerType] ?? triggerSpecMap.GOAL;
      const baseRate = meta.computeBaseRate();
      const scaledRate = baseRate * tierCfg.volatilityMultiplier;

      const match =
        matches.find(
          (m) =>
            (m.status === "LIVE" || m.rawStatus === "IN_PLAY") &&
            doesPlayerBelongToMatch(target!, m)
        ) ?? matches.find((m) => doesPlayerBelongToMatch(target!, m));

      const lastHistoryMin =
        target.priceHistory[target.priceHistory.length - 1]?.minute ?? 60;
      const currentMinute = Math.min(
        92,
        Math.max(1, match?.minute ?? Math.min(90, lastHistoryMin + 2))
      );

      const rawImpactPct = Number((scaledRate * 100).toFixed(1));
      const normalizedType = normalizeMatchEventType(
        sanitizedTriggerType,
        rawImpactPct,
        target.position
      );
      const newEv: MatchEvent = {
        id: `ev-${target.id}-${currentMinute}-${normalizedType}-${Date.now()}`,
        playerId: target.id,
        minute: currentMinute,
        type: normalizedType,
        description: cleanEventDescription(meta.feedText, normalizedType),
        priceImpactPercent: rawImpactPct,
      };

      const nextEvents = normalizeMatchEvents(
        [
          ...(target.events ?? []).filter((e) => e.minute < currentMinute),
          newEv,
        ],
        target.id,
        target.position
      );

      const derived = derivePlayerMarketData({
        playerId: target.id,
        openPrice,
        basePrice,
        events: nextEvents,
        currentMinute,
        matchStatus: "LIVE",
      });

      const nextPrice = derived.currentPrice;
      const capped =
        baseRate > 0
          ? nextPrice >= capPrice && prevPrice >= capPrice
          : nextPrice <= floorPrice && prevPrice <= floorPrice;

      const ratePct = Number(
        (
          prevPrice > 0 ? ((nextPrice - prevPrice) / prevPrice) * 100 : 0
        ).toFixed(1)
      );

      const nextStats = {
        ...target.stats,
        goals:
          eventType === "GOAL"
            ? (target.stats?.goals ?? 0) + 1
            : target.stats?.goals ?? 0,
        assists:
          eventType === "ASSIST"
            ? (target.stats?.assists ?? 0) + 1
            : target.stats?.assists ?? 0,
        shotsOnTarget:
          eventType === "GOAL"
            ? (target.stats?.shotsOnTarget ?? 0) + 1
            : target.stats?.shotsOnTarget ?? 0,
        keyPasses:
          eventType === "ASSIST"
            ? (target.stats?.keyPasses ?? 0) + 1
            : target.stats?.keyPasses ?? 0,
        rating: Number(
          Math.min(
            9.9,
            Math.max(
              5.0,
              (target.stats?.rating ?? 7.5) +
                (normalizedType === "GOAL"
                  ? 0.4
                  : normalizedType === "ASSIST" ||
                    normalizedType === "SAVE" ||
                    normalizedType === "DEFENSIVE_ACTION" ||
                    normalizedType === "KEY_PLAY"
                  ? 0.3
                  : normalizedType === "RED_CARD"
                  ? -0.8
                  : isNegativeEventType(normalizedType)
                  ? -0.2
                  : 0)
            )
          ).toFixed(1)
        ),
      };

      const updatedPlayer: Player = {
        ...target,
        basePrice,
        openPrice: derived.openPrice,
        initialPrice: basePrice,
        previousPrice: prevPrice,
        currentPrice: derived.currentPrice,
        highPrice: derived.highPrice,
        lowPrice: derived.lowPrice,
        volume: derived.volume,
        events: derived.events,
        priceHistory: derived.priceHistory,
        lastMajorEventAt:
          normalizedType === "GOAL" || normalizedType === "RED_CARD"
            ? Date.now()
            : target.lastMajorEventAt,
        lastEvent: {
          text: meta.feedText,
          sentiment: meta.sentiment,
          minute: currentMinute,
        },
        stats: nextStats,
      };

      const nextPlayers = players.map((p) =>
        p.id === updatedPlayer.id ? updatedPlayer : p
      );

      const nextPlayerPrices: Record<string, PersistedPlayerPrice> = {
        ...playerPrices,
        [updatedPlayer.id]: toPersistedPlayerPrice(derived, {
          previousPrice: prevPrice,
          closePrice: updatedPlayer.closePrice,
        }),
      };

      const updatedDisplayName = formatPlayerDisplayName(updatedPlayer, "full");
      const nextMatches = matches.map((m) => {
        if (!resolveMatchClock(m).isLive) return m;
        if (!doesPlayerBelongToMatch(updatedPlayer, m)) return m;
        const isAMatch = isNationalTeamMatch(m);
        const isHome = doesPlayerBelongToTeam(
          updatedPlayer,
          m.homeTeam,
          isAMatch
        );
        const isAway = doesPlayerBelongToTeam(
          updatedPlayer,
          m.awayTeam,
          isAMatch
        );
        if (!isHome && !isAway) return m;

        const appendedEvents = Array.isArray(m.events)
          ? [
              ...m.events,
              {
                id: newEv.id,
                minute: currentMinute,
                type: sanitizedTriggerType,
                playerId: updatedPlayer.id,
                playerName: updatedDisplayName,
                teamName: isHome ? m.homeTeam.name : m.awayTeam.name,
                source: "REAL" as const,
              },
            ]
          : m.events;

        return {
          ...m,
          ...(appendedEvents !== undefined ? { events: appendedEvents } : {}),
          homeTeam:
            eventType === "GOAL" && isHome
              ? { ...m.homeTeam, score: (m.homeTeam.score ?? 0) + 1 }
              : m.homeTeam,
          awayTeam:
            eventType === "GOAL" && isAway
              ? { ...m.awayTeam, score: (m.awayTeam.score ?? 0) + 1 }
              : m.awayTeam,
          highlightText:
            eventType === "GOAL"
              ? `⚽ ${updatedDisplayName} 추가골 작렬! (통산 ${updatedPlayer.stats.goals}골) · 실시간 시세 급등`
              : `${meta.title} · ${updatedDisplayName} (${currentMinute}') 실시간 시세 반영`,
        };
      });

      const { todayMatches, activeMatchContext } = get();
      const nextTodayMatches = todayMatches.map((tm) =>
        resolveSyncedMatch(tm, nextMatches)
      );
      const nextActiveMatchContext = syncActiveMatchContext(
        activeMatchContext,
        nextMatches
      );

      set({
        players: nextPlayers,
        playerPrices: nextPlayerPrices,
        matches: nextMatches,
        todayMatches: nextTodayMatches,
        activeMatchContext: nextActiveMatchContext,
      });

      return {
        player: updatedPlayer,
        prevPrice,
        nextPrice,
        ratePct,
        capped,
      };
    },
  });
}
