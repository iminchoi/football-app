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
} from "lucide-react";
import {
  useTradeStore,
  roundToTen,
  doesPlayerBelongToMatch,
} from "@/store/useTradeStore";
import { getCircuitBreakerRemainingSec } from "@/lib/orderGate";
import { resolvePlayerQuote } from "@/lib/playerQuote";
import {
  resolveActiveTodayMatches,
  resolveMatchClock,
  resolveMatchForPlayerView,
} from "@/lib/matchSync";
import { formatPlayerDisplayName } from "@/lib/playerDisplayName";
import {
  getPositionFullLabel,
  getPriceHeatmapStyles,
} from "@/lib/positionLabel";
import { WEIGHTS } from "@/lib/weights";
import { TradeType } from "@/types";
import { getTierConfig } from "@/utils/tier";
import {
  LazyMatchTimelineChart,
  LazyFullScreenCandleChartModal,
  LazyPlayerDetailModal,
} from "@/components/market/LazyCharts";
import PlayerAvatar from "@/components/PlayerAvatar";

interface RightTradeDockPanelProps {
  playerId: string | null;
  tradeType: TradeType;
  onChangeTradeType: (type: TradeType) => void;
  onClose: () => void;
  onRequireAuth: () => void;
}

export default function RightTradeDockPanel(props: RightTradeDockPanelProps) {
  if (!props.playerId) return null;
  return <RightTradeDockPanelInner {...props} playerId={props.playerId} />;
}

function RightTradeDockPanelInner({
  playerId,
  tradeType,
  onChangeTradeType,
  onClose,
  onRequireAuth,
}: Omit<RightTradeDockPanelProps, "playerId"> & { playerId: string }) {
  const user = useTradeStore((s) => s.user);
  const cash = useTradeStore((s) => s.cash);
  const player = useTradeStore(
    (s) => s.players.find((p) => p.id === playerId) ?? null
  );
  const matches = useTradeStore((s) => s.matches);
  const todayMatches = useTradeStore((s) => s.todayMatches);
  const hasFetchedTodayMatches = useTradeStore((s) => s.hasFetchedTodayMatches);
  const activeTodayMatches = useMemo(
    () =>
      resolveActiveTodayMatches(matches, todayMatches, hasFetchedTodayMatches),
    [matches, todayMatches, hasFetchedTodayMatches]
  );
  const activeMatchContext = useTradeStore((s) => s.activeMatchContext);
  const holdingQty = useTradeStore((s) =>
    s.user ? s.holdings[playerId]?.quantity ?? 0 : 0
  );
  const isWatched = useTradeStore((s) => s.watchlist.includes(playerId));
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

  useEffect(() => {
    setQuantity(1);
    setFeedback(null);
    setIsDetailModalOpen(false);
  }, [playerId, tradeType]);

  const cbRemainingSec = getCircuitBreakerRemainingSec(
    player?.lastMajorEventAt,
    nowMs
  );

  useEffect(() => {
    if (!player?.lastMajorEventAt) return;
    if (getCircuitBreakerRemainingSec(player.lastMajorEventAt) <= 0) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNowMs(current);
      if (getCircuitBreakerRemainingSec(player.lastMajorEventAt, current) <= 0) {
        clearInterval(timer);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [player?.lastMajorEventAt]);

  const playerMatch = useMemo(
    () =>
      player
        ? resolveMatchForPlayerView({
            player,
            storeMatches: activeTodayMatches,
            activeMatchContext,
            belongsToMatch: doesPlayerBelongToMatch,
          })
        : undefined,
    [player, activeTodayMatches, activeMatchContext]
  );
  const matchClock = useMemo(
    () => resolveMatchClock(playerMatch, activeMatchContext),
    [playerMatch, activeMatchContext]
  );
  const quote = useMemo(
    () => (player ? resolvePlayerQuote(player, matchClock.status) : null),
    [player, matchClock.status]
  );

  if (!player || !quote) return null;

  const basePrice = roundToTen(
    player.basePrice ?? player.initialPrice ?? player.currentPrice
  );
  const capPrice = roundToTen(basePrice * (1 + WEIGHTS.CAP_LIMIT));
  const floorPrice = roundToTen(basePrice * (1 - WEIGHTS.CAP_LIMIT));
  const isMatchFinished = matchClock.isFinished;
  const displayPrice = quote.currentPrice;
  const isAtUpperLimit = displayPrice >= capPrice;
  const isAtLowerLimit = displayPrice <= floorPrice;

  const diff = quote.diff;
  const pct = quote.changePct;
  const isUp = diff > 0;
  const heat = getPriceHeatmapStyles(pct);

  const tierCfg = getTierConfig(basePrice);

  const maxBuyQty = user
    ? Math.floor(cash / Math.max(1, displayPrice))
    : 0;
  const maxQty = tradeType === "BUY" ? maxBuyQty : holdingQty;
  const totalAmount = roundToTen(displayPrice * quantity);
  const isCircuitLocked = cbRemainingSec > 0;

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
      setFeedback({
        type: "error",
        text: "상한가(+15%) 도달 · 매수 제한",
      });
      return;
    }
    if (tradeType === "SELL" && isAtLowerLimit) {
      setFeedback({
        type: "error",
        text: "하한가(-15%) 도달 · 매도 제한",
      });
      return;
    }

    setIsSubmittingOrder(true);
    try {
      const res = await submitOrder(tradeType, player.id, quantity);
      setFeedback({
        type: res.success ? "success" : "error",
        text: res.message,
      });
    } finally {
      setIsSubmittingOrder(false);
    }
  };

  return (
    <>
      <aside className="hidden lg:flex w-[388px] shrink-0 sticky top-[64px] max-h-[calc(100vh-64px)] flex-col border-l border-[#D5DDE5] bg-[#FFFFFF]">
        {/* Docked Panel Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-[#D5DDE5] bg-[#EFF4F2] px-4 py-3">
          <button
            type="button"
            onClick={() => setIsDetailModalOpen(true)}
            aria-label={`${formatPlayerDisplayName(player, "full")} 선수 상세 정보 보기`}
            title="선수 상세 정보 보기"
            className="group -m-1 flex min-w-0 items-center gap-2.5 rounded-xl p-1 text-left transition hover:bg-[#FFFFFF] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#00985F]/40"
          >
            <PlayerAvatar player={player} size={42} />
            <span className="block min-w-0">
              <span className="flex items-center gap-1.5">
                <span className="truncate text-[15px] font-black text-[#0F172A] group-hover:underline group-hover:decoration-[#00985F] group-hover:underline-offset-2">
                  {formatPlayerDisplayName(player, "full")}
                </span>
                <span className="rounded-md bg-[#FFFFFF] border border-[#D5DDE5] px-1.5 py-0.5 text-[11px] font-extrabold text-[#475569]">
                  {getPositionFullLabel(player.position)}
                </span>
                <span className="rounded-md bg-[#ECFDF5] border border-[#6EE7B7] px-1.5 py-0.5 font-mono text-[11px] font-black text-[#007A4D]">
                  {tierCfg.tier}티어
                </span>
                <ChevronRight
                  aria-hidden="true"
                  className="h-4 w-4 shrink-0 text-[#475569] transition group-hover:translate-x-0.5 group-hover:text-[#00985F]"
                />
              </span>
              <span className="block truncate text-[12px] font-semibold text-[#475569] tabular-nums">
                #{player.backNumber} · {player.teamName}
                {!quote?.isPreMatch && ` · 평점 ${player.stats.rating.toFixed(1)}`}
              </span>
            </span>
          </button>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => toggleWatchlist(player.id)}
              title={isWatched ? "관심선수 해제" : "관심선수 등록"}
              className="rounded-lg p-1.5 text-[#475569] transition hover:bg-[#FFFFFF]"
            >
              <Star
                className={`h-4 w-4 ${
                  isWatched ? "fill-amber-400 text-amber-400" : "text-[#475569]"
                }`}
              />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="트레이딩 패널 닫기"
              className="rounded-lg p-1.5 text-[#475569] transition hover:bg-[#FFFFFF] hover:text-[#0F172A]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Single Inner Scrollable Container */}
        <div className="flex-1 overflow-y-auto overscroll-contain px-4 py-3.5 space-y-3.5">
          {/* Price Summary */}
          <div className="flex items-baseline justify-between">
            <div className="tabular-nums">
              <span className="font-mono text-[22px] font-black tracking-tight text-[#0F172A]">
                {displayPrice.toLocaleString()}
              </span>
              <span className="ml-0.5 text-[13px] font-bold text-[#475569]">P</span>
            </div>
            <span
              className={`rounded-lg px-2.5 py-1 font-mono text-[13px] font-black tabular-nums ${heat.pillClass}`}
            >
              {quote.isPreMatch
                ? "기준가"
                : `${isUp ? "+" : ""}${diff.toLocaleString()}P (${isUp ? "+" : ""}${pct.toFixed(2)}%)`}
            </span>
          </div>

          {/* Match Timeline & Candle Summary */}
          <LazyMatchTimelineChart
            player={player}
            onOpenFullScreenCandle={() => setIsCandleModalOpen(true)}
          />

          {/* Prominent Full-Width Player Detail Entry */}
          <button
            type="button"
            onClick={() => setIsDetailModalOpen(true)}
            className="flex h-11 w-full items-center justify-center gap-1.5 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-3 text-[13px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:bg-[#ECFDF5] active:scale-[0.99]"
          >
            <span>📊 선수 상세 스탯 · 최근 경기 히스토리 보기 →</span>
          </button>

          {/* Instant Order Form */}
          <div className="rounded-2xl border border-[#D5DDE5] bg-[#F6F8F7] p-3.5 space-y-3">
            <div className="grid grid-cols-2 rounded-xl bg-[#EFF4F2] border border-[#D5DDE5] p-1 text-[13px] font-extrabold">
              <button
                type="button"
                onClick={() => onChangeTradeType("BUY")}
                className={`rounded-lg py-2 transition ${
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
                className={`rounded-lg py-2 transition ${
                  tradeType === "SELL"
                    ? "bg-[#E11D48] text-white shadow-sm"
                    : "text-[#475569] hover:text-[#0F172A]"
                }`}
              >
                매도
              </button>
            </div>

            {/* Finished Match Settlement Notice */}
            {isMatchFinished && (
              <div className="flex items-center gap-1.5 rounded-xl bg-[#EFF4F2] border border-[#D5DDE5] px-3 py-2 text-[12px] font-bold text-[#475569]">
                <span>🏁 경기 종료 · 거래 마감 (주문 마감)</span>
              </div>
            )}

            {/* 30s Circuit Breaker Guard Notice */}
            {!isMatchFinished && isCircuitLocked && (
              <div className="flex items-center gap-1.5 rounded-xl bg-amber-50 border border-amber-300 px-3 py-2 text-[12px] font-bold text-amber-900 tabular-nums">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>
                  주요 이벤트 발생 · 서킷 브레이커 ({cbRemainingSec}초 후 주문 가능)
                </span>
              </div>
            )}

            {/* Price Cap / Floor Guard Notice */}
            {((tradeType === "BUY" && isAtUpperLimit) ||
              (tradeType === "SELL" && isAtLowerLimit)) && (
              <div className="flex items-center gap-1.5 rounded-xl bg-[#FFF1F2] border border-[#FDA4AF] px-3 py-2 text-[12px] font-bold text-[#BE123C] tabular-nums">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>
                  {tradeType === "BUY"
                    ? `상한가(+15%, ${capPrice.toLocaleString()}P) 도달 · 매수 제한`
                    : `하한가(-15%, ${floorPrice.toLocaleString()}P) 도달 · 매도 제한`}
                </span>
              </div>
            )}

            {/* Quantity Stepper */}
            <div className="flex items-center justify-between gap-2 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-3 py-2">
              <span className="text-[13px] font-extrabold text-[#475569]">주문 수량</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                  className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#D5DDE5] bg-[#EFF4F2] text-[#0F172A] hover:bg-[#D5DDE5]/60"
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
                  className="w-14 text-center font-mono text-[15px] font-black text-[#0F172A] tabular-nums focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() =>
                    setQuantity((q) => Math.min(Math.max(1, maxQty || 999), q + 1))
                  }
                  className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#D5DDE5] bg-[#EFF4F2] text-[#0F172A] hover:bg-[#D5DDE5]/60"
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
                  className="rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] py-1.5 text-[12px] font-extrabold text-[#475569] transition hover:border-[#00985F] hover:text-[#0F172A] disabled:opacity-40"
                >
                  {btn.label}
                </button>
              ))}
            </div>

            {/* Balance & Supply Info */}
            <div className="space-y-1.5 text-[12px] font-bold text-[#475569]">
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
              <div className="flex justify-between">
                <span>주문 방식</span>
                <span className="font-semibold text-[#0F172A]">
                  보유 포인트 한도 내 자유 체결
                </span>
              </div>
              <div className="flex justify-between border-t border-[#D5DDE5] pt-2 text-[13px] font-black text-[#0F172A]">
                <span>예상 주문 금액</span>
                <span className="font-mono text-[15px] tabular-nums">
                  {totalAmount.toLocaleString()}P
                </span>
              </div>
            </div>

            {feedback && (
              <div
                className={`flex items-center gap-1.5 rounded-xl px-3 py-2 text-[12px] font-bold ${
                  feedback.type === "success"
                    ? "bg-[#ECFDF5] text-[#007A4D] border border-[#6EE7B7]"
                    : "bg-[#FFF1F2] text-[#BE123C] border border-[#FDA4AF]"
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

            {user ? (
              <button
                type="button"
                disabled={
                  isSubmittingOrder ||
                  isMatchFinished ||
                  isCircuitLocked ||
                  (tradeType === "BUY" && isAtUpperLimit) ||
                  (tradeType === "SELL" &&
                    (isAtLowerLimit || holdingQty <= 0))
                }
                onClick={handleSubmitOrder}
                className={`flex h-11 w-full items-center justify-center rounded-xl text-[14px] font-black text-white shadow-sm transition active:scale-[0.99] disabled:opacity-45 ${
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
                    : `${quantity}주 매수하기`
                  : isAtLowerLimit
                  ? "하한가 도달 · 매도 제한"
                  : `${quantity}주 매도하기`}
              </button>
            ) : (
              <button
                type="button"
                onClick={onRequireAuth}
                className="flex h-11 w-full items-center justify-center gap-1.5 rounded-xl bg-[#00985F] text-[13px] font-extrabold text-white shadow-sm transition hover:bg-[#007A4D]"
              >
                <Lock className="h-4 w-4" />
                <span>로그인 후 즉시 주문하기</span>
                <LogIn className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </aside>

      <LazyFullScreenCandleChartModal
        player={player}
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
      />
    </>
  );
}
