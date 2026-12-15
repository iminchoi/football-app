import type { StateCreator } from "zustand";
import {
  buildActiveMatchContext,
  type Match,
  type PersistedPlayerPrice,
  type Player,
} from "../../types/index.ts";
import { findStorePlayerIndex } from "../../lib/lineupStatus.ts";
import {
  evaluateSimulatedTickEvent,
  mergeSimulatedTickEvents,
} from "../../lib/marketTick.ts";
import {
  deduplicateMatches,
  extrapolateProviderMinute,
  isApiBackedMatch,
  resolveActiveTodayMatches,
  resolveFetchedMatchesForDate,
  resolveMatchClock,
  resolveMatchForPlayerView,
  resolveSyncedMatch,
  syncActiveMatchContext,
  toLocalDateStr,
} from "../../lib/matchSync.ts";
import { canonicalizeIncomingPlayerNames } from "../../lib/playerDisplayName.ts";
import { resolveClubPrimaryColor } from "../../lib/teamColors.ts";
import {
  clampToPriceLimit,
  derivePlayerMarketData,
  normalizeMatchEvents,
  resolvePlayerMatchContext,
  roundToTen,
} from "../../lib/priceEngine.ts";
import { getTierConfig } from "../../utils/tier.ts";
import { computeTriggeredMatchEvent } from "./adminEventSimulator.ts";
import {
  doesPlayerBelongToMatch,
  isNationalTeamInfo,
  resolveNationalTeamName,
  sanitizePersistedEvents,
  toPersistedPlayerPrice,
} from "./marketHelpers.ts";
import { computeMatchPlayerSync } from "./syncMatchPlayers.ts";
import type {
  MarketSlice,
  TodayMatchesFetchResult,
  TradeStoreState,
} from "./types.ts";

/** Parsed `/api/matches?date=` body (or server seed) before validation. */
interface TodayMatchesResponseBody {
  source?: unknown;
  message?: unknown;
  matches?: unknown;
}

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

  return (set, get) => {
    let inFlightTodayMatchesPromise: Promise<TodayMatchesFetchResult> | null =
      null;
    let lastTodayMatches: {
      dateStr: string;
      atMs: number;
      result: TodayMatchesFetchResult;
    } | null = null;

    /**
     * Resolve one today response (or a failed request) against the demo fixture
     * pool, sync store players and `todayMatches`, and remember the result for reuse.
     */
    const commitTodayMatches = (
      body: TodayMatchesResponseBody | null,
      todayStr: string,
      fallbackMatches: Match[],
      options?: { clientFallback?: boolean }
    ): TodayMatchesFetchResult => {
      const clientFallback = options?.clientFallback === true;
      const resolved = resolveFetchedMatchesForDate({
        source: clientFallback
          ? "CLIENT_FALLBACK"
          : typeof body?.source === "string"
          ? body.source
          : undefined,
        matches:
          !clientFallback && Array.isArray(body?.matches)
            ? (body.matches as Match[])
            : null,
        fallbackMatches,
        fixturePool: initialMatches,
        requestedDateStr: todayStr,
        todayStr,
      });
      const isRealApiSource =
        !clientFallback &&
        (body?.source === "API_FOOTBALL" ||
          body?.source === "FOOTBALL_DATA_API");
      if (isRealApiSource) {
        const resolvedIds = new Set(resolved.map((m) => m.id));
        const curState = get();
        const pruned = curState.matches.filter((m) => resolvedIds.has(m.id));
        const prunedIds = new Set(pruned.map((m) => m.id));
        const curCtx = curState.activeMatchContext;

        // Wipe stale demo/previous-match events, prices, and stats for any player
        // whose stored matchId is not in today's real API fixtures BEFORE syncing
        // real lineups/events so demo seed events never leak onto real match charts.
        let preResetChanged = false;
        const preNextPlayerPrices: Record<string, PersistedPlayerPrice> = {
          ...curState.playerPrices,
        };
        const preNextPlayers = curState.players.map((p) => {
          if (resolvedIds.has(p.matchId)) return p;
          const base = roundToTen(
            p.basePrice ?? p.initialPrice ?? p.currentPrice
          );
          const needsReset =
            p.currentPrice !== base ||
            p.openPrice !== base ||
            p.closePrice !== undefined ||
            (p.volume ?? 0) !== 0 ||
            (p.events?.length ?? 0) > 0 ||
            (p.stats?.goals ?? 0) !== 0 ||
            (p.stats?.assists ?? 0) !== 0 ||
            (p.stats?.shotsOnTarget ?? 0) !== 0 ||
            (p.stats?.keyPasses ?? 0) !== 0;
          if (!needsReset) return p;
          preResetChanged = true;
          const resetPlayer: Player = {
            ...p,
            openPrice: base,
            currentPrice: base,
            previousPrice: base,
            highPrice: base,
            lowPrice: base,
            closePrice: undefined,
            volume: 0,
            events: [],
            priceHistory: [
              {
                minute: 0,
                timeLabel: "0'",
                price: base,
                changePercentFromOpen: 0,
              },
            ],
            lastEvent: {
              text: "경기 일정 없음 · 기준가",
              sentiment: "neutral",
              minute: 0,
            },
            subInMinute: undefined,
            subOutMinute: undefined,
            yellowCards: 0,
            redCards: 0,
            stats: {
              ...p.stats,
              rating: 7.0,
              goals: 0,
              assists: 0,
              shotsOnTarget: 0,
              keyPasses: 0,
            },
          };
          preNextPlayerPrices[p.id] = toPersistedPlayerPrice(resetPlayer);
          return resetPlayer;
        });

        if (
          pruned.length !== curState.matches.length ||
          preResetChanged ||
          (curCtx && !prunedIds.has(curCtx.matchId))
        ) {
          set({
            matches: pruned,
            ...(curCtx && !prunedIds.has(curCtx.matchId)
              ? { activeMatchContext: null }
              : {}),
            ...(preResetChanged
              ? {
                  players: preNextPlayers,
                  playerPrices: preNextPlayerPrices,
                }
              : {}),
          });
        }
      }
      get().syncPlayersFromMatches(resolved);
      const syncedToday = resolved.map((m) =>
        resolveSyncedMatch(m, get().matches, todayStr)
      );
      let normalizedPlayersPatch:
        | {
            players: Player[];
            playerPrices: Record<string, PersistedPlayerPrice>;
          }
        | undefined;
      if (isRealApiSource) {
        const curState = get();
        let changed = false;
        const nextPlayerPrices: Record<string, PersistedPlayerPrice> = {
          ...curState.playerPrices,
        };
        const nextPlayers = curState.players.map((p) => {
          const matched = resolveMatchForPlayerView({
            player: p,
            storeMatches: syncedToday,
            belongsToMatch: doesPlayerBelongToMatch,
          });
          if (matched) return p;
          const base = roundToTen(
            p.basePrice ?? p.initialPrice ?? p.currentPrice
          );
          const needsReset =
            p.currentPrice !== base ||
            p.openPrice !== base ||
            p.closePrice !== undefined ||
            (p.volume ?? 0) !== 0 ||
            (p.events?.length ?? 0) > 0 ||
            (p.stats?.goals ?? 0) !== 0 ||
            (p.stats?.assists ?? 0) !== 0;
          if (!needsReset) return p;
          changed = true;
          const resetPlayer: Player = {
            ...p,
            openPrice: base,
            currentPrice: base,
            previousPrice: base,
            highPrice: base,
            lowPrice: base,
            closePrice: undefined,
            volume: 0,
            events: [],
            priceHistory: [
              {
                minute: 0,
                timeLabel: "0'",
                price: base,
                changePercentFromOpen: 0,
              },
            ],
            stats: {
              ...p.stats,
              rating: 7.0,
              goals: 0,
              assists: 0,
              shotsOnTarget: 0,
              keyPasses: 0,
            },
          };
          nextPlayerPrices[p.id] = toPersistedPlayerPrice(resetPlayer);
          return resetPlayer;
        });
        if (changed) {
          normalizedPlayersPatch = {
            players: nextPlayers,
            playerPrices: nextPlayerPrices,
          };
        }
      }
      set({
        todayMatches: syncedToday,
        isLoadingTodayMatches: false,
        hasFetchedTodayMatches: true,
        ...(normalizedPlayersPatch ?? {}),
      });
      const result: TodayMatchesFetchResult = {
        source: clientFallback
          ? "CLIENT_FALLBACK"
          : typeof body?.source === "string" && body.source
          ? body.source
          : "UNKNOWN",
        message:
          !clientFallback && typeof body?.message === "string"
            ? body.message
            : null,
        matches: resolved,
      };
      lastTodayMatches = { dateStr: todayStr, atMs: Date.now(), result };
      return result;
    };

    return {
      matches: initialMatches,
      todayMatches: [],
      isLoadingTodayMatches: true,
      hasFetchedTodayMatches: false,
      players: initialPlayers,
      playerPrices: {},
      activeTab: "MATCHES",
      expandedMatchIds: [
        ...(initialExpandedMatchIds ?? DEFAULT_EXPANDED_MATCH_IDS),
      ],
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
        const {
          matches,
          todayMatches,
          hasFetchedTodayMatches,
          players,
          holdings,
        } = get();
        const storedPlayer = players.find((p) => p.id === resolvedId) ?? player;
        const pool = resolveActiveTodayMatches(
          matches,
          todayMatches,
          hasFetchedTodayMatches
        );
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
        const existingIdx = findStorePlayerIndex(players, newPlayer);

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
            !isIncomingNatTeam && nextTeamName
              ? resolveClubPrimaryColor({
                  id: nextTeamId,
                  name: nextTeamName,
                  shortName: nextTeamShort,
                })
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

        const directMatch = get().matches.find(
          (m) => m.id === newPlayer.matchId
        );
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

      seedTodayMatches: (seed) => {
        const todayStr = toLocalDateStr(new Date());
        // A device whose local date differs from the server's KST date loads its own list.
        if (seed.date !== todayStr) return false;
        commitTodayMatches(
          { source: seed.source, message: seed.message, matches: seed.matches },
          todayStr,
          get().matches
        );
        return true;
      },

      peekTodayMatches: (reuseWithinMs) => {
        if (
          lastTodayMatches &&
          // `resetAll` clears todayMatches; a result from before it is not reused.
          get().hasFetchedTodayMatches &&
          lastTodayMatches.dateStr === toLocalDateStr(new Date()) &&
          Date.now() - lastTodayMatches.atMs < reuseWithinMs
        ) {
          return lastTodayMatches.result;
        }
        return null;
      },

      fetchTodayMatches: async (options) => {
        const reusable = get().peekTodayMatches(options?.reuseWithinMs ?? 0);
        if (reusable) return reusable;
        const todayStr = toLocalDateStr(new Date());
        if (inFlightTodayMatchesPromise) {
          return inFlightTodayMatchesPromise;
        }
        set({ isLoadingTodayMatches: true });

        const fallbackMatches = get().matches;

        const task = fetch(
          `/api/matches?date=${encodeURIComponent(todayStr)}`,
          { cache: "no-store" }
        )
          .then((res) => (res.ok ? res.json() : null))
          .then((data: TodayMatchesResponseBody | null) =>
            commitTodayMatches(data, todayStr, fallbackMatches)
          )
          .catch(() =>
            commitTodayMatches(null, todayStr, fallbackMatches, {
              clientFallback: true,
            })
          )
          .finally(() => {
            if (inFlightTodayMatchesPromise === task) {
              inFlightTodayMatchesPromise = null;
            }
          });

        inFlightTodayMatchesPromise = task;
        return task;
      },

      syncPlayersFromMatches: (incomingMatches) => {
        const state = get();
        const patch = computeMatchPlayerSync({
          incomingMatches,
          players: state.players,
          playerPrices: state.playerPrices,
          matches: state.matches,
          todayMatches: state.todayMatches,
          activeMatchContext: state.activeMatchContext,
        });
        if (patch) {
          set(patch);
        }
      },

      tickMarket: () => {
        const {
          matches,
          todayMatches,
          activeMatchContext,
          players,
          playerPrices,
        } = get();

        const wrappedMatchIds = new Set<string>();
        const nowMs = Date.now();
        const updatedMatches = matches.map((m) => {
          const clock = resolveMatchClock(m);
          if (!clock.isLive || clock.isHalfTime) return m;
          // Real fixtures follow the provider clock, not the simulated tick.
          if (isApiBackedMatch(m)) {
            const minute = extrapolateProviderMinute(m, nowMs);
            return minute === m.minute ? m : { ...m, minute };
          }
          const prevMin = m.minute ?? 45;
          const maxEventMin =
            Array.isArray(m.events) && m.events.length > 0
              ? m.events.reduce((max, ev) => {
                  const evMin =
                    typeof ev.minute === "number" && Number.isFinite(ev.minute)
                      ? Math.min(90, Math.max(1, Math.round(ev.minute)))
                      : 0;
                  return Math.max(max, evMin);
                }, 0)
              : 0;
          const wrapFloor = Math.max(46, maxEventMin);
          const didWrap = prevMin >= 90;
          if (didWrap) wrappedMatchIds.add(m.id);
          const nextMin = didWrap ? wrapFloor : Math.max(wrapFloor, prevMin + 1);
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
          const didMinuteWrap = Boolean(
            match && wrappedMatchIds.has(match.id)
          );

          const allowRandomEvents =
            !player.id.startsWith("pitch-") &&
            Boolean(match) &&
            !isApiBackedMatch(match!) &&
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
            Math.min(9.9, Math.max(5.5, nextStats.rating + ratingDelta)).toFixed(
              1
            )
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
        const {
          user,
          players,
          playerPrices,
          holdings,
          matches,
          todayMatches,
          activeMatchContext,
        } = get();
        if (user?.role !== "admin" || process.env.NODE_ENV === "production") {
          return null;
        }

        const computed = computeTriggeredMatchEvent({
          targetPlayerId,
          eventType,
          players,
          playerPrices,
          holdings,
          matches,
          todayMatches,
          activeMatchContext,
        });
        if (!computed) return null;

        set(computed.patch);
        return computed.result;
      },
    };
  };
}
