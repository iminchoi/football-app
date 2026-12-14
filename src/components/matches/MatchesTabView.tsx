"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Trophy,
  Sparkles,
  RefreshCw,
  Info,
  ChevronLeft,
  ChevronRight,
  Calendar as CalendarIcon,
} from "lucide-react";
import {
  useTradeStore,
  filterPlayersForMatch,
} from "@/store/useTradeStore";
import { INITIAL_MATCHES } from "@/data/dummyData";
import {
  resolveFetchedMatchesForDate,
  resolveMatchClock,
  resolveSyncedMatch,
  toLocalDateStr,
} from "@/lib/matchSync";
import {
  ActiveMatchContext,
  Holding,
  Match,
  Player,
  TradeType,
} from "@/types";
import MatchAccordionCard from "./MatchAccordionCard";

interface MatchesTabViewProps {
  onSelectPlayerTrade: (
    player: Player,
    type: TradeType,
    matchContext?: ActiveMatchContext
  ) => void;
  onTrackRecentPlayer?: (playerId: string) => void;
  onCloseGlobalTradeDock?: () => void;
  isGlobalDockOpen?: boolean;
  onOpenAuthModal?: () => void;
}

const WEEKDAYS_KO = ["일", "월", "화", "수", "목", "금", "토"];
const EMPTY_HOLDINGS: Record<string, Holding> = {};
/**
 * Opening the tab or returning to today reuses a today list committed this
 * recently (server seed, the page's live refresh, or an earlier visit); the
 * refresh button always requests a new one.
 */
const TODAY_RESULT_REUSE_MS = 60_000;
const NETWORK_FALLBACK_MESSAGE =
  "네트워크 연결 상태를 확인해주세요. 데모 경기를 표시합니다.";

function parseDateStr(dateStr: string): Date {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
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

function formatKoreanDateLabel(dateStr: string, todayStr: string): {
  badge?: string;
  mainText: string;
} {
  const d = parseDateStr(dateStr);
  const t = parseDateStr(todayStr);

  const diffDays = Math.round(
    (d.getTime() - t.getTime()) / (1000 * 60 * 60 * 24)
  );

  let badge: string | undefined;
  if (diffDays === 0) badge = "오늘";
  else if (diffDays === -1) badge = "어제";
  else if (diffDays === 1) badge = "내일";

  const mm = d.getMonth() + 1;
  const dd = d.getDate();
  const dayName = WEEKDAYS_KO[d.getDay()];

  return {
    badge,
    mainText: `${d.getFullYear()}. ${String(mm).padStart(2, "0")}. ${String(
      dd
    ).padStart(2, "0")} (${dayName})`,
  };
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
  const setTodayMatches = useTradeStore((s) => s.setTodayMatches);
  const fetchTodayMatches = useTradeStore((s) => s.fetchTodayMatches);

  const visibleHoldings = user ? holdings : EMPTY_HOLDINGS;

  const todayStr = useState(() => toLocalDateStr(new Date()))[0];
  const [selectedDateStr, setSelectedDateStr] = useState<string>(todayStr);

  // Calendar popover state
  const [isCalendarOpen, setIsCalendarOpen] = useState<boolean>(false);
  const [calendarViewMonth, setCalendarViewMonth] = useState<Date>(() =>
    parseDateStr(todayStr)
  );
  const calendarRef = useRef<HTMLDivElement | null>(null);
  const fetchControllerRef = useRef<AbortController | null>(null);

  const [apiMatches, setApiMatches] = useState<Match[]>([]);
  const [dataSource, setDataSource] = useState<string>("LOADING");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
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

      setIsLoading(true);
      setStatusMessage(null);
      requestedDetailIdsRef.current.clear();
      setLoadingDetailIds([]);

      // Today's list comes from the store, which the page seeds with the
      // server-loaded list, so the first load sends no `/api/matches` request.
      if (dateStr === todayStr) {
        const result = await fetchTodayMatches({
          reuseWithinMs: forceRefresh ? 0 : TODAY_RESULT_REUSE_MS,
        });
        if (controller.signal.aborted) return;
        setDataSource(result.source);
        setApiMatches(result.matches);
        setStatusMessage(
          result.source === "CLIENT_FALLBACK"
            ? NETWORK_FALLBACK_MESSAGE
            : result.source === "FOOTBALL_DATA_API" ||
                result.source === "API_FOOTBALL"
              ? null
              : result.message
        );
        setIsLoading(false);
        return;
      }

      const fallbackMatches = useTradeStore.getState().matches;

      try {
        const res = await fetch(
          `/api/matches?date=${encodeURIComponent(dateStr)}`,
          { signal: controller.signal }
        );
        const data = await res.json();

        setDataSource(data.source || "UNKNOWN");

        const mergedList = resolveFetchedMatchesForDate({
          source: data.source,
          matches: Array.isArray(data.matches) ? (data.matches as Match[]) : null,
          fallbackMatches,
          fixturePool: INITIAL_MATCHES,
          requestedDateStr: dateStr,
          todayStr,
        });

        setApiMatches(mergedList);
        syncPlayersFromMatches(mergedList);
        setStatusMessage(
          data.source === "FOOTBALL_DATA_API" || data.source === "API_FOOTBALL"
            ? null
            : data.message || null
        );
      } catch {
        // An aborted request is superseded by a newer one that owns the state.
        if (controller.signal.aborted) return;
        setDataSource("CLIENT_FALLBACK");
        const fallbackList = resolveFetchedMatchesForDate({
          source: "CLIENT_FALLBACK",
          matches: null,
          fallbackMatches,
          fixturePool: INITIAL_MATCHES,
          requestedDateStr: dateStr,
          todayStr,
        });
        setApiMatches(fallbackList);
        syncPlayersFromMatches(fallbackList);
        setStatusMessage(NETWORK_FALLBACK_MESSAGE);
      } finally {
        if (!controller.signal.aborted) setIsLoading(false);
      }
    },
    [fetchTodayMatches, syncPlayersFromMatches, todayStr]
  );

  useEffect(() => {
    fetchMatchesByDate(selectedDateStr);
    // Sync calendar view month with selected date
    setCalendarViewMonth(parseDateStr(selectedDateStr));
  }, [fetchMatchesByDate, selectedDateStr]);

  useEffect(() => () => fetchControllerRef.current?.abort(), []);

  // On-demand single-fixture detail fetch when expanding any API-Football match
  // whose lineups/events were not eagerly loaded on initial date fetch.
  const requestMatchDetail = useCallback(
    async (match: Match) => {
      if (!match.id.startsWith("af-") || !match.usesDummyLineup) return;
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

        setApiMatches((prev) =>
          prev.map((m) => (m.id === detailedMatch.id ? detailedMatch : m))
        );
        syncPlayersFromMatches([detailedMatch]);

        if (selectedDateStr === todayStr) {
          const latestToday = useTradeStore.getState().todayMatches;
          if (latestToday.some((m) => m.id === detailedMatch.id)) {
            setTodayMatches(
              latestToday.map((m) =>
                m.id === detailedMatch.id ? detailedMatch : m
              )
            );
          }
        }
      } catch {
        // Leave existing match state untouched on transient network error
      } finally {
        setLoadingDetailIds((prev) => prev.filter((id) => id !== match.id));
      }
    },
    [selectedDateStr, setTodayMatches, syncPlayersFromMatches, todayStr]
  );

  useEffect(() => {
    for (const m of apiMatches) {
      if (
        expandedMatchIds.includes(m.id) &&
        m.id.startsWith("af-") &&
        m.usesDummyLineup &&
        !requestedDetailIdsRef.current.has(m.id)
      ) {
        void requestMatchDetail(m);
      }
    }
  }, [apiMatches, expandedMatchIds, requestMatchDetail]);

  // Overlay live store match state (clock/scores) through the single synced resolver;
  // finished matches keep their FT state so a past date never shows LIVE.
  const resolvedMatches = useMemo(
    () =>
      apiMatches.map((m) =>
        resolveSyncedMatch(m, storeMockMatches, todayStr)
      ),
    [apiMatches, storeMockMatches, todayStr]
  );

  // Group fetched matches by leagueId
  const leagueGroups = useMemo(
    () =>
      resolvedMatches.reduce<
        Record<
          string,
          {
            leagueId: string;
            leagueName: string;
            leagueCountry: string;
            leagueEmblem?: string;
            items: Match[];
          }
        >
      >((acc, match) => {
        if (!acc[match.leagueId]) {
          acc[match.leagueId] = {
            leagueId: match.leagueId,
            leagueName: match.leagueName,
            leagueCountry: match.leagueCountry,
            leagueEmblem: match.leagueEmblem,
            items: [],
          };
        }
        acc[match.leagueId].items.push(match);
        return acc;
      }, {}),
    [resolvedMatches]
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
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[#475569] hover:bg-[#EFF4F2] hover:text-[#0F172A]"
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
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[#475569] hover:bg-[#EFF4F2] hover:text-[#0F172A]"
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
                  setSelectedDateStr(cellDateStr);
                  setIsCalendarOpen(false);
                }}
                className={`relative flex h-8 w-full items-center justify-center rounded-xl font-mono text-[13px] tabular-nums transition ${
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
              setSelectedDateStr(todayStr);
              setIsCalendarOpen(false);
            }}
            className="font-extrabold text-[#007A4D] hover:underline"
          >
            오늘로 이동
          </button>
          <button
            type="button"
            onClick={() => {
              setSelectedDateStr(getNearestSaturdayStr(selectedDateStr));
              setIsCalendarOpen(false);
            }}
            className="font-bold text-[#475569] hover:text-[#0F172A]"
          >
            이번 주말 보기
          </button>
        </div>
      </div>
    );
  };

  const { badge, mainText } = formatKoreanDateLabel(selectedDateStr, todayStr);

  return (
    <div className="pb-6">
      {/* FotMob-Style Date Navigation Bar: Left Arrow (<) | Center Date + Calendar Popover | Right Arrow (>) */}
      <div
        ref={calendarRef}
        className="sticky top-[64px] z-20 border-b border-[#D5DDE5] bg-[#FFFFFF]/95 px-4 py-2.5 backdrop-blur-sm"
      >
        <div className="relative flex items-center justify-between gap-2">
          {/* Left: Previous Day Arrow Button */}
          <button
            type="button"
            onClick={() => setSelectedDateStr((prev) => shiftDateStr(prev, -1))}
            title="이전 날짜 (어제)"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] text-[#0F172A] transition hover:border-[#00985F] hover:bg-[#ECFDF5] active:scale-95"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>

          {/* Center: Clickable Date Display that toggles the Mini Calendar */}
          <button
            type="button"
            onClick={() => setIsCalendarOpen((open) => !open)}
            className="flex min-w-0 flex-1 items-center justify-center gap-1.5 sm:gap-2 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-2.5 sm:px-4 py-2 text-[12px] sm:text-[14px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:bg-[#FFFFFF] active:scale-[0.99]"
          >
            <CalendarIcon className="h-4 w-4 shrink-0 text-[#00985F]" />
            {badge && (
              <span className="shrink-0 whitespace-nowrap rounded-md bg-[#00985F] px-2 py-0.5 text-[12px] font-black text-white">
                {badge}
              </span>
            )}
            <span className="shrink-0 whitespace-nowrap font-mono text-[12px] sm:text-[14px] font-black tracking-tight text-[#0F172A] tabular-nums">
              {mainText}
            </span>
          </button>

          {/* Right: Next Day Arrow Button + Refresh Button */}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() =>
                setSelectedDateStr((prev) => shiftDateStr(prev, 1))
              }
              title="다음 날짜 (내일)"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] text-[#0F172A] transition hover:border-[#00985F] hover:bg-[#ECFDF5] active:scale-95"
            >
              <ChevronRight className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={() => fetchMatchesByDate(selectedDateStr, true)}
              title="경기 일정 새로고침"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] text-[#0F172A] transition hover:border-[#00985F] hover:bg-[#ECFDF5] active:scale-95"
            >
              <RefreshCw
                className={`h-4 w-4 ${isLoading ? "animate-spin" : ""}`}
              />
            </button>
          </div>

          {/* Popover Mini Calendar */}
          {isCalendarOpen && renderMiniCalendar()}
        </div>
      </div>

      {/* API Data Source / Guide Banner */}
      <div className="mx-4 mt-3.5 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#ECFDF5] border border-[#6EE7B7] px-4 py-2.5 text-[13px] font-semibold text-[#0F172A]">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-[#00985F] shrink-0" />
            <span>
              {allFinished ? (
                <>
                  <strong className="font-black text-[#007A4D]">경기 종료 · 거래 마감</strong>{" "}
                  (최종 종가 및 경기 이벤트 확인 가능)
                </>
              ) : allUpcoming ? (
                <>
                  경기 예정! <strong className="font-black text-[#007A4D]">기준 시가</strong>로 킥오프 전 선수를 미리 선점해보세요.
                </>
              ) : (
                <>
                  경기를 눌러 출전 선수의 <strong className="font-black text-[#007A4D]">실시간 시세</strong>를 확인하고 거래해보세요!
                </>
              )}
            </span>
          </div>
          <span className="shrink-0 rounded-lg bg-[#FFFFFF] px-2.5 py-1 font-mono text-[12px] font-black text-[#007A4D] border border-[#6EE7B7]">
            {allFinished
              ? "경기 종료 · 거래 마감"
              : allUpcoming
              ? "장전 프리마켓 (PRE)"
              : dataSource === "FOOTBALL_DATA_API" ||
                dataSource === "API_FOOTBALL"
              ? "LIVE API"
              : dataSource === "AMATCH_FALLBACK"
              ? "A-MATCH MODE"
              : "DEMO MODE"}
          </span>
        </div>

        {statusMessage && (
          <div className="flex items-start gap-2 rounded-xl bg-[#EFF4F2] border border-[#D5DDE5] px-3.5 py-2.5 text-[12px] font-semibold text-[#475569]">
            <Info className="h-4 w-4 text-[#475569] shrink-0 mt-0.5" />
            <span>{statusMessage}</span>
          </div>
        )}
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
      ) : apiMatches.length === 0 ? (
        <div className="mx-4 mt-4 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] py-12 px-5 text-center shadow-sm">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-[#EFF4F2] text-[#475569]">
            <CalendarIcon className="h-6 w-6" />
          </div>
          <p className="text-[15px] font-extrabold text-[#0F172A] leading-relaxed">
            선택한 날짜에 예정된 주요 리그 경기가 없습니다.
            <br />
            다른 날짜나 주말을 선택해주세요.
          </p>
          <p className="mt-1.5 text-[13px] font-semibold text-[#475569]">
            조회 기준일: <span className="font-mono font-bold text-[#0F172A] tabular-nums">{selectedDateStr}</span> (PL, PD, BL1, SA, FL1, CL, WC, EC)
          </p>

          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() =>
                setSelectedDateStr((prev) => shiftDateStr(prev, -1))
              }
              className="rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-4 py-2.5 text-[13px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:bg-[#FFFFFF]"
            >
              ← 이전 날 보기
            </button>
            <button
              type="button"
              onClick={() =>
                setSelectedDateStr(getNearestSaturdayStr(selectedDateStr))
              }
              className="rounded-xl bg-[#00985F] px-4 py-2.5 text-[13px] font-extrabold text-white shadow-sm transition hover:bg-[#007A4D]"
            >
              다가오는 주말 경기 보기
            </button>
            <button
              type="button"
              onClick={() => setIsCalendarOpen(true)}
              className="rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-4 py-2.5 text-[13px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:bg-[#FFFFFF]"
            >
              달력에서 날짜 선택
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-4 space-y-6 px-4">
          {Object.values(leagueGroups).map((group) => (
            <section key={group.leagueId} className="space-y-3">
              {/* League Header */}
              <div className="flex items-center justify-between px-1">
                <div className="flex items-center gap-2.5">
                  {group.leagueEmblem ? (
                    <img
                      src={group.leagueEmblem}
                      alt={group.leagueName}
                      className="h-7 w-7 rounded-lg bg-[#FFFFFF] border border-[#D5DDE5] p-0.5 object-contain shadow-sm"
                    />
                  ) : (
                    <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#FFFFFF] border border-[#D5DDE5] shadow-sm text-[#00985F]">
                      <Trophy className="h-4 w-4" />
                    </div>
                  )}
                  <div className="flex items-baseline gap-2">
                    <span className="text-[12px] font-bold text-[#475569]">
                      {group.leagueCountry}
                    </span>
                    <h2 className="text-[15px] font-black text-[#0F172A]">
                      {group.leagueName}
                    </h2>
                  </div>
                </div>
                <span className="rounded-lg bg-[#EFF4F2] border border-[#D5DDE5] px-2.5 py-0.5 text-[12px] font-extrabold text-[#475569] tabular-nums">
                  {group.items.length}경기
                </span>
              </div>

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
      )}
    </div>
  );
}
