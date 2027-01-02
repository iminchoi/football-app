import type { StateCreator } from "zustand";
import {
  buildActiveMatchContext,
  type Holding,
  type Player,
  type PointTransaction,
} from "../../types/index.ts";
import {
  isApiBackedMatch,
  resolveActiveTodayMatches,
  resolveMatchClock,
  resolveMatchForPlayerView,
} from "../../lib/matchSync.ts";
import { validateTradeOrder } from "../../lib/orderGate.ts";
import { formatPlayerDisplayName } from "../../lib/playerDisplayName.ts";
import { resolveTradingStatus } from "../../lib/matchMarket.ts";
import { resolvePlayerQuote } from "../../lib/playerQuote.ts";
import { roundToTen } from "../../lib/priceEngine.ts";
import type { LeagueSummary } from "../../lib/leagues.ts";
import type { AuthEpochRef } from "./authSlice.ts";
import {
  normalizeAccountKey,
  resolveDefaultWalletFields,
  syncActiveUserToAccounts,
  type WalletPortfolioFields,
} from "./authHelpers.ts";
import { doesPlayerBelongToMatch } from "./marketHelpers.ts";
import { resolvePlayerFollowName } from "./followSlice.ts";
import type { PortfolioSlice, TradeStoreState } from "./types.ts";

interface ServerLedgerEntryPayload {
  id: string;
  userId: string;
  playerId: string;
  side: "BUY" | "SELL";
  quantity: number;
  unitPrice: number;
  totalAmount: number;
  createdAt: string;
  playerName?: string;
  teamShort?: string;
  balanceAfter?: number;
  realizedPnL?: number;
}

interface ServerUserPayload {
  defaultWalletId?: string;
}

interface ServerPortfolioPayload {
  success: boolean;
  source?: "file" | "postgres";
  walletId?: string;
  user?: ServerUserPayload;
  cashBalance: number;
  holdings: Record<string, Holding>;
  entries: ServerLedgerEntryPayload[];
}

interface ServerOrderResponsePayload {
  success: boolean;
  code?: string;
  source?: "file" | "postgres";
  message: string;
  executedPrice?: number;
  totalAmount?: number;
  realizedPnL?: number;
  idempotentReplay?: boolean;
  entry?: ServerLedgerEntryPayload;
  portfolio?: {
    walletId?: string;
    user?: ServerUserPayload;
    cashBalance: number;
    holdings: Record<string, Holding>;
    entries: ServerLedgerEntryPayload[];
  };
}

/** How long an order waits for its whole answer. */
const ORDER_TIMEOUT_MS = 15_000;

/** Refusals caused by a price or match state that this device does not show yet. */
const STALE_MARKET_CODES: ReadonlySet<string | undefined> = new Set([
  "PRICE_MISMATCH",
  "QUOTE_STALE",
  "SCORE_UNSETTLED",
  "LINEUP_UNCONFIRMED",
  "ORDER_GATE_REJECTED",
  "PLAYER_NOT_FOUND",
]);

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/** Wallet the top-level portfolio fields mirror; `null` when the default wallet's id is not known yet. */
function resolveActiveWalletKey(
  state: Pick<TradeStoreState, "activeWalletId" | "defaultWalletId">
): string | null {
  return state.activeWalletId ?? state.defaultWalletId;
}

function isWalletActive(state: TradeStoreState, walletId: string | null): boolean {
  return walletId === null
    ? state.activeWalletId === null
    : walletId === resolveActiveWalletKey(state);
}

/** Latest known fields of `walletId`: the top-level fields when it is active, else its cache. */
function readWalletFields(
  state: TradeStoreState,
  walletId: string | null
): WalletPortfolioFields | null {
  if (isWalletActive(state, walletId)) {
    return {
      cash: state.cash,
      realizedPnL: state.realizedPnL,
      holdings: state.holdings,
      transactions: state.transactions,
    };
  }
  return walletId ? state.walletsById[walletId] ?? null : null;
}

/**
 * State patch recording `fields` as the latest state of `walletId` (`null` = the
 * default wallet before its id is known). The top-level fields follow only when
 * that wallet is active; `user.cash` and the local account record follow only the
 * default wallet.
 */
function buildWalletPatch(
  state: TradeStoreState,
  walletId: string | null,
  fields: WalletPortfolioFields
): Partial<TradeStoreState> {
  const walletsById = walletId
    ? { ...state.walletsById, [walletId]: { walletId, ...fields } }
    : state.walletsById;
  const patch: Partial<TradeStoreState> = {
    walletsById,
    ...(isWalletActive(state, walletId) ? fields : {}),
  };
  if (walletId === null || walletId === state.defaultWalletId) {
    patch.accounts = syncActiveUserToAccounts({ ...state, ...patch });
    patch.user = state.user ? { ...state.user, cash: fields.cash } : null;
  }
  return patch;
}

function formatLedgerTimestamp(isoString: string): string {
  try {
    const dt = new Date(isoString);
    if (Number.isNaN(dt.getTime())) return isoString;
    return dt.toLocaleTimeString("ko-KR", {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return isoString;
  }
}

function mapServerEntriesToTransactions(
  entries: ServerLedgerEntryPayload[],
  players: Player[],
  existingTransactions: PointTransaction[],
  fallbackBalance: number
): PointTransaction[] {
  const existingById = new Map<string, PointTransaction>();
  for (const tx of existingTransactions) {
    existingById.set(tx.id, tx);
  }
  const playersById = new Map<string, Player>();
  for (const p of players) {
    playersById.set(p.id, p);
  }

  return entries.slice(0, 40).map((entry) => {
    const prevTx = existingById.get(entry.id);
    const matchedPlayer = playersById.get(entry.playerId);
    const playerName =
      entry.playerName ??
      prevTx?.playerName ??
      (matchedPlayer
        ? formatPlayerDisplayName(matchedPlayer, "full")
        : entry.playerId);
    const teamShort =
      entry.teamShort ?? prevTx?.teamShort ?? matchedPlayer?.teamShort ?? "CLB";

    return {
      id: entry.id,
      type: entry.side,
      playerId: entry.playerId,
      playerName,
      teamShort,
      quantity: entry.quantity,
      unitPrice: roundToTen(entry.unitPrice),
      totalAmount: roundToTen(entry.totalAmount),
      balanceAfter: roundToTen(
        entry.balanceAfter ?? prevTx?.balanceAfter ?? fallbackBalance
      ),
      ...(entry.realizedPnL !== undefined
        ? { realizedPnL: roundToTen(entry.realizedPnL) }
        : prevTx?.realizedPnL !== undefined
        ? { realizedPnL: prevTx.realizedPnL }
        : {}),
      timestamp: formatLedgerTimestamp(entry.createdAt),
    };
  });
}

export interface PortfolioSliceDeps {
  initialCash: number;
  authEpochRef?: AuthEpochRef;
}

export function createPortfolioSlice(
  deps: PortfolioSliceDeps
): StateCreator<TradeStoreState, [], [], PortfolioSlice> {
  const { initialCash } = deps;
  const epochRef = deps.authEpochRef ?? { current: 0 };

  return (set, get) => {
    let myLeaguesSeq = 0;
    /** Number of the last wallet request; a later one has a higher number. */
    let walletRequestSeq = 0;
    /** Number of the request whose answer a wallet shows, by wallet id. */
    const shownReadings = new Map<string | null, number>();
    /** Fills shown since the page was loaded. */
    let shownFills = 0;

    /**
     * Switch active wallet in local store state and cache the outgoing wallet.
     * Returns the resolved target wallet key (or `null` when default id is unknown).
     */
    const applyLocalWalletSwitch = (
      nextActive: string | null
    ): { switched: boolean; targetKey: string | null } => {
      const state = get();
      const normalizedNext =
        nextActive === null || nextActive === state.defaultWalletId
          ? null
          : nextActive;
      if (normalizedNext === state.activeWalletId) {
        return {
          switched: false,
          targetKey: normalizedNext ?? state.defaultWalletId,
        };
      }
      if (normalizedNext !== null && state.defaultWalletId === null) {
        return { switched: false, targetKey: null };
      }

      const currentKey = resolveActiveWalletKey(state);
      const walletsById = currentKey
        ? {
            ...state.walletsById,
            [currentKey]: {
              walletId: currentKey,
              cash: state.cash,
              realizedPnL: state.realizedPnL,
              holdings: state.holdings,
              transactions: state.transactions,
            },
          }
        : state.walletsById;
      const targetKey = normalizedNext ?? state.defaultWalletId;
      const cached = targetKey ? walletsById[targetKey] : undefined;
      const fallbackLeagueCash =
        normalizedNext !== null
          ? state.myLeagues.find((l) => l.walletId === normalizedNext)
              ?.walletCashBalance ?? 0
          : 0;

      set({
        activeWalletId: normalizedNext,
        walletsById,
        cash: cached?.cash ?? fallbackLeagueCash,
        realizedPnL: cached?.realizedPnL ?? 0,
        holdings: cached?.holdings ?? {},
        transactions: cached?.transactions ?? [],
      });
      return { switched: true, targetKey };
    };

    const syncLeagueWalletBalance = (
      myLeagues: LeagueSummary[],
      walletId: string | null,
      nextCash: number,
      filledAtIso?: string
    ): LeagueSummary[] => {
      if (!walletId) return myLeagues;
      let changed = false;
      const next = myLeagues.map((league) => {
        if (league.walletId !== walletId) return league;
        const nextFirstFill =
          league.firstFillAt ?? (filledAtIso ? filledAtIso : null);
        if (
          league.walletCashBalance === nextCash &&
          league.firstFillAt === nextFirstFill
        ) {
          return league;
        }
        changed = true;
        return {
          ...league,
          walletCashBalance: nextCash,
          firstFillAt: nextFirstFill,
        };
      });
      return changed ? next : myLeagues;
    };

    return {
    cash: initialCash,
    realizedPnL: 0,
    holdings: {},
    transactions: [],
    activeWalletId: null,
    defaultWalletId: null,
    walletsById: {},
    myLeagues: [],
    isLoadingMyLeagues: false,
    watchlist: [],

    // A league wallet can be activated only once the default wallet id is known
    // (set by the first portfolio sync), so the default wallet always has a cache key.
    setActiveWalletId: (walletId) => {
      const { switched, targetKey } = applyLocalWalletSwitch(walletId);
      if (!switched) return;
      void get().hydratePortfolioFromServer(
        undefined,
        targetKey ? { walletId: targetKey } : undefined
      );
    },

    activateWallet: async (walletId) => {
      const startUser = get().user;
      if (!startUser?.id) return;
      const startEpoch = epochRef.current;
      const startUserKey = normalizeAccountKey(startUser.id);
      const isSameSession = () => {
        const cur = get().user;
        return (
          epochRef.current === startEpoch &&
          Boolean(cur) &&
          normalizeAccountKey(cur!.id) === startUserKey
        );
      };

      if (walletId !== null && get().defaultWalletId === null) {
        // Hydrate the default wallet first so switching directly from `/leagues` never drops it.
        await get().hydratePortfolioFromServer({
          id: startUser.id,
          name: startUser.name,
        });
        if (!isSameSession() || get().defaultWalletId === null) return;
      }

      const { targetKey } = applyLocalWalletSwitch(walletId);
      await get().hydratePortfolioFromServer(
        undefined,
        targetKey ? { walletId: targetKey } : undefined
      );
    },

    hydrateMyLeaguesFromServer: async () => {
      if (typeof window === "undefined" || typeof fetch !== "function") return;
      const targetUser = get().user;
      if (!targetUser?.id) {
        set({ myLeagues: [], isLoadingMyLeagues: false });
        return;
      }
      const startEpoch = epochRef.current;
      const targetUserKey = normalizeAccountKey(targetUser.id);
      myLeaguesSeq += 1;
      const seq = myLeaguesSeq;
      const isStale = () => {
        const cur = get().user;
        return (
          epochRef.current !== startEpoch ||
          seq !== myLeaguesSeq ||
          !cur ||
          normalizeAccountKey(cur.id) !== targetUserKey
        );
      };

      set({ isLoadingMyLeagues: true });
      try {
        const qs = new URLSearchParams({
          mine: "1",
          userId: targetUser.id,
        });
        const res = await fetch(`/api/leagues?${qs.toString()}`, {
          method: "GET",
          cache: "no-store",
        });
        if (isStale()) return;
        if (!res.ok) {
          set({ isLoadingMyLeagues: false });
          return;
        }
        const data = (await res.json()) as {
          success?: boolean;
          leagues?: LeagueSummary[];
        };
        if (isStale()) return;
        if (!data.success || !Array.isArray(data.leagues)) {
          set({ isLoadingMyLeagues: false });
          return;
        }
        set({ myLeagues: data.leagues, isLoadingMyLeagues: false });
      } catch {
        if (!isStale()) {
          set({ isLoadingMyLeagues: false });
        }
      }
    },

    // The watchlist star is the PLAYER follow; `toggleFollow` keeps both lists in sync.
    toggleWatchlist: (playerId) => {
      get().toggleFollow({
        targetType: "PLAYER",
        targetId: playerId,
        targetName: resolvePlayerFollowName(get().players, playerId),
      });
    },

    buyPlayer: (playerId, quantity) => {
      if (!Number.isInteger(quantity) || quantity <= 0) {
        return {
          success: false,
          message: "수량은 1주 이상의 정수로 입력해주세요.",
        };
      }

      const {
        user,
        cash,
        players,
        matches,
        todayMatches,
        hasFetchedTodayMatches,
        holdings,
        transactions,
        activeMatchContext,
      } = get();
      if (!user) {
        return {
          success: false,
          message: "로그인이 필요한 서비스입니다.",
        };
      }

      const player = players.find((p) => p.id === playerId);
      if (!player) {
        return { success: false, message: "선수 정보를 찾을 수 없습니다." };
      }

      const activeTodayPool = resolveActiveTodayMatches(
        matches,
        todayMatches,
        hasFetchedTodayMatches
      );
      const playerMatch = resolveMatchForPlayerView({
        player,
        storeMatches: activeTodayPool,
        activeMatchContext,
        belongsToMatch: doesPlayerBelongToMatch,
      });
      const effectiveStatus = playerMatch
        ? resolveTradingStatus(playerMatch)
        : resolveMatchClock(undefined, activeMatchContext).status;
      const basePrice = roundToTen(
        player.basePrice ?? player.initialPrice ?? player.currentPrice
      );
      const effectiveCurrent = resolvePlayerQuote(
        player,
        effectiveStatus
      ).currentPrice;
      const gate = validateTradeOrder({
        side: "BUY",
        matchStatus: effectiveStatus,
        basePrice,
        currentPrice: effectiveCurrent,
        quantity,
        cash,
        lastMajorEventAt: player.lastMajorEventAt,
        isPriceFinal: player.isPriceFinal,
      });
      if (!gate.allowed) {
        return {
          success: false,
          message: gate.message ?? "주문을 실행할 수 없습니다.",
        };
      }

      const executedPrice = gate.executedPrice;
      const totalCost = roundToTen(executedPrice * quantity);

      const prev = holdings[playerId];
      const prevQty = prev ? prev.quantity : 0;
      const prevInvested = prev ? prev.quantity * prev.avgBuyPrice : 0;
      const newQty = prevQty + quantity;
      const newAvg = roundToTen((prevInvested + totalCost) / newQty);
      const nextCash = roundToTen(cash - totalCost);

      const displayName = formatPlayerDisplayName(player, "full");
      const newTx: PointTransaction = {
        id: `tx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        type: "BUY",
        playerId: player.id,
        playerName: displayName,
        teamShort: player.teamShort,
        quantity,
        unitPrice: executedPrice,
        totalAmount: totalCost,
        balanceAfter: nextCash,
        timestamp: formatLedgerTimestamp(new Date().toISOString()),
      };

      const resolvedHoldingContext = playerMatch
        ? buildActiveMatchContext(playerMatch)
        : activeMatchContext ?? prev?.matchContext;
      const nextHoldings = {
        ...holdings,
        [playerId]: {
          playerId,
          quantity: newQty,
          avgBuyPrice: newAvg,
          ...(resolvedHoldingContext
            ? { matchContext: resolvedHoldingContext }
            : {}),
        },
      };
      const nextTransactions = [newTx, ...transactions].slice(0, 40);
      const stateSnapshot = get();
      set(
        buildWalletPatch(stateSnapshot, resolveActiveWalletKey(stateSnapshot), {
          cash: nextCash,
          realizedPnL: stateSnapshot.realizedPnL,
          holdings: nextHoldings,
          transactions: nextTransactions,
        })
      );

      return {
        success: true,
        executedPrice,
        message: `${displayName} ${quantity}주 매수 완료 (-${totalCost.toLocaleString()} P)`,
      };
    },

    sellPlayer: (playerId, quantity) => {
      if (!Number.isInteger(quantity) || quantity <= 0) {
        return {
          success: false,
          message: "수량은 1주 이상의 정수로 입력해주세요.",
        };
      }

      const {
        user,
        cash,
        realizedPnL,
        players,
        matches,
        todayMatches,
        hasFetchedTodayMatches,
        holdings,
        transactions,
        activeMatchContext,
      } = get();
      if (!user) {
        return {
          success: false,
          message: "로그인이 필요한 서비스입니다.",
        };
      }

      const player = players.find((p) => p.id === playerId);
      if (!player) {
        return { success: false, message: "선수 정보를 찾을 수 없습니다." };
      }

      const prev = holdings[playerId];
      const effectiveContext = activeMatchContext ?? prev?.matchContext ?? null;
      const activeTodayPool = resolveActiveTodayMatches(
        matches,
        todayMatches,
        hasFetchedTodayMatches
      );
      const playerMatch = resolveMatchForPlayerView({
        player,
        storeMatches: activeTodayPool,
        activeMatchContext: effectiveContext,
        belongsToMatch: doesPlayerBelongToMatch,
      });
      const effectiveStatus = playerMatch
        ? resolveTradingStatus(playerMatch)
        : resolveMatchClock(undefined, effectiveContext).status;
      const basePrice = roundToTen(
        player.basePrice ?? player.initialPrice ?? player.currentPrice
      );
      const effectiveCurrent = resolvePlayerQuote(
        player,
        effectiveStatus
      ).currentPrice;
      const gate = validateTradeOrder({
        side: "SELL",
        matchStatus: effectiveStatus,
        basePrice,
        currentPrice: effectiveCurrent,
        quantity,
        holdingQuantity: prev?.quantity ?? 0,
        lastMajorEventAt: player.lastMajorEventAt,
        isPriceFinal: player.isPriceFinal,
      });
      if (!gate.allowed || !prev) {
        return {
          success: false,
          message: gate.message ?? "주문을 실행할 수 없습니다.",
        };
      }

      const executedPrice = gate.executedPrice;
      const totalProceeds = roundToTen(executedPrice * quantity);
      const txRealizedPnL = roundToTen(
        (executedPrice - prev.avgBuyPrice) * quantity
      );
      const nextRealizedPnL = roundToTen(realizedPnL + txRealizedPnL);
      const remainingQty = prev.quantity - quantity;
      const nextHoldings = { ...holdings };

      if (remainingQty === 0) {
        delete nextHoldings[playerId];
      } else {
        nextHoldings[playerId] = {
          ...prev,
          quantity: remainingQty,
        };
      }

      const nextCash = roundToTen(cash + totalProceeds);

      const displayName = formatPlayerDisplayName(player, "full");
      const newTx: PointTransaction = {
        id: `tx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        type: "SELL",
        playerId: player.id,
        playerName: displayName,
        teamShort: player.teamShort,
        quantity,
        unitPrice: executedPrice,
        totalAmount: totalProceeds,
        balanceAfter: nextCash,
        realizedPnL: txRealizedPnL,
        timestamp: formatLedgerTimestamp(new Date().toISOString()),
      };

      const nextTransactions = [newTx, ...transactions].slice(0, 40);
      const stateSnapshot = get();
      set(
        buildWalletPatch(stateSnapshot, resolveActiveWalletKey(stateSnapshot), {
          cash: nextCash,
          realizedPnL: nextRealizedPnL,
          holdings: nextHoldings,
          transactions: nextTransactions,
        })
      );

      return {
        success: true,
        executedPrice,
        message: `${displayName} ${quantity}주 매도 완료 (+${totalProceeds.toLocaleString()} P)`,
      };
    },

    hydratePortfolioFromServer: async (userOverride, options) => {
      if (typeof window === "undefined" || typeof fetch !== "function") return;
      const targetUser = userOverride ?? get().user;
      if (!targetUser?.id) return;
      const startEpoch = epochRef.current;
      const request = (walletRequestSeq += 1);
      const startFills = shownFills;
      const requestedWalletId =
        options?.walletId ?? get().activeWalletId ?? undefined;

      try {
        const qs = new URLSearchParams({
          userId: targetUser.id,
          ...(targetUser.name ? { nickname: targetUser.name } : {}),
          ...(requestedWalletId ? { walletId: requestedWalletId } : {}),
        });
        const res = await fetch(`/api/portfolio?${qs.toString()}`, {
          method: "GET",
          cache: "no-store",
        });
        if (!res.ok) {
          // Recover cleanly if a cached/active league wallet was kicked, expired, or removed.
          if (
            (res.status === 403 || res.status === 404) &&
            requestedWalletId
          ) {
            const currentState = get();
            if (
              epochRef.current !== startEpoch ||
              !currentState.user ||
              normalizeAccountKey(currentState.user.id) !==
                normalizeAccountKey(targetUser.id)
            ) {
              return;
            }
            if (requestedWalletId !== currentState.defaultWalletId) {
              const nextWallets = { ...currentState.walletsById };
              delete nextWallets[requestedWalletId];
              if (currentState.activeWalletId === requestedWalletId) {
                const defaultFields = resolveDefaultWalletFields(currentState);
                const accountFallback =
                  currentState.accounts[
                    normalizeAccountKey(currentState.user.id)
                  ];
                set({
                  activeWalletId: null,
                  walletsById: nextWallets,
                  cash:
                    defaultFields?.cash ??
                    accountFallback?.cash ??
                    initialCash,
                  realizedPnL:
                    defaultFields?.realizedPnL ??
                    accountFallback?.realizedPnL ??
                    0,
                  holdings:
                    defaultFields?.holdings ?? accountFallback?.holdings ?? {},
                  transactions:
                    defaultFields?.transactions ??
                    accountFallback?.transactions ??
                    [],
                });
                void get().hydratePortfolioFromServer(
                  undefined,
                  currentState.defaultWalletId
                    ? { walletId: currentState.defaultWalletId }
                    : undefined
                );
              } else {
                set({ walletsById: nextWallets });
              }
            }
          }
          return;
        }
        const data = (await res.json()) as ServerPortfolioPayload;
        if (!data.success) return;

        const currentState = get();
        if (
          epochRef.current !== startEpoch ||
          !currentState.user ||
          normalizeAccountKey(currentState.user.id) !==
            normalizeAccountKey(targetUser.id)
        ) {
          return;
        }

        const responseWalletId =
          readNonEmptyString(data.walletId) ?? requestedWalletId ?? null;
        const nextDefaultWalletId =
          readNonEmptyString(data.user?.defaultWalletId) ??
          (requestedWalletId ? null : responseWalletId) ??
          currentState.defaultWalletId;
        const stateWithDefault: TradeStoreState = {
          ...currentState,
          defaultWalletId: nextDefaultWalletId,
        };
        const isDefaultResponse =
          responseWalletId === null || responseWalletId === nextDefaultWalletId;

        if ((shownReadings.get(responseWalletId) ?? 0) > request) return;
        // It may be from before a fill that is shown already.
        if (shownFills !== startFills) {
          return await get().hydratePortfolioFromServer(userOverride, {
            walletId: responseWalletId ?? undefined,
          });
        }

        const hasServerActivity =
          data.entries.length > 0 ||
          Object.keys(data.holdings ?? {}).length > 0 ||
          roundToTen(data.cashBalance) !== initialCash;

        // Always trust PostgreSQL; for local file fallback, avoid wiping pre-existing local demo state when file is empty
        if (isDefaultResponse && data.source !== "postgres" && !hasServerActivity) {
          if (nextDefaultWalletId !== currentState.defaultWalletId) {
            set({ defaultWalletId: nextDefaultWalletId });
          }
          return;
        }

        shownReadings.set(responseWalletId, request);
        const previous = readWalletFields(stateWithDefault, responseWalletId);
        const nextCash = roundToTen(data.cashBalance);
        set({
          defaultWalletId: nextDefaultWalletId,
          ...buildWalletPatch(stateWithDefault, responseWalletId, {
            cash: nextCash,
            realizedPnL: previous?.realizedPnL ?? 0,
            holdings: data.holdings ?? {},
            transactions: mapServerEntriesToTransactions(
              data.entries ?? [],
              currentState.players,
              previous?.transactions ?? [],
              nextCash
            ),
          }),
          ...(!isDefaultResponse
            ? {
                myLeagues: syncLeagueWalletBalance(
                  currentState.myLeagues,
                  responseWalletId,
                  nextCash
                ),
              }
            : {}),
        });
      } catch {
        // Non-fatal: keep local store state when offline
      }
    },

    submitOrder: async (side, playerId, quantity) => {
      if (!Number.isInteger(quantity) || quantity <= 0) {
        return {
          success: false,
          message: "수량은 1주 이상의 정수로 입력해주세요.",
        };
      }

      const {
        user,
        cash,
        players,
        matches,
        todayMatches,
        hasFetchedTodayMatches,
        holdings,
        activeMatchContext,
      } = get();
      if (!user) {
        return {
          success: false,
          message: "로그인이 필요한 서비스입니다.",
        };
      }
      const requestUserKey = normalizeAccountKey(user.id);
      const requestWalletId = get().activeWalletId;
      const requestAuthEpoch = epochRef.current;
      const request = (walletRequestSeq += 1);
      const startFills = shownFills;
      const isSameUser = (): boolean => {
        const currentUser = get().user;
        return currentUser !== null && normalizeAccountKey(currentUser.id) === requestUserKey;
      };
      const isSameSession = (): boolean =>
        epochRef.current === requestAuthEpoch && isSameUser();

      const reloadOrderWallet = (): void => {
        const walletId = requestWalletId ?? get().defaultWalletId;
        void get().hydratePortfolioFromServer(
          undefined,
          walletId ? { walletId } : undefined
        );
      };

      const player = players.find((p) => p.id === playerId);
      if (!player) {
        return { success: false, message: "선수 정보를 찾을 수 없습니다." };
      }

      const prevHolding = holdings[playerId];
      const effectiveContext =
        activeMatchContext ?? prevHolding?.matchContext ?? null;
      const activeTodayPool = resolveActiveTodayMatches(
        matches,
        todayMatches,
        hasFetchedTodayMatches
      );
      const playerMatch = resolveMatchForPlayerView({
        player,
        storeMatches: activeTodayPool,
        activeMatchContext: effectiveContext,
        belongsToMatch: doesPlayerBelongToMatch,
      });
      const effectiveStatus = playerMatch
        ? resolveTradingStatus(playerMatch)
        : resolveMatchClock(undefined, effectiveContext).status;
      const basePrice = roundToTen(
        player.basePrice ?? player.initialPrice ?? player.currentPrice
      );
      const effectiveCurrent = resolvePlayerQuote(
        player,
        effectiveStatus
      ).currentPrice;

      // Fast client pre-check using the exact same orderGate before network round-trip
      const preGate = validateTradeOrder({
        side,
        matchStatus: effectiveStatus,
        basePrice,
        currentPrice: effectiveCurrent,
        quantity,
        cash,
        holdingQuantity: prevHolding?.quantity ?? 0,
        lastMajorEventAt: player.lastMajorEventAt,
        isPriceFinal: player.isPriceFinal,
      });
      if (!preGate.allowed) {
        return {
          success: false,
          message: preGate.message ?? "주문을 실행할 수 없습니다.",
          executedPrice: preGate.executedPrice,
        };
      }

      if (typeof window === "undefined" || typeof fetch !== "function") {
        return side === "BUY"
          ? get().buyPlayer(playerId, quantity)
          : get().sellPlayer(playerId, quantity);
      }

      const displayName = formatPlayerDisplayName(player, "full");
      const resolvedHoldingContext = playerMatch
        ? buildActiveMatchContext(playerMatch)
        : activeMatchContext ?? prevHolding?.matchContext ?? null;
      const idempotencyKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `ord-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), ORDER_TIMEOUT_MS);
      try {
        const res = await fetch("/api/orders", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            userId: user.id,
            ...(requestWalletId ? { walletId: requestWalletId } : {}),
            nickname: user.name,
            idempotencyKey,
            side,
            playerId: player.id,
            playerName: displayName,
            teamShort: player.teamShort,
            quantity,
            matchStatus: effectiveStatus,
            basePrice,
            currentPrice: effectiveCurrent,
            lastMajorEventAt: player.lastMajorEventAt,
            matchContext: resolvedHoldingContext,
          }),
        });

        const data = (await res.json()) as ServerOrderResponsePayload;
        if (!isSameSession()) {
          // The same user after a new sign-in or a reset: that wallet may have been read before the fill.
          if (isSameUser()) reloadOrderWallet();
          return {
            success: false,
            message:
              "계정 상태가 바뀌어 주문 결과를 표시하지 않았습니다. 거래 내역에서 체결 여부를 확인해주세요.",
          };
        }
        if (!res.ok || !data.success || !data.portfolio) {
          if (STALE_MARKET_CODES.has(data.code)) {
            void get().fetchTodayMatches({ reuseWithinMs: 0 });
          }
          if (
            data.code === "INSUFFICIENT_FUNDS" ||
            data.code === "INSUFFICIENT_HOLDINGS"
          ) {
            reloadOrderWallet();
          } else if (
            data.code === "PRICE_MISMATCH" &&
            // The price of a real match follows from the match, together with its chart.
            !(playerMatch && isApiBackedMatch(playerMatch)) &&
            typeof data.executedPrice === "number" &&
            Number.isFinite(data.executedPrice) &&
            data.executedPrice > 0
          ) {
            const syncedServerPrice = roundToTen(data.executedPrice);
            set((prev) => {
              const updatedPlayers = prev.players.map((p) =>
                p.id === player.id
                  ? {
                      ...p,
                      previousPrice: p.currentPrice,
                      currentPrice: syncedServerPrice,
                    }
                  : p
              );
              const prevPersisted = prev.playerPrices[player.id];
              return {
                players: updatedPlayers,
                ...(prevPersisted
                  ? {
                      playerPrices: {
                        ...prev.playerPrices,
                        [player.id]: {
                          ...prevPersisted,
                          previousPrice: prevPersisted.currentPrice,
                          currentPrice: syncedServerPrice,
                        },
                      },
                    }
                  : {}),
              };
            });
          }
          return {
            success: false,
            message: data.message ?? "주문을 실행할 수 없습니다.",
            executedPrice: data.executedPrice,
          };
        }

        const latestState = get();
        const responseWalletId =
          readNonEmptyString(data.portfolio.walletId) ??
          requestWalletId ??
          latestState.defaultWalletId;
        const nextDefaultWalletId =
          readNonEmptyString(data.portfolio.user?.defaultWalletId) ??
          (requestWalletId ? null : responseWalletId) ??
          latestState.defaultWalletId;
        const stateWithDefault: TradeStoreState = {
          ...latestState,
          defaultWalletId: nextDefaultWalletId,
        };
        // PnL and trade history accumulate on the wallet that filled the order,
        // read from its latest state (not the pre-request snapshot).
        const previous = readWalletFields(stateWithDefault, responseWalletId);
        const previousTransactions = previous?.transactions ?? [];
        const previousRealizedPnL = previous?.realizedPnL ?? 0;

        const nextCash = roundToTen(data.portfolio.cashBalance);
        const isDuplicateSellEntry =
          Boolean(data.idempotentReplay) ||
          (typeof data.entry?.id === "string" &&
            previousTransactions.some((tx) => tx.id === data.entry?.id));
        const nextRealizedPnL =
          side === "SELL" &&
          data.realizedPnL !== undefined &&
          !isDuplicateSellEntry
            ? roundToTen(previousRealizedPnL + data.realizedPnL)
            : previousRealizedPnL;

        set({
          defaultWalletId: nextDefaultWalletId,
          ...buildWalletPatch(stateWithDefault, responseWalletId, {
            cash: nextCash,
            realizedPnL: nextRealizedPnL,
            holdings: data.portfolio.holdings ?? {},
            transactions: mapServerEntriesToTransactions(
              data.portfolio.entries ?? [],
              latestState.players,
              previousTransactions,
              nextCash
            ),
          }),
          ...(responseWalletId && responseWalletId !== nextDefaultWalletId
            ? {
                myLeagues: syncLeagueWalletBalance(
                  latestState.myLeagues,
                  responseWalletId,
                  nextCash,
                  data.entry?.createdAt ?? new Date().toISOString()
                ),
              }
            : {}),
        });

        // Nobody knows which is newer when another answer was shown while this one was on its way.
        const isOvertaken =
          shownFills !== startFills || (shownReadings.get(responseWalletId) ?? 0) > request;
        shownFills += 1;
        if (isOvertaken) reloadOrderWallet();
        void get().hydrateSquadFeedsFromServer();

        return {
          success: true,
          executedPrice: data.executedPrice,
          message: data.message,
        };
      } catch {
        if (!isSameSession()) {
          if (isSameUser()) reloadOrderWallet();
          return {
            success: false,
            message: "사용자 세션이 변경되어 주문을 취소했습니다.",
          };
        }
        // Only the server fills orders, and it may have filled this one before its answer was lost.
        reloadOrderWallet();
        return {
          success: false,
          message: controller.signal.aborted
            ? "서버 응답이 늦어 주문 결과를 확인하지 못했습니다. 보유 내역을 확인한 뒤 다시 주문해주세요."
            : "네트워크 오류로 주문을 처리하지 못했습니다. 다시 시도해주세요.",
        };
      } finally {
        clearTimeout(timeout);
      }
    },

    addAdminCash: (amount = 1000000) => {
      const state = get();
      const { user } = state;
      // Top-ups always go to the default wallet, matching `adjustCash` on the server.
      const defaultFields = resolveDefaultWalletFields(state);
      if (
        user?.role !== "admin" ||
        process.env.NODE_ENV === "production" ||
        !defaultFields
      ) {
        return { added: 0, nextCash: defaultFields?.cash ?? state.cash };
      }
      const added = roundToTen(amount);
      const nextCash = roundToTen(defaultFields.cash + added);
      set(
        buildWalletPatch(state, state.defaultWalletId, {
          ...defaultFields,
          cash: nextCash,
        })
      );
      if (typeof window !== "undefined" && typeof fetch === "function") {
        void fetch("/api/portfolio", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "ADMIN_TOPUP",
            userId: user.id,
            nickname: user.name,
            amount: added,
          }),
        }).catch(() => {});
      }
      return { added, nextCash };
    },
  };
  };
}
