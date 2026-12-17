import type { StateCreator } from "zustand";
import type {
  Holding,
  Match,
  PersistedPlayerPrice,
  Player,
  PointTransaction,
  StoredUserAccount,
  UserSession,
} from "../../types/index.ts";
import { roundToTen } from "../../lib/priceEngine.ts";
import { sanitizePersistedSquadFeeds } from "../../lib/squadFeed.ts";
import {
  isNotifyMinutesBefore,
  sanitizeFollowRecords,
} from "../../lib/follow.ts";
import { syncActiveUserToAccounts } from "./authHelpers.ts";
import { createAuthSlice, type AuthEpochRef } from "./authSlice.ts";
import { createFollowSlice, reconcileForState } from "./followSlice.ts";
import {
  applyPersistedPrices,
  normalizeInitialPlayers,
} from "./marketHelpers.ts";
import {
  createMarketSlice,
  DEFAULT_EXPANDED_MATCH_IDS,
} from "./marketSlice.ts";
import { createPortfolioSlice } from "./portfolioSlice.ts";
import { createSquadSlice } from "./squadSlice.ts";
import type { TradeStoreState } from "./types.ts";

export const TRADE_STORE_STORAGE_KEY = "fotmob-pitchtrade-storage-v4";

export interface ComposeTradeStoreDeps {
  initialCash: number;
  initialMatches: Match[];
  initialPlayers: Player[];
  initialExpandedMatchIds?: readonly string[];
  signOutSupabase?: () => Promise<void>;
}

/** Compose auth, market, portfolio, squad slices and root `resetAll` into a single Zustand creator. */
export function createTradeStoreCreator(
  deps: ComposeTradeStoreDeps
): StateCreator<TradeStoreState, [], [], TradeStoreState> {
  const {
    initialCash,
    initialMatches,
    initialPlayers,
    initialExpandedMatchIds,
    signOutSupabase,
  } = deps;
  const normalizedInitialPlayers = normalizeInitialPlayers(
    initialPlayers,
    initialMatches
  );
  const expandedIds = [...(initialExpandedMatchIds ?? DEFAULT_EXPANDED_MATCH_IDS)];

  const authEpochRef: AuthEpochRef = { current: 0 };
  const authSliceCreator = createAuthSlice({
    initialCash,
    signOutSupabase,
    authEpochRef,
  });
  const marketSliceCreator = createMarketSlice({
    initialMatches,
    initialPlayers: normalizedInitialPlayers,
    initialExpandedMatchIds: expandedIds,
  });
  const portfolioSliceCreator = createPortfolioSlice({ initialCash });
  const squadSliceCreator = createSquadSlice();
  const followSliceCreator = createFollowSlice({ authEpochRef });

  return (set, get, api) => ({
    ...authSliceCreator(set, get, api),
    ...marketSliceCreator(set, get, api),
    ...portfolioSliceCreator(set, get, api),
    ...squadSliceCreator(set, get, api),
    ...followSliceCreator(set, get, api),

    resetAll: () => {
      const state = get();
      const { user } = state;
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.removeItem("pitch-trade-storage-v1");
        window.localStorage.removeItem("fotmob-pitchtrade-storage-v2");
        window.localStorage.removeItem("fotmob-pitchtrade-storage-v3");
      }
      const nextAccounts = syncActiveUserToAccounts({
        ...state,
        cash: initialCash,
        realizedPnL: 0,
        holdings: {},
        transactions: [],
        watchlist: [],
        follows: [],
      });
      set({
        accounts: nextAccounts,
        cash: initialCash,
        realizedPnL: 0,
        user: user ? { ...user, cash: initialCash } : null,
        matches: initialMatches,
        todayMatches: [],
        hasFetchedTodayMatches: false,
        players: normalizedInitialPlayers,
        playerPrices: {},
        holdings: {},
        transactions: [],
        watchlist: [],
        follows: [],
        notifications: [],
        unreadNotificationCount: 0,
        squadFeeds: [],
        expandedMatchIds: [...expandedIds],
        activeMatchContext: null,
      });
      if (
        user &&
        typeof window !== "undefined" &&
        typeof fetch === "function"
      ) {
        void fetch("/api/portfolio", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "RESET",
            userId: user.id,
            nickname: user.name,
          }),
        }).catch(() => {});
      }
    },
  });
}

/** Select the persisted subset of TradeStoreState (excludes master matches/players). */
export function partializeTradeStoreState(state: TradeStoreState) {
  return {
    cash: state.cash,
    holdings: state.holdings,
    transactions: state.transactions,
    realizedPnL: state.realizedPnL,
    user: state.user,
    accounts: state.accounts,
    watchlist: state.watchlist,
    follows: state.follows,
    defaultNotifyMinutes: state.defaultNotifyMinutes,
    playerPrices: state.playerPrices,
    squadFeeds: state.squadFeeds,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizePersistedHoldings(
  raw: unknown
): Record<string, Holding> {
  if (!isPlainRecord(raw)) return {};
  const result: Record<string, Holding> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (
      isPlainRecord(entry) &&
      typeof entry.playerId === "string" &&
      typeof entry.quantity === "number" &&
      Number.isFinite(entry.quantity) &&
      typeof entry.avgBuyPrice === "number" &&
      Number.isFinite(entry.avgBuyPrice)
    ) {
      result[key] = entry as unknown as Holding;
    }
  }
  return result;
}

function sanitizePersistedUser(
  raw: unknown,
  cash: number
): UserSession | null {
  if (
    !isPlainRecord(raw) ||
    typeof raw.id !== "string" ||
    typeof raw.name !== "string" ||
    (raw.role !== "admin" && raw.role !== "user")
  ) {
    return null;
  }
  return {
    id: raw.id,
    name: raw.name,
    role: raw.role,
    cash,
    ...(typeof raw.email === "string" ? { email: raw.email } : {}),
    ...(raw.authProvider === "supabase" || raw.authProvider === "local"
      ? { authProvider: raw.authProvider }
      : {}),
  };
}

/**
 * Rehydrate only the 11 whitelisted persisted fields onto normalized initial
 * store state so corrupted localStorage payloads cannot crash selectors or
 * overwrite slice actions / master fixtures.
 */
export function mergePersistedTradeStoreState(
  persistedState: unknown,
  currentState: TradeStoreState
): TradeStoreState {
  const persisted = isPlainRecord(persistedState) ? persistedState : {};
  const cash =
    typeof persisted.cash === "number" && Number.isFinite(persisted.cash)
      ? roundToTen(persisted.cash)
      : currentState.cash;
  const realizedPnL =
    typeof persisted.realizedPnL === "number" &&
    Number.isFinite(persisted.realizedPnL)
      ? roundToTen(persisted.realizedPnL)
      : currentState.realizedPnL;
  const playerPrices: Record<string, PersistedPlayerPrice> = isPlainRecord(
    persisted.playerPrices
  )
    ? (persisted.playerPrices as Record<string, PersistedPlayerPrice>)
    : {};
  const mergedPlayers = applyPersistedPrices(
    currentState.players,
    playerPrices,
    currentState.matches
  );
  const accounts: Record<string, StoredUserAccount> = isPlainRecord(
    persisted.accounts
  )
    ? { ...(persisted.accounts as Record<string, StoredUserAccount>) }
    : {};
  const holdings = sanitizePersistedHoldings(persisted.holdings);
  const transactions: PointTransaction[] = Array.isArray(persisted.transactions)
    ? (persisted.transactions as PointTransaction[])
    : [];
  const watchlist = Array.isArray(persisted.watchlist)
    ? persisted.watchlist.filter((id): id is string => typeof id === "string")
    : currentState.watchlist;
  const squadFeeds = sanitizePersistedSquadFeeds(persisted.squadFeeds);
  const user = sanitizePersistedUser(persisted.user, cash);
  const defaultNotifyMinutes = isNotifyMinutesBefore(
    persisted.defaultNotifyMinutes
  )
    ? persisted.defaultNotifyMinutes
    : currentState.defaultNotifyMinutes;
  // Storage written before follows existed has only `watchlist`; rebuild the PLAYER follows from it.
  const followState = reconcileForState(
    { players: currentState.players, defaultNotifyMinutes },
    watchlist,
    sanitizeFollowRecords(persisted.follows)
  );

  return {
    ...currentState,
    accounts,
    holdings,
    transactions,
    watchlist: followState.watchlist,
    follows: followState.follows,
    defaultNotifyMinutes,
    squadFeeds,
    cash,
    realizedPnL,
    playerPrices,
    players: mergedPlayers,
    user,
  };
}
