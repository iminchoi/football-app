"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  Flame,
  Star,
  Search,
  RotateCcw,
  CalendarDays,
  ChevronRight,
} from "lucide-react";
import {
  useTradeStore,
  doesPlayerBelongToMatch,
  isNationalTeamMatch,
} from "@/store/useTradeStore";
import { requestLogin } from "@/lib/auth/loginRequest";
import {
  Player,
  PricePoint,
  TradeType,
} from "@/types";
import { WEIGHTS } from "@/lib/weights";
import {
  resolveActiveTodayMatches,
  resolveMatchClock,
  resolveMatchForPlayerView,
  resolveMatchScore,
  resolveSyncedMatch,
} from "@/lib/matchSync";
import { PlayerQuote, resolvePlayerQuote } from "@/lib/playerQuote";
import { formatPlayerDisplayName } from "@/lib/playerDisplayName";
import { getPositionCode } from "@/lib/positionLabel";
import { getTeamCode } from "@/lib/teamCode";
import {
  DEFAULT_MARKET_PAGE_SIZE,
  buildMarketRankingList,
  paginateMarketPlayers,
  selectHotSpotlightPlayers,
  type HotSpotlightItem,
  type MarketLeagueFilter,
  type MarketPositionFilter,
  type MarketSortMode,
} from "@/lib/marketListing";
import PlayerAvatar from "@/components/PlayerAvatar";

interface MarketChartTabViewProps {
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  selectedPlayerId: string | null;
  onSelectPlayerTrade: (player: Player, type: TradeType) => void;
}

type PositionFilter = MarketPositionFilter;
type LeagueFilter = MarketLeagueFilter;
type SortMode = MarketSortMode;

const SPOTLIGHT_BADGE_TONE: Record<HotSpotlightItem["tone"], string> = {
  emerald: "bg-[#ECFDF5] text-[#007A4D] border-[#6EE7B7]",
  sky: "bg-sky-50 text-sky-700 border-sky-200",
  amber: "bg-amber-50 text-amber-800 border-amber-200",
  violet: "bg-violet-50 text-violet-700 border-violet-200",
  slate: "bg-[#EFF4F2] text-[#475569] border-[#CBD5E1]",
};

function buildSparklinePoints(
  history: PricePoint[],
  width = 72,
  height = 24
): string {
  const pts = history.length >= 2 ? history : [{ price: 100 }, { price: 100 }];
  const prices = pts.map((p) => p.price);
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const range = Math.max(1, max - min);
  return pts
    .map((pt, idx) => {
      const x = (idx / Math.max(1, pts.length - 1)) * width;
      const y = height - 3 - ((pt.price - min) / range) * (height - 6);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

export default function MarketChartTabView({
  searchQuery,
  onSearchQueryChange,
  selectedPlayerId,
  onSelectPlayerTrade,
}: MarketChartTabViewProps) {
  const players = useTradeStore((s) => s.players);
  const matches = useTradeStore((s) => s.matches);
  const todayMatches = useTradeStore((s) => s.todayMatches);
  const isLoadingTodayMatches = useTradeStore((s) => s.isLoadingTodayMatches);
  const hasFetchedTodayMatches = useTradeStore((s) => s.hasFetchedTodayMatches);
  const fetchTodayMatches = useTradeStore((s) => s.fetchTodayMatches);
  const watchlist = useTradeStore((s) => s.watchlist);
  const isSignedIn = useTradeStore((s) => s.user !== null);
  const holdings = useTradeStore((s) => s.holdings);
  const toggleWatchlist = useTradeStore((s) => s.toggleWatchlist);
  const setActiveTab = useTradeStore((s) => s.setActiveTab);

  useEffect(() => {
    if (!hasFetchedTodayMatches) {
      void fetchTodayMatches();
    }
  }, [hasFetchedTodayMatches, fetchTodayMatches]);

  // 1-Line Slim Quick Filter Bar States
  const [sortMode, setSortMode] = useState<SortMode>("GAINERS");
  const [posFilter, setPosFilter] = useState<PositionFilter>("ALL");
  const [leagueFilter, setLeagueFilter] = useState<LeagueFilter>("ALL");
  const [onlySurge5, setOnlySurge5] = useState<boolean>(false);
  const [onlyWonderkid, setOnlyWonderkid] = useState<boolean>(false);
  const [onlyWatchlist, setOnlyWatchlist] = useState<boolean>(false);
  const [includeMinorLeagues, setIncludeMinorLeagues] = useState<boolean>(false);
  const [visibleCount, setVisibleCount] = useState<number>(DEFAULT_MARKET_PAGE_SIZE);

  // Reset pagination whenever filters, sort order, or search query change
  useEffect(() => {
    setVisibleCount(DEFAULT_MARKET_PAGE_SIZE);
  }, [
    searchQuery,
    posFilter,
    leagueFilter,
    sortMode,
    onlySurge5,
    onlyWonderkid,
    onlyWatchlist,
    includeMinorLeagues,
  ]);

  const todayKeyMatches = useMemo(() => {
    return todayMatches.slice(0, 4).map((m) => resolveSyncedMatch(m, matches));
  }, [todayMatches, matches]);

  const watchlistSet = useMemo(() => new Set(watchlist), [watchlist]);

  const heldPlayerIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, h] of Object.entries(holdings)) {
      if (h && h.quantity > 0) ids.add(id);
    }
    return ids;
  }, [holdings]);

  const hasActiveFilter =
    searchQuery.trim() !== "" ||
    posFilter !== "ALL" ||
    leagueFilter !== "ALL" ||
    onlySurge5 ||
    onlyWonderkid ||
    onlyWatchlist ||
    includeMinorLeagues;

  const handleResetFilters = () => {
    onSearchQueryChange("");
    setPosFilter("ALL");
    setLeagueFilter("ALL");
    setOnlySurge5(false);
    setOnlyWonderkid(false);
    setOnlyWatchlist(false);
    setIncludeMinorLeagues(false);
    setVisibleCount(DEFAULT_MARKET_PAGE_SIZE);
  };

  const activeTodayMatches = useMemo(
    () =>
      resolveActiveTodayMatches(matches, todayMatches, hasFetchedTodayMatches),
    [matches, todayMatches, hasFetchedTodayMatches]
  );

  const quoteByPlayerId = useMemo<Map<string, PlayerQuote>>(() => {
    const map = new Map<string, PlayerQuote>();
    for (const p of players) {
      const matchedGame = resolveMatchForPlayerView({
        player: p,
        storeMatches: activeTodayMatches,
        belongsToMatch: doesPlayerBelongToMatch,
      });
      const status = resolveMatchClock(matchedGame).status;
      map.set(p.id, resolvePlayerQuote(p, status));
    }
    return map;
  }, [players, activeTodayMatches]);

  const getCachedMarketQuote = (p: Player): PlayerQuote =>
    quoteByPlayerId.get(p.id) ?? resolvePlayerQuote(p, "UPCOMING");

  const spotlightItems = useMemo(
    () =>
      selectHotSpotlightPlayers({
        players,
        matches: activeTodayMatches,
        quoteByPlayerId,
        count: 6,
        belongsToMatch: doesPlayerBelongToMatch,
      }),
    [players, activeTodayMatches, quoteByPlayerId]
  );

  const rankingResult = useMemo(
    () =>
      buildMarketRankingList({
        players,
        matches: activeTodayMatches,
        quoteByPlayerId,
        searchQuery,
        posFilter,
        leagueFilter,
        sortMode,
        onlySurge5,
        onlyWonderkid,
        onlyWatchlist,
        watchlist,
        heldPlayerIds,
        includeMinorLeagues,
        belongsToMatch: doesPlayerBelongToMatch,
        isNationalTeamMatchFn: isNationalTeamMatch,
      }),
    [
      players,
      activeTodayMatches,
      quoteByPlayerId,
      searchQuery,
      posFilter,
      leagueFilter,
      sortMode,
      onlySurge5,
      onlyWonderkid,
      onlyWatchlist,
      watchlist,
      heldPlayerIds,
      includeMinorLeagues,
    ]
  );

  const rankedPlayers = rankingResult.items;
  const paginated = useMemo(
    () => paginateMarketPlayers(rankedPlayers, visibleCount, DEFAULT_MARKET_PAGE_SIZE),
    [rankedPlayers, visibleCount]
  );

  return (
    <div className="px-4 lg:px-6 pt-5 pb-10 space-y-5">
      {/* 1. Top Spotlight Grid: Left 2/3 Hot 6 Players (3x2) + Right 1/3 Today's Key Matches */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left 2/3: 6 Hot Players Responsive Grid */}
        <div className="lg:col-span-8 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-4 shadow-sm">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <Flame className="h-4 w-4 shrink-0 text-[#00985F]" />
              <h2 className="whitespace-nowrap break-keep text-sm font-extrabold text-[#0F172A]">
                핫 플레이어 스포트라이트
              </h2>
            </div>
            <span className="whitespace-nowrap text-xs font-medium text-[#475569]">
              수익률 · 평점 · 공격P 실시간 근거 기반 자동 선정
            </span>
          </div>

          <div className="grid grid-cols-2 xl:grid-cols-3 gap-2.5">
            {spotlightItems.map((item) => {
              const { player: p, quote, reasonLabel, tone } = item;
              const rawPct = quote.changePct;
              const maxPct = WEIGHTS.CAP_LIMIT * 100;
              const pct = Math.max(-maxPct, Math.min(maxPct, rawPct));
              const isUp = pct > 0;
              const isDown = pct < 0;
              const isSelected = selectedPlayerId === p.id;
              const sparkColor = isUp
                ? "#00985F"
                : isDown
                ? "#E11D48"
                : "#94A3B8";

              return (
                <button
                  key={`${item.category}-${p.id}`}
                  type="button"
                  onClick={() => onSelectPlayerTrade(p, "BUY")}
                  className={`flex min-w-0 flex-col justify-between rounded-xl border p-2.5 sm:p-3 text-left transition hover:border-[#00985F] active:scale-[0.99] ${
                    isSelected
                      ? "border-[#00985F] bg-[#ECFDF5]/60"
                      : "border-[#D5DDE5] bg-[#F6F8F7]"
                  }`}
                >
                  {/* 0단: 동적 선정 근거 배지 */}
                  <div className="mb-1.5 flex w-full items-center justify-between gap-1">
                    <span
                      data-testid={`spotlight-reason-${p.id}`}
                      className={`inline-flex max-w-full truncate rounded-full border px-2 py-0.5 text-[11px] font-extrabold leading-tight ${SPOTLIGHT_BADGE_TONE[tone]}`}
                    >
                      {reasonLabel}
                    </span>
                  </div>

                  {/* 1단: 좌측 PlayerAvatar + 우측 미니 스파크라인 */}
                  <div className="flex w-full items-center justify-between gap-1.5">
                    <PlayerAvatar player={p} size={30} />
                    <svg
                      width="48"
                      height="20"
                      viewBox="0 0 72 24"
                      className="shrink-0 overflow-visible"
                    >
                      <polyline
                        fill="none"
                        stroke={sparkColor}
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        points={buildSparklinePoints(
                          quote.isPreMatch
                            ? [
                                { minute: 0, price: quote.basePrice },
                                { minute: 0, price: quote.basePrice },
                              ]
                            : p.priceHistory
                        )}
                      />
                    </svg>
                  </div>

                  {/* 2단: 독립 1줄 선수명 + 포지션·팀 약자 */}
                  <div className="mt-2 w-full min-w-0">
                    <p className="truncate whitespace-nowrap text-sm font-bold text-[#0F172A]">
                      {formatPlayerDisplayName(p, "full")}
                    </p>
                    <p className="mt-0.5 whitespace-nowrap text-xs font-semibold text-[#475569]">
                      {getPositionCode(p.position)} ·{" "}
                      {getTeamCode({ name: p.teamName, shortName: p.teamShort })}
                    </p>
                  </div>

                  {/* 3단: 현재가 + 등락률 뱃지 (좁아지면 자연스럽게 wrap) */}
                  <div className="mt-2 flex w-full flex-wrap items-baseline justify-between gap-1">
                    <span className="whitespace-nowrap font-mono text-[15px] font-black text-[#0F172A] tabular-nums">
                      {quote.currentPrice.toLocaleString()}P
                    </span>
                    <span
                      className={`shrink-0 whitespace-nowrap rounded-md border px-1.5 py-0.5 font-mono text-xs font-extrabold tabular-nums ${
                        isUp
                          ? "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
                          : isDown
                          ? "border-[#FDA4AF] bg-[#FFF1F2] text-[#BE123C]"
                          : "border-[#CBD5E1] bg-[#EFF4F2] text-[#475569]"
                      }`}
                    >
                      {quote.isPreMatch
                        ? "기준가"
                        : `${isUp ? "+" : ""}${pct.toFixed(2)}%`}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Right 1/3: Today's Key Match Schedule Summary Card */}
        <div className="lg:col-span-4 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-4 shadow-sm flex flex-col">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <CalendarDays className="h-4 w-4 shrink-0 text-[#00985F]" />
              <h2 className="whitespace-nowrap break-keep text-sm font-extrabold text-[#0F172A]">
                오늘의 주요 매치 일정
              </h2>
            </div>
            <button
              type="button"
              onClick={() => setActiveTab("MATCHES")}
              className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap text-xs font-bold text-[#007A4D] hover:underline"
            >
              <span>전체 보기</span>
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="flex-1 space-y-2">
            {(isLoadingTodayMatches || !hasFetchedTodayMatches) &&
            todayKeyMatches.length === 0 ? (
              <div className="space-y-2">
                {[1, 2, 3, 4].map((n) => (
                  <div
                    key={n}
                    className="h-9 animate-pulse rounded-xl border border-[#D5DDE5] bg-[#F6F8F7]"
                  />
                ))}
                <p className="pt-1 text-center text-xs font-semibold text-[#475569]">
                  경기 일정을 불러오는 중...
                </p>
              </div>
            ) : todayKeyMatches.length === 0 ? (
              <div className="flex h-full min-h-[120px] items-center justify-center rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3 text-center text-xs font-semibold text-[#475569]">
                오늘 예정된 주요 경기가 없습니다.
              </div>
            ) : (
              todayKeyMatches.map((m) => {
                const clock = resolveMatchClock(m);
                const score = resolveMatchScore(m);

                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setActiveTab("MATCHES")}
                    className="flex w-full items-center justify-between gap-2 rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3 py-2 text-left transition hover:border-[#00985F]"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`shrink-0 rounded-md px-1.5 py-0.5 font-mono text-xs font-extrabold tabular-nums ${
                          clock.isLive
                            ? clock.isHalfTime
                              ? "bg-amber-100 text-amber-800"
                              : "bg-[#ECFDF5] text-[#007A4D] border border-[#6EE7B7]"
                            : clock.isFinished
                            ? "bg-[#EFF4F2] text-[#475569] border border-[#CBD5E1]"
                            : "bg-amber-100 text-amber-800"
                        }`}
                      >
                        {clock.shortLabel}
                      </span>
                      <span className="truncate text-xs font-bold text-[#0F172A]">
                        {getTeamCode(m.homeTeam)} vs {getTeamCode(m.awayTeam)}
                      </span>
                    </div>

                    <span className="shrink-0 font-mono text-xs font-black text-[#0F172A] tabular-nums">
                      {clock.isUpcoming ? clock.kickoffTime : score.display}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </section>

      {/* 2. 1-Line Slim Quick Filter Bar + Live Ranking List */}
      <section className="rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] shadow-sm overflow-hidden">
        {/* Mobile-only Search Input */}
        <div className="sm:hidden border-b border-[#D5DDE5] px-4 pt-3 pb-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#475569]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              placeholder="선수명, 구단명, 리그 검색"
              className="h-9 w-full rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] pl-8 pr-3 text-xs font-medium text-[#0F172A] focus:border-[#00985F] focus:bg-white focus:outline-none"
            />
          </div>
        </div>

        {/* 1-Line Quick Filter Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#D5DDE5] bg-[#EFF4F2]/50 px-4 py-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <select
              value={sortMode}
              onChange={(e) => setSortMode(e.target.value as SortMode)}
              aria-label="정렬 기준"
              className="h-8 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-2.5 text-xs font-bold text-[#0F172A] focus:border-[#00985F] focus:outline-none"
            >
              <option value="GAINERS">정렬: 급등순</option>
              <option value="LOSERS">정렬: 급락순</option>
              <option value="PRICE">정렬: 시세순</option>
              <option value="RATING">정렬: 평점순</option>
            </select>

            <select
              value={posFilter}
              onChange={(e) => setPosFilter(e.target.value as PositionFilter)}
              aria-label="포지션 필터"
              className="h-8 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-2.5 text-xs font-bold text-[#0F172A] focus:border-[#00985F] focus:outline-none"
            >
              <option value="ALL">포지션: 전체</option>
              <option value="FW">포지션: 공격수</option>
              <option value="MF">포지션: 미드필더</option>
              <option value="DF">포지션: 수비수</option>
              <option value="GK">포지션: 골키퍼</option>
            </select>

            <select
              value={leagueFilter}
              onChange={(e) => setLeagueFilter(e.target.value as LeagueFilter)}
              aria-label="리그 필터"
              className="h-8 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-2.5 text-xs font-bold text-[#0F172A] focus:border-[#00985F] focus:outline-none"
            >
              <option value="ALL">리그: 전체</option>
              <option value="EPL">프리미어리그</option>
              <option value="LALIGA">라리가</option>
              <option value="BUNDESLIGA">분데스리가</option>
              <option value="SERIEA">세리에 A</option>
              <option value="LIGUE1">리그 1</option>
              <option value="AMATCH">국가대표</option>
            </select>

            <button
              type="button"
              onClick={() => setOnlySurge5((v) => !v)}
              className={`h-8 rounded-xl border px-3 text-xs font-bold transition ${
                onlySurge5
                  ? "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
                  : "border-[#D5DDE5] bg-[#FFFFFF] text-[#475569] hover:text-[#0F172A]"
              }`}
            >
              급등 +5%
            </button>

            <button
              type="button"
              onClick={() => setOnlyWonderkid((v) => !v)}
              className={`h-8 rounded-xl border px-3 text-xs font-bold transition ${
                onlyWonderkid
                  ? "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
                  : "border-[#D5DDE5] bg-[#FFFFFF] text-[#475569] hover:text-[#0F172A]"
              }`}
            >
              원더키드
            </button>

            <button
              type="button"
              onClick={() => setOnlyWatchlist((v) => !v)}
              className={`h-8 rounded-xl border px-3 text-xs font-bold transition ${
                onlyWatchlist
                  ? "border-amber-400 bg-amber-50 text-amber-800"
                  : "border-[#D5DDE5] bg-[#FFFFFF] text-[#475569] hover:text-[#0F172A]"
              }`}
            >
              ★ 관심만
            </button>

            {(rankingResult.minorExcludedCount > 0 || includeMinorLeagues) &&
              searchQuery.trim() === "" &&
              leagueFilter === "ALL" && (
                <button
                  type="button"
                  onClick={() => setIncludeMinorLeagues((v) => !v)}
                  className={`h-8 rounded-xl border px-3 text-xs font-bold transition ${
                    includeMinorLeagues
                      ? "border-[#00985F] bg-[#00985F] text-white"
                      : "border-[#D5DDE5] bg-[#FFFFFF] text-[#475569] hover:text-[#0F172A]"
                  }`}
                >
                  {includeMinorLeagues
                    ? "기타 리그 포함 중"
                    : `기타 리그 포함 (+${rankingResult.minorExcludedCount})`}
                </button>
              )}

            {hasActiveFilter && (
              <button
                type="button"
                onClick={handleResetFilters}
                className="inline-flex h-8 items-center gap-1 rounded-xl px-2.5 text-xs font-bold text-[#475569] hover:bg-[#FFFFFF] hover:text-[#0F172A]"
              >
                <RotateCcw className="h-3 w-3" />
                <span>초기화</span>
              </button>
            )}
          </div>

          <span className="font-mono text-xs font-semibold text-[#475569] tabular-nums">
            {searchQuery.trim()
              ? `전체 검색 ${rankedPlayers.length}명`
              : `표시 ${paginated.visibleItems.length} / ${rankedPlayers.length}명`}
          </span>
        </div>

        {/* Real-time Player Ranking List */}
        {rankedPlayers.length === 0 ? (
          <div className="py-12 text-center">
            <p className="text-sm font-bold text-[#0F172A]">
              조건에 맞는 선수가 없습니다.
            </p>
            <button
              type="button"
              onClick={handleResetFilters}
              className="mt-3 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-4 py-2 text-xs font-bold text-[#0F172A] hover:bg-[#D5DDE5]/60"
            >
              필터 초기화
            </button>
          </div>
        ) : (
          <>
          <div className="divide-y divide-[#EFF4F2]">
            {paginated.visibleItems.map((p, idx) => {
              const quote = getCachedMarketQuote(p);
              const diff = quote.diff;
              const pct = quote.changePct;
              const isUp = diff > 0;
              const isDown = diff < 0;
              const isWatched = isSignedIn && watchlistSet.has(p.id);
              const isSelected = selectedPlayerId === p.id;
              const sparkColor = isUp
                ? "#00985F"
                : isDown
                ? "#E11D48"
                : "#94A3B8";

              return (
                <div
                  key={p.id}
                  onClick={() => onSelectPlayerTrade(p, "BUY")}
                  className={`market-ranking-row flex cursor-pointer items-center justify-between gap-2 px-3 py-3 transition sm:gap-3 sm:px-4 hover:bg-[#F6F8F7] ${
                    isSelected ? "bg-[#ECFDF5]/50" : ""
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-3">
                    <span className="w-4 shrink-0 text-center font-mono text-xs font-extrabold sm:w-5 text-[#475569] tabular-nums">
                      {idx + 1}
                    </span>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!isSignedIn) {
                          requestLogin();
                          return;
                        }
                        toggleWatchlist(p.id);
                      }}
                      title={isWatched ? "관심선수 해제" : "관심선수 등록"}
                      className="shrink-0 rounded-full p-0.5 text-[#94A3B8] hover:bg-[#EFF4F2] sm:p-1"
                    >
                      <Star
                        className={`h-3.5 w-3.5 ${
                          isWatched
                            ? "fill-amber-400 text-amber-400"
                            : "text-[#94A3B8]"
                        }`}
                      />
                    </button>

                    <PlayerAvatar player={p} size={36} />

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-extrabold text-[#0F172A]">
                          {formatPlayerDisplayName(p, "full")}
                        </span>
                        <span className="hidden shrink-0 rounded border border-[#D5DDE5] bg-[#EFF4F2] px-1.5 py-0.5 text-xs font-bold text-[#475569] sm:inline-block">
                          {getPositionCode(p.position)}
                        </span>
                        {!quote.isPreMatch && (
                          <span
                            className={`hidden shrink-0 font-mono text-xs font-semibold text-[#475569] tabular-nums sm:inline-block ${
                              selectedPlayerId ? "lg:hidden xl:inline-block" : ""
                            }`}
                          >
                            ★ {p.stats.rating.toFixed(1)}
                          </span>
                        )}
                      </div>
                      <p className="truncate text-xs text-[#475569]">
                        {/* < sm: the code moves here, because line 1 only has room for the name */}
                        <span className="font-bold sm:hidden">
                          {getPositionCode(p.position)} ·{" "}
                        </span>
                        {p.teamName}
                      </p>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2 sm:gap-4">
                    {/* The open trade dock leaves no room for the sparkline and rating from lg to xl. */}
                    <svg
                      width="68"
                      height="22"
                      viewBox="0 0 72 24"
                      className={`hidden shrink-0 sm:block ${selectedPlayerId ? "lg:hidden xl:block" : ""}`}
                    >
                      <polyline
                        fill="none"
                        stroke={sparkColor}
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        points={buildSparklinePoints(
                          quote.isPreMatch
                            ? [
                                { minute: 0, price: quote.basePrice },
                                { minute: 0, price: quote.basePrice },
                              ]
                            : p.priceHistory
                        )}
                      />
                    </svg>

                    <div className="whitespace-nowrap text-right font-mono sm:w-24 tabular-nums">
                      <p className="text-[15px] font-black text-[#0F172A]">
                        {quote.currentPrice.toLocaleString()}P
                      </p>
                      <p
                        className={`text-xs font-bold ${
                          isUp
                            ? "text-[#007A4D]"
                            : isDown
                            ? "text-[#BE123C]"
                            : "text-[#475569]"
                        }`}
                      >
                        {quote.isPreMatch
                          ? "기준가"
                          : `${isUp ? "+" : ""}${pct.toFixed(2)}%`}
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectPlayerTrade(p, "BUY");
                      }}
                      className="shrink-0 rounded-xl border border-[#6EE7B7] bg-[#ECFDF5] px-2.5 py-1.5 text-xs font-extrabold text-[#007A4D] transition hover:border-[#00985F] hover:bg-[#00985F] hover:text-white sm:px-3"
                    >
                      거래
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {paginated.hasMore && (
            <div className="border-t border-[#D5DDE5] bg-[#F6F8F7] px-4 py-3 text-center">
              <button
                type="button"
                data-testid="market-load-more-btn"
                onClick={() => setVisibleCount(paginated.nextVisibleCount)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-5 py-2 text-xs font-extrabold text-[#0F172A] shadow-sm transition hover:border-[#00985F] hover:text-[#007A4D]"
              >
                <span className="tabular-nums">
                  더 보기 (+{Math.min(DEFAULT_MARKET_PAGE_SIZE, paginated.remainingCount)}명 · 남은{" "}
                  {paginated.remainingCount}명)
                </span>
              </button>
            </div>
          )}
          </>
        )}
      </section>
    </div>
  );
}
