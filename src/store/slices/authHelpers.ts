import type {
  Holding,
  PointTransaction,
  StoredUserAccount,
} from "../../types/index.ts";
import { roundToTen } from "../../lib/priceEngine.ts";
import type { TradeStoreState } from "./types.ts";

/** Normalize account lookup key for case-insensitive ID matching. */
export const normalizeAccountKey = (id: string): string =>
  id.trim().toLowerCase();

/** Salted multi-round password hash to avoid plain-text storage in localStorage. */
export function hashPassword(accountKey: string, rawPassword: string): string {
  const payload = `pitch-trade-salt-v1:${accountKey.toLowerCase()}:${rawPassword}`;
  let h1 = 0x811c9dc5;
  let h2 = 0xdeadbeef;
  for (let round = 0; round < 256; round++) {
    for (let i = 0; i < payload.length; i++) {
      const code = payload.charCodeAt(i) ^ (round & 0xff);
      h1 = Math.imul(h1 ^ code, 0x01000193);
      h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
    }
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const hex2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `ptv1$${hex1}${hex2}`;
}

export const ADMIN_DEFAULT_HASH = hashPassword("admin", "Admin1234");

/** Portfolio fields kept per wallet. */
export interface WalletPortfolioFields {
  cash: number;
  realizedPnL: number;
  holdings: Record<string, Holding>;
  transactions: PointTransaction[];
}

type WalletViewState = Pick<
  TradeStoreState,
  | "activeWalletId"
  | "defaultWalletId"
  | "walletsById"
  | "cash"
  | "realizedPnL"
  | "holdings"
  | "transactions"
>;

/**
 * The default wallet's portfolio: the top-level fields while it is active,
 * otherwise its cached entry. `null` when a league wallet is active and the
 * default wallet is not cached.
 */
export function resolveDefaultWalletFields(
  state: WalletViewState
): WalletPortfolioFields | null {
  if (
    state.activeWalletId === null ||
    state.activeWalletId === state.defaultWalletId
  ) {
    return {
      cash: state.cash,
      realizedPnL: state.realizedPnL,
      holdings: state.holdings,
      transactions: state.transactions,
    };
  }
  const cached = state.defaultWalletId
    ? state.walletsById[state.defaultWalletId]
    : undefined;
  return cached
    ? {
        cash: cached.cash,
        realizedPnL: cached.realizedPnL,
        holdings: cached.holdings,
        transactions: cached.transactions,
      }
    : null;
}

/**
 * Copy the signed-in user's state into their local account record. The record
 * always stores the default wallet, so an active league wallet never replaces it.
 */
export function syncActiveUserToAccounts(
  state: Pick<
    TradeStoreState,
    | "user"
    | "accounts"
    | "watchlist"
    | "follows"
  > &
    WalletViewState
): Record<string, StoredUserAccount> {
  const nextAccounts = { ...(state.accounts ?? {}) };
  if (!state.user) return nextAccounts;

  const key = normalizeAccountKey(state.user.id);
  const existing = nextAccounts[key];
  const defaultWallet = resolveDefaultWalletFields(state);
  const safeCash = roundToTen(defaultWallet?.cash ?? existing?.cash ?? state.user.cash);
  const safeRealizedPnL = roundToTen(
    defaultWallet?.realizedPnL ?? existing?.realizedPnL ?? 0
  );

  nextAccounts[key] = {
    id: existing?.id ?? state.user.id,
    name: existing?.name ?? state.user.name,
    role: existing?.role ?? state.user.role,
    passwordHash:
      existing?.passwordHash ?? (key === "admin" ? ADMIN_DEFAULT_HASH : ""),
    cash: safeCash,
    realizedPnL: safeRealizedPnL,
    holdings: defaultWallet?.holdings ?? existing?.holdings ?? {},
    transactions: defaultWallet?.transactions ?? existing?.transactions ?? [],
    watchlist: state.watchlist ?? existing?.watchlist ?? [],
    follows: state.follows ?? existing?.follows ?? [],
    createdAt: existing?.createdAt ?? new Date().toISOString(),
  };

  return nextAccounts;
}
