import type { StateCreator } from "zustand";
import {
  buildActiveMatchContext,
  type Match,
  type PersistedPlayerPrice,
  type Player,
} from "../../types/index.ts";
import { findLineupEntryForPlayer, findStorePlayerIndex } from "../../lib/lineupStatus.ts";
import { resolvePricingClock } from "../../lib/matchMarket.ts";
import {
  evaluateSimulatedTickEvent,
  mergeSimulatedTickEvents,
} from "../../lib/marketTick.ts";
import {
  extrapolateProviderMinute,
  hasLiveApiMatch,
  isApiBackedMatch,
  isApiBackedMatchId,
  LIVE_MATCH_POLL_MS,
  resolveActiveTodayMatches,
  resolveFetchedMatchesForDate,
  resolveMatchClock,
  resolveMatchForPlayerView,
  resolveSyncedMatch,
  stampProviderClock,
  syncActiveMatchContext,
  toKstDateStr,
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
import { createRealMatchPricing, toPlayerWithoutMatch } from "./realMatchPlayers.ts";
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

/** Whether `atMs` is less than `ms` ago; never for a time ahead, after the device clock was set back. */
function isWithin(atMs: number, ms: number): boolean {
  const ageMs = Date.now() - atMs;
  return ageMs >= 0 && ageMs < ms;
}

/**
 * `playerPrices` with the prices of every player that differs from `before`. The last price of a
 * match in `keptMatchIds` stays: it is the only one until that match can be priced.
 */
function withStoredPrices(
  playerPrices: Record<string, PersistedPlayerPrice>,
  before: readonly Player[],
  after: readonly Player[],
  keptMatchIds: ReadonlySet<string>
): Record<string, PersistedPlayerPrice> {
  const next = { ...playerPrices };
  after.forEach((player, i) => {
    if (player === before[i] || keptMatchIds.has(next[player.id]?.matchId ?? "")) return;
    next[player.id] = toPersistedPlayerPrice(player);
  });
  return next;
}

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
    let inFlightToday: {
      dateStr: string;
      promise: Promise<TodayMatchesFetchResult>;
    } | null = null;
    /** When today's list was last requested or taken from the server's page. */
    let lastTodayRequestAtMs = 0;
    let lastTodayMatches: {
      dateStr: string;
      atMs: number;
      result: TodayMatchesFetchResult;
    } | null = null;
    let lastTickAtMs = 0;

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
      const isRealApiSource =
        !clientFallback &&
        (body?.source === "API_FOOTBALL" ||
          body?.source === "FOOTBALL_DATA_API");
      const shown = get().todayMatches;
      if (!isRealApiSource && shown.some(({ id }) => isApiBackedMatchId(id))) {
        const todayFeed = {
          source: "LAST_KNOWN",
          message: "새 경기 정보를 받지 못해 마지막으로 받은 정보를 표시합니다.",
        };
        set({ isLoadingTodayMatches: false, todayFeed });
        return { ...todayFeed, matches: shown };
      }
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
      if (isRealApiSource) {
        const resolvedIds = new Set(resolved.map((m) => m.id));
        const curState = get();
        const pruned = curState.matches.filter((m) => resolvedIds.has(m.id));
        const prunedIds = new Set(pruned.map((m) => m.id));
        const curCtx = curState.activeMatchContext;

        // Wipe stale demo/previous-match events, prices, and stats for any player
        // whose stored matchId is not in today's real API fixtures BEFORE syncing
        // real lineups/events so demo seed events never leak onto real match charts.
        const preNextPlayers = curState.players.map((p) =>
          resolvedIds.has(p.matchId) || resolvedIds.has(p.pricedMatchId ?? "")
            ? p
            : toPlayerWithoutMatch(p)
        );
        const preResetChanged = preNextPlayers.some((p, i) => p !== curState.players[i]);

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
                  playerPrices: withStoredPrices(
                    curState.playerPrices,
                    curState.players,
                    preNextPlayers,
                    resolvedIds
                  ),
                }
              : {}),
          });
        }
      }
      get().syncPlayersFromMatches(resolved);
      const receivedAtMs = Date.now();
      const syncedToday = resolved.map((m) =>
        resolveSyncedMatch(
          isApiBackedMatch(m) ? stampProviderClock(m, undefined, receivedAtMs) : m,
          get().matches,
          todayStr
        )
      );
      let normalizedPlayersPatch:
        | {
            players: Player[];
            playerPrices: Record<string, PersistedPlayerPrice>;
          }
        | undefined;
      if (isRealApiSource) {
        const curState = get();
        const nextPlayers = curState.players.map((p) =>
          resolveMatchForPlayerView({
            player: p,
            storeMatches: syncedToday,
            belongsToMatch: doesPlayerBelongToMatch,
          })
            ? p
            : toPlayerWithoutMatch(p)
        );
        if (nextPlayers.some((p, i) => p !== curState.players[i])) {
          normalizedPlayersPatch = {
            players: nextPlayers,
            playerPrices: withStoredPrices(
              curState.playerPrices,
              curState.players,
              nextPlayers,
              new Set()
            ),
          };
        }
      }
      const todayFeed = {
        source: clientFallback
          ? "CLIENT_FALLBACK"
          : typeof body?.source === "string" && body.source
          ? body.source
          : "UNKNOWN",
        message:
          !clientFallback && typeof body?.message === "string"
            ? body.message
            : null,
      };
      set({
        todayMatches: syncedToday,
        todayFeed,
        isLoadingTodayMatches: false,
        hasFetchedTodayMatches: true,
        ...(normalizedPlayersPatch ?? {}),
      });
      const result: TodayMatchesFetchResult = { ...todayFeed, matches: resolved };
      lastTodayMatches = { dateStr: todayStr, atMs: Date.now(), result };
      return result;
    };

    return {
      matches: initialMatches,
      todayMatches: [],
      todayFeed: null,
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

        const normalizedNames = {
          name: canonicalNames.name,
          englishName: canonicalNames.englishName,
          nationalTeam:
            resolveNationalTeamName(newPlayer.nationalTeam) ||
            newPlayer.nationalTeam ||
            "",
        };
        const listing = {
          tier: tierCfg.tier,
          totalShares: tierCfg.totalShares,
          marketSupply: tierCfg.marketSupply,
          basePrice: base,
          initialPrice: base,
        };

        // The copy may come from the view of another day; prices follow from today's match.
        const todayMatch = resolveMatchForPlayerView({
          player: newPlayer,
          storeMatches: get().matches,
          belongsToMatch: doesPlayerBelongToMatch,
        });
        const realMatch = todayMatch && isApiBackedMatch(todayMatch) ? todayMatch : undefined;
        if (realMatch || isApiBackedMatchId(newPlayer.matchId)) {
          const listed = toPlayerWithoutMatch({ ...newPlayer, ...normalizedNames, ...listing });
          const priced = realMatch
            ? createRealMatchPricing(Date.now())(
                listed,
                realMatch,
                savedPrice,
                findLineupEntryForPlayer(listed, realMatch)
              )
            : { player: listed, saved: toPersistedPlayerPrice(listed) };
          set({
            players: [...players, priced.player],
            playerPrices: { ...playerPrices, [listed.id]: priced.saved },
          });
          return listed.id;
        }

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
          ...normalizedNames,
          ...listing,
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
          openPrice: derived.openPrice,
          ...(derived.closePrice !== undefined
            ? { closePrice: derived.closePrice }
            : {}),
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

      seedTodayMatches: (seed) => {
        const todayStr = toKstDateStr(new Date());
        // A page that the server drew before midnight loads the list of the new day.
        if (seed.date !== todayStr) return false;
        lastTodayRequestAtMs = Date.now();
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
          lastTodayMatches.dateStr === toKstDateStr(new Date()) &&
          isWithin(lastTodayMatches.atMs, reuseWithinMs)
        ) {
          return lastTodayMatches.result;
        }
        return null;
      },

      fetchTodayMatches: async (options) => {
        const reusable = get().peekTodayMatches(options?.reuseWithinMs ?? 0);
        if (reusable) return reusable;
        const todayStr = toKstDateStr(new Date());
        if (inFlightToday) {
          // A request from before midnight brings yesterday's list; it must also land first.
          return inFlightToday.dateStr === todayStr
            ? inFlightToday.promise
            : inFlightToday.promise.then(() => get().fetchTodayMatches(options));
        }
        lastTodayRequestAtMs = Date.now();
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
            if (inFlightToday?.promise === task) inFlightToday = null;
          });

        inFlightToday = { dateStr: todayStr, promise: task };
        return task;
      },

      pollTodayMatches: (isVisible) => {
        if (!isVisible || isWithin(lastTodayRequestAtMs, LIVE_MATCH_POLL_MS)) return;
        const { todayMatches, matches } = get();
        if (hasLiveApiMatch([...todayMatches, ...matches], Date.now())) {
          void get().fetchTodayMatches();
        }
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

        // Data is priced when it arrives; between two ticks only a running clock moves a price.
        const hasClockMoved = (match: Match): boolean => {
          const before = resolvePricingClock(match, lastTickAtMs);
          const now = resolvePricingClock(match, nowMs);
          return before?.phase !== now?.phase || before?.minute !== now?.minute;
        };
        const movedMatchIds = new Set(
          updatedMatches
            .filter((m) => isApiBackedMatch(m) && hasClockMoved(m))
            .map((m) => m.id)
        );
        lastTickAtMs = nowMs;
        const priceInMatch = createRealMatchPricing(nowMs);

        const updatedPlayers = players.map((player) => {
          // The player's own fixture is authoritative: a PRE/HT/FT fixture must
          // never inherit ticks from another live fixture of the same team.
          const match = resolveMatchForPlayerView({
            player,
            storeMatches: updatedMatches,
            belongsToMatch: doesPlayerBelongToMatch,
          });
          if (match && isApiBackedMatch(match)) {
            if (!movedMatchIds.has(match.id)) return player;
            const priced = priceInMatch(player, match, playerPrices[player.id]);
            nextPlayerPrices[player.id] = priced.saved;
            return priced.player;
          }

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
            match?.providerMode !== "SCORE_ONLY" &&
            !Array.isArray(match?.events);

          const tickEval = evaluateSimulatedTickEvent({
            playerId: player.id,
            position: player.position,
            basePrice,
            currentPrice: safeCurrentPrice,
            currentMinute,
            existingEvents: player.events ?? [],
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

        const haveMatchesChanged = updatedMatches.some((m, i) => m !== matches[i]);
        if (!haveMatchesChanged && updatedPlayers.every((p, i) => p === players[i])) return;
        if (!haveMatchesChanged) {
          set({ players: updatedPlayers, playerPrices: nextPlayerPrices });
          return;
        }

        const tickTodayStr = toKstDateStr(new Date());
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
