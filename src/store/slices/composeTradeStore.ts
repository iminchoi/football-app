import type { StateCreator } from "zustand";
import type { Match, Player } from "../../types/index.ts";
import { roundToTen } from "../../lib/priceEngine.ts";
import { sanitizePersistedSquadFeeds } from "../../lib/squadFeed.ts";
import { syncActiveUserToAccounts } from "./authHelpers.ts";
import { createAuthSlice } from "./authSlice.ts";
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

  const authSliceCreator = createAuthSlice({ initialCash, signOutSupabase });
  const marketSliceCreator = createMarketSlice({
    initialMatches,
    initialPlayers: normalizedInitialPlayers,
    initialExpandedMatchIds: expandedIds,
  });
  const portfolioSliceCreator = createPortfolioSlice({ initialCash });
  const squadSliceCreator = createSquadSlice();

  return (set, get, api) => ({
    ...authSliceCreator(set, get, api),
    ...marketSliceCreator(set, get, api),
    ...portfolioSliceCreator(set, get, api),
    ...squadSliceCreator(set, get, api),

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
      });
      set({
        accounts: nextAccounts,
        cash: initialCash,
        realizedPnL: 0,
        user: user ? { ...user, cash: initialCash } : null,
        matches: initialMatches,
        players: normalizedInitialPlayers,
        playerPrices: {},
        holdings: {},
        transactions: [],
        watchlist: [],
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
    playerPrices: state.playerPrices,
    squadFeeds: state.squadFeeds,
  };
}

/** Rehydrate persisted storage snapshot onto normalized initial store state. */
export function mergePersistedTradeStoreState(
  persistedState: unknown,
  currentState: TradeStoreState
): TradeStoreState {
  const persisted = (persistedState as Partial<TradeStoreState>) ?? {};
  const cash = roundToTen(persisted.cash ?? currentState.cash);
  const realizedPnL = roundToTen(
    persisted.realizedPnL ?? currentState.realizedPnL
  );
  const playerPrices = persisted.playerPrices ?? {};
  const mergedPlayers = applyPersistedPrices(
    currentState.players,
    playerPrices,
    currentState.matches
  );
  const accounts = { ...(persisted.accounts ?? {}) };
  const watchlist = Array.isArray(persisted.watchlist)
    ? persisted.watchlist
    : currentState.watchlist;
  const squadFeeds = sanitizePersistedSquadFeeds(persisted.squadFeeds);

  return {
    ...currentState,
    ...persisted,
    accounts,
    watchlist,
    squadFeeds,
    cash,
    realizedPnL,
    playerPrices,
    players: mergedPlayers,
    user: persisted.user
      ? {
          ...persisted.user,
          cash,
        }
      : null,
  };
}
