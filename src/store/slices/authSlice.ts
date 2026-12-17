import type { StateCreator } from "zustand";
import type { StoredUserAccount, UserSession } from "../../types/index.ts";
import { roundToTen } from "../../lib/priceEngine.ts";
import {
  ADMIN_DEFAULT_HASH,
  hashPassword,
  normalizeAccountKey,
  syncActiveUserToAccounts,
} from "./authHelpers.ts";
import type { AuthSlice, TradeStoreState } from "./types.ts";

export interface AuthSliceDeps {
  initialCash: number;
  signOutSupabase?: () => Promise<void>;
}

export function createAuthSlice(
  deps: AuthSliceDeps
): StateCreator<TradeStoreState, [], [], AuthSlice> {
  const { initialCash, signOutSupabase } = deps;

  return (set, get) => {
    let inFlightAuthSyncPromise: Promise<UserSession | null> | null = null;
    let authEpoch = 0;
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
          const adminWatchlist = existingAdmin?.watchlist ?? [];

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
            createdAt: existingAdmin?.createdAt ?? new Date().toISOString(),
          };

          authEpoch += 1;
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
      const restoredWatchlist = targetAccount.watchlist ?? [];

      authEpoch += 1;
      inFlightAuthSyncPromise = null;
      set({
        accounts: nextAccounts,
        cash: restoredCash,
        realizedPnL: restoredRealizedPnL,
        holdings: restoredHoldings,
        transactions: restoredTransactions,
        watchlist: restoredWatchlist,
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
        createdAt: new Date().toISOString(),
      };

      authEpoch += 1;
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
      const syncEpoch = authEpoch;
      authSyncSeq += 1;
      const syncSeq = authSyncSeq;
      const isStale = () => syncEpoch !== authEpoch || syncSeq !== authSyncSeq;
      const task = (async (): Promise<UserSession | null> => {
        try {
          const res = await fetch("/api/auth/me", {
            method: "GET",
            cache: "no-store",
          });
          if (isStale()) return get().user;
          if (!res.ok) return get().user;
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
              set({
                user: null,
                cash: initialCash,
                realizedPnL: 0,
                holdings: {},
                transactions: [],
                watchlist: [],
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

          set({
            user: nextUser,
            cash: nextUser.cash,
            ...(isDifferentUser
              ? { holdings: {}, transactions: [], realizedPnL: 0 }
              : {}),
          });

          await get().hydratePortfolioFromServer({
            id: nextUser.id,
            name: nextUser.name,
          });
          if (isStale()) return get().user;
          void get().hydrateSquadFeedsFromServer();
          return nextUser;
        } catch {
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
      authEpoch += 1;
      inFlightAuthSyncPromise = null;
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
      });
    },
  };
  };
}
