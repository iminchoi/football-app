import type { StateCreator } from "zustand";
import type { StoredUserAccount, UserSession } from "../../types/index.ts";
import { roundToTen } from "../../lib/priceEngine.ts";
import {
  ADMIN_DEFAULT_HASH,
  hashPassword,
  normalizeAccountKey,
  syncActiveUserToAccounts,
} from "./authHelpers.ts";
import { unsubscribeBrowserPush } from "../../lib/push/browserPush.ts";
import { reconcileForState } from "./followSlice.ts";
import type { AuthSlice, TradeStoreState } from "./types.ts";

/**
 * Login generation counter. Every login, signup, and sign-out bumps it; async
 * actions compare it before applying a response so a reply started under an
 * earlier session is discarded.
 */
export interface AuthEpochRef {
  current: number;
}

export interface AuthSliceDeps {
  initialCash: number;
  signOutSupabase?: () => Promise<void>;
  /** Shared with slices that guard their own async responses; a private counter is used when omitted. */
  authEpochRef?: AuthEpochRef;
}

/** In-app notifications belong to one account; cleared whenever the signed-in account changes. */
const CLEARED_NOTIFICATIONS = { notifications: [], unreadNotificationCount: 0 };

/** Wallet ids, caches, and joined leagues belong to one account; cleared whenever the signed-in account changes. */
const CLEARED_WALLETS = {
  activeWalletId: null,
  defaultWalletId: null,
  walletsById: {},
  myLeagues: [],
  isLoadingMyLeagues: false,
};

export function createAuthSlice(
  deps: AuthSliceDeps
): StateCreator<TradeStoreState, [], [], AuthSlice> {
  const { initialCash, signOutSupabase } = deps;
  const epochRef = deps.authEpochRef ?? { current: 0 };

  return (set, get) => {
    let inFlightAuthSyncPromise: Promise<UserSession | null> | null = null;
    // Bumped by every sync so a superseded (older) response never overwrites a newer one.
    let authSyncSeq = 0;

    return {
    user: null,
    accounts: {},

    login: (id, password) => {
      const trimmedId = id.trim();
      if (!trimmedId || !password) {
        return {
          success: false,
          message: "아이디와 비밀번호를 모두 입력해주세요.",
        };
      }

      const state = get();
      const nextAccounts = syncActiveUserToAccounts(state);
      const accountKey = normalizeAccountKey(trimmedId);

      // Built-in Admin account verification (ID === 'Admin' && PW === 'Admin1234')
      if (accountKey === "admin") {
        if (trimmedId === "Admin" && password === "Admin1234") {
          const existingAdmin = nextAccounts["admin"];
          const adminCash = roundToTen(existingAdmin?.cash ?? initialCash);
          const adminRealizedPnL = roundToTen(
            existingAdmin?.realizedPnL ?? 0
          );
          const adminHoldings = existingAdmin?.holdings ?? {};
          const adminTransactions = existingAdmin?.transactions ?? [];
          const adminFollowState = reconcileForState(
            state,
            existingAdmin?.watchlist ?? [],
            existingAdmin?.follows ?? []
          );
          const adminWatchlist = adminFollowState.watchlist;

          const adminAccount: StoredUserAccount = {
            id: "Admin",
            name: "총괄관리자",
            role: "admin",
            passwordHash: ADMIN_DEFAULT_HASH,
            cash: adminCash,
            realizedPnL: adminRealizedPnL,
            holdings: adminHoldings,
            transactions: adminTransactions,
            watchlist: adminWatchlist,
            follows: adminFollowState.follows,
            createdAt: existingAdmin?.createdAt ?? new Date().toISOString(),
          };

          epochRef.current += 1;
          inFlightAuthSyncPromise = null;
          set({
            accounts: {
              ...nextAccounts,
              admin: adminAccount,
            },
            cash: adminCash,
            realizedPnL: adminRealizedPnL,
            holdings: adminHoldings,
            transactions: adminTransactions,
            watchlist: adminWatchlist,
            follows: adminFollowState.follows,
            ...CLEARED_NOTIFICATIONS,
            ...CLEARED_WALLETS,
            user: {
              id: "Admin",
              name: "총괄관리자",
              role: "admin",
              cash: adminCash,
            },
          });
          void get().hydratePortfolioFromServer({
            id: "Admin",
            name: "총괄관리자",
          });
          void get().hydrateMyLeaguesFromServer();
          void get().syncFollowsWithServer();
          return {
            success: true,
            message: "총괄관리자(Admin) 계정으로 로그인되었습니다.",
            role: "admin",
          };
        }
        return {
          success: false,
          message: "관리자 계정 아이디 또는 비밀번호가 일치하지 않습니다.",
        };
      }

      // Registered user verification against stored accounts
      const targetAccount = nextAccounts[accountKey];
      if (!targetAccount) {
        return {
          success: false,
          message: "등록되지 않은 아이디입니다. 회원가입을 먼저 진행해주세요.",
        };
      }

      const inputHash = hashPassword(accountKey, password);
      if (targetAccount.passwordHash !== inputHash) {
        return {
          success: false,
          message: "비밀번호가 일치하지 않습니다.",
        };
      }

      const restoredCash = roundToTen(targetAccount.cash ?? initialCash);
      const restoredRealizedPnL = roundToTen(targetAccount.realizedPnL ?? 0);
      const restoredHoldings = targetAccount.holdings ?? {};
      const restoredTransactions = targetAccount.transactions ?? [];
      const restoredFollowState = reconcileForState(
        state,
        targetAccount.watchlist ?? [],
        targetAccount.follows ?? []
      );

      epochRef.current += 1;
      inFlightAuthSyncPromise = null;
      set({
        accounts: nextAccounts,
        cash: restoredCash,
        realizedPnL: restoredRealizedPnL,
        holdings: restoredHoldings,
        transactions: restoredTransactions,
        watchlist: restoredFollowState.watchlist,
        follows: restoredFollowState.follows,
        ...CLEARED_NOTIFICATIONS,
        ...CLEARED_WALLETS,
        user: {
          id: targetAccount.id,
          name: targetAccount.name,
          role: targetAccount.role,
          cash: restoredCash,
        },
      });
      void get().hydratePortfolioFromServer({
        id: targetAccount.id,
        name: targetAccount.name,
      });
      void get().hydrateMyLeaguesFromServer();
      void get().syncFollowsWithServer();
      return {
        success: true,
        message: `${targetAccount.name}님 환영합니다!`,
        role: targetAccount.role,
      };
    },

    signup: (id, password, name) => {
      const trimmedId = id.trim();
      if (!trimmedId || !password) {
        return {
          success: false,
          message: "아이디와 비밀번호를 모두 입력해주세요.",
        };
      }

      if (/\s/.test(trimmedId)) {
        return {
          success: false,
          message: "아이디에는 공백을 포함할 수 없습니다.",
        };
      }

      if (trimmedId.length < 3 || trimmedId.length > 20) {
        return {
          success: false,
          message: "아이디는 3자 이상 20자 이하로 입력해주세요.",
        };
      }

      if (password.length < 4) {
        return {
          success: false,
          message: "비밀번호는 최소 4자 이상으로 입력해주세요.",
        };
      }

      const accountKey = normalizeAccountKey(trimmedId);
      if (accountKey === "admin") {
        return {
          success: false,
          message:
            "'Admin'은 예약된 총괄관리자 아이디입니다. 로그인 탭을 이용해주세요.",
        };
      }

      const state = get();
      const nextAccounts = syncActiveUserToAccounts(state);

      if (nextAccounts[accountKey]) {
        return {
          success: false,
          message: "이미 사용 중인 아이디입니다. 다른 아이디를 입력해주세요.",
        };
      }

      const displayName = name?.trim() || trimmedId;
      const newAccount: StoredUserAccount = {
        id: trimmedId,
        name: displayName,
        role: "user",
        passwordHash: hashPassword(accountKey, password),
        cash: initialCash,
        realizedPnL: 0,
        holdings: {},
        transactions: [],
        watchlist: [],
        follows: [],
        createdAt: new Date().toISOString(),
      };

      epochRef.current += 1;
      inFlightAuthSyncPromise = null;
      set({
        accounts: {
          ...nextAccounts,
          [accountKey]: newAccount,
        },
        cash: initialCash,
        holdings: {},
        transactions: [],
        watchlist: [],
        follows: [],
        ...CLEARED_NOTIFICATIONS,
        ...CLEARED_WALLETS,
        realizedPnL: 0,
        user: {
          id: trimmedId,
          name: displayName,
          role: "user",
          cash: initialCash,
        },
      });

      void get().hydratePortfolioFromServer({
        id: trimmedId,
        name: displayName,
      });
      void get().hydrateMyLeaguesFromServer();
      void get().syncFollowsWithServer();

      return {
        success: true,
        message: `${displayName}님 회원가입 완료! 초기 자금 ${initialCash.toLocaleString()} P가 지급되었습니다.`,
        role: "user",
      };
    },

    syncAuthSessionFromServer: async (options) => {
      if (typeof window === "undefined" || typeof fetch !== "function") {
        return get().user;
      }
      if (inFlightAuthSyncPromise && !options?.force) {
        return inFlightAuthSyncPromise;
      }
      let syncEpoch = epochRef.current;
      authSyncSeq += 1;
      const syncSeq = authSyncSeq;
      const isStale = () =>
        syncEpoch !== epochRef.current || syncSeq !== authSyncSeq;
      // A session that ended or began elsewhere: answers asked for before it are void.
      const startNewEpoch = () => {
        epochRef.current += 1;
        syncEpoch = epochRef.current;
      };
      const hydrateFallbackSupabaseSession = () => {
        if (isStale()) return;
        if (get().user?.authProvider === "supabase") {
          void get().hydratePortfolioFromServer();
          void get().hydrateMyLeaguesFromServer();
        }
      };
      const task = (async (): Promise<UserSession | null> => {
        try {
          const res = await fetch("/api/auth/me", {
            method: "GET",
            cache: "no-store",
          });
          if (isStale()) return get().user;
          if (!res.ok) {
            hydrateFallbackSupabaseSession();
            return get().user;
          }
          const data = (await res.json()) as {
            success: boolean;
            authEnabled?: boolean;
            user?: UserSession | null;
          };
          if (isStale()) return get().user;
          if (!data.authEnabled) {
            return get().user;
          }

          if (!data.user) {
            const current = get();
            if (current.user) {
              startNewEpoch();
              set({
                user: null,
                cash: initialCash,
                realizedPnL: 0,
                holdings: {},
                transactions: [],
                watchlist: [],
                follows: [],
                ...CLEARED_NOTIFICATIONS,
                ...CLEARED_WALLETS,
              });
            }
            return null;
          }

          const nextUser: UserSession = {
            id: data.user.id,
            name: data.user.name,
            role: data.user.role,
            cash: roundToTen(data.user.cash),
            email: data.user.email,
            authProvider: "supabase",
          };
          const prevUser = get().user;
          const isDifferentUser =
            !prevUser ||
            normalizeAccountKey(prevUser.id) !==
              normalizeAccountKey(nextUser.id);
          if (isDifferentUser) startNewEpoch();

          // `nextUser.cash` is the default wallet's balance, so it only replaces the
          // top-level cash while the default wallet is active.
          const keepsLeagueWallet = !isDifferentUser && get().activeWalletId !== null;

          // A guest's follows carry over into the first login (merged by
          // `syncFollowsWithServer`); switching from another account drops them.
          set({
            user: nextUser,
            ...(keepsLeagueWallet ? {} : { cash: nextUser.cash }),
            ...(isDifferentUser
              ? {
                  holdings: {},
                  transactions: [],
                  realizedPnL: 0,
                  ...CLEARED_NOTIFICATIONS,
                  ...CLEARED_WALLETS,
                  ...(prevUser ? { watchlist: [], follows: [] } : {}),
                }
              : {}),
          });

          const portfolioTask = get().hydratePortfolioFromServer({
            id: nextUser.id,
            name: nextUser.name,
          });
          void get().hydrateMyLeaguesFromServer();
          if (get().activeTab === "SQUAD") {
            void get().hydrateSquadFeedsFromServer();
          }
          void get().syncFollowsWithServer();
          await portfolioTask;
          if (isStale()) return get().user;
          return nextUser;
        } catch {
          hydrateFallbackSupabaseSession();
          return get().user;
        }
      })();

      inFlightAuthSyncPromise = task;
      try {
        return await task;
      } finally {
        if (inFlightAuthSyncPromise === task) {
          inFlightAuthSyncPromise = null;
        }
      }
    },

    signOutAll: async () => {
      epochRef.current += 1;
      inFlightAuthSyncPromise = null;
      if (typeof window !== "undefined") {
        // Stop kickoff pushes for the signed-out account on this (possibly shared) browser.
        void unsubscribeBrowserPush();
      }
      if (typeof window !== "undefined" && signOutSupabase) {
        try {
          await signOutSupabase();
        } catch {
          // Proceed to clear client state even if network signOut fails
        }
      }
      const state = get();
      const nextAccounts = syncActiveUserToAccounts(state);
      set({
        accounts: nextAccounts,
        user: null,
        cash: initialCash,
        realizedPnL: 0,
        holdings: {},
        transactions: [],
        watchlist: [],
        follows: [],
        ...CLEARED_NOTIFICATIONS,
        ...CLEARED_WALLETS,
      });
    },
  };
  };
}
