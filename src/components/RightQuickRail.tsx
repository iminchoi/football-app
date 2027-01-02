"use client";

import React, { useMemo, useState } from "react";
import { Briefcase, Star, Clock, X } from "lucide-react";
import {
  useTradeStore,
  roundToTen,
  doesPlayerBelongToMatch,
} from "@/store/useTradeStore";
import { ActiveMatchContext, Player } from "@/types";
import { formatPlayerDisplayName } from "@/lib/playerDisplayName";
import { getTeamCode } from "@/lib/teamCode";
import {
  getPositionCode,
  getPriceHeatmapStyles,
} from "@/lib/positionLabel";
import { resolveActiveTodayMatches } from "@/lib/matchSync";
import {
  resolveHoldingMarketQuote,
  resolveHoldingPlayer,
} from "@/lib/playerQuote";
import PlayerAvatar from "@/components/PlayerAvatar";

type QuickRailTab = "INVEST" | "WATCHLIST" | "RECENT" | null;

interface RightQuickRailProps {
  recentPlayerIds: string[];
  onSelectPlayer: (
    player: Player,
    matchContext?: ActiveMatchContext | null
  ) => void;
  onOpenAuthModal: () => void;
}

export default function RightQuickRail({
  recentPlayerIds,
  onSelectPlayer,
  onOpenAuthModal,
}: RightQuickRailProps) {
  const user = useTradeStore((s) => s.user);
  const cash = useTradeStore((s) => s.cash);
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
  const watchlist = useTradeStore((s) => s.watchlist);

  const [activeRail, setActiveRail] = useState<QuickRailTab>(null);

  const toggleRail = (tab: Exclude<QuickRailTab, null>) => {
    setActiveRail((prev) => (prev === tab ? null : tab));
  };

  const playersById = useMemo(
    () => new Map(players.map((p) => [p.id, p] as const)),
    [players]
  );

  const activeHoldingsCount = useMemo(() => {
    if (!user) return 0;
    let count = 0;
    for (const h of Object.values(holdings)) {
      if (h.quantity > 0) count += 1;
    }
    return count;
  }, [user, holdings]);

  const watchlistCount = useMemo(() => {
    let count = 0;
    for (const id of watchlist) {
      if (playersById.has(id)) count += 1;
    }
    return count;
  }, [watchlist, playersById]);

  const recentCount = useMemo(() => {
    let count = 0;
    for (const id of recentPlayerIds) {
      if (playersById.has(id)) count += 1;
    }
    return count;
  }, [recentPlayerIds, playersById]);

  const holdingPlayers = useMemo(() => {
    if (activeRail !== "INVEST" || !user) return [];
    const items: Array<{ holding: (typeof holdings)[string]; player: Player }> =
      [];
    for (const h of Object.values(holdings)) {
      if (h.quantity <= 0) continue;
      items.push({
        holding: h,
        player: resolveHoldingPlayer(
          h,
          players,
          transactions,
          playerPrices,
          playersById
        ),
      });
    }
    return items;
  }, [activeRail, user, holdings, players, transactions, playerPrices, playersById]);

  const watchlistPlayers = useMemo(() => {
    if (activeRail !== "WATCHLIST") return [];
    const items: Player[] = [];
    for (const id of watchlist) {
      const p = playersById.get(id);
      if (p) items.push(p);
    }
    return items;
  }, [activeRail, watchlist, playersById]);

  const recentPlayers = useMemo(() => {
    if (activeRail !== "RECENT") return [];
    const items: Player[] = [];
    for (const id of recentPlayerIds) {
      const p = playersById.get(id);
      if (p) items.push(p);
    }
    return items;
  }, [activeRail, recentPlayerIds, playersById]);

  const railButtons: {
    key: Exclude<QuickRailTab, null>;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    count?: number;
  }[] = [
    {
      key: "INVEST",
      label: "내 투자",
      icon: Briefcase,
      count: activeHoldingsCount || undefined,
    },
    {
      key: "WATCHLIST",
      label: "관심 선수",
      icon: Star,
      count: watchlistCount || undefined,
    },
    {
      key: "RECENT",
      label: "최근 본",
      icon: Clock,
      count: recentCount || undefined,
    },
  ];

  const renderPlayerRow = (
    player: Player,
    subtitle?: string,
    matchContext?: ActiveMatchContext | null
  ) => {
    const effectiveCtx =
      matchContext ?? holdings[player.id]?.matchContext ?? null;
    const { quote } = resolveHoldingMarketQuote({
      player,
      matches: activeTodayMatches,
      matchContext: effectiveCtx,
      belongsToMatch: doesPlayerBelongToMatch,
    });
    const pct = quote.changePct;
    const isUp = pct > 0;
    const heat = getPriceHeatmapStyles(pct);

    return (
      <button
        key={player.id}
        type="button"
        onClick={() => onSelectPlayer(player, effectiveCtx)}
        className="flex w-full items-center justify-between rounded-xl px-2.5 py-2.5 text-left transition hover:bg-[#F6F8F7]"
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <PlayerAvatar player={player} size={32} />
          <div className="min-w-0">
            <p className="truncate text-[13px] font-extrabold text-[#0F172A]">
              {formatPlayerDisplayName(player, "full")}
            </p>
            <p className="truncate text-[12px] font-medium text-[#475569] tabular-nums">
              {subtitle ??
                `${getTeamCode({ name: player.teamName, shortName: player.teamShort })} · ${getPositionCode(player.position)}`}
            </p>
          </div>
        </div>

        <div className="text-right font-mono shrink-0 tabular-nums">
          <p className="text-[14px] font-black text-[#0F172A]">
            {quote.currentPrice.toLocaleString()}P
          </p>
          <p
            className={`text-[12px] font-extrabold ${
              quote.isPreMatch ? "text-[#475569]" : heat.textClass
            }`}
          >
            {quote.isPreMatch
              ? "기준가"
              : `${isUp ? "+" : ""}${pct.toFixed(2)}%`}
          </p>
        </div>
      </button>
    );
  };

  return (
    <div className="hidden lg:flex shrink-0 sticky top-[64px] z-[25] h-[calc(100vh-64px)]">
      {/* Slide-out Quick Drawer. Below 1440px it covers the content, whose pitch cards have no width to give up. */}
      {activeRail !== null && (
        <div className="absolute inset-y-0 right-full flex w-[296px] flex-col border-l border-[#D5DDE5] bg-[#FFFFFF] shadow-[-8px_0_24px_rgba(15,23,42,0.08)] min-[1440px]:static min-[1440px]:shadow-none">
          <div className="flex shrink-0 items-center justify-between border-b border-[#D5DDE5] bg-[#EFF4F2] px-4 py-3">
            <h3 className="text-[14px] font-black text-[#0F172A]">
              {activeRail === "INVEST"
                ? "내 투자 자산"
                : activeRail === "WATCHLIST"
                ? "관심 선수"
                : "최근 본 선수"}
            </h3>
            <button
              type="button"
              onClick={() => setActiveRail(null)}
              className="rounded-lg p-1 text-[#475569] hover:bg-[#FFFFFF] hover:text-[#0F172A]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto overscroll-contain p-3 space-y-1.5">
            {activeRail === "INVEST" && (
              <>
                {!user ? (
                  <div className="rounded-2xl border border-[#D5DDE5] bg-[#F6F8F7] p-4 text-center">
                    <p className="text-[13px] font-bold text-[#475569]">
                      로그인 후 보유 종목을 확인할 수 있습니다.
                    </p>
                    <button
                      type="button"
                      onClick={onOpenAuthModal}
                      className="mt-3 rounded-xl bg-[#00985F] px-4 py-2 text-[13px] font-extrabold text-white transition hover:bg-[#007A4D]"
                    >
                      로그인하기
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="mb-2 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-3.5 py-2.5">
                      <span className="text-[12px] font-bold text-[#475569]">
                        보유 현금 포인트
                      </span>
                      <p className="font-mono text-[16px] font-black text-[#0F172A] tabular-nums">
                        {cash.toLocaleString()}P
                      </p>
                    </div>
                    {holdingPlayers.length === 0 ? (
                      <p className="py-8 text-center text-[13px] font-semibold text-[#475569]">
                        보유 중인 선수가 없습니다.
                      </p>
                    ) : (
                      holdingPlayers.map(({ holding, player }) =>
                        renderPlayerRow(
                          player,
                          `${holding.quantity}주 · 평균 ${roundToTen(
                            holding.avgBuyPrice
                          ).toLocaleString()}P`,
                          holding.matchContext
                        )
                      )
                    )}
                  </>
                )}
              </>
            )}

            {activeRail === "WATCHLIST" &&
              (watchlistPlayers.length === 0 ? (
                <p className="py-8 text-center text-[13px] font-semibold text-[#475569]">
                  관심 등록한 선수가 없습니다.
                </p>
              ) : (
                watchlistPlayers.map((p) => renderPlayerRow(p))
              ))}

            {activeRail === "RECENT" &&
              (recentPlayers.length === 0 ? (
                <p className="py-8 text-center text-[13px] font-semibold text-[#475569]">
                  최근 조회한 선수가 없습니다.
                </p>
              ) : (
                recentPlayers.map((p) => renderPlayerRow(p))
              ))}
          </div>
        </div>
      )}

      {/* Rightmost Slim Vertical Quick Rail */}
      <div className="flex w-[72px] flex-col items-center border-l border-[#D5DDE5] bg-[#FFFFFF] py-3 gap-2">
        {railButtons.map((btn) => {
          const Icon = btn.icon;
          const isActive = activeRail === btn.key;
          return (
            <button
              key={btn.key}
              type="button"
              onClick={() => toggleRail(btn.key)}
              className={`relative flex w-14 flex-col items-center justify-center gap-1 rounded-xl py-2.5 text-[12px] font-extrabold transition ${
                isActive
                  ? "bg-[#ECFDF5] text-[#007A4D] border border-[#6EE7B7]"
                  : "text-[#475569] border border-transparent hover:bg-[#EFF4F2] hover:text-[#0F172A]"
              }`}
            >
              <Icon className="h-4 w-4" />
              <span className="leading-tight">{btn.label}</span>
              {btn.count !== undefined && (
                <span className="absolute right-1 top-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[#00985F] px-1 text-[10px] font-black text-white tabular-nums">
                  {btn.count}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
