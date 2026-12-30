"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  X,
  ChevronRight,
  Star,
  AlertTriangle,
  Lock,
  LogIn,
  CheckCircle2,
  Minus,
  Plus,
  BarChart3,
} from "lucide-react";
import {
  ActiveMatchContext,
  MatchStatus,
  Player,
  TradeType,
  getPositionLine,
} from "@/types";
import {
  useTradeStore,
  roundToTen,
  doesPlayerBelongToMatch,
} from "@/store/useTradeStore";
import { requestLogin } from "@/lib/auth/loginRequest";
import { getCircuitBreakerRemainingSec } from "@/lib/orderGate";
import { resolvePlayerQuote } from "@/lib/playerQuote";
import {
  resolveActiveTodayMatches,
  resolveMatchClock,
  resolveMatchForPlayerView,
  resolveSyncedMatchFromContext,
} from "@/lib/matchSync";
import {
  formatPlayerDisplayName,
  resolvePlayerDisplayName,
} from "@/lib/playerDisplayName";
import {
  getPositionFullLabel,
  getPriceHeatmapStyles,
} from "@/lib/positionLabel";
import type { PlayerMatchLineupStatus } from "@/lib/lineupStatus";
import {
  resolveTodayTradableQuote,
  type HistoricalMatchView,
} from "@/lib/historicalMatchPricing";
import { hasRealPlayerMatchStats } from "@/lib/playerMatchStats";
import { WEIGHTS } from "@/lib/weights";
import { getTierConfig } from "@/utils/tier";
import {
  LazyMatchTimelineChart,
  LazyFullScreenCandleChartModal,
  LazyPlayerDetailModal,
} from "@/components/market/LazyCharts";
import PlayerAvatar from "@/components/PlayerAvatar";
import OrderWalletSelector from "@/components/leagues/OrderWalletSelector";

export interface PlayerOrderPanelProps {
  /** Resolved player object to display and trade (canonical store player when available). */
  player: Player;
  /** Original display player ID (e.g. lineup entry ID in formation view) for reset and lookup fallback. */
  displayPlayerId?: string;
  /** Canonical store player ID used for holdings, watchlist, and order submission. */
  canonicalPlayerId?: string;
  /** Explicit fixture context when rendered inside a specific match view; omit to read from store. */
  matchContext?: ActiveMatchContext | null;
  /** Fallback fixture status when no active match is found in today's match pool. */
  fallbackMatchStatus?: MatchStatus;
  /** Optional jersey color override (e.g. match-resolved away alternate kit color). */
  teamColorOverride?: string;
  /** Optional lineup status (goals/assists) reconciled from the formation view. */
  lineupStatus?: PlayerMatchLineupStatus;
  tradeType: TradeType;
  onChangeTradeType: (type: TradeType) => void;
  onRequireAuth: () => void;
  /** Optional close handler; when provided, renders a close (X) button in the header. */
  onClose?: () => void;
  /**
   * Optional hook invoked right before `submitOrder` to re-sync the canonical store ID
   * and active match context; returns the canonical player ID to submit.
   */
  onBeforeSubmitOrder?: () => string;
  /**
   * Finished past fixture being viewed: price, change, chart, and stats render
   * from its display snapshot, and ordering stays closed. `player` remains the
   * stored player, whose own fixture prices real orders.
   */
  historicalView?: HistoricalMatchView | null;
}

/**
 * Shared desktop order panel body mounted inside both `RightTradeDockPanel`
 * (Market/global dock) and `FormationDockPanel` (Matches formation dock).
 * Keeps the header + price strip pinned while the order form, compact chart,
 * measured match stats, and detail trigger scroll inside a single container.
 */
export default function PlayerOrderPanel({
  player: orderPlayer,
  displayPlayerId,
  canonicalPlayerId,
  matchContext,
  fallbackMatchStatus,
  teamColorOverride,
  lineupStatus,
  tradeType,
  onChangeTradeType,
  onRequireAuth,
  onClose,
  onBeforeSubmitOrder,
  historicalView = null,
}: PlayerOrderPanelProps) {
  const player = historicalView?.player ?? orderPlayer;
  const user = useTradeStore((s) => s.user);
  const cash = useTradeStore((s) => s.cash);
  const matches = useTradeStore((s) => s.matches);
  const todayMatches = useTradeStore((s) => s.todayMatches);
  const hasFetchedTodayMatches = useTradeStore((s) => s.hasFetchedTodayMatches);
  const storeActiveMatchContext = useTradeStore((s) => s.activeMatchContext);
  const holdings = useTradeStore((s) => s.holdings);
  const watchlist = useTradeStore((s) => s.watchlist);
  const toggleWatchlist = useTradeStore((s) => s.toggleWatchlist);
  const submitOrder = useTradeStore((s) => s.submitOrder);

  const [quantity, setQuantity] = useState<number>(1);
  const [isSubmittingOrder, setIsSubmittingOrder] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);
  const [isCandleModalOpen, setIsCandleModalOpen] = useState<boolean>(false);
  const [isDetailModalOpen, setIsDetailModalOpen] = useState<boolean>(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const canonicalId = canonicalPlayerId || orderPlayer.id;
  const effectiveMatchContext =
    matchContext !== undefined ? matchContext : storeActiveMatchContext;

  useEffect(() => {
    setQuantity(1);
    setFeedback(null);
    setIsDetailModalOpen(false);
    setIsCandleModalOpen(false);
  }, [player.id, displayPlayerId, canonicalId, tradeType]);

  const cbRemainingSec = getCircuitBreakerRemainingSec(
    player.lastMajorEventAt,
    nowMs
  );

  useEffect(() => {
    if (!player.lastMajorEventAt) return;
    if (getCircuitBreakerRemainingSec(player.lastMajorEventAt) <= 0) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNowMs(current);
      if (getCircuitBreakerRemainingSec(player.lastMajorEventAt, current) <= 0) {
        clearInterval(timer);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [player.lastMajorEventAt]);

  const activeTodayMatches = useMemo(
    () =>
      resolveActiveTodayMatches(matches, todayMatches, hasFetchedTodayMatches),
    [matches, todayMatches, hasFetchedTodayMatches]
  );

  const priceMatch = useMemo(
    () =>
      historicalView?.match ??
      resolveMatchForPlayerView({
        player,
        storeMatches: activeTodayMatches,
        activeMatchContext: effectiveMatchContext,
        belongsToMatch: doesPlayerBelongToMatch,
      }),
    [historicalView, player, activeTodayMatches, effectiveMatchContext]
  );

  // Orders always execute at the stored player's own fixture price, so a past
  // match view names that price whenever it differs from the shown close.
  const todayTradable = useMemo(
    () =>
      historicalView
        ? resolveTodayTradableQuote({
            storePlayer: orderPlayer,
            historicalMatch: historicalView.match,
            activeTodayMatches,
            belongsToMatch: doesPlayerBelongToMatch,
          })
        : null,
    [historicalView, orderPlayer, activeTodayMatches]
  );

  const priceStatus: MatchStatus = useMemo(() => {
    if (priceMatch) return resolveMatchClock(priceMatch).status;
    if (fallbackMatchStatus) return fallbackMatchStatus;
    return resolveMatchClock(undefined, effectiveMatchContext).status;
  }, [priceMatch, fallbackMatchStatus, effectiveMatchContext]);

  const viewedMatchId = useMemo(() => {
    if (!effectiveMatchContext) return null;
    return (
      resolveSyncedMatchFromContext(effectiveMatchContext, activeTodayMatches)
        ?.id ?? effectiveMatchContext.matchId
    );
  }, [effectiveMatchContext, activeTodayMatches]);

  const otherPriceMatch =
    !historicalView &&
    effectiveMatchContext &&
    priceMatch &&
    priceMatch.id !== viewedMatchId &&
    priceMatch.id !== effectiveMatchContext.matchId
      ? priceMatch
      : null;

  const quote = useMemo(
    () => resolvePlayerQuote(player, priceStatus),
    [player, priceStatus]
  );

  const holdingQty = user
    ? holdings[canonicalId]?.quantity ??
      (displayPlayerId ? holdings[displayPlayerId]?.quantity : undefined) ??
      holdings[player.id]?.quantity ??
      0
    : 0;

  const isWatched =
    user !== null &&
    (watchlist.includes(canonicalId) ||
      (displayPlayerId ? watchlist.includes(displayPlayerId) : false) ||
      watchlist.includes(player.id));

  const basePrice = roundToTen(
    player.basePrice ?? player.initialPrice ?? player.currentPrice
  );
  const capPrice = roundToTen(basePrice * (1 + WEIGHTS.CAP_LIMIT));
  const floorPrice = roundToTen(basePrice * (1 - WEIGHTS.CAP_LIMIT));
  const isMatchFinished = priceStatus === "FT";
  const displayPrice = quote.currentPrice;
  const isAtUpperLimit = displayPrice >= capPrice;
  const isAtLowerLimit = displayPrice <= floorPrice;
  const isCircuitLocked = cbRemainingSec > 0;
  const isScoreSettling = !isMatchFinished && priceMatch?.isScoreSettling === true;

  const maxBuyQty =
    user && displayPrice > 0 ? Math.floor(cash / Math.max(1, displayPrice)) : 0;
  const maxQty = tradeType === "BUY" ? maxBuyQty : holdingQty;
  const totalAmount = roundToTen(displayPrice * quantity);

  const heat = getPriceHeatmapStyles(quote.changePct);
  const tierCfg = getTierConfig(basePrice);

  const isGK = getPositionLine(player.position) === "GK";
  // `passAccuracy` is the accurate-pass count, so the rate needs the attempt total.
  const passesTotal = player.stats.passesTotal;
  const accuratePasses = player.stats.passAccuracy;
  const passRate =
    passesTotal !== undefined &&
    passesTotal > 0 &&
    accuratePasses !== undefined
      ? Math.round(
          (Math.min(accuratePasses, passesTotal) / passesTotal) * 100
        )
      : undefined;
  const goals = lineupStatus?.goals ?? player.stats.goals ?? 0;
  const assists = lineupStatus?.assists ?? player.stats.assists ?? 0;

  // Hide the 3-cell stat grid before kickoff and whenever no measured match stats exist.
  const hasMeasuredMatchStats =
    !quote.isPreMatch &&
    (hasRealPlayerMatchStats(player) ||
      goals > 0 ||
      assists > 0 ||
      (player.stats.shotsOnTarget ?? 0) > 0 ||
      (player.stats.keyPasses ?? 0) > 0 ||
      (player.stats.saves ?? 0) > 0);

  const handleSubmitOrder = async () => {
    if (isSubmittingOrder) return;
    if (!user) {
      onRequireAuth();
      return;
    }
    if (quantity <= 0) {
      setFeedback({ type: "error", text: "1주 이상 입력해주세요." });
      return;
    }
    if (isMatchFinished) {
      setFeedback({
        type: "error",
        text: "경기 종료 · 거래 마감된 종목은 주문할 수 없습니다.",
      });
      return;
    }
    if (tradeType === "BUY" && isAtUpperLimit) {
      setFeedback({ type: "error", text: "상한가(+15%) 도달 · 매수 제한" });
      return;
    }
    if (tradeType === "SELL" && isAtLowerLimit) {
      setFeedback({ type: "error", text: "하한가(-15%) 도달 · 매도 제한" });
      return;
    }

    setIsSubmittingOrder(true);
    try {
      const targetPlayerId = onBeforeSubmitOrder
        ? onBeforeSubmitOrder()
        : canonicalId;
      const res = await submitOrder(tradeType, targetPlayerId, quantity);
      setFeedback({
        type: res.success ? "success" : "error",
        text: res.message,
      });
    } finally {
      setIsSubmittingOrder(false);
    }
  };

  const fullName = formatPlayerDisplayName(player, "full");
  const pitchName = resolvePlayerDisplayName(player).pitch;

  return (
    <>
      {/* 1. Pinned Player Identity Header + Fixed Price Card */}
      <div className="shrink-0 border-b border-[#D5DDE5] bg-[#FFFFFF] px-3.5 py-2.5">
        <div className="flex items-start justify-between gap-2">
          <button
            type="button"
            onClick={() => setIsDetailModalOpen(true)}
            aria-label={`${fullName} 선수 상세 정보 보기`}
            title="선수 상세 정보 보기"
            className="group -m-1 flex min-w-0 flex-1 items-center gap-2 rounded-xl p-1 text-left transition hover:bg-[#F6F8F7] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#00985F]/40"
          >
            <PlayerAvatar
              player={player}
              teamColorOverride={teamColorOverride}
              size={38}
            />
            <span className="block min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0">
                <span className="max-w-full truncate text-[14px] font-black tracking-tight text-[#0F172A] group-hover:underline group-hover:decoration-[#00985F] group-hover:underline-offset-2">
                  {fullName}
                </span>
                <span className="shrink-0 whitespace-nowrap rounded-md border border-[#D5DDE5] bg-[#EFF4F2] px-1.5 py-0.5 text-[12px] font-extrabold leading-tight text-[#475569]">
                  {getPositionFullLabel(player.position)}
                </span>
                <span className="shrink-0 whitespace-nowrap rounded-md border border-[#6EE7B7] bg-[#ECFDF5] px-1.5 py-0.5 font-mono text-[12px] font-black leading-tight text-[#007A4D]">
                  {tierCfg.tier}티어
                </span>
              </span>
              <span className="mt-0.5 block truncate text-[12px] font-bold text-[#475569] tabular-nums">
                #{player.backNumber} · {player.teamName}
                {!quote.isPreMatch && (
                  <>
                    {" "}
                    · 평점{" "}
                    <span className="font-mono font-black text-[#0F172A] tabular-nums">
                      ★ {player.stats.rating.toFixed(1)}
                    </span>
                  </>
                )}
              </span>
            </span>
            {/* Chevron sits outside the wrapping name/badge row so long position labels never leave it alone on a line. */}
            <ChevronRight
              aria-hidden="true"
              className="h-4 w-4 shrink-0 text-[#475569] transition group-hover:translate-x-0.5 group-hover:text-[#00985F]"
            />
          </button>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => {
                if (!user) {
                  requestLogin();
                  return;
                }
                toggleWatchlist(canonicalId);
              }}
              aria-label={isWatched ? "관심선수 해제" : "관심선수 등록"}
              title={isWatched ? "관심선수 해제" : "관심선수 등록"}
              className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] p-1.5 text-[#475569] transition hover:border-[#00985F] hover:bg-[#FFFFFF]"
            >
              <Star
                className={`h-4 w-4 ${
                  isWatched ? "fill-amber-400 text-amber-400" : "text-[#475569]"
                }`}
              />
            </button>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label="트레이딩 패널 닫기"
                title="트레이딩 패널 닫기"
                className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] p-1.5 text-[#475569] transition hover:border-[#0F172A] hover:bg-[#FFFFFF] hover:text-[#0F172A]"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        {/* Fixed Current Price Card */}
        <div className="mt-2 flex items-baseline justify-between gap-2 rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3 py-1.5">
          <div className="whitespace-nowrap tabular-nums">
            {quote.isPreMatch && (
              <span className="mr-1.5 text-[12px] font-extrabold text-[#475569]">
                기준가
              </span>
            )}
            <span className="font-mono text-[20px] font-black tracking-tight text-[#0F172A]">
              {displayPrice.toLocaleString()}
            </span>
            <span className="ml-0.5 text-[12px] font-extrabold text-[#475569]">
              P
            </span>
          </div>
          {quote.isPreMatch ? (
            <span className="shrink-0 whitespace-nowrap rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] px-2 py-0.5 text-[12px] font-extrabold text-[#475569]">
              킥오프 전 · 변동 없음
            </span>
          ) : (
            <span
              className={`shrink-0 whitespace-nowrap rounded-lg px-2 py-0.5 font-mono text-[12px] font-black tabular-nums ${heat.pillClass}`}
            >
              {quote.diff > 0 ? "+" : ""}
              {quote.diff.toLocaleString()}P ({quote.changePct > 0 ? "+" : ""}
              {quote.changePct.toFixed(2)}%)
            </span>
          )}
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

      {/* Scrollable Body */}
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] p-3 space-y-2.5">
        {/* 2. Instant Order Form */}
        <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] p-3 space-y-2">
          <OrderWalletSelector
            matchLeagueId={priceMatch?.leagueId ?? null}
            onWalletChanged={() => setFeedback(null)}
          />
          <div className="grid grid-cols-2 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] p-0.5 text-[13px] font-black">
            <button
              type="button"
              onClick={() => onChangeTradeType("BUY")}
              className={`rounded-lg py-1.5 transition ${
                tradeType === "BUY"
                  ? "bg-[#00985F] text-white shadow-sm"
                  : "text-[#475569] hover:text-[#0F172A]"
              }`}
            >
              매수
            </button>
            <button
              type="button"
              onClick={() => onChangeTradeType("SELL")}
              className={`rounded-lg py-1.5 transition ${
                tradeType === "SELL"
                  ? "bg-[#E11D48] text-white shadow-sm"
                  : "text-[#475569] hover:text-[#0F172A]"
              }`}
            >
              매도
            </button>
          </div>

          {isMatchFinished && (
            <div className="rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-3 py-1.5 text-[12px] font-bold text-[#475569]">
              경기 종료 · 거래 마감 (주문 불가)
            </div>
          )}

          {isScoreSettling && (
            <div className="flex items-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-3 py-1.5 text-[12px] font-bold text-amber-900">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>득점 확인 중 · 확정되면 주문할 수 있습니다</span>
            </div>
          )}

          {!isMatchFinished && isCircuitLocked && (
            <div className="flex items-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-3 py-1.5 text-[12px] font-bold text-amber-900 tabular-nums">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>
                주요 이벤트 발생 · 서킷 브레이커 ({cbRemainingSec}초 후 주문
                가능)
              </span>
            </div>
          )}

          {!isMatchFinished &&
            ((tradeType === "BUY" && isAtUpperLimit) ||
              (tradeType === "SELL" && isAtLowerLimit)) && (
              <div className="flex items-center gap-1.5 rounded-xl border border-[#FDA4AF] bg-[#FFF1F2] px-3 py-1.5 text-[12px] font-bold text-[#BE123C] tabular-nums">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>
                  {tradeType === "BUY"
                    ? `상한가(+15%, ${capPrice.toLocaleString()}P) 도달 · 매수 제한`
                    : `하한가(-15%, ${floorPrice.toLocaleString()}P) 도달 · 매도 제한`}
                </span>
              </div>
            )}

          {/* Quantity Stepper */}
          <div className="flex items-center justify-between gap-2 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-3 py-1.5">
            <span className="text-[12px] font-extrabold text-[#475569]">
              주문 수량
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                aria-label="수량 감소"
                onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                className="flex h-7 w-7 items-center justify-center rounded-lg border border-[#D5DDE5] bg-[#EFF4F2] text-[#0F172A] hover:bg-[#D5DDE5]/60"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
              <input
                type="number"
                min={1}
                max={Math.max(1, maxQty || 999)}
                value={quantity}
                onChange={(e) =>
                  setQuantity(Math.max(1, Number(e.target.value) || 1))
                }
                className="w-14 text-center font-mono text-[14px] font-black text-[#0F172A] tabular-nums focus:outline-none"
              />
              <button
                type="button"
                aria-label="수량 증가"
                onClick={() =>
                  setQuantity((q) =>
                    Math.min(Math.max(1, maxQty || 999), q + 1)
                  )
                }
                className="flex h-7 w-7 items-center justify-center rounded-lg border border-[#D5DDE5] bg-[#EFF4F2] text-[#0F172A] hover:bg-[#D5DDE5]/60"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {/* Quick % Buttons */}
          <div className="grid grid-cols-4 gap-1.5">
            {[
              { label: "10%", ratio: 0.1 },
              { label: "25%", ratio: 0.25 },
              { label: "50%", ratio: 0.5 },
              { label: "최대", ratio: 1 },
            ].map((btn) => (
              <button
                key={btn.label}
                type="button"
                disabled={!user || maxQty <= 0}
                onClick={() =>
                  setQuantity(Math.max(1, Math.floor(maxQty * btn.ratio)))
                }
                className="rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] py-1 text-[12px] font-extrabold text-[#475569] transition hover:border-[#00985F] hover:text-[#0F172A] disabled:opacity-40"
              >
                {btn.label}
              </button>
            ))}
          </div>

          {/* Balance & Estimated Order Amount */}
          <div className="space-y-1 text-[12px] font-bold text-[#475569]">
            <div className="flex justify-between">
              <span>
                {tradeType === "BUY" ? "주문 가능 포인트" : "보유 수량"}
              </span>
              <span className="font-mono font-black text-[#0F172A] tabular-nums">
                {user
                  ? tradeType === "BUY"
                    ? `${cash.toLocaleString()}P`
                    : `${holdingQty}주`
                  : "로그인 필요"}
              </span>
            </div>
            <div className="flex justify-between border-t border-[#D5DDE5] pt-1 text-[13px] font-black text-[#0F172A]">
              <span>예상 주문 금액</span>
              <span className="font-mono text-[14px] tabular-nums">
                {totalAmount.toLocaleString()}P
              </span>
            </div>
          </div>

          {feedback && (
            <div
              className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-[12px] font-bold ${
                feedback.type === "success"
                  ? "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
                  : "border-[#FDA4AF] bg-[#FFF1F2] text-[#BE123C]"
              }`}
            >
              {feedback.type === "success" ? (
                <CheckCircle2 className="h-4 w-4 shrink-0" />
              ) : (
                <AlertTriangle className="h-4 w-4 shrink-0" />
              )}
              <span>{feedback.text}</span>
            </div>
          )}

          {/* A finished match closes trading for everyone, so FT shows the disabled
              order button even when logged out instead of the login CTA. */}
          {user || isMatchFinished ? (
            <button
              type="button"
              disabled={
                isSubmittingOrder ||
                isMatchFinished ||
                isScoreSettling ||
                isCircuitLocked ||
                (tradeType === "BUY" && isAtUpperLimit) ||
                (tradeType === "SELL" && (isAtLowerLimit || holdingQty <= 0))
              }
              onClick={handleSubmitOrder}
              className={`flex h-10 w-full items-center justify-center rounded-xl text-[13px] font-black text-white shadow-sm transition active:scale-[0.99] disabled:opacity-45 ${
                tradeType === "BUY"
                  ? "bg-[#00985F] hover:bg-[#007A4D]"
                  : "bg-[#E11D48] hover:bg-[#BE123C]"
              }`}
            >
              {isMatchFinished
                ? "경기 종료 · 거래 마감"
                : tradeType === "BUY"
                ? isAtUpperLimit
                  ? "상한가 도달 · 매수 제한"
                  : `${pitchName} · ${quantity}주 즉시 매수`
                : isAtLowerLimit
                ? "하한가 도달 · 매도 제한"
                : `${pitchName} · ${quantity}주 즉시 매도`}
            </button>
          ) : (
            <button
              type="button"
              onClick={onRequireAuth}
              className="flex h-10 w-full items-center justify-center gap-1.5 rounded-xl bg-[#00985F] text-[13px] font-extrabold text-white shadow-sm transition hover:bg-[#007A4D]"
            >
              <Lock className="h-4 w-4" />
              <span>로그인 후 즉시 주문하기</span>
              <LogIn className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* 3. Compact Inline Match Timeline Chart */}
        <LazyMatchTimelineChart
          player={player}
          compact
          onOpenFullScreenCandle={() => setIsCandleModalOpen(true)}
          fixedMatch={historicalView?.match}
        />

        {/* 4. Measured Same-Day Match Stats (3-Cell Grid; Hidden in PRE or when no stats exist) */}
        {hasMeasuredMatchStats && (
          <div className="grid grid-cols-3 gap-1.5">
            <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-2 py-1.5 text-center">
              <span className="block text-[12px] font-bold text-[#475569]">
                득점 / 도움
              </span>
              <strong className="mt-0.5 block font-mono text-[14px] font-black text-[#0F172A] tabular-nums">
                {goals} / {assists}
              </strong>
            </div>
            <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-2 py-1.5 text-center">
              <span className="block text-[12px] font-bold text-[#475569]">
                {isGK ? "선방" : "유효슈팅"}
              </span>
              <strong className="mt-0.5 block font-mono text-[14px] font-black text-[#0F172A] tabular-nums">
                {isGK
                  ? `${player.stats.saves ?? 0}회`
                  : `${player.stats.shotsOnTarget}회`}
              </strong>
            </div>
            <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-2 py-1.5 text-center">
              <span className="block text-[12px] font-bold text-[#475569]">
                {passRate !== undefined ? "패스 성공률" : "키패스"}
              </span>
              <strong className="mt-0.5 block font-mono text-[14px] font-black text-[#0F172A] tabular-nums">
                {passRate !== undefined
                  ? `${passRate}%`
                  : `${player.stats.keyPasses}회`}
              </strong>
            </div>
          </div>
        )}

        {/* 5. Player Detail Modal Trigger */}
        <button
          type="button"
          onClick={() => setIsDetailModalOpen(true)}
          className="flex h-9 w-full items-center justify-center gap-1.5 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-3 text-[12px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:bg-[#ECFDF5]"
        >
          <BarChart3 className="h-4 w-4 text-[#00985F]" />
          <span>선수 상세 프로필 보기</span>
        </button>
      </div>

      <LazyFullScreenCandleChartModal
        player={player}
        fixedMatch={historicalView?.match}
        isOpen={isCandleModalOpen}
        onClose={() => setIsCandleModalOpen(false)}
        onSelectTrade={(_p, type) => {
          onChangeTradeType(type);
          setIsCandleModalOpen(false);
        }}
      />

      <LazyPlayerDetailModal
        player={player}
        isOpen={isDetailModalOpen}
        onClose={() => setIsDetailModalOpen(false)}
        followPlayerId={canonicalId}
      />
    </>
  );
}
