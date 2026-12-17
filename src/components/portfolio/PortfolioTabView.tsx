"use client";

import React, { useMemo, useState } from "react";
import Link from "next/link";
import {
  Briefcase,
  History,
  TrendingUp,
  TrendingDown,
  ArrowUpRight,
  ShoppingBag,
  RotateCcw,
  Wallet,
  Award,
  ChevronRight,
  Lock,
  LogIn,
  Trophy,
} from "lucide-react";
import {
  useTradeStore,
  roundToTen,
  doesPlayerBelongToMatch,
} from "@/store/useTradeStore";
import { ActiveMatchContext, Player, TradeType } from "@/types";
import { formatPlayerDisplayName } from "@/lib/playerDisplayName";
import { getPositionCode } from "@/lib/positionLabel";
import { resolveActiveTodayMatches } from "@/lib/matchSync";
import {
  resolveHoldingMarketQuote,
  resolveHoldingPlayer,
} from "@/lib/playerQuote";
import PlayerAvatar from "@/components/PlayerAvatar";

interface PortfolioTabViewProps {
  onSelectPlayerTrade: (
    player: Player,
    type: TradeType,
    matchContext?: ActiveMatchContext | null
  ) => void;
  onOpenAuthModal?: () => void;
}

export default function PortfolioTabView({
  onSelectPlayerTrade,
  onOpenAuthModal,
}: PortfolioTabViewProps) {
  const user = useTradeStore((s) => s.user);
  const cash = useTradeStore((s) => s.cash);
  const realizedPnL = useTradeStore((s) => s.realizedPnL);
  const players = useTradeStore((s) => s.players);
  const matches = useTradeStore((s) => s.matches);
  const todayMatches = useTradeStore((s) => s.todayMatches);
  const hasFetchedTodayMatches = useTradeStore((s) => s.hasFetchedTodayMatches);
  const activeTodayMatches = useMemo(
    () =>
      resolveActiveTodayMatches(matches, todayMatches, hasFetchedTodayMatches),
    [matches, todayMatches, hasFetchedTodayMatches]
  );
  const playerPrices = useTradeStore((s) => s.playerPrices);
  const holdings = useTradeStore((s) => s.holdings);
  const transactions = useTradeStore((s) => s.transactions);
  const activeWalletId = useTradeStore((s) => s.activeWalletId);
  const myLeagues = useTradeStore((s) => s.myLeagues);
  const setActiveTab = useTradeStore((s) => s.setActiveTab);
  const resetAll = useTradeStore((s) => s.resetAll);
  const [subTab, setSubTab] = useState<"HOLDINGS" | "HISTORY">("HOLDINGS");

  const activeLeague = useMemo(
    () =>
      activeWalletId
        ? myLeagues.find((league) => league.walletId === activeWalletId) ?? null
        : null,
    [activeWalletId, myLeagues]
  );
  const isLeagueWalletActive = activeWalletId !== null;

  const handleResetPortfolio = () => {
    if (
      window.confirm(
        "보유 자산(100,000 P)과 모든 보유 선수 및 거래 내역을 초기 상태로 리셋하시겠습니까?"
      )
    ) {
      resetAll();
    }
  };

  const { holdingItems, totalInvested, totalValuation } = useMemo(() => {
    if (!user) {
      return { holdingItems: [], totalInvested: 0, totalValuation: 0 };
    }
    const playersById = new Map(players.map((p) => [p.id, p] as const));
    const items: Array<{
      holding: (typeof holdings)[string];
      player: Player;
      avgPrice: number;
      curPrice: number;
      invested: number;
      currentVal: number;
      profit: number;
      profitRate: number;
    }> = [];
    let investedSum = 0;
    let valuationSum = 0;

    for (const h of Object.values(holdings)) {
      if (h.quantity <= 0) continue;

      const player = resolveHoldingPlayer(
        h,
        players,
        transactions,
        playerPrices,
        playersById
      );

      const avgPrice = roundToTen(h.avgBuyPrice);
      const { quote } = resolveHoldingMarketQuote({
        player,
        matches: activeTodayMatches,
        matchContext: h.matchContext,
        belongsToMatch: doesPlayerBelongToMatch,
      });
      const curPrice = quote.currentPrice;
      const invested = roundToTen(avgPrice * h.quantity);
      const currentVal = roundToTen(curPrice * h.quantity);
      const profit = roundToTen(currentVal - invested);
      const profitRate =
        invested > 0 ? Number(((profit / invested) * 100).toFixed(2)) : 0;

      investedSum += invested;
      valuationSum += currentVal;
      items.push({
        holding: h,
        player,
        avgPrice,
        curPrice,
        invested,
        currentVal,
        profit,
        profitRate,
      });
    }

    return {
      holdingItems: items,
      totalInvested: investedSum,
      totalValuation: valuationSum,
    };
  }, [user, holdings, players, activeTodayMatches, transactions, playerPrices]);

  const totalAssets = roundToTen(cash + totalValuation);

  // 총 평가 손익 및 전체 수익률
  const totalUnrealizedProfit = roundToTen(totalValuation - totalInvested);
  const totalUnrealizedRate =
    totalInvested > 0
      ? Number(((totalUnrealizedProfit / totalInvested) * 100).toFixed(2))
      : 0;

  const isTotalUp = totalUnrealizedProfit > 0;
  const isTotalDown = totalUnrealizedProfit < 0;

  const safeRealizedPnL = roundToTen(realizedPnL ?? 0);
  const isRealizedUp = safeRealizedPnL > 0;
  const isRealizedDown = safeRealizedPnL < 0;

  const cashPercent =
    totalAssets > 0 ? Math.round((cash / totalAssets) * 100) : 100;
  const stockPercent = 100 - cashPercent;

  if (!user) {
    return (
      <div className="px-4 pt-6 pb-8">
        <div className="rounded-3xl border border-[#D5DDE5] bg-[#FFFFFF] py-14 px-6 text-center shadow-sm">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[#EFF4F2] text-[#475569]">
            <Lock className="h-7 w-7" />
          </div>
          <h2 className="text-base font-extrabold text-[#0F172A]">
            로그인이 필요한 서비스입니다
          </h2>
          <p className="mt-1.5 text-xs text-[#475569] leading-relaxed">
            마이 포트폴리오 자산 현황, 보유 선수 평가 손익 및<br />
            포인트 거래 내역은 로그인 후 확인하실 수 있습니다.
          </p>
          <button
            type="button"
            onClick={onOpenAuthModal}
            className="mt-5 inline-flex items-center gap-2 rounded-2xl bg-[#00985F] px-6 py-3 text-sm font-extrabold text-white shadow-sm transition hover:bg-[#007A4D] active:scale-95"
          >
            <LogIn className="h-4 w-4" />
            <span>로그인하여 자산 확인</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="px-4 pt-4 pb-8 space-y-4">
      {/* 1. 상단 총 자산 요약 대시보드 카드 */}
      <div className="rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-4 shadow-sm">
        {/* Top Row: Title + Active League Badge + Cumulative Realized PnL Badge */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-[#ECFDF5] text-[#007A4D]">
              {isLeagueWalletActive ? (
                <Trophy className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </span>
            <span className="text-xs font-extrabold text-[#0F172A]">
              총 보유 자산 대시보드
            </span>
            {isLeagueWalletActive && (
              <Link
                href={activeLeague ? `/leagues/${activeLeague.id}` : "/leagues"}
                className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-[#6EE7B7] bg-[#ECFDF5] px-2.5 py-0.5 text-[12px] font-extrabold text-[#007A4D] transition hover:border-[#00985F]"
              >
                <span>{activeLeague ? activeLeague.name : "리그 지갑"}</span>
              </Link>
            )}
          </div>

          {/* 누적 실현 손익(realizedPnL) 뱃지 */}
          <div
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-extrabold border ${
              isRealizedUp
                ? "bg-[#ECFDF5] text-[#007A4D] border-[#6EE7B7]"
                : isRealizedDown
                ? "bg-[#FFF1F2] text-[#BE123C] border-[#FDA4AF]"
                : "bg-[#EFF4F2] text-[#475569] border-[#CBD5E1]"
            }`}
          >
            <Award className="h-3 w-3 shrink-0" />
            <span>누적 실현 손익</span>
            <span className="font-mono tabular-nums">
              {isRealizedUp ? "+" : ""}
              {safeRealizedPnL.toLocaleString()} P
            </span>
          </div>
        </div>

        {/* Main Asset Value & Total Unrealized PnL / Return Rate */}
        <div className="mt-3 flex items-end justify-between gap-2">
          <div>
            <p className="text-xs font-medium text-[#475569]">
              총 보유 자산 (현금 + 선수 평가액)
            </p>
            <div className="mt-0.5 flex items-baseline gap-1">
              <span className="font-mono text-2xl font-black tracking-tight text-[#0F172A] tabular-nums">
                {totalAssets.toLocaleString()}
              </span>
              <span className="text-xs font-extrabold text-[#475569]">P</span>
            </div>
          </div>

          {/* 총 평가 손익 및 전체 수익률 */}
          <div className="text-right">
            <span className="text-xs font-medium text-[#475569] block">
              총 평가 손익 · 수익률
            </span>
            <div
              className={`mt-1 inline-flex items-center gap-1 rounded-xl border px-2.5 py-1 font-mono text-xs font-extrabold tabular-nums ${
                isTotalUp
                  ? "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
                  : isTotalDown
                  ? "border-[#FDA4AF] bg-[#FFF1F2] text-[#BE123C]"
                  : "border-[#CBD5E1] bg-[#EFF4F2] text-[#475569]"
              }`}
            >
              {isTotalUp ? (
                <TrendingUp className="h-3.5 w-3.5" />
              ) : isTotalDown ? (
                <TrendingDown className="h-3.5 w-3.5" />
              ) : null}
              <span>
                {isTotalUp ? "+" : ""}
                {totalUnrealizedProfit.toLocaleString()} P (
                {isTotalUp ? "+" : ""}
                {totalUnrealizedRate.toFixed(2)}%)
              </span>
            </div>
          </div>
        </div>

        {/* Allocation Progress Bar */}
        <div className="mt-3.5">
          <div className="flex items-center justify-between text-xs text-[#475569] mb-1.5">
            <span className="font-semibold text-[#0F172A]">자산 구성 비중</span>
            <span className="font-mono tabular-nums">
              선수 {stockPercent}% · 현금 {cashPercent}%
            </span>
          </div>
          <div className="flex h-2 w-full overflow-hidden rounded-full bg-[#EFF4F2]">
            <div
              style={{ width: `${stockPercent}%` }}
              className="bg-[#00985F] transition-all duration-500"
            />
            <div
              style={{ width: `${cashPercent}%` }}
              className="bg-[#CBD5E1] transition-all duration-500"
            />
          </div>
        </div>

        {/* 3 Key Breakdown Metrics: Cash + Player Valuation + Invested Principal */}
        <div className="mt-3.5 grid grid-cols-3 gap-2 rounded-xl bg-[#F6F8F7] p-2.5 text-center border border-[#D5DDE5]">
          <div>
            <span className="text-xs text-[#475569] block">
              보유 현금(Cash)
            </span>
            <span className="mt-0.5 font-mono text-xs font-extrabold text-[#0F172A] tabular-nums block">
              {cash.toLocaleString()} P
            </span>
          </div>
          <div className="border-x border-[#D5DDE5]">
            <span className="text-xs text-[#475569] block">
              선수 총 평가액
            </span>
            <span className="mt-0.5 font-mono text-xs font-extrabold text-[#007A4D] tabular-nums block">
              {totalValuation.toLocaleString()} P
            </span>
          </div>
          <div>
            <span className="text-xs text-[#475569] block">총 매입원금</span>
            <span className="mt-0.5 font-mono text-xs font-bold text-[#0F172A] tabular-nums block">
              {totalInvested.toLocaleString()} P
            </span>
          </div>
        </div>

        {/* Reset Assets & History Button (default wallet only) */}
        <div className="mt-3 border-t border-[#EFF4F2] pt-2.5 flex items-center justify-between gap-2">
          <span className="text-xs text-[#475569]">
            종목 터치 시 즉시 <strong className="text-[#0F172A]">매도 창</strong>이
            열립니다
          </span>
          {!isLeagueWalletActive && (
            <button
              type="button"
              onClick={handleResetPortfolio}
              className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-[#FDA4AF] bg-[#FFF1F2] px-2.5 py-1 text-xs font-bold text-[#BE123C] transition hover:bg-[#E11D48] hover:text-white active:scale-95"
            >
              <RotateCcw className="h-3 w-3" />
              <span>초기화</span>
            </button>
          )}
        </div>
      </div>

      {/* Sub-navigation: Holdings vs Point History */}
      <div className="grid grid-cols-2 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] p-1 text-xs font-bold">
        <button
          type="button"
          onClick={() => setSubTab("HOLDINGS")}
          className={`flex items-center justify-center gap-1.5 rounded-lg py-2 transition ${
            subTab === "HOLDINGS"
              ? "bg-[#FFFFFF] text-[#0F172A] shadow-sm"
              : "text-[#475569] hover:text-[#0F172A]"
          }`}
        >
          <Briefcase className="h-3.5 w-3.5" />
          <span className="tabular-nums">보유 선수 ({holdingItems.length})</span>
        </button>
        <button
          type="button"
          onClick={() => setSubTab("HISTORY")}
          className={`flex items-center justify-center gap-1.5 rounded-lg py-2 transition ${
            subTab === "HISTORY"
              ? "bg-[#FFFFFF] text-[#0F172A] shadow-sm"
              : "text-[#475569] hover:text-[#0F172A]"
          }`}
        >
          <History className="h-3.5 w-3.5" />
          <span className="tabular-nums">거래/포인트 내역 ({transactions.length})</span>
        </button>
      </div>

      {/* 2 & 3. 보유 선수 목록 or 미보유 시 Empty State */}
      {subTab === "HOLDINGS" ? (
        holdingItems.length === 0 ? (
          <div className="rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] py-12 px-4 text-center shadow-sm">
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-[#EFF4F2] text-[#475569]">
              <ShoppingBag className="h-6 w-6" />
            </div>
            <p className="text-sm font-extrabold text-[#0F172A]">
              보유 중인 선수가 없습니다
            </p>
            <p className="mt-1 text-xs text-[#475569]">
              실시간 경기 라인업과 시세 차트에서 유망한 선수를 매수해보세요!
            </p>
            <button
              type="button"
              onClick={() => setActiveTab("MATCHES")}
              className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[#00985F] px-4 py-2.5 text-xs font-extrabold text-white shadow-sm transition hover:bg-[#007A4D] active:scale-95"
            >
              <span>경기 보러가기</span>
              <ArrowUpRight className="h-4 w-4" />
            </button>
          </div>
        ) : (
          <div className="space-y-2.5">
            {holdingItems.map(
              ({
                holding,
                player,
                avgPrice,
                curPrice,
                invested,
                currentVal,
                profit,
                profitRate,
              }) => {
                const isUp = profit > 0;
                const isDown = profit < 0;

                return (
                  <div
                    key={player.id}
                    role="button"
                    tabIndex={0}
                    onClick={() =>
                      onSelectPlayerTrade(player, "SELL", holding.matchContext)
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onSelectPlayerTrade(
                          player,
                          "SELL",
                          holding.matchContext
                        );
                      }
                    }}
                    className="group cursor-pointer rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-4 shadow-sm transition hover:border-[#00985F] hover:shadow-md active:scale-[0.995]"
                  >
                    {/* Top Row: 선수 프로필 + 보유 주수 & 평가 손익 */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <PlayerAvatar player={player} size={44} />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <h3 className="text-sm font-extrabold text-[#0F172A] truncate">
                              {formatPlayerDisplayName(player, "full")}
                            </h3>
                            <span className="rounded border border-[#D5DDE5] bg-[#EFF4F2] px-1.5 py-0.5 text-xs font-bold text-[#475569]">
                              {getPositionCode(player.position)}
                            </span>
                            <span className="rounded-full bg-[#ECFDF5] px-2 py-0.5 text-xs font-extrabold text-[#007A4D] border border-[#6EE7B7] tabular-nums">
                              {holding.quantity}주 보유
                            </span>
                          </div>
                          <p className="mt-0.5 text-xs text-[#475569] truncate">
                            {player.teamName} · 평가액{" "}
                            <span className="font-mono font-semibold text-[#0F172A] tabular-nums">
                              {currentVal.toLocaleString()} P
                            </span>
                          </p>
                        </div>
                      </div>

                      {/* Right: 평가 손익 및 수익률 */}
                      <div className="text-right font-mono shrink-0 tabular-nums">
                        <div className="flex items-center justify-end gap-0.5">
                          <span
                            className={`text-[15px] font-black ${
                              isUp
                                ? "text-[#007A4D]"
                                : isDown
                                ? "text-[#BE123C]"
                                : "text-[#475569]"
                            }`}
                          >
                            {isUp ? "+" : ""}
                            {profit.toLocaleString()} P
                          </span>
                          <ChevronRight className="h-4 w-4 text-[#94A3B8] group-hover:text-[#00985F] transition" />
                        </div>
                        <span
                          className={`inline-block rounded-md border px-1.5 py-0.5 text-xs font-extrabold ${
                            isUp
                              ? "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
                              : isDown
                              ? "border-[#FDA4AF] bg-[#FFF1F2] text-[#BE123C]"
                              : "border-[#CBD5E1] bg-[#EFF4F2] text-[#475569]"
                          }`}
                        >
                          {isUp ? "+" : ""}
                          {profitRate.toFixed(2)}%
                        </span>
                      </div>
                    </div>

                    {/* Middle Row: 보유 주수 · 평단가 · 현재가 · 매입원금 */}
                    <div className="mt-3 grid grid-cols-4 gap-1.5 rounded-xl bg-[#F6F8F7] px-3 py-2 text-xs border border-[#D5DDE5]">
                      <div>
                        <span className="text-[#475569] block">보유 주수</span>
                        <strong className="font-mono text-[#0F172A] tabular-nums">
                          {holding.quantity}주
                        </strong>
                      </div>
                      <div>
                        <span className="text-[#475569] block">평단가</span>
                        <strong className="font-mono text-[#0F172A] tabular-nums">
                          {avgPrice.toLocaleString()} P
                        </strong>
                      </div>
                      <div>
                        <span className="text-[#475569] block">현재가</span>
                        <strong
                          className={`font-mono tabular-nums ${
                            curPrice > avgPrice
                              ? "text-[#007A4D]"
                              : curPrice < avgPrice
                              ? "text-[#BE123C]"
                              : "text-[#0F172A]"
                          }`}
                        >
                          {curPrice.toLocaleString()} P
                        </strong>
                      </div>
                      <div className="text-right">
                        <span className="text-[#475569] block">매수 원금</span>
                        <strong className="font-mono text-[#0F172A] tabular-nums">
                          {invested.toLocaleString()} P
                        </strong>
                      </div>
                    </div>

                    {/* Quick Action Buttons */}
                    <div className="mt-2.5 grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectPlayerTrade(
                            player,
                            "BUY",
                            holding.matchContext
                          );
                        }}
                        className="flex items-center justify-center gap-1 rounded-xl bg-[#ECFDF5] border border-[#6EE7B7] py-2 text-xs font-bold text-[#007A4D] transition hover:border-[#00985F] hover:bg-[#00985F] hover:text-white"
                      >
                        <TrendingUp className="h-3.5 w-3.5" />
                        <span>추가 매수</span>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectPlayerTrade(
                            player,
                            "SELL",
                            holding.matchContext
                          );
                        }}
                        className="flex items-center justify-center gap-1 rounded-xl bg-[#FFF1F2] border border-[#FDA4AF] py-2 text-xs font-bold text-[#BE123C] transition hover:border-[#E11D48] hover:bg-[#E11D48] hover:text-white"
                      >
                        <TrendingDown className="h-3.5 w-3.5" />
                        <span>매도하기</span>
                      </button>
                    </div>
                  </div>
                );
              }
            )}
          </div>
        )
      ) : (
        /* SubTab 2: Point Transaction History */
        <div className="rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] overflow-hidden">
          {transactions.length === 0 ? (
            <div className="py-12 px-4 text-center text-xs text-[#475569]">
              아직 매수/매도 포인트 거래 내역이 없습니다.
            </div>
          ) : (
            <div className="divide-y divide-[#EFF4F2]">
              {transactions.map((tx) => {
                const isBuy = tx.type === "BUY";
                return (
                  <div
                    key={tx.id}
                    className="flex items-center justify-between px-4 py-3 text-xs"
                  >
                    <div className="flex items-center gap-2.5">
                      <span
                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl font-extrabold text-xs ${
                          isBuy
                            ? "bg-[#ECFDF5] text-[#007A4D] border border-[#6EE7B7]"
                            : "bg-[#FFF1F2] text-[#BE123C] border border-[#FDA4AF]"
                        }`}
                      >
                        {isBuy ? "매수" : "매도"}
                      </span>
                      <div>
                        <div className="flex items-center gap-1.5">
                          <p className="font-bold text-[#0F172A]">
                            {formatPlayerDisplayName(
                              { id: tx.playerId, name: tx.playerName },
                              "full"
                            )}{" "}
                            <span className="font-mono font-semibold text-[#475569] tabular-nums">
                              {tx.quantity}주
                            </span>
                          </p>
                          {!isBuy && tx.realizedPnL !== undefined && (
                            <span
                              className={`rounded px-1.5 py-0.5 font-mono text-xs font-bold tabular-nums ${
                                tx.realizedPnL > 0
                                  ? "bg-[#ECFDF5] text-[#007A4D]"
                                  : tx.realizedPnL < 0
                                  ? "bg-[#FFF1F2] text-[#BE123C]"
                                  : "bg-[#EFF4F2] text-[#475569]"
                              }`}
                            >
                              실현 {tx.realizedPnL > 0 ? "+" : ""}
                              {tx.realizedPnL.toLocaleString()}P
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-[#475569] font-mono tabular-nums">
                          {tx.timestamp} · 단가 {tx.unitPrice.toLocaleString()}P
                        </p>
                      </div>
                    </div>

                    <div className="text-right font-mono tabular-nums">
                      <p
                        className={`font-bold ${
                          isBuy ? "text-[#0F172A]" : "text-[#007A4D]"
                        }`}
                      >
                        {isBuy ? "-" : "+"}
                        {tx.totalAmount.toLocaleString()} P
                      </p>
                      <p className="text-xs text-[#475569]">
                        잔액 {tx.balanceAfter.toLocaleString()} P
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
