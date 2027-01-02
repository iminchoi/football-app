"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  BellRing,
  ChevronLeft,
  ChevronRight,
  Trophy,
} from "lucide-react";
import {
  useTradeStore,
  filterPlayersForMatch,
} from "@/store/useTradeStore";
import { requestLogin } from "@/lib/auth/loginRequest";
import { getMatchDateRange, isInMatchDateRange } from "@/lib/matchDateRange";
import { filterDisplayableMatches } from "@/lib/matchDisplayFilter";
import { INITIAL_MATCHES } from "@/data/dummyData";
import {
  resolveFetchedMatchesForDate,
  resolveMatchClock,
  resolveSyncedMatch,
  toKstDateStr,
  toLocalDateStr,
} from "@/lib/matchSync";
import {
  doesMatchMatchFollows,
  followKey,
  normalizeFollowLeagueId,
} from "@/lib/follow";
import {
  ActiveMatchContext,
  Holding,
  Match,
  Player,
  TradeType,
} from "@/types";
import type { TodayMatchesFetchResult } from "@/store/slices/types";
import type { HistoricalMatchView } from "@/lib/historicalMatchPricing";
import MatchAccordionCard from "./MatchAccordionCard";
import { TeamNameFitGroup } from "./TeamNameFit";
import {
  LeagueGroupHeader,
  MatchDateNavBar,
  MatchFollowFilterBar,
  NoMatchesForDateState,
  MatchesGuideBanner,
  MatchesStatusMessage,
  WEEKDAYS_KO,
  formatKoreanDateLabel,
  groupMatchesByLeague,
  parseDateStr,
  type MatchFollowFilter,
} from "./MatchListParts";

interface MatchesTabViewProps {
  onSelectPlayerTrade: (
    player: Player,
    type: TradeType,
    matchContext?: ActiveMatchContext,
    historicalView?: HistoricalMatchView | null
  ) => void;
  onTrackRecentPlayer?: (playerId: string) => void;
  onCloseGlobalTradeDock?: () => void;
  isGlobalDockOpen?: boolean;
  onOpenAuthModal?: () => void;
}

const EMPTY_HOLDINGS: Record<string, Holding> = {};
/**
 * Opening the tab or returning to today reuses a today list committed this
 * recently (server seed, the page's live refresh, or an earlier visit); the
 * refresh button always requests a new one.
 */
const TODAY_RESULT_REUSE_MS = 60_000;
const NETWORK_FALLBACK_MESSAGE =
  "네트워크 연결 상태를 확인해주세요. 데모 경기를 표시합니다.";

/** The list of one day other than today. */
interface DatedMatches {
  dateStr: string;
  source: string;
  message: string | null;
  matches: Match[];
}

const EMPTY_MATCHES: Match[] = [];

function toStatusMessage(
  result: Pick<TodayMatchesFetchResult, "source" | "message">
): string | null {
  if (result.source === "CLIENT_FALLBACK") return NETWORK_FALLBACK_MESSAGE;
  if (result.source === "FOOTBALL_DATA_API" || result.source === "API_FOOTBALL") {
    return null;
  }
  return result.message;
}

function shiftDateStr(dateStr: string, deltaDays: number): string {
  const d = parseDateStr(dateStr);
  d.setDate(d.getDate() + deltaDays);
  return toLocalDateStr(d);
}

function getNearestSaturdayStr(dateStr: string): string {
  const d = parseDateStr(dateStr);
  const day = d.getDay();
  const diffToSat = day === 6 ? 7 : (6 - day + 7) % 7;
  d.setDate(d.getDate() + diffToSat);
  return toLocalDateStr(d);
}

const DATE_CHECK_INTERVAL_MS = 60_000;

/** Today in Korea, by which the server limits the dates, also in a tab left open over midnight. */
function useKstToday(): string {
  const [today, setToday] = useState(() => toKstDateStr(new Date()));
  useEffect(() => {
    const timer = setInterval(() => setToday(toKstDateStr(new Date())), DATE_CHECK_INTERVAL_MS);
    return () => clearInterval(timer);
  }, []);
  return today;
}

export default function MatchesTabView({
  onSelectPlayerTrade,
  onTrackRecentPlayer,
  onCloseGlobalTradeDock,
  isGlobalDockOpen = false,
  onOpenAuthModal,
}: MatchesTabViewProps) {
  const user = useTradeStore((s) => s.user);
  const storeMockMatches = useTradeStore((s) => s.matches);
  const players = useTradeStore((s) => s.players);
  const holdings = useTradeStore((s) => s.holdings);
  const expandedMatchIds = useTradeStore((s) => s.expandedMatchIds);
  const toggleExpandMatch = useTradeStore((s) => s.toggleExpandMatch);
  const syncPlayersFromMatches = useTradeStore((s) => s.syncPlayersFromMatches);
  const fetchTodayMatches = useTradeStore((s) => s.fetchTodayMatches);
  const follows = useTradeStore((s) => s.follows);
  const toggleFollow = useTradeStore((s) => s.toggleFollow);
  const [followFilter, setFollowFilter] = useState<MatchFollowFilter>("ALL");
  const isSignedIn = user !== null;

  // The follow filter exists only for signed-in users; signing out returns to every match.
  useEffect(() => {
    if (!isSignedIn) setFollowFilter("ALL");
  }, [isSignedIn]);

  const visibleHoldings = user ? holdings : EMPTY_HOLDINGS;

  const todayStr = useKstToday();
  // null stands for today, so a view left on today moves on with it at midnight.
  const [pickedDateStr, setPickedDateStr] = useState<string | null>(null);
  const selectedDateStr = pickedDateStr ?? todayStr;
  const isToday = selectedDateStr === todayStr;
  const selectDate = (dateStr: string) =>
    setPickedDateStr(dateStr === todayStr ? null : dateStr);

  // Calendar popover state
  const [isCalendarOpen, setIsCalendarOpen] = useState<boolean>(false);
  const [calendarViewMonth, setCalendarViewMonth] = useState<Date>(() =>
    parseDateStr(todayStr)
  );
  const calendarRef = useRef<HTMLDivElement | null>(null);
  const fetchControllerRef = useRef<AbortController | null>(null);

  // Today's list, source, and message are the store's, which the polls and the page's own
  // refresh keep current. A list of another day stays in this view, so that browsing never
  // changes today's market, and is shown only for the day it was requested for.
  const todayMatches = useTradeStore((s) => s.todayMatches);
  const todayFeed = useTradeStore((s) => s.todayFeed);
  const hasFetchedTodayMatches = useTradeStore((s) => s.hasFetchedTodayMatches);
  const [otherDay, setOtherDay] = useState<DatedMatches | null>(null);
  const shownOtherDay = otherDay?.dateStr === selectedDateStr ? otherDay : null;
  const isTodayMissing = isToday && !hasFetchedTodayMatches;

  const shownMatches =
    (isToday ? hasFetchedTodayMatches && todayMatches : shownOtherDay?.matches) ||
    EMPTY_MATCHES;
  const shownFeed = isToday ? todayFeed : shownOtherDay;
  const dataSource = shownFeed?.source ?? "LOADING";

  // A reusable today list (the server seed on first load) needs no request, so the
  // first render shows the list the server preview drew, not a skeleton.
  const [hadTodayAtMount] = useState(
    () => useTradeStore.getState().peekTodayMatches(TODAY_RESULT_REUSE_MS) !== null
  );
  const [isRequesting, setIsRequesting] = useState<boolean>(!hadTodayAtMount);
  const isLoading = isRequesting || isTodayMissing || (!isToday && !shownOtherDay);
  const statusMessage = shownFeed && !isLoading ? toStatusMessage(shownFeed) : null;
  const [loadingDetailIds, setLoadingDetailIds] = useState<string[]>([]);
  const requestedDetailIdsRef = useRef<Set<string>>(new Set());

  // Close calendar popover when clicking outside
  useEffect(() => {
    if (!isCalendarOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (
        calendarRef.current &&
        !calendarRef.current.contains(e.target as Node)
      ) {
        setIsCalendarOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isCalendarOpen]);

  const fetchMatchesByDate = useCallback(
    async (dateStr: string, forceRefresh = false) => {
      // Cancel the previous request so a stale response cannot overwrite newer state.
      fetchControllerRef.current?.abort();
      const controller = new AbortController();
      fetchControllerRef.current = controller;

      setIsRequesting(true);
      requestedDetailIdsRef.current.clear();
      setLoadingDetailIds([]);

      // Today's list comes from the store, which the page seeds with the
      // server-loaded list, so the first load sends no `/api/matches` request.
      if (dateStr === todayStr) {
        await fetchTodayMatches({
          reuseWithinMs: forceRefresh ? 0 : TODAY_RESULT_REUSE_MS,
        });
        if (!controller.signal.aborted) setIsRequesting(false);
        return;
      }

      const fallbackMatches = INITIAL_MATCHES;

      try {
        const res = await fetch(
          `/api/matches?date=${encodeURIComponent(dateStr)}`,
          { signal: controller.signal }
        );
        const data = await res.json();

        const matches = resolveFetchedMatchesForDate({
          source: data.source,
          matches: Array.isArray(data.matches) ? (data.matches as Match[]) : null,
          fallbackMatches,
          fixturePool: INITIAL_MATCHES,
          requestedDateStr: dateStr,
          todayStr,
        });

        setOtherDay({
          dateStr,
          source: data.source || "UNKNOWN",
          message: data.message || null,
          matches,
        });
      } catch {
        // An aborted request is superseded by a newer one that owns the state.
        if (controller.signal.aborted) return;
        const matches = resolveFetchedMatchesForDate({
          source: "CLIENT_FALLBACK",
          matches: null,
          fallbackMatches,
          fixturePool: INITIAL_MATCHES,
          requestedDateStr: dateStr,
          todayStr,
        });
        setOtherDay({ dateStr, source: "CLIENT_FALLBACK", message: null, matches });
      } finally {
        if (!controller.signal.aborted) setIsRequesting(false);
      }
    },
    [fetchTodayMatches, todayStr]
  );

  const skipInitialFetchRef = useRef(hadTodayAtMount);
  useEffect(() => {
    if (skipInitialFetchRef.current) {
      // The store already has the list.
      skipInitialFetchRef.current = false;
    } else {
      fetchMatchesByDate(selectedDateStr);
    }
    // Sync calendar view month with selected date
    setCalendarViewMonth(parseDateStr(selectedDateStr));
  }, [fetchMatchesByDate, selectedDateStr]);

  // `resetAll` empties today's list while this view may be open. On mount this joins the
  // request above, because the store sends one at a time.
  useEffect(() => {
    if (isTodayMissing) void fetchMatchesByDate(todayStr);
  }, [isTodayMissing, fetchMatchesByDate, todayStr]);

  useEffect(() => () => fetchControllerRef.current?.abort(), []);

  // On-demand single-fixture detail fetch when expanding any API-Football match
  // whose lineups/events were not eagerly loaded on initial date fetch.
  const requestMatchDetail = useCallback(
    async (match: Match) => {
      if (!match.id.startsWith("af-") || !match.usesDummyLineup) return;
      // A fetched detail without lineups is final; asking again cannot add them.
      if (match.detailFetched === true) return;
      if (requestedDetailIdsRef.current.has(match.id)) return;
      requestedDetailIdsRef.current.add(match.id);
      setLoadingDetailIds((prev) =>
        prev.includes(match.id) ? prev : [...prev, match.id]
      );
      try {
        const res = await fetch(
          `/api/matches?fixtureId=${encodeURIComponent(match.id)}`,
          { cache: "no-store" }
        );
        if (!res.ok) return;
        const data = await res.json();
        const detailedMatch = data?.match as Match | null | undefined;
        if (!detailedMatch || detailedMatch.id !== match.id) return;
        if (isToday) {
          syncPlayersFromMatches([detailedMatch]);
          return;
        }
        setOtherDay(
          (prev) =>
            prev && {
              ...prev,
              matches: prev.matches.map((m) =>
                m.id === detailedMatch.id ? detailedMatch : m
              ),
            }
        );
      } catch {
        // Leave existing match state untouched on transient network error
      } finally {
        setLoadingDetailIds((prev) => prev.filter((id) => id !== match.id));
      }
    },
    [isToday, syncPlayersFromMatches]
  );

  // Overlay live store match state (clock/scores) through the single synced resolver;
  // finished matches keep their FT state so a past date never shows LIVE.
  const resolvedMatches = useMemo(
    () =>
      filterDisplayableMatches(
        shownMatches.map((m) => resolveSyncedMatch(m, storeMockMatches, todayStr))
      ),
    [shownMatches, storeMockMatches, todayStr]
  );

  useEffect(() => {
    for (const m of resolvedMatches) {
      if (
        expandedMatchIds.includes(m.id) &&
        m.id.startsWith("af-") &&
        m.usesDummyLineup &&
        m.detailFetched !== true &&
        !requestedDetailIdsRef.current.has(m.id)
      ) {
        void requestMatchDetail(m);
      }
    }
  }, [resolvedMatches, expandedMatchIds, requestMatchDetail]);

  const followedMatches = useMemo(
    () =>
      resolvedMatches.filter((m) => doesMatchMatchFollows(m, follows, players)),
    [resolvedMatches, follows, players]
  );
  const followKeySet = useMemo(
    () => new Set(follows.map((f) => followKey(f.targetType, f.targetId))),
    [follows]
  );

  const leagueGroups = useMemo(
    () =>
      groupMatchesByLeague(
        isSignedIn && followFilter === "FOLLOWING" ? followedMatches : resolvedMatches
      ),
    [isSignedIn, followFilter, followedMatches, resolvedMatches]
  );

  const playersByMatchId = useMemo(() => {
    const map = new Map<string, Player[]>();
    for (const match of resolvedMatches) {
      map.set(match.id, filterPlayersForMatch(players, match));
    }
    return map;
  }, [players, resolvedMatches]);

  const { allFinished, allUpcoming } = useMemo(() => {
    if (resolvedMatches.length === 0) {
      return { allFinished: false, allUpcoming: false };
    }
    let finished = true;
    let upcoming = true;
    for (const m of resolvedMatches) {
      const clock = resolveMatchClock(m);
      if (!clock.isFinished) finished = false;
      if (!clock.isUpcoming) upcoming = false;
      if (!finished && !upcoming) break;
    }
    return { allFinished: finished, allUpcoming: upcoming };
  }, [resolvedMatches]);

  const expandedMatchIdSet = useMemo(
    () => new Set(expandedMatchIds),
    [expandedMatchIds]
  );
  const loadingDetailIdSet = useMemo(
    () => new Set(loadingDetailIds),
    [loadingDetailIds]
  );

  // Calendar grid helper
  const renderMiniCalendar = () => {
    const year = calendarViewMonth.getFullYear();
    const month = calendarViewMonth.getMonth();
    const firstDayOfWeek = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();

    const { first, last } = getMatchDateRange(todayStr);
    const viewedMonth = toLocalDateStr(calendarViewMonth).slice(0, 7);

    const cells: (number | null)[] = [];
    for (let i = 0; i < firstDayOfWeek; i++) cells.push(null);
    for (let d = 1; d <= daysInMonth; d++) cells.push(d);

    return (
      <div className="absolute left-1/2 top-full z-40 mt-2 w-72 -translate-x-1/2 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-3.5 shadow-xl animate-fadeIn">
        {/* Month Header */}
        <div className="mb-2.5 flex items-center justify-between">
          <button
            type="button"
            onClick={() =>
              setCalendarViewMonth(new Date(year, month - 1, 1))
            }
            disabled={viewedMonth <= first.slice(0, 7)}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[#475569] hover:bg-[#EFF4F2] hover:text-[#0F172A] disabled:pointer-events-none disabled:opacity-40"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span className="font-mono text-[13px] font-black text-[#0F172A] tabular-nums">
            {year}년 {month + 1}월
          </span>
          <button
            type="button"
            onClick={() =>
              setCalendarViewMonth(new Date(year, month + 1, 1))
            }
            disabled={viewedMonth >= last.slice(0, 7)}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[#475569] hover:bg-[#EFF4F2] hover:text-[#0F172A] disabled:pointer-events-none disabled:opacity-40"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>

        {/* Day of Week Row */}
        <div className="mb-1.5 grid grid-cols-7 text-center text-[12px] font-extrabold text-[#475569]">
          {WEEKDAYS_KO.map((w, i) => (
            <span
              key={w}
              className={
                i === 0 ? "text-[#BE123C]" : i === 6 ? "text-sky-700" : ""
              }
            >
              {w}
            </span>
          ))}
        </div>

        {/* Days Grid */}
        <div className="grid grid-cols-7 gap-1 text-center">
          {cells.map((day, idx) => {
            if (day === null) {
              return <div key={`empty-${idx}`} className="h-8" />;
            }
            const cellDateStr = `${year}-${String(month + 1).padStart(
              2,
              "0"
            )}-${String(day).padStart(2, "0")}`;
            const isSelected = cellDateStr === selectedDateStr;
            const isToday = cellDateStr === todayStr;

            return (
              <button
                key={cellDateStr}
                type="button"
                onClick={() => {
                  selectDate(cellDateStr);
                  setIsCalendarOpen(false);
                }}
                disabled={cellDateStr < first || cellDateStr > last}
                className={`relative flex h-8 w-full items-center justify-center rounded-xl font-mono text-[13px] tabular-nums transition disabled:pointer-events-none disabled:opacity-40 ${
                  isSelected
                    ? "bg-[#00985F] font-black text-white shadow-sm"
                    : isToday
                    ? "border border-[#00985F] bg-[#ECFDF5] font-extrabold text-[#007A4D]"
                    : "font-semibold text-[#0F172A] hover:bg-[#EFF4F2]"
                }`}
              >
                {day}
              </button>
            );
          })}
        </div>

        {/* Footer Quick Buttons inside Calendar */}
        <div className="mt-3 flex items-center justify-between border-t border-[#D5DDE5] pt-2.5 text-[12px]">
          <button
            type="button"
            onClick={() => {
              selectDate(todayStr);
              setIsCalendarOpen(false);
            }}
            className="font-extrabold text-[#007A4D] hover:underline"
          >
            오늘로 이동
          </button>
          <button
            type="button"
            onClick={() => {
              selectDate(getNearestSaturdayStr(selectedDateStr));
              setIsCalendarOpen(false);
            }}
            disabled={!isInMatchDateRange(getNearestSaturdayStr(selectedDateStr), todayStr)}
            className="font-bold text-[#475569] hover:text-[#0F172A] disabled:pointer-events-none disabled:opacity-40"
          >
            이번 주말 보기
          </button>
        </div>
      </div>
    );
  };

  const { badge, mainText } = formatKoreanDateLabel(selectedDateStr, todayStr);
  const isPrevDisabled = !isInMatchDateRange(shiftDateStr(selectedDateStr, -1), todayStr);
  const isNextDisabled = !isInMatchDateRange(shiftDateStr(selectedDateStr, 1), todayStr);

  return (
    <div className="pb-6">
      <MatchDateNavBar
        containerRef={calendarRef}
        badge={badge}
        mainText={mainText}
        isLoading={isLoading}
        onPrev={() => selectDate(shiftDateStr(selectedDateStr, -1))}
        onToggleCalendar={() => setIsCalendarOpen((open) => !open)}
        onNext={() => selectDate(shiftDateStr(selectedDateStr, 1))}
        isPrevDisabled={isPrevDisabled}
        isNextDisabled={isNextDisabled}
        onRefresh={() => fetchMatchesByDate(selectedDateStr, true)}
      >
        {isCalendarOpen && renderMiniCalendar()}
      </MatchDateNavBar>

      {/* API Data Source / Guide Banner */}
      <div className="mx-4 mt-3.5 space-y-2">
        <div className="flex items-center justify-between gap-2">
          {isSignedIn ? (
            <MatchFollowFilterBar
              value={followFilter}
              followingCount={isLoading ? undefined : followedMatches.length}
              onChange={setFollowFilter}
            />
          ) : (
            <span className="min-w-0 truncate text-[12px] font-bold text-[#475569]">
              친구와 같은 포인트로 실시간 승부
            </span>
          )}
          <Link
            href="/leagues"
            className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-[#6EE7B7] bg-[#ECFDF5] px-3 text-[12px] font-extrabold text-[#007A4D] transition hover:border-[#00985F] hover:bg-[#FFFFFF] active:scale-95"
          >
            <Trophy className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>친구 리그</span>
          </Link>
        </div>
        <MatchesGuideBanner
          allFinished={allFinished}
          allUpcoming={allUpcoming}
          dataSource={dataSource}
        />

        {statusMessage && <MatchesStatusMessage message={statusMessage} />}
      </div>

      {/* Loading Skeleton or Empty State or League Grouped Match Cards */}
      {isLoading ? (
        <div className="mt-4 grid grid-cols-1 xl:grid-cols-2 gap-3.5 px-4">
          {[1, 2, 3, 4].map((n) => (
            <div
              key={n}
              className="h-28 animate-pulse rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-4"
            >
              <div className="h-3.5 w-24 rounded bg-[#EFF4F2]" />
              <div className="mt-4 flex items-center justify-between">
                <div className="h-5 w-28 rounded bg-[#EFF4F2]" />
                <div className="h-7 w-16 rounded-lg bg-[#EFF4F2]" />
                <div className="h-5 w-28 rounded bg-[#EFF4F2]" />
              </div>
            </div>
          ))}
        </div>
      ) : resolvedMatches.length === 0 ? (
        <NoMatchesForDateState
          dateStr={selectedDateStr}
          onPrevDay={() => selectDate(shiftDateStr(selectedDateStr, -1))}
          onNextDay={() => selectDate(shiftDateStr(selectedDateStr, 1))}
          onNearestWeekend={() =>
            selectDate(getNearestSaturdayStr(selectedDateStr))
          }
          isPrevDisabled={isPrevDisabled}
          isNextDisabled={isNextDisabled}
          isWeekendDisabled={
            !isInMatchDateRange(getNearestSaturdayStr(selectedDateStr), todayStr)
          }
          onOpenCalendar={() => setIsCalendarOpen(true)}
        />
      ) : isSignedIn && followFilter === "FOLLOWING" && followedMatches.length === 0 ? (
        <div className="mx-4 mt-4 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] py-10 px-5 text-center shadow-sm">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-[#ECFDF5] text-[#007A4D]">
            <BellRing className="h-6 w-6" />
          </div>
          <p className="text-[15px] font-extrabold text-[#0F172A] leading-relaxed">
            {follows.length === 0
              ? "아직 팔로우한 리그·팀·선수가 없습니다."
              : "이 날짜에는 팔로우한 리그·팀·선수의 경기가 없습니다."}
          </p>
          <p className="mt-1.5 text-[13px] font-semibold text-[#475569] leading-relaxed">
            리그 이름 옆 팔로우 버튼, 경기 카드의 종 아이콘, 선수 별표로 팔로우할 수 있습니다.
          </p>
          <button
            type="button"
            onClick={() => setFollowFilter("ALL")}
            className="mt-5 rounded-xl bg-[#00985F] px-4 py-2.5 text-[13px] font-extrabold text-white shadow-sm transition hover:bg-[#007A4D]"
          >
            전체 경기 보기
          </button>
        </div>
      ) : (
        <TeamNameFitGroup>
          <div className="mt-4 space-y-6 px-4">
            {leagueGroups.map((group) => (
              <section key={group.leagueId} className="space-y-3">
                <LeagueGroupHeader
                  group={group}
                  isFollowed={
                    isSignedIn &&
                    followKeySet.has(
                      followKey("LEAGUE", normalizeFollowLeagueId(group.leagueId))
                    )
                  }
                  onToggleFollow={() => {
                    if (!isSignedIn) {
                      requestLogin();
                      return;
                    }
                    toggleFollow({
                      targetType: "LEAGUE",
                      targetId: group.leagueId,
                      targetName: group.leagueName,
                    });
                  }}
                />

                {/* Widescreen 2-Column Match Grid; Expanded cards span full 2 columns for A+E+G Formation Workspace */}
                <div className="grid grid-cols-1 xl:grid-cols-2 gap-3.5 items-start">
                  {group.items.map((match) => {
                    const isMatchExpanded = expandedMatchIdSet.has(match.id);
                    return (
                      <div
                        key={match.id}
                        className={isMatchExpanded ? "xl:col-span-2" : ""}
                      >
                        <MatchAccordionCard
                          match={match}
                          players={playersByMatchId.get(match.id) ?? []}
                          holdings={visibleHoldings}
                          isExpanded={isMatchExpanded}
                          isLoadingDetail={loadingDetailIdSet.has(match.id)}
                          onToggleExpand={toggleExpandMatch}
                          onSelectPlayerTrade={onSelectPlayerTrade}
                          onTrackRecentPlayer={onTrackRecentPlayer}
                          onCloseGlobalTradeDock={onCloseGlobalTradeDock}
                          isGlobalDockOpen={isGlobalDockOpen}
                          onOpenAuthModal={onOpenAuthModal}
                        />
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        </TeamNameFitGroup>
      )}
    </div>
  );
}
