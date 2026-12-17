import type { StateCreator } from "zustand";
import {
  buildActiveMatchContext,
  type Holding,
  type Player,
  type PointTransaction,
} from "../../types/index.ts";
import {
  resolveActiveTodayMatches,
  resolveMatchClock,
  resolveMatchForPlayerView,
} from "../../lib/matchSync.ts";
import { validateTradeOrder } from "../../lib/orderGate.ts";
import { formatPlayerDisplayName } from "../../lib/playerDisplayName.ts";
import { resolvePlayerQuote } from "../../lib/playerQuote.ts";
import { roundToTen } from "../../lib/priceEngine.ts";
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
}

export function createPortfolioSlice(
  deps: PortfolioSliceDeps
): StateCreator<TradeStoreState, [], [], PortfolioSlice> {
  const { initialCash } = deps;

  return (set, get) => ({
    cash: initialCash,
    realizedPnL: 0,
    holdings: {},
    transactions: [],
    activeWalletId: null,
    defaultWalletId: null,
    walletsById: {},
    watchlist: [],

    // A league wallet can be activated only once the default wallet id is known
    // (set by the first portfolio sync), so the default wallet always has a cache key.
    setActiveWalletId: (walletId) => {
      const state = get();
      const nextActive =
        walletId === null || walletId === state.defaultWalletId ? null : walletId;
      if (nextActive === state.activeWalletId) return;
      if (nextActive !== null && state.defaultWalletId === null) return;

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
      const targetKey = nextActive ?? state.defaultWalletId;
      const cached = targetKey ? walletsById[targetKey] : undefined;

      set({
        activeWalletId: nextActive,
        walletsById,
        cash: cached?.cash ?? 0,
        realizedPnL: cached?.realizedPnL ?? 0,
        holdings: cached?.holdings ?? {},
        transactions: cached?.transactions ?? [],
      });
      void get().hydratePortfolioFromServer(
        undefined,
        targetKey ? { walletId: targetKey } : undefined
      );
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
      const effectiveStatus = resolveMatchClock(
        playerMatch,
        playerMatch ? null : activeMatchContext
      ).status;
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
      const effectiveStatus = resolveMatchClock(
        playerMatch,
        playerMatch ? null : effectiveContext
      ).status;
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
        if (!res.ok) return;
        const data = (await res.json()) as ServerPortfolioPayload;
        if (!data.success) return;

        const currentState = get();
        if (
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
      const isCurrentUserMatchingRequest = (): boolean => {
        const currentUser = get().user;
        return (
          Boolean(currentUser) &&
          normalizeAccountKey(currentUser!.id) === requestUserKey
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
      const effectiveStatus = resolveMatchClock(
        playerMatch,
        playerMatch ? null : effectiveContext
      ).status;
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

      try {
        const res = await fetch("/api/orders", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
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
        if (!res.ok || !data.success || !data.portfolio) {
          if (
            (data.code === "INSUFFICIENT_FUNDS" ||
              data.code === "INSUFFICIENT_HOLDINGS") &&
            isCurrentUserMatchingRequest()
          ) {
            const staleWalletId = requestWalletId ?? get().defaultWalletId;
            void get().hydratePortfolioFromServer(
              undefined,
              staleWalletId ? { walletId: staleWalletId } : undefined
            );
          } else if (
            data.code === "PRICE_MISMATCH" &&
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
        if (
          !latestState.user ||
          normalizeAccountKey(latestState.user.id) !== requestUserKey
        ) {
          return {
            success: true,
            executedPrice: data.executedPrice,
            message: data.message,
          };
        }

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
        });

        void get().hydrateSquadFeedsFromServer();

        return {
          success: true,
          executedPrice: data.executedPrice,
          message: data.message,
        };
      } catch {
        if (!isCurrentUserMatchingRequest()) {
          return {
            success: false,
            message: "사용자 세션이 변경되어 주문을 취소했습니다.",
          };
        }
        return side === "BUY"
          ? get().buyPlayer(playerId, quantity)
          : get().sellPlayer(playerId, quantity);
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
  });
}
