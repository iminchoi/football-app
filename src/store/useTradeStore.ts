import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import {
  INITIAL_CASH,
  INITIAL_MATCHES,
  INITIAL_PLAYERS,
} from "@/data/dummyData";
import {
  roundToTen,
  clampToPriceLimit,
  calculateChangePercentFromOpen,
} from "@/lib/priceEngine";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import {
  createTradeStoreCreator,
  mergePersistedTradeStoreState,
  partializeTradeStoreState,
  TRADE_STORE_STORAGE_KEY,
} from "./slices/composeTradeStore";

export { roundToTen, clampToPriceLimit, calculateChangePercentFromOpen };

export {
  normalizeAccountKey,
  hashPassword,
  resolveDefaultWalletFields,
} from "./slices/authHelpers";

export {
  isNationalTeamInfo,
  isNationalTeamMatch,
  doesPlayerBelongToTeam,
  doesPlayerBelongToMatch,
  filterPlayersForMatch,
} from "./slices/marketHelpers";

export type {
  AuthActionResult,
  ForceGoalResult,
  SquadActionResult,
  TradeExecutionResult,
  AuthSlice,
  MarketSlice,
  PortfolioSlice,
  SquadSlice,
  TradeStoreState,
} from "./slices/types";

import type { TradeStoreState } from "./slices/types";

export const useTradeStore = create<TradeStoreState>()(
  persist(
    createTradeStoreCreator({
      initialCash: INITIAL_CASH,
      initialMatches: INITIAL_MATCHES,
      initialPlayers: INITIAL_PLAYERS,
      signOutSupabase: async () => {
        const supabase = getSupabaseBrowserClient();
        if (supabase) {
          await supabase.auth.signOut();
        }
      },
    }),
    {
      name: TRADE_STORE_STORAGE_KEY,
      storage: createJSONStorage(() => localStorage),
      // Persist only user session, account registry, asset data, watchlist, and lightweight playerPrices map (never master matches/players)
      partialize: partializeTradeStoreState,
      merge: mergePersistedTradeStoreState,
    }
  )
);
