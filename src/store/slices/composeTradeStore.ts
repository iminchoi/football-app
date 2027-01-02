import type { StateCreator } from "zustand";
import type {
  Holding,
  Match,
  PersistedPlayerPrice,
  Player,
  PointTransaction,
  StoredUserAccount,
  UserSession,
  WalletPortfolioState,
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
  const portfolioSliceCreator = createPortfolioSlice({
    initialCash,
    authEpochRef,
  });
  const squadSliceCreator = createSquadSlice();
  const followSliceCreator = createFollowSlice({ authEpochRef });

  return (set, get, api) => ({
    ...authSliceCreator(set, get, api),
    ...marketSliceCreator(set, get, api),
    ...portfolioSliceCreator(set, get, api),
    ...squadSliceCreator(set, get, api),
    ...followSliceCreator(set, get, api),

    // Resets the default wallet only (as `RESET` does on the server) and makes it
    // active again; cached league wallets are kept.
    resetAll: () => {
      // Answers to requests from before the reset belong to the old wallet.
      authEpochRef.current += 1;
      const state = get();
      const { user } = state;
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.removeItem("pitch-trade-storage-v1");
        window.localStorage.removeItem("fotmob-pitchtrade-storage-v2");
        window.localStorage.removeItem("fotmob-pitchtrade-storage-v3");
      }
      const walletsById = state.defaultWalletId
        ? {
            ...state.walletsById,
            [state.defaultWalletId]: {
              walletId: state.defaultWalletId,
              cash: initialCash,
              realizedPnL: 0,
              holdings: {},
              transactions: [],
            },
          }
        : state.walletsById;
      const nextAccounts = syncActiveUserToAccounts({
        ...state,
        activeWalletId: null,
        walletsById,
        cash: initialCash,
        realizedPnL: 0,
        holdings: {},
        transactions: [],
        watchlist: [],
        follows: [],
      });
      set({
        accounts: nextAccounts,
        activeWalletId: null,
        walletsById,
        cash: initialCash,
        realizedPnL: 0,
        user: user ? { ...user, cash: initialCash } : null,
        matches: initialMatches,
        todayMatches: [],
        todayFeed: null,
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
        const walletId = get().defaultWalletId;
        void fetch("/api/portfolio", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "RESET",
            userId: user.id,
            nickname: user.name,
          }),
        })
          // An order sent before the reset may have loaded the wallet from before it.
          .then((res) =>
            res.ok
              ? get().hydratePortfolioFromServer(undefined, walletId ? { walletId } : undefined)
              : undefined
          )
          .catch(() => {});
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
    activeWalletId: state.activeWalletId,
    defaultWalletId: state.defaultWalletId,
    walletsById: state.walletsById,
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

function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sanitizePersistedTransactions(raw: unknown): PointTransaction[] {
  return Array.isArray(raw) ? (raw as PointTransaction[]) : [];
}

/** Keep only well-formed wallet caches whose key matches their `walletId`. */
function sanitizePersistedWallets(
  raw: unknown
): Record<string, WalletPortfolioState> {
  if (!isPlainRecord(raw)) return {};
  const result: Record<string, WalletPortfolioState> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (!isPlainRecord(entry) || entry.walletId !== key || !key) continue;
    const cash = readFiniteNumber(entry.cash);
    if (cash === null) continue;
    result[key] = {
      walletId: key,
      cash: roundToTen(cash),
      realizedPnL: roundToTen(readFiniteNumber(entry.realizedPnL) ?? 0),
      holdings: sanitizePersistedHoldings(entry.holdings),
      transactions: sanitizePersistedTransactions(entry.transactions),
    };
  }
  return result;
}

function readPersistedWalletId(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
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
 * Rehydrate only the 14 whitelisted persisted fields onto normalized initial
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
  const transactions = sanitizePersistedTransactions(persisted.transactions);
  // Storage written before wallets existed has none of these keys: the top-level
  // fields are then the default wallet, which is active.
  const walletsById = sanitizePersistedWallets(persisted.walletsById);
  const defaultWalletId = readPersistedWalletId(persisted.defaultWalletId);
  const persistedActiveWalletId = readPersistedWalletId(persisted.activeWalletId);
  const activeWalletId =
    persistedActiveWalletId === defaultWalletId ? null : persistedActiveWalletId;
  const watchlist = Array.isArray(persisted.watchlist)
    ? persisted.watchlist.filter((id): id is string => typeof id === "string")
    : currentState.watchlist;
  const squadFeeds = sanitizePersistedSquadFeeds(persisted.squadFeeds);
  // `user.cash` is the default wallet's balance even while a league wallet is active.
  const defaultWalletCache =
    activeWalletId !== null && defaultWalletId
      ? walletsById[defaultWalletId]
      : undefined;
  const user = sanitizePersistedUser(
    persisted.user,
    defaultWalletCache?.cash ?? cash
  );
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
    activeWalletId,
    defaultWalletId,
    walletsById,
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
