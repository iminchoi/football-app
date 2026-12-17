"use client";

import React, { useId, useMemo } from "react";
import Link from "next/link";
import { AlertCircle, ChevronDown, Trophy, Wallet } from "lucide-react";
import { useTradeStore, resolveDefaultWalletFields } from "@/store/useTradeStore";
import {
  getCompetitionName,
  normalizeCompetitionId,
} from "@/lib/competitions";
import { deriveLeagueStatus, type LeagueSummary } from "@/lib/leagues";

interface OrderWalletSelectorProps {
  /** Competition id of the player's currently resolved fixture, for scope hints. */
  matchLeagueId?: string | null;
  /** Optional callback invoked after switching wallets (e.g. clear stale order feedback). */
  onWalletChanged?: () => void;
}

function resolveWalletStatusTag(league: LeagueSummary, nowMs: number): string {
  const status = deriveLeagueStatus(league, nowMs);
  if (status === "RECRUITING") return " · 모집 중";
  if (status === "ENDED") return " · 종료";
  return "";
}

/**
 * Compact wallet switcher mounted at the top of `PlayerOrderPanel` and
 * `TradeBottomSheet`. Shows the active wallet and cash balance, lets signed-in
 * users switch between their default wallet and joined league wallets, and
 * surfaces early Korean guidance when a league is recruiting, ended, or scoped
 * to other competitions.
 */
export default function OrderWalletSelector({
  matchLeagueId,
  onWalletChanged,
}: OrderWalletSelectorProps) {
  const selectId = useId();
  const user = useTradeStore((s) => s.user);
  const cash = useTradeStore((s) => s.cash);
  const realizedPnL = useTradeStore((s) => s.realizedPnL);
  const holdings = useTradeStore((s) => s.holdings);
  const transactions = useTradeStore((s) => s.transactions);
  const activeWalletId = useTradeStore((s) => s.activeWalletId);
  const defaultWalletId = useTradeStore((s) => s.defaultWalletId);
  const walletsById = useTradeStore((s) => s.walletsById);
  const myLeagues = useTradeStore((s) => s.myLeagues);
  const activateWallet = useTradeStore((s) => s.activateWallet);

  const defaultCash = useMemo(() => {
    const def = resolveDefaultWalletFields({
      activeWalletId,
      defaultWalletId,
      walletsById,
      cash,
      realizedPnL,
      holdings,
      transactions,
    });
    return def?.cash ?? user?.cash ?? cash;
  }, [
    activeWalletId,
    defaultWalletId,
    walletsById,
    cash,
    realizedPnL,
    holdings,
    transactions,
    user?.cash,
  ]);

  const selectableLeagues = useMemo(
    () => myLeagues.filter((l): l is LeagueSummary & { walletId: string } => Boolean(l.walletId)),
    [myLeagues]
  );

  const activeLeague = useMemo(
    () =>
      activeWalletId
        ? selectableLeagues.find((l) => l.walletId === activeWalletId) ?? null
        : null,
    [activeWalletId, selectableLeagues]
  );

  const leagueRestrictionNotice = useMemo(() => {
    if (!activeLeague) return null;
    const status = deriveLeagueStatus(activeLeague, Date.now());
    if (status === "RECRUITING") {
      return "아직 시작되지 않은 리그입니다. 시작 시각 이후부터 거래할 수 있습니다.";
    }
    if (status === "ENDED") {
      return "종료된 리그입니다. 더 이상 주문할 수 없습니다.";
    }
    if (activeLeague.competitionScope.length > 0) {
      const normalizedMatch = matchLeagueId
        ? normalizeCompetitionId(matchLeagueId)
        : "";
      const scopeSet = new Set(
        activeLeague.competitionScope.map((id) => normalizeCompetitionId(id))
      );
      if (!normalizedMatch || !scopeSet.has(normalizedMatch)) {
        const scopeNames = activeLeague.competitionScope
          .map((id) => getCompetitionName(id) ?? id)
          .join(", ");
        return `이 리그는 ${scopeNames} 경기 선수만 거래할 수 있습니다.`;
      }
    }
    return null;
  }, [activeLeague, matchLeagueId]);

  if (!user) return null;

  const isLeagueActive = activeWalletId !== null;
  const hasLeagues = selectableLeagues.length > 0;

  return (
    <div className="space-y-1.5">
      <div
        className={`flex items-center justify-between gap-2 rounded-xl border px-2.5 py-1.5 ${
          isLeagueActive
            ? "border-[#6EE7B7] bg-[#ECFDF5]"
            : "border-[#D5DDE5] bg-[#FFFFFF]"
        }`}
      >
        <label
          htmlFor={hasLeagues ? selectId : undefined}
          className="flex shrink-0 items-center gap-1.5 text-[12px] font-extrabold text-[#475569] whitespace-nowrap"
        >
          {isLeagueActive ? (
            <Trophy className="h-3.5 w-3.5 text-[#007A4D]" aria-hidden="true" />
          ) : (
            <Wallet className="h-3.5 w-3.5 text-[#475569]" aria-hidden="true" />
          )}
          <span className={isLeagueActive ? "text-[#007A4D]" : "text-[#475569]"}>
            주문 지갑
          </span>
        </label>

        {hasLeagues ? (
          <div className="relative min-w-0 flex-1">
            <select
              id={selectId}
              name="walletId"
              value={activeWalletId ?? ""}
              onChange={(e) => {
                const nextId = e.target.value || null;
                void activateWallet(nextId);
                onWalletChanged?.();
              }}
              className={`h-8 w-full appearance-none rounded-lg border pl-2.5 pr-7 text-[12px] font-extrabold tabular-nums focus:border-[#00985F] focus:outline-none ${
                isLeagueActive
                  ? "border-[#6EE7B7] bg-[#FFFFFF] text-[#007A4D]"
                  : "border-[#D5DDE5] bg-[#F6F8F7] text-[#0F172A]"
              }`}
            >
              <option value="">
                기본 지갑 · {defaultCash.toLocaleString()}P
              </option>
              {selectableLeagues.map((league) => {
                const leagueCash =
                  league.walletId === activeWalletId
                    ? cash
                    : walletsById[league.walletId]?.cash ??
                      league.walletCashBalance ??
                      league.startingBalance;
                const tag = resolveWalletStatusTag(league, Date.now());
                return (
                  <option key={league.walletId} value={league.walletId}>
                    {league.name} · {leagueCash.toLocaleString()}P{tag}
                  </option>
                );
              })}
            </select>
            <ChevronDown
              aria-hidden="true"
              className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#475569]"
            />
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-mono text-[12px] font-black text-[#0F172A] tabular-nums">
              기본 지갑 · {cash.toLocaleString()}P
            </span>
            <Link
              href="/leagues"
              className="shrink-0 whitespace-nowrap rounded-lg border border-[#D5DDE5] bg-[#EFF4F2] px-2 py-0.5 text-[12px] font-extrabold text-[#007A4D] transition hover:border-[#00985F] hover:bg-[#ECFDF5]"
            >
              친구 리그
            </Link>
          </div>
        )}
      </div>

      {leagueRestrictionNotice && (
        <div
          role="status"
          className="flex items-start gap-1.5 rounded-xl border border-[#FDA4AF] bg-[#FFF1F2] px-2.5 py-1.5 text-[12px] font-bold leading-snug text-[#BE123C]"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#E11D48]" aria-hidden="true" />
          <span>{leagueRestrictionNotice}</span>
        </div>
      )}
    </div>
  );
}
