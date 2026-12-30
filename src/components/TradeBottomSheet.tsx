"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  X,
  Plus,
  Minus,
  TrendingUp,
  TrendingDown,
  Wallet,
  ShoppingBag,
  CheckCircle2,
  AlertCircle,
  BarChart3,
  ChevronRight,
  Star,
} from "lucide-react";
import {
  useTradeStore,
  roundToTen,
  doesPlayerBelongToMatch,
  normalizeAccountKey,
} from "@/store/useTradeStore";
import { requestLogin } from "@/lib/auth/loginRequest";
import {
  derivePlayerMarketData,
  extractInitialMatchEvents,
} from "@/lib/priceEngine";
import { resolvePlayerQuote } from "@/lib/playerQuote";
import {
  resolveTodayTradableQuote,
  type HistoricalMatchView,
} from "@/lib/historicalMatchPricing";
import {
  buildRealMatchStatRows,
  hasRealPlayerMatchStats,
  type RealMatchStatRow,
} from "@/lib/playerMatchStats";
import {
  resolveActiveTodayMatches,
  resolveMatchClock,
  resolveMatchForPlayerView,
  resolveSyncedMatchFromContext,
} from "@/lib/matchSync";
import { formatPlayerDisplayName } from "@/lib/playerDisplayName";
import {
  getPositionFullLabel,
  getPositionCode,
} from "@/lib/positionLabel";
import { getTierConfig, getAvailableShares } from "@/utils/tier";
import { getCircuitBreakerRemainingSec } from "@/lib/orderGate";
import { WEIGHTS } from "@/lib/weights";
import { ActiveMatchContext, TradeType } from "@/types";
import {
  LazyMatchTimelineChart,
  LazyFullScreenCandleChartModal,
  LazyPlayerDetailModal,
} from "@/components/market/LazyCharts";
import PlayerAvatar from "@/components/PlayerAvatar";
import ModalPortal from "@/components/ModalPortal";
import OrderWalletSelector from "@/components/leagues/OrderWalletSelector";

interface TradeBottomSheetProps {
  playerId: string | null;
  initialTradeType?: TradeType;
  onClose: () => void;
  onRequireAuth?: () => void;
  /** Fixture the sheet was opened from; may differ from the fixture pricing the player. */
  viewedMatchContext?: ActiveMatchContext | null;
  /** While the AuthModal is open, Escape belongs to it and must not close the sheet. */
  isAuthModalOpen?: boolean;
  /**
   * Finished past fixture the sheet was opened from: price, change, chart, and
   * stats render from its display snapshot, and ordering stays closed.
   */
  historicalView?: HistoricalMatchView | null;
}

interface ToastNotificationState {
  id: number;
  message: string;
  tradeType: TradeType | "AUTH";
  visible: boolean;
}

const MAX_PRICE_MULTIPLIER = 1 + WEIGHTS.CAP_LIMIT;
const MIN_PRICE_MULTIPLIER = 1 - WEIGHTS.CAP_LIMIT;

export default function TradeBottomSheet(props: TradeBottomSheetProps) {
  if (!props.playerId) return null;
  return <TradeBottomSheetInner {...props} playerId={props.playerId} />;
}

function TradeBottomSheetInner({
  playerId,
  initialTradeType = "BUY",
  onClose,
  onRequireAuth,
  viewedMatchContext,
  isAuthModalOpen = false,
  historicalView = null,
}: Omit<TradeBottomSheetProps, "playerId"> & { playerId: string }) {
  const user = useTradeStore((state) => state.user);
  const storePlayer = useTradeStore(
    (state) => state.players.find((p) => p.id === playerId) ?? null
  );
  // The snapshot takes the stored id so holdings, watchlist, and orders keep
  // pointing at the listed player.
  const player = useMemo(
    () =>
      storePlayer && historicalView
        ? { ...historicalView.player, id: storePlayer.id }
        : storePlayer,
    [storePlayer, historicalView]
  );
  const matches = useTradeStore((state) => state.matches);
  const todayMatches = useTradeStore((state) => state.todayMatches);
  const hasFetchedTodayMatches = useTradeStore(
    (state) => state.hasFetchedTodayMatches
  );
  const activeTodayMatches = useMemo(
    () =>
      resolveActiveTodayMatches(matches, todayMatches, hasFetchedTodayMatches),
    [matches, todayMatches, hasFetchedTodayMatches]
  );
  const activeMatchContext = useTradeStore((state) => state.activeMatchContext);
  const cash = useTradeStore((state) => state.cash);
  const holdings = useTradeStore((state) => state.holdings);
  const accounts = useTradeStore((state) => state.accounts);
  const isWatched = useTradeStore(
    (state) => state.user !== null && state.watchlist.includes(playerId)
  );
  const toggleWatchlist = useTradeStore((state) => state.toggleWatchlist);
  const submitOrder = useTradeStore((state) => state.submitOrder);

  const [tradeType, setTradeType] = useState<TradeType>(initialTradeType);
  const [quantity, setQuantity] = useState<number>(1);
  const [isSubmittingOrder, setIsSubmittingOrder] = useState<boolean>(false);
  const [isDetailModalOpen, setIsDetailModalOpen] = useState<boolean>(false);
  const [isCandleModalOpen, setIsCandleModalOpen] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);
  const [toast, setToast] = useState<ToastNotificationState | null>(null);
  const toastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastRemoveRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    setTradeType(initialTradeType);
  }, [playerId, initialTradeType]);

  useEffect(() => {
    setQuantity(1);
    setFeedback(null);
    setIsDetailModalOpen(false);
    setIsCandleModalOpen(false);
  }, [playerId, initialTradeType, tradeType]);

  // Ticks once per second while the 30s circuit breaker is active, then stops.
  const lastMajorEventAt = player?.lastMajorEventAt;
  useEffect(() => {
    if (!lastMajorEventAt) return;
    if (getCircuitBreakerRemainingSec(lastMajorEventAt) <= 0) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNowMs(current);
      if (getCircuitBreakerRemainingSec(lastMajorEventAt, current) <= 0) {
        clearInterval(timer);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [lastMajorEventAt]);

  useEffect(() => {
    return () => {
      if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
      if (toastRemoveRef.current) clearTimeout(toastRemoveRef.current);
    };
  }, []);

  const triggerToast = (
    message: string,
    executedTradeType: TradeType | "AUTH"
  ) => {
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    if (toastRemoveRef.current) clearTimeout(toastRemoveRef.current);

    const id = Date.now();
    setToast({ id, message, tradeType: executedTradeType, visible: true });

    toastTimeoutRef.current = setTimeout(() => {
      setToast((prev) =>
        prev && prev.id === id ? { ...prev, visible: false } : prev
      );
    }, 2200);

    toastRemoveRef.current = setTimeout(() => {
      setToast((prev) => (prev && prev.id === id ? null : prev));
    }, 2600);
  };

  const playerMatch = useMemo(
    () =>
      historicalView?.match ??
      (player
        ? resolveMatchForPlayerView({
            player,
            storeMatches: activeTodayMatches,
            activeMatchContext,
            belongsToMatch: doesPlayerBelongToMatch,
          })
        : undefined),
    [historicalView, player, activeTodayMatches, activeMatchContext]
  );

  const matchClock = useMemo(
    () => resolveMatchClock(playerMatch, historicalView ? null : activeMatchContext),
    [playerMatch, historicalView, activeMatchContext]
  );

  // Orders execute at the stored player's own fixture price; a past match view
  // names that price whenever the player also has an open fixture today.
  const todayTradable = useMemo(
    () =>
      historicalView && storePlayer
        ? resolveTodayTradableQuote({
            storePlayer,
            historicalMatch: historicalView.match,
            activeTodayMatches,
            belongsToMatch: doesPlayerBelongToMatch,
          })
        : null,
    [historicalView, storePlayer, activeTodayMatches]
  );
  const effectiveStatus = matchClock.status;
  const effectiveMinute = matchClock.minute;

  // `selectPlayer` rewrites the store context to the pricing fixture, so the
  // fixture the user was viewing comes from the opener when available.
  const viewedContext = viewedMatchContext ?? activeMatchContext;
  const viewedMatchId = useMemo(() => {
    if (!viewedContext) return null;
    return (
      resolveSyncedMatchFromContext(viewedContext, activeTodayMatches)?.id ??
      viewedContext.matchId
    );
  }, [viewedContext, activeTodayMatches]);

  // Multi-fixture players (e.g. club + national team on the same day) may be
  // priced by a fixture other than the one being viewed.
  const otherPriceMatch =
    !historicalView &&
    viewedContext &&
    playerMatch &&
    playerMatch.id !== viewedMatchId &&
    playerMatch.id !== viewedContext.matchId
      ? playerMatch
      : null;

  const fallbackSsot = useMemo(() => {
    if (
      !player ||
      (player.highPrice !== undefined &&
        player.lowPrice !== undefined &&
        player.volume !== undefined)
    ) {
      return null;
    }
    const base = roundToTen(
      player.basePrice ?? player.initialPrice ?? player.currentPrice
    );
    const rawOpen = roundToTen(
      player.openPrice ?? player.priceHistory[0]?.price ?? base
    );
    return derivePlayerMarketData({
      playerId: player.id,
      openPrice: effectiveStatus === "UPCOMING" ? base : rawOpen,
      basePrice: base,
      events:
        effectiveStatus === "UPCOMING"
          ? []
          : extractInitialMatchEvents({
              ...player,
              openPrice: rawOpen,
              basePrice: base,
            }),
      currentMinute: effectiveMinute,
      matchStatus: effectiveStatus,
    });
  }, [player, effectiveStatus, effectiveMinute]);

  // Real API-Football stats only; players without them get an empty-state message.
  const hasRealMatchStats = player ? hasRealPlayerMatchStats(player) : false;
  const matchStatRows = useMemo<RealMatchStatRow[]>(() => {
    if (!player || effectiveStatus === "UPCOMING" || !hasRealMatchStats) return [];
    return buildRealMatchStatRows(player);
  }, [player, effectiveStatus, hasRealMatchStats]);

  if (!player) return null;

  const hasScheduledMatch = Boolean(playerMatch || activeMatchContext);

  const playerDisplayName = formatPlayerDisplayName(player, "full");

  const holding = user ? holdings[player.id] : undefined;
  const ownedQty = holding?.quantity ?? 0;
  const avgBuyPrice = holding ? roundToTen(holding.avgBuyPrice) : 0;

  const basePrice = roundToTen(
    player.basePrice ?? player.initialPrice ?? player.currentPrice
  );

  const quote = resolvePlayerQuote(
    {
      ...player,
      highPrice: player.highPrice ?? fallbackSsot?.highPrice,
      lowPrice: player.lowPrice ?? fallbackSsot?.lowPrice,
      volume: player.volume ?? fallbackSsot?.volume,
    },
    effectiveStatus
  );
  const {
    openPrice,
    currentPrice,
    highPrice,
    lowPrice,
    volume,
    diff: diffFromBase,
    changePct: pctFromBase,
  } = quote;

  // Market supply & liquidity metrics (Single Source of Truth + Dynamic availableShares)
  const tierCfg = getTierConfig(basePrice);
  const totalShares = player.totalShares ?? tierCfg.totalShares;
  const marketSupply = player.marketSupply ?? tierCfg.marketSupply;
  const availableShares = getAvailableShares(
    { id: player.id, marketSupply },
    holdings,
    accounts,
    user ? normalizeAccountKey(user.id) : undefined
  );
  const playerTier = player.tier ?? tierCfg.tier;
  const remainPct =
    totalShares > 0
      ? Math.min(
          100,
          Math.max(0, Math.round((availableShares / totalShares) * 100))
        )
      : 0;
  const cbRemainingSec = getCircuitBreakerRemainingSec(
    player.lastMajorEventAt,
    nowMs
  );
  const isCircuitLocked = cbRemainingSec > 0;

  // Unrealized PnL for owned holdings
  const unrealizedPnL =
    ownedQty > 0 ? roundToTen((currentPrice - avgBuyPrice) * ownedQty) : 0;
  const unrealizedPct =
    ownedQty > 0 && avgBuyPrice > 0
      ? ((currentPrice - avgBuyPrice) / avgBuyPrice) * 100
      : 0;

  const maxCapPrice = roundToTen(basePrice * MAX_PRICE_MULTIPLIER);
  const minFloorPrice = roundToTen(basePrice * MIN_PRICE_MULTIPLIER);
  const isAtUpperLimit = currentPrice >= maxCapPrice;
  const isAtLowerLimit = currentPrice <= minFloorPrice;
  const isBuyBlockedByCap = tradeType === "BUY" && isAtUpperLimit;
  const isSellBlockedByFloor = tradeType === "SELL" && isAtLowerLimit;
  const isMatchFinished = effectiveStatus === "FT";
  const isScoreSettling = !isMatchFinished && playerMatch?.isScoreSettling === true;
  const isPriceLimitLocked = isBuyBlockedByCap || isSellBlockedByFloor;
  const isQuantityLocked =
    isMatchFinished || isScoreSettling || isCircuitLocked || isPriceLimitLocked;
  const matchRating = player.stats?.rating;
  const hasMatchRating =
    !quote.isPreMatch && matchRating !== undefined && matchRating > 0;

  // Max purchasable or sellable quantity (bounded by cash points on BUY)
  const affordableQty = user ? Math.max(0, Math.floor(cash / currentPrice)) : 0;
  const maxBuyQty = affordableQty;
  const maxSellQty = ownedQty;
  const maxQty = tradeType === "BUY" ? maxBuyQty : maxSellQty;

  const totalAmount = roundToTen(currentPrice * quantity);
  const balanceAfter =
    tradeType === "BUY"
      ? roundToTen(cash - totalAmount)
      : roundToTen(cash + totalAmount);
  const holdingsAfter =
    tradeType === "BUY"
      ? ownedQty + quantity
      : Math.max(0, ownedQty - quantity);

  // A finished match closes trading for everyone, so FT disables the button even
  // when logged out; otherwise an unauthenticated click opens the AuthModal.
  const canExecute = isMatchFinished
    ? false
    : !user
    ? true
    : isSubmittingOrder || isScoreSettling || isCircuitLocked || isPriceLimitLocked
    ? false
    : quantity >= 1 &&
      (tradeType === "BUY" ? totalAmount <= cash : quantity <= ownedQty);

  const handleAdjust = (delta: number) => {
    setFeedback(null);
    setQuantity((prev) => {
      const next = prev + delta;
      if (next < 1) return 1;
      if (tradeType === "BUY" && availableShares > 0 && next > availableShares) {
        return availableShares;
      }
      if (maxQty > 0 && next > maxQty) return maxQty;
      return next;
    });
  };

  const handleSetMax = () => {
    setFeedback(null);
    if (maxQty >= 1) {
      setQuantity(maxQty);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingOrder) return;

    // Auth Guard: Block trade execution when user is not logged in
    if (!user) {
      const authMsg = "로그인이 필요한 서비스입니다.";
      setFeedback({
        type: "error",
        text: authMsg,
      });
      triggerToast(`🔒 ${authMsg}`, "AUTH");
      if (onRequireAuth) {
        onRequireAuth();
      }
      return;
    }

    const execQty = quantity;
    setIsSubmittingOrder(true);
    try {
      const res = await submitOrder(tradeType, player.id, execQty);
      const unitExec = res.executedPrice ?? currentPrice;
      const execTotal = roundToTen(unitExec * execQty);
      setFeedback({
        type: res.success ? "success" : "error",
        text: res.message,
      });
      if (res.success) {
        if (tradeType === "BUY") {
          const nextRemaining = Math.max(0, availableShares - execQty);
          setQuantity(nextRemaining > 0 ? Math.min(quantity, nextRemaining) : 1);
          triggerToast(
            `✓ 체결 완료: ${playerDisplayName} ${execQty}주를 ${execTotal.toLocaleString()}P (단가 ${unitExec.toLocaleString()}P)에 매수했습니다.`,
            "BUY"
          );
        } else {
          const nextOwned = Math.max(0, ownedQty - execQty);
          setQuantity(nextOwned > 0 ? Math.min(quantity, nextOwned) : 1);
          triggerToast(
            `✓ 체결 완료: ${playerDisplayName} ${execQty}주를 ${execTotal.toLocaleString()}P (단가 ${unitExec.toLocaleString()}P)에 매도했습니다.`,
            "SELL"
          );
        }
      }
    } finally {
      setIsSubmittingOrder(false);
    }
  };

  return (
    <ModalPortal
      onClose={() => {
        // Escape closes only the topmost modal while a child or the AuthModal is open.
        if (!isDetailModalOpen && !isCandleModalOpen && !isAuthModalOpen) {
          onClose();
        }
      }}
    >
      <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 animate-fadeIn">
        {/* Top-Center Floating Order Execution Toast Notification */}
        {toast && (
          <div
            className={`fixed top-4 left-1/2 z-[70] w-[92%] max-w-[440px] -translate-x-1/2 pointer-events-none transition-all duration-300 ${
              toast.visible
                ? "translate-y-0 opacity-100 scale-100"
                : "-translate-y-2 opacity-0 scale-95"
            }`}
          >
            <div
              className={`flex items-center gap-2.5 rounded-2xl px-4 py-3 text-xs font-extrabold text-white shadow-xl border ${
                toast.tradeType === "AUTH"
                  ? "bg-[#E11D48] border-[#FDA4AF]"
                  : toast.tradeType === "BUY"
                  ? "bg-[#00985F] border-[#6EE7B7]"
                  : "bg-[#E11D48] border-[#FDA4AF]"
              }`}
            >
              {toast.tradeType === "AUTH" ? (
                <AlertCircle className="h-4 w-4 shrink-0 text-white" />
              ) : (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-white" />
              )}
              <span className="leading-snug">{toast.message}</span>
            </div>
          </div>
        )}

        {/* Backdrop click to close */}
        <div className="absolute inset-0" onClick={onClose} />

        {/* Expanded Half-Full Bottom Sheet Container (h-[90vh] max-h-[92vh]) */}
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`${playerDisplayName} 주문`}
          className="relative z-10 flex h-[90vh] max-h-[92vh] w-full max-w-[480px] flex-col rounded-t-3xl bg-white shadow-2xl overflow-hidden"
        >
          {/* Top Grab Handle */}
          <div className="flex shrink-0 justify-center pt-2.5 pb-1">
            <div className="h-1.5 w-11 rounded-full bg-[#D5DDE5]" />
          </div>

          {/* Sticky Top Header: Player Profile + Watchlist Star + Live Price + Buy/Sell Mode Switch */}
          <div className="shrink-0 border-b border-[#D5DDE5] px-5 pb-2.5 pt-1">
            <div className="flex items-start justify-between gap-2">
              <button
                type="button"
                onClick={() => setIsDetailModalOpen(true)}
                aria-label={`${playerDisplayName} 선수 상세 정보 보기`}
                className="group -m-1 flex min-w-0 items-center gap-3 rounded-xl p-1 text-left transition active:bg-[#F6F8F7] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#00985F]/40"
              >
                <PlayerAvatar player={player} size={44} />
                <span className="block min-w-0">
                  <span className="flex items-center gap-1.5 flex-wrap">
                    <span className="rounded-md border border-[#D5DDE5] bg-[#EFF4F2] px-2 py-0.5 text-[12px] font-extrabold text-[#475569]">
                      {getPositionFullLabel(player.position)}
                    </span>
                    <span
                      className={`rounded-md px-1.5 py-0.5 font-mono text-[12px] font-black ${
                        playerTier === "S"
                          ? "bg-amber-100 text-amber-900 border border-amber-300"
                          : playerTier === "A"
                          ? "bg-[#ECFDF5] text-[#007A4D] border border-[#6EE7B7]"
                          : "bg-[#EFF4F2] text-[#475569] border border-[#D5DDE5]"
                      }`}
                    >
                      {playerTier}티어
                    </span>
                    <span className="text-[12px] font-bold text-[#475569]">
                      {player.teamName}
                    </span>
                    {hasMatchRating && (
                      <span className="rounded-md border border-[#6EE7B7] bg-[#ECFDF5] px-1.5 py-0.5 font-mono text-[12px] font-extrabold text-[#007A4D] tabular-nums">
                        ★ {matchRating.toFixed(1)}
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 flex min-w-0 items-center gap-0.5">
                    <span className="truncate text-lg font-black tracking-tight text-[#0F172A]">
                      {playerDisplayName}
                    </span>
                    <ChevronRight
                      aria-hidden="true"
                      className="h-4 w-4 shrink-0 text-[#475569] transition group-hover:text-[#00985F]"
                    />
                  </span>
                </span>
              </button>

              <div className="flex items-center gap-1.5">
                {/* One-Touch Watchlist Star Toggle */}
                <button
                  type="button"
                  onClick={() => {
                    if (!user) {
                      requestLogin();
                      return;
                    }
                    toggleWatchlist(player.id);
                  }}
                  aria-label={isWatched ? "관심선수 해제" : "관심선수 등록"}
                  title={isWatched ? "관심선수 해제" : "관심선수 등록"}
                  className={`rounded-full p-2 border transition active:scale-90 ${
                    isWatched
                      ? "border-amber-300 bg-amber-50 text-amber-500"
                      : "border-[#D5DDE5] bg-[#EFF4F2] text-[#475569] hover:text-[#0F172A]"
                  }`}
                >
                  <Star
                    className={`h-4 w-4 ${isWatched ? "fill-amber-400" : ""}`}
                  />
                </button>

                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-full bg-[#EFF4F2] p-2 text-[#475569] transition hover:bg-[#D5DDE5] hover:text-[#0F172A]"
                  aria-label="닫기"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* Current Price & Buy/Sell Mode Selector Row */}
            <div className="mt-2 flex items-end justify-between gap-2">
              <div className="min-w-0">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <span className="whitespace-nowrap font-mono text-2xl font-black tracking-tight text-[#0F172A] tabular-nums">
                    {currentPrice.toLocaleString()} P
                  </span>
                  {quote.isPreMatch ? (
                    <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-md border border-[#D5DDE5] bg-[#EFF4F2] px-2 py-0.5 text-[12px] font-extrabold text-[#475569]">
                      {hasScheduledMatch ? "킥오프 전 기준가" : "경기 일정 없음 · 기준가"}
                    </span>
                  ) : (
                    <span
                      className={`inline-flex items-center gap-0.5 rounded-md border px-2 py-0.5 font-mono text-[12px] font-black tabular-nums ${
                        diffFromBase > 0
                          ? "bg-[#ECFDF5] border-[#6EE7B7] text-[#007A4D]"
                          : diffFromBase < 0
                          ? "bg-[#FFF1F2] border-[#FDA4AF] text-[#BE123C]"
                          : "bg-[#EFF4F2] border-[#CBD5E1] text-[#475569]"
                      }`}
                    >
                      {diffFromBase > 0 ? (
                        <TrendingUp className="h-3 w-3" />
                      ) : diffFromBase < 0 ? (
                        <TrendingDown className="h-3 w-3" />
                      ) : null}
                      {diffFromBase > 0 ? "+" : ""}
                      {pctFromBase.toFixed(2)}%
                    </span>
                  )}
                </div>
                {quote.isPreMatch ? (
                  <p className="mt-0.5 text-[12px] font-semibold text-[#475569]">
                    킥오프 후 시가·고가·저가·거래량이 집계됩니다
                  </p>
                ) : (
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[12px] font-semibold text-[#475569] tabular-nums">
                    <span className="whitespace-nowrap">
                      시가 {openPrice.toLocaleString()}P
                    </span>
                    <span className="whitespace-nowrap">
                      고가{" "}
                      <span className="text-[#007A4D] font-extrabold">
                        {highPrice.toLocaleString()}P
                      </span>
                    </span>
                    <span className="whitespace-nowrap">
                      저가{" "}
                      <span className="text-[#BE123C] font-extrabold">
                        {lowPrice.toLocaleString()}P
                      </span>
                    </span>
                    <span className="whitespace-nowrap">
                      거래량 {volume.toLocaleString()}주
                    </span>
                  </p>
                )}
              </div>

              {/* Compact Buy / Sell Switch */}
              <div className="grid grid-cols-2 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] p-1 w-36 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setTradeType("BUY");
                    setFeedback(null);
                  }}
                  className={`rounded-lg py-1.5 text-[12px] font-black transition ${
                    tradeType === "BUY"
                      ? "bg-[#00985F] text-white shadow-sm"
                      : "text-[#475569] hover:text-[#0F172A]"
                  }`}
                >
                  매수
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setTradeType("SELL");
                    setFeedback(null);
                  }}
                  className={`rounded-lg py-1.5 text-[12px] font-black transition ${
                    tradeType === "SELL"
                      ? "bg-[#E11D48] text-white shadow-sm"
                      : "text-[#475569] hover:text-[#0F172A]"
                  }`}
                >
                  매도
                </button>
              </div>
            </div>

            {todayTradable && (
              <p
                data-testid="historical-today-price-note"
                className="mt-1.5 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-[12px] font-bold leading-snug text-amber-950"
              >
                이 화면은 지난 경기 최종 종가 기준입니다 · 실제 주문은 오늘 경기
                시세({todayTradable.quote.currentPrice.toLocaleString()}P) 기준
              </p>
            )}

            {otherPriceMatch && (
              <p
                data-testid="dock-other-fixture-note"
                className="mt-1.5 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-[12px] font-bold leading-snug text-amber-950"
              >
                {otherPriceMatch.homeTeam.name} vs {otherPriceMatch.awayTeam.name}{" "}
                {resolveMatchClock(otherPriceMatch).cardLabel} 기준 시세 · 주문도 이
                가격으로 체결됩니다
              </p>
            )}
          </div>

          {/* Scrollable Middle Area: 0~90m Match Timeline Chart + real match stats */}
          <div className="flex-1 overflow-y-auto px-5 py-2.5 space-y-2.5">
            {/* A. 0~90 Minute Match Timeline Chart & Event Chips */}
            <LazyMatchTimelineChart
              player={player}
              onOpenFullScreenCandle={() => setIsCandleModalOpen(true)}
              fixedMatch={historicalView?.match}
            />

            {/* B. Real per-match stats (API-Football); no estimated values */}
            <div className="bg-[#F6F8F7] border border-[#D5DDE5] rounded-xl p-2.5">
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <BarChart3 className="h-4 w-4 text-[#00985F]" />
                  <span className="text-[13px] font-extrabold text-[#0F172A]">
                    {historicalView ? "이 경기" : "오늘 경기"} 핵심 스탯 (
                    {getPositionCode(player.position)})
                  </span>
                </div>
                {hasRealMatchStats && (
                  <span className="text-[12px] font-semibold text-[#475569]">
                    API-Football 실측 경기 스탯
                  </span>
                )}
              </div>

              {playerMatch?.providerMode === "SCORE_ONLY" &&
              !(player.events ?? []).some((e) => e.source === "SIMULATED") ? (
                <div className="rounded-xl border border-[#D5DDE5] bg-white px-3 py-3 text-center text-xs font-bold text-[#475569]">
                  데이터 없음 (실제 스코어 전용 모드)
                </div>
              ) : matchStatRows.length === 0 ? (
                <div className="rounded-xl border border-[#D5DDE5] bg-white px-3 py-3 text-center text-xs font-bold text-[#475569]">
                  {effectiveStatus === "UPCOMING"
                    ? hasScheduledMatch
                      ? "킥오프 후 패스·슈팅 등 실측 경기 스탯이 표시됩니다"
                      : "오늘 예정된 경기가 없습니다 · 기준가로 거래할 수 있습니다"
                    : "이 경기의 선수별 상세 스탯이 제공되지 않았습니다"}
                </div>
              ) : (
                <div className="space-y-1.5">
                  {matchStatRows.map((stat) => (
                    <div
                      key={stat.label}
                      className="flex items-center justify-between gap-2 text-xs"
                    >
                      <span className="truncate text-[12px] font-medium text-[#475569]">
                        {stat.label}
                      </span>
                      <span className="shrink-0 text-right font-mono text-[12px] font-extrabold text-[#0F172A] tabular-nums">
                        {stat.valueText}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {/* Entry Button to Open Player Detail Modal */}
              <button
                type="button"
                onClick={() => setIsDetailModalOpen(true)}
                className="mt-3 flex h-11 w-full items-center justify-center gap-1.5 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] text-xs font-semibold text-[#0F172A] transition hover:bg-[#ECFDF5] active:scale-[0.99]"
              >
                <span>📊 선수 상세 프로필 보기 →</span>
              </button>
            </div>
          </div>

          {/* Sticky Bottom Order Execution Section with Mobile Safe Area Padding */}
          <form
            onSubmit={handleSubmit}
            className="shrink-0 border-t border-[#D5DDE5] bg-[#FFFFFF] px-5 pt-2.5 pb-[calc(1.5rem+env(safe-area-inset-bottom))] space-y-2"
          >
            <OrderWalletSelector
              matchLeagueId={playerMatch?.leagueId ?? null}
              onWalletChanged={() => setFeedback(null)}
            />
            {/* Market Supply & Remaining Shares Liquidity Progress Bar */}
            <div className="rounded-xl bg-[#EFF4F2] border border-[#D5DDE5] px-3 py-2 space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-[12px]">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="font-bold text-[#0F172A] shrink-0">
                    시장 잔여:
                  </span>
                  <span className="font-mono font-extrabold text-[#007A4D] tabular-nums truncate">
                    {availableShares.toLocaleString()}주 /{" "}
                    {totalShares.toLocaleString()}주
                  </span>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <span className="font-mono text-[12px] font-semibold text-[#475569] tabular-nums">
                    유통 잔여 {remainPct}%
                  </span>

                  {ownedQty > 0 && (
                    <span className="rounded bg-[#ECFDF5] px-1.5 py-0.5 font-mono text-[12px] font-extrabold text-[#007A4D] border border-[#6EE7B7] tabular-nums">
                      내 보유 {ownedQty}주 ({unrealizedPnL >= 0 ? "+" : ""}
                      {unrealizedPct.toFixed(1)}%)
                    </span>
                  )}
                </div>
              </div>

              {/* Liquidity Progress Bar */}
              <div className="h-2 w-full overflow-hidden rounded-full bg-[#D5DDE5]">
                <div
                  style={{ width: `${remainPct}%` }}
                  className="h-full rounded-full bg-[#00985F] transition-all duration-300"
                />
              </div>
            </div>

            {/* Compact Resized Quantity Selector Row */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <span className="text-[12px] font-extrabold text-[#0F172A] block">
                  주문 수량 선택
                </span>
                <span className="text-[12px] text-[#475569] tabular-nums">
                  {tradeType === "BUY" ? "매수 가능" : "보유 수량"}:{" "}
                  <strong className="font-mono font-extrabold text-[#0F172A] tabular-nums">
                    {user ? `${maxQty.toLocaleString()}주` : "로그인 필요"}
                  </strong>
                  {user && ownedQty > 0 && tradeType === "BUY" && (
                    <span className="ml-1 text-[#475569] tabular-nums">
                      (내 보유 {ownedQty}주)
                    </span>
                  )}
                </span>
              </div>

              {/* Compact Controller Cluster: [-] [w-20 Input] [+] [+5] [MAX] */}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => handleAdjust(-1)}
                  aria-label="수량 감소"
                  disabled={isQuantityLocked || quantity <= 1}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] text-[#0F172A] transition hover:bg-[#D5DDE5]/60 active:scale-95 disabled:opacity-40"
                >
                  <Minus className="h-3.5 w-3.5" />
                </button>

                <div className="relative w-20 shrink-0">
                  <input
                    type="number"
                    aria-label="주문 수량"
                    min={isPriceLimitLocked ? 0 : 1}
                    max={tradeType === "BUY" ? availableShares : undefined}
                    step={1}
                    disabled={isQuantityLocked}
                    value={isPriceLimitLocked ? 0 : quantity}
                    onChange={(e) => {
                      const v = parseInt(e.target.value, 10);
                      if (Number.isNaN(v) || v < 1) {
                        setQuantity(1);
                      } else if (
                        tradeType === "BUY" &&
                        availableShares > 0 &&
                        v > availableShares
                      ) {
                        setQuantity(availableShares);
                      } else if (
                        tradeType === "SELL" &&
                        user &&
                        ownedQty > 0 &&
                        v > ownedQty
                      ) {
                        setQuantity(ownedQty);
                      } else {
                        setQuantity(v);
                      }
                      setFeedback(null);
                    }}
                    className="h-9 w-full rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] pr-5 pl-2 text-center font-mono text-sm font-black text-[#0F172A] tabular-nums focus:border-[#00985F] focus:outline-none disabled:opacity-50 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                  />
                  <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[12px] font-bold text-[#475569]">
                    주
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => handleAdjust(1)}
                  aria-label="수량 증가"
                  disabled={
                    isQuantityLocked ||
                    !user ||
                    (maxQty > 0 && quantity >= maxQty)
                  }
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] text-[#0F172A] transition hover:bg-[#D5DDE5]/60 active:scale-95 disabled:opacity-40"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>

                <button
                  type="button"
                  onClick={() => handleAdjust(5)}
                  aria-label="수량 5주 증가"
                  disabled={
                    isQuantityLocked ||
                    !user ||
                    (maxQty > 0 && quantity >= maxQty)
                  }
                  className="h-9 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-2.5 font-mono text-[12px] font-bold text-[#0F172A] tabular-nums transition hover:bg-[#D5DDE5]/60 active:scale-95 disabled:opacity-40"
                >
                  +5
                </button>

                <button
                  type="button"
                  onClick={handleSetMax}
                  aria-label="최대 수량"
                  disabled={isQuantityLocked || !user || maxQty <= 0}
                  className="h-9 rounded-xl bg-[#ECFDF5] border border-[#6EE7B7] px-2.5 font-mono text-[12px] font-extrabold text-[#007A4D] transition hover:border-[#00985F] active:scale-95 disabled:opacity-40"
                >
                  MAX
                </button>
              </div>
            </div>

            {/* [보유 잔액 변화 안내] -> [총 필요 포인트] */}
            <div className="rounded-2xl bg-[#EFF4F2] border border-[#D5DDE5] px-3.5 py-2 space-y-1.5 text-[12px]">
              <div className="flex items-center justify-between text-[12px] text-[#475569] tabular-nums">
                {user ? (
                  <>
                    <span className="flex items-center gap-1">
                      <Wallet className="h-3.5 w-3.5 text-[#475569]" />
                      보유 {cash.toLocaleString()} P → 잔여{" "}
                      <strong
                        className={
                          balanceAfter < 0 ? "text-[#BE123C]" : "text-[#0F172A]"
                        }
                      >
                        {balanceAfter.toLocaleString()} P
                      </strong>
                    </span>
                    <span className="flex items-center gap-1 font-mono tabular-nums">
                      <ShoppingBag className="h-3.5 w-3.5 text-[#475569]" />
                      {ownedQty}주 →{" "}
                      <strong className="text-[#007A4D]">{holdingsAfter}주</strong>
                    </span>
                  </>
                ) : (
                  <span className="flex items-center gap-1.5 text-[#475569] font-semibold">
                    <Wallet className="h-3.5 w-3.5 shrink-0 text-[#475569]" />
                    로그인 후 보유 포인트 및 주문 가능 수량을 확인할 수 있습니다
                  </span>
                )}
              </div>

              <div className="flex items-center justify-between border-t border-[#D5DDE5] pt-1.5">
                <span className="text-[13px] font-black text-[#0F172A]">
                  {tradeType === "BUY" ? "총 필요 포인트" : "총 매도 정산 포인트"}
                </span>
                <span
                  className={`font-mono text-base font-black tabular-nums ${
                    tradeType === "BUY" ? "text-[#007A4D]" : "text-[#BE123C]"
                  }`}
                >
                  {totalAmount.toLocaleString()} P
                </span>
              </div>
            </div>

            {/* Finished Match Settlement Banner */}
            {isMatchFinished && (
              <div className="flex items-center justify-between rounded-xl bg-[#EFF4F2] border border-[#D5DDE5] px-3 py-1.5 text-[12px] font-bold text-[#475569]">
                <span>🏁 경기 종료 · 거래 마감 (주문 마감)</span>
              </div>
            )}

            {isScoreSettling && (
              <div className="rounded-xl bg-amber-50 border border-amber-300 px-3 py-1.5 text-[12px] font-bold text-amber-900">
                득점 확인 중 · 확정되면 주문할 수 있습니다
              </div>
            )}

            {/* 30s Circuit Breaker Banner */}
            {!isMatchFinished && isCircuitLocked && (
              <div className="flex items-center justify-between rounded-xl bg-amber-50 border border-amber-300 px-3 py-1.5 text-[12px] font-bold text-amber-900 tabular-nums">
                <span>⚡ 서킷 브레이커 작동 중 ({cbRemainingSec}초 후 주문 가능)</span>
              </div>
            )}

            {/* Upper (+15%) / Lower (-15%) Price Limit Notice Banner */}
            {!isMatchFinished && isBuyBlockedByCap && (
              <div className="flex items-center justify-between rounded-xl bg-[#FFF1F2] border border-[#FDA4AF] px-3 py-1.5 text-[12px] font-bold text-[#BE123C] tabular-nums">
                <span>🔥 상한가(+15%) 도달 · 매수 제한 (매도만 가능)</span>
                <span className="font-mono">{maxCapPrice.toLocaleString()}P</span>
              </div>
            )}
            {!isMatchFinished && isSellBlockedByFloor && (
              <div className="flex items-center justify-between rounded-xl bg-[#FFF1F2] border border-[#FDA4AF] px-3 py-1.5 text-[12px] font-bold text-[#BE123C] tabular-nums">
                <span>❄️ 하한가(-15%) 도달 · 매도 제한 (매수만 가능)</span>
                <span className="font-mono">{minFloorPrice.toLocaleString()}P</span>
              </div>
            )}

            {/* Error Alert (when order fails) */}
            {feedback && feedback.type === "error" && (
              <div className="flex items-center gap-2 rounded-xl bg-[#FFF1F2] border border-[#FDA4AF] px-3 py-1.5 text-[12px] font-bold text-[#BE123C]">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span className="min-w-0">{feedback.text}</span>
              </div>
            )}

            {/* [매수/매도 확정 버튼] with Upper-Limit Guard, Sold-out Guard & Auth Guard */}
            <button
              type="submit"
              disabled={!canExecute}
              className={`w-full rounded-2xl py-3 text-[14px] font-black shadow-sm transition-transform active:scale-95 ${
                !canExecute
                  ? "cursor-not-allowed bg-[#D5DDE5] text-[#475569] shadow-none"
                  : !user || tradeType === "BUY"
                  ? "bg-[#00985F] text-white hover:bg-[#007A4D]"
                  : "bg-[#E11D48] text-white hover:bg-[#BE123C]"
              }`}
            >
              {isMatchFinished
                ? "경기 종료 · 거래 마감"
                : !user
                ? "🔒 로그인 후 거래하기"
                : isBuyBlockedByCap
                ? "상한가 도달 · 매수 제한"
                : isSellBlockedByFloor
                ? "하한가 도달 · 매도 제한"
                : tradeType === "BUY"
                ? `${playerDisplayName} ${quantity}주 매수 확정`
                : `${playerDisplayName} ${quantity}주 매도 확정`}
            </button>
          </form>
        </div>

        {/* Fullscreen Player Detail Modal */}
        <LazyPlayerDetailModal
          player={player}
          isOpen={isDetailModalOpen}
          onClose={() => setIsDetailModalOpen(false)}
        />

        {/* Fullscreen Candlestick Chart Modal (Zoom & Pan Supported) */}
        <LazyFullScreenCandleChartModal
          player={player}
          fixedMatch={historicalView?.match}
          isOpen={isCandleModalOpen}
          onClose={() => setIsCandleModalOpen(false)}
          onSelectTrade={(_p, nextType) => {
            setTradeType(nextType);
            setIsCandleModalOpen(false);
          }}
        />
      </div>
    </ModalPortal>
  );
}
