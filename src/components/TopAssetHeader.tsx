"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { getTeamCode } from "@/lib/teamCode";
import {
  User,
  LogOut,
  LogIn,
  Search,
  X,
  ShieldAlert,
  ChevronDown,
} from "lucide-react";
import {
  useTradeStore,
  roundToTen,
  doesPlayerBelongToMatch,
} from "@/store/useTradeStore";
import {
  resolveActiveTodayMatches,
  resolveMatchClock,
  resolveMatchForPlayerView,
  resolveMatchScore,
  resolveSyncedMatchFromContext,
} from "@/lib/matchSync";
import {
  resolveHoldingMarketQuote,
  resolveHoldingPlayer,
  resolvePlayerQuote,
} from "@/lib/playerQuote";
import {
  formatPlayerDisplayName,
  matchesPlayerSearchQuery,
} from "@/lib/playerDisplayName";
import {
  getPositionCode,
  getPriceHeatmapStyles,
} from "@/lib/positionLabel";
import { AdminDebugMenu } from "@/components/AdminPanel";
import NotificationCenter from "@/components/NotificationCenter";
import { BottomTab, Player } from "@/types";

interface TopAssetHeaderProps {
  countdown?: number;
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  onSelectSearchPlayer: (player: Player) => void;
  onOpenAuthModal: () => void;
}

/**
 * Isolated 1-second timer badge so parent layout/tabs do not re-render every second.
 */
function MarketCountdownBadge({
  externalCountdown,
}: {
  externalCountdown?: number;
}) {
  const tickMarket = useTradeStore((s) => s.tickMarket);
  const [countdown, setCountdown] = useState<number>(externalCountdown ?? 5);

  useEffect(() => {
    if (externalCountdown !== undefined) {
      setCountdown(externalCountdown);
      return;
    }

    let remaining = 5;
    const timer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        tickMarket();
        remaining = Math.floor(Math.random() * 6) + 5;
      }
      setCountdown(remaining);
    }, 1000);

    return () => clearInterval(timer);
  }, [externalCountdown, tickMarket]);

  return (
    <span className="ml-0.5 inline-flex items-center gap-1.5 rounded-full bg-[#ECFDF5] px-2.5 py-0.5 text-[12px] font-bold text-[#007A4D] border border-[#6EE7B7] tabular-nums shrink-0">
      <span className="h-1.5 w-1.5 rounded-full bg-[#00985F] animate-pulse" />
      {countdown}s
    </span>
  );
}

const NAV_TABS: { key: BottomTab; label: string }[] = [
  { key: "MATCHES", label: "경기 일정" },
  { key: "MARKET", label: "시세/차트" },
  { key: "SQUAD", label: "스쿼드 피드" },
  { key: "PORTFOLIO", label: "마이 포트폴리오" },
];

export default function TopAssetHeader({
  countdown,
  searchQuery,
  onSearchQueryChange,
  onSelectSearchPlayer,
  onOpenAuthModal,
}: TopAssetHeaderProps) {
  const user = useTradeStore((s) => s.user);
  const cash = useTradeStore((s) => s.cash);
  const players = useTradeStore((s) => s.players);
  const matches = useTradeStore((s) => s.matches);
  const todayMatches = useTradeStore((s) => s.todayMatches);
  const hasFetchedTodayMatches = useTradeStore((s) => s.hasFetchedTodayMatches);
  const playerPrices = useTradeStore((s) => s.playerPrices);
  const activeMatchContext = useTradeStore((s) => s.activeMatchContext);
  const holdings = useTradeStore((s) => s.holdings);
  const transactions = useTradeStore((s) => s.transactions);
  const activeTab = useTradeStore((s) => s.activeTab);
  const setActiveTab = useTradeStore((s) => s.setActiveTab);
  const signOutAll = useTradeStore((s) => s.signOutAll);

  const activeTodayMatches = useMemo(
    () =>
      resolveActiveTodayMatches(matches, todayMatches, hasFetchedTodayMatches),
    [matches, todayMatches, hasFetchedTodayMatches]
  );

  const syncedHeaderMatch = useMemo(
    () => resolveSyncedMatchFromContext(activeMatchContext, activeTodayMatches),
    [activeMatchContext, activeTodayMatches]
  );
  const headerClock = useMemo(
    () =>
      syncedHeaderMatch || activeMatchContext
        ? resolveMatchClock(syncedHeaderMatch, activeMatchContext)
        : null,
    [syncedHeaderMatch, activeMatchContext]
  );
  const headerScore = useMemo(
    () =>
      syncedHeaderMatch || activeMatchContext
        ? resolveMatchScore(syncedHeaderMatch, activeMatchContext)
        : null,
    [syncedHeaderMatch, activeMatchContext]
  );

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);
  const adminMenuRef = useRef<HTMLDivElement | null>(null);
  const [isSearchFocused, setIsSearchFocused] = useState<boolean>(false);
  const [isAdminMenuOpen, setIsAdminMenuOpen] = useState<boolean>(false);
  const canUseAdminTools =
    user?.role === "admin" && process.env.NODE_ENV !== "production";

  useEffect(() => {
    if (!isAdminMenuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (
        adminMenuRef.current &&
        !adminMenuRef.current.contains(e.target as Node)
      ) {
        setIsAdminMenuOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsAdminMenuOpen(false);
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [isAdminMenuOpen]);

  // Global "/" keyboard shortcut to focus search
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target?.isContentEditable
      ) {
        return;
      }
      e.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  // Close search dropdown on outside click
  useEffect(() => {
    if (!isSearchFocused) return;
    const handleClick = (e: MouseEvent) => {
      if (
        searchBoxRef.current &&
        !searchBoxRef.current.contains(e.target as Node)
      ) {
        setIsSearchFocused(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [isSearchFocused]);

  const holdingsValue = useMemo(() => {
    if (!user) return 0;
    const holdingList = Object.values(holdings);
    if (holdingList.length === 0) return 0;
    const playersById = new Map(players.map((p) => [p.id, p] as const));
    let total = 0;
    for (const h of holdingList) {
      if (h.quantity <= 0) continue;
      const p = resolveHoldingPlayer(
        h,
        players,
        transactions,
        playerPrices,
        playersById
      );
      const { quote } = resolveHoldingMarketQuote({
        player: p,
        matches: activeTodayMatches,
        matchContext: h.matchContext,
        belongsToMatch: doesPlayerBelongToMatch,
      });
      total += quote.currentPrice * h.quantity;
    }
    return total;
  }, [user, holdings, players, activeTodayMatches, transactions, playerPrices]);
  const totalAssets = roundToTen(cash + holdingsValue);

  const searchResults = useMemo(() => {
    const q = searchQuery.trim();
    if (!q) return [];
    return players
      .filter((p) => matchesPlayerSearchQuery(p, q))
      .slice(0, 6);
  }, [players, searchQuery]);

  return (
    <header className="sticky top-0 z-30 h-16 border-b border-[#D5DDE5] bg-[#FFFFFF]/95 backdrop-blur-sm">
      <div className="mx-auto flex h-full w-full max-w-[1440px] 2xl:max-w-[1600px] items-center justify-between gap-2 xl:gap-3 px-3 sm:px-4 lg:px-5">
        {/* Left: Logo + Main Navigation Tabs */}
        <div className="flex items-center gap-3 xl:gap-5 min-w-0">
          <button
            type="button"
            onClick={() => setActiveTab("MATCHES")}
            className="flex items-center gap-1.5 sm:gap-2 shrink-0 text-left"
          >
            <div className="flex h-8 w-8 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-xl bg-[#00985F] text-white font-black text-sm tracking-tighter shadow-sm">
              PT
            </div>
            <span className="text-[16px] sm:text-[18px] font-black tracking-tight text-[#0F172A] whitespace-nowrap">
              Pitch<span className="text-[#00985F]">Trade</span>
            </span>
            <span
              title="시뮬레이션 및 더미 데이터 기반 데모 프로토타입"
              className="hidden md:inline-block rounded-md bg-amber-100 border border-amber-300 px-1.5 py-0.5 font-mono text-[11px] font-black tracking-wide text-amber-900 shrink-0"
            >
              DEMO
            </span>
            <span className="hidden sm:inline-flex">
              <MarketCountdownBadge externalCountdown={countdown} />
            </span>
          </button>

          {/* Desktop Main Navigation Tabs */}
          <nav className="hidden lg:flex items-center gap-1 shrink-0">
            {NAV_TABS.map((tab) => {
              const isActive = activeTab === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setActiveTab(tab.key)}
                  className={`whitespace-nowrap rounded-xl px-2.5 xl:px-3.5 py-2 text-[13px] xl:text-[14px] transition ${
                    isActive
                      ? "bg-[#ECFDF5] font-extrabold text-[#007A4D] border border-[#6EE7B7]"
                      : "font-bold text-[#475569] border border-transparent hover:bg-[#EFF4F2] hover:text-[#0F172A]"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Right: Active Match Pill + Global Search Bar + Auth / Profile */}
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0 min-w-0">
          {headerClock && headerScore && (syncedHeaderMatch || activeMatchContext) && (
            <button
              type="button"
              onClick={() => setActiveTab("MATCHES")}
              className="hidden 2xl:inline-flex items-center gap-2 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-2.5 py-1.5 text-[12px] whitespace-nowrap transition hover:border-[#00985F]"
            >
              <span
                className={`rounded-md px-1.5 py-0.5 font-mono text-[11px] font-extrabold tabular-nums ${
                  headerClock.isLive
                    ? headerClock.isHalfTime
                      ? "bg-amber-100 text-amber-900"
                      : "bg-[#00985F] text-white"
                    : "bg-[#FFFFFF] text-[#475569] border border-[#D5DDE5]"
                }`}
              >
                {headerClock.shortLabel}
              </span>
              <span className="font-mono text-[13px] font-black text-[#0F172A] tabular-nums">
                {syncedHeaderMatch
                  ? getTeamCode(syncedHeaderMatch.homeTeam)
                  : activeMatchContext &&
                    getTeamCode({ name: activeMatchContext.homeTeam, shortName: activeMatchContext.homeTeam })}{" "}
                {headerScore.display}{" "}
                {syncedHeaderMatch
                  ? getTeamCode(syncedHeaderMatch.awayTeam)
                  : activeMatchContext &&
                    getTeamCode({ name: activeMatchContext.awayTeam, shortName: activeMatchContext.awayTeam })}
              </span>
            </button>
          )}

          {/* Global Search Input (width budgeted per breakpoint to prevent overflow) */}
          <div
            ref={searchBoxRef}
            className="relative hidden sm:block w-44 md:w-52 lg:w-36 xl:w-52 2xl:w-64"
          >
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#475569]" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onFocus={() => setIsSearchFocused(true)}
              onChange={(e) => {
                onSearchQueryChange(e.target.value);
                setIsSearchFocused(true);
              }}
              placeholder="선수명, 구단명 검색"
              className="h-9 xl:h-10 w-full rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] pl-9 pr-9 text-[13px] font-semibold text-[#0F172A] placeholder:text-[#475569] transition focus:border-[#00985F] focus:bg-[#FFFFFF] focus:outline-none"
            />
            {searchQuery ? (
              <button
                type="button"
                onClick={() => onSearchQueryChange("")}
                aria-label="검색어 지우기"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-[#475569] hover:bg-[#D5DDE5] hover:text-[#0F172A]"
              >
                <X className="h-4 w-4" />
              </button>
            ) : (
              <kbd className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md border border-[#D5DDE5] bg-[#FFFFFF] px-1.5 py-0.5 font-mono text-[11px] font-bold text-[#475569]">
                /
              </kbd>
            )}

            {/* Instant Search Dropdown */}
            {isSearchFocused && searchQuery.trim().length > 0 && (
              <div className="absolute left-0 right-0 top-12 z-40 overflow-hidden rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] shadow-lg">
                {searchResults.length === 0 ? (
                  <p className="px-4 py-3 text-[13px] font-semibold text-[#475569]">
                    일치하는 선수 또는 구단이 없습니다.
                  </p>
                ) : (
                  <div className="divide-y divide-[#EFF4F2]">
                    {searchResults.map((p) => {
                      const matchedGame = resolveMatchForPlayerView({
                        player: p,
                        storeMatches: activeTodayMatches,
                        belongsToMatch: doesPlayerBelongToMatch,
                      });
                      const gameClock = matchedGame
                        ? resolveMatchClock(matchedGame)
                        : null;
                      const gameScore = matchedGame
                        ? resolveMatchScore(matchedGame)
                        : null;
                      const quote = resolvePlayerQuote(
                        p,
                        gameClock?.status ?? "UPCOMING"
                      );
                      const pct = quote.changePct;
                      const isUp = pct > 0;
                      const heat = getPriceHeatmapStyles(pct);
                      return (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => {
                            onSelectSearchPlayer(p);
                            setIsSearchFocused(false);
                          }}
                          className="flex w-full items-center justify-between px-3.5 py-2.5 text-left transition hover:bg-[#F6F8F7]"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-[13px] font-extrabold text-[#0F172A]">
                              {formatPlayerDisplayName(p, "full")}{" "}
                              <span className="ml-1 rounded bg-[#EFF4F2] px-1.5 py-0.5 text-[11px] font-bold text-[#475569]">
                                {getPositionCode(p.position)}
                              </span>
                            </p>
                            <p className="mt-0.5 truncate text-[12px] font-medium text-[#475569]">
                              {p.teamName}
                              {matchedGame && gameClock && gameScore && (
                                <span className="ml-1.5 font-mono font-bold text-[#0F172A] tabular-nums">
                                  · {gameClock.shortLabel}{" "}
                                  {getTeamCode(matchedGame.homeTeam)}{" "}
                                  {gameScore.display}{" "}
                                  {getTeamCode(matchedGame.awayTeam)}
                                </span>
                              )}
                            </p>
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
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Compact Asset Chip (Desktop xl+) */}
          {user && (
            <button
              type="button"
              onClick={() => setActiveTab("PORTFOLIO")}
              className="hidden xl:inline-flex items-center gap-1.5 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-3 py-1.5 whitespace-nowrap transition hover:border-[#00985F] hover:bg-[#ECFDF5]"
            >
              <span className="text-[12px] font-bold text-[#475569]">총 자산</span>
              <span className="font-mono text-[14px] font-black text-[#0F172A] tabular-nums">
                {totalAssets.toLocaleString()}P
              </span>
            </button>
          )}

          <NotificationCenter onOpenAuthModal={onOpenAuthModal} />

          {/* Auth / Profile + Header-Docked Admin Tools Dropdown */}
          {user ? (
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={onOpenAuthModal}
                title="계정 설정 및 프로필"
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-2.5 py-1.5 sm:py-2 text-[12px] sm:text-[13px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:bg-[#FFFFFF]"
              >
                <User className="h-3.5 w-3.5 sm:h-4 sm:w-4 text-[#00985F] shrink-0" />
                <span className="max-w-[58px] sm:max-w-[76px] xl:max-w-[92px] truncate">
                  {user.name}
                </span>
              </button>

              {canUseAdminTools && (
                <div ref={adminMenuRef} className="relative">
                  <button
                    type="button"
                    aria-expanded={isAdminMenuOpen}
                    onClick={() => setIsAdminMenuOpen((prev) => !prev)}
                    title="관리자 디버그 도구 열기"
                    className={`inline-flex items-center gap-1 rounded-xl px-2 sm:px-2.5 py-1.5 sm:py-2 text-[11px] sm:text-[12px] font-black tracking-wide text-white shadow-sm whitespace-nowrap transition active:scale-95 ${
                      isAdminMenuOpen
                        ? "bg-[#BE123C] ring-2 ring-[#FDA4AF]"
                        : "bg-[#E11D48] hover:bg-[#BE123C]"
                    }`}
                  >
                    <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                    <span>ADMIN</span>
                    <ChevronDown
                      className={`h-3.5 w-3.5 shrink-0 transition-transform ${
                        isAdminMenuOpen ? "rotate-180" : ""
                      }`}
                    />
                  </button>

                  {isAdminMenuOpen && (
                    <div className="fixed right-4 top-[68px] sm:absolute sm:right-0 sm:top-12 z-50">
                      <AdminDebugMenu onClose={() => setIsAdminMenuOpen(false)} />
                    </div>
                  )}
                </div>
              )}

              <button
                type="button"
                onClick={() => void signOutAll()}
                title="로그아웃"
                className="inline-flex items-center gap-1 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-2.5 py-1.5 sm:py-2 text-[12px] sm:text-[13px] font-bold text-[#475569] whitespace-nowrap transition hover:border-[#FDA4AF] hover:bg-[#FFF1F2] hover:text-[#BE123C]"
              >
                <LogOut className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden xl:inline">로그아웃</span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={onOpenAuthModal}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[#00985F] px-3.5 py-2 text-[13px] font-extrabold text-white shadow-sm whitespace-nowrap transition hover:bg-[#007A4D] active:scale-95"
            >
              <LogIn className="h-4 w-4" />
              <span>로그인 / 프로필</span>
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
