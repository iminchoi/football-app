import type { ReactNode, Ref } from "react";
import {
  BellPlus,
  BellRing,
  Calendar as CalendarIcon,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Info,
  RefreshCw,
  Sparkles,
  Trophy,
  Users,
} from "lucide-react";
import type { Match } from "@/types";
import {
  formatDisplayLeagueMeta,
  getLeagueDisplayOrder,
  type resolveMatchClock,
  type resolveMatchScore,
} from "@/lib/matchSync";
import { getTeamCode } from "@/lib/teamCode";
import { getTeamBadgeStyle, resolveMatchTeamColors } from "@/lib/teamColors";
import { TeamNameFit } from "./TeamNameFit";

/**
 * Presentational pieces of the match list. They hold no hooks or store reads, so
 * the server-rendered home preview (`HomePreview`) and the interactive list
 * (`MatchesTabView`, `MatchAccordionCard`) draw identical markup and the swap
 * from preview to app does not move anything.
 */

export const WEEKDAYS_KO = ["일", "월", "화", "수", "목", "금", "토"];

export function parseDateStr(dateStr: string): Date {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

export function formatKoreanDateLabel(
  dateStr: string,
  todayStr: string
): { badge?: string; mainText: string } {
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

const DATE_NAV_SQUARE_BUTTON_CLASS =
  "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] text-[#0F172A] transition hover:border-[#00985F] hover:bg-[#ECFDF5] active:scale-95 disabled:pointer-events-none disabled:opacity-40";

interface MatchDateNavBarProps {
  badge?: string;
  mainText: string;
  isLoading: boolean;
  /** Handlers are omitted in the server preview, which only draws the bar. */
  onPrev?: () => void;
  onToggleCalendar?: () => void;
  onNext?: () => void;
  isPrevDisabled?: boolean;
  isNextDisabled?: boolean;
  onRefresh?: () => void;
  containerRef?: Ref<HTMLDivElement>;
  /** Calendar popover, positioned against the bar. */
  children?: ReactNode;
}

/** Sticky date bar: previous day, date (opens the calendar), next day, refresh. */
export function MatchDateNavBar({
  badge,
  mainText,
  isLoading,
  onPrev,
  onToggleCalendar,
  onNext,
  isPrevDisabled = false,
  isNextDisabled = false,
  onRefresh,
  containerRef,
  children,
}: MatchDateNavBarProps) {
  return (
    <div
      ref={containerRef}
      className="sticky top-[64px] z-20 border-b border-[#D5DDE5] bg-[#FFFFFF]/95 px-4 py-2.5 backdrop-blur-sm"
    >
      <div className="relative flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onPrev}
          disabled={isPrevDisabled}
          title="이전 날짜 (어제)"
          className={DATE_NAV_SQUARE_BUTTON_CLASS}
        >
          <ChevronLeft className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={onToggleCalendar}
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

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onNext}
            disabled={isNextDisabled}
            title="다음 날짜 (내일)"
            className={DATE_NAV_SQUARE_BUTTON_CLASS}
          >
            <ChevronRight className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={onRefresh}
            title="경기 일정 새로고침"
            className={DATE_NAV_SQUARE_BUTTON_CLASS}
          >
            <RefreshCw className={`h-4 w-4 ${isLoading ? "animate-spin" : ""}`} />
          </button>
        </div>

        {children}
      </div>
    </div>
  );
}

export function MatchesStatusMessage({ message }: { message: string }) {
  return (
    <div className="flex items-start gap-2 rounded-xl bg-[#EFF4F2] border border-[#D5DDE5] px-3.5 py-2.5 text-[12px] font-semibold text-[#475569]">
      <Info className="h-4 w-4 text-[#475569] shrink-0 mt-0.5" />
      <span>{message}</span>
    </div>
  );
}

export interface LeagueGroup {
  leagueId: string;
  leagueName: string;
  leagueCountry: string;
  leagueEmblem?: string;
  items: Match[];
}

/**
 * Group matches by league, ordered by canonical league priority
 * (EPL -> La Liga -> Bundesliga -> Serie A -> Ligue 1 -> A-Match -> others in first-seen order).
 */
export function groupMatchesByLeague(matches: Match[]): LeagueGroup[] {
  const groups = new Map<
    string,
    LeagueGroup & { firstIndex: number; order: number }
  >();
  let idx = 0;
  for (const match of matches) {
    let group = groups.get(match.leagueId);
    if (!group) {
      const displayLeague = formatDisplayLeagueMeta(
        match.leagueId,
        match.leagueName,
        match.leagueCountry
      );
      group = {
        leagueId: match.leagueId,
        leagueName: displayLeague.leagueName,
        leagueCountry: displayLeague.leagueCountry,
        leagueEmblem: match.leagueEmblem,
        items: [],
        firstIndex: idx++,
        order: getLeagueDisplayOrder(match.leagueId, match.isInternational),
      };
      groups.set(match.leagueId, group);
    } else if (match.isInternational) {
      group.order = Math.min(
        group.order,
        getLeagueDisplayOrder(match.leagueId, true)
      );
    }
    group.items.push(match);
  }
  return [...groups.values()]
    .sort((a, b) => a.order - b.order || a.firstIndex - b.firstIndex)
    .map(({ leagueId, leagueName, leagueCountry, leagueEmblem, items }) => ({
      leagueId,
      leagueName,
      leagueCountry,
      leagueEmblem,
      items,
    }));
}

/**
 * `전체 | 내 팔로우` switch under the date bar. The server preview draws it
 * without handlers, with "전체" selected.
 */
export type MatchFollowFilter = "ALL" | "FOLLOWING";

interface MatchFollowFilterBarProps {
  value: MatchFollowFilter;
  /** Matches on the selected date that involve a follow; hidden when omitted. */
  followingCount?: number;
  onChange?: (value: MatchFollowFilter) => void;
}

const FOLLOW_FILTER_OPTIONS: { value: MatchFollowFilter; label: string }[] = [
  { value: "ALL", label: "전체" },
  { value: "FOLLOWING", label: "내 팔로우" },
];

export function MatchFollowFilterBar({
  value,
  followingCount,
  onChange,
}: MatchFollowFilterBarProps) {
  return (
    <div
      role="group"
      aria-label="경기 목록 필터"
      className="inline-flex rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] p-1 text-[13px] font-extrabold"
    >
      {FOLLOW_FILTER_OPTIONS.map((option) => {
        const isActive = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={isActive}
            onClick={onChange ? () => onChange(option.value) : undefined}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 transition ${
              isActive
                ? "bg-[#FFFFFF] text-[#0F172A] shadow-sm"
                : "text-[#475569] hover:text-[#0F172A]"
            }`}
          >
            {option.label}
            {option.value === "FOLLOWING" && followingCount !== undefined && (
              <span className="rounded-md bg-[#ECFDF5] border border-[#6EE7B7] px-1.5 text-[12px] font-black text-[#007A4D] tabular-nums">
                {followingCount}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

interface FollowToggleButtonProps {
  targetLabel: string;
  isFollowed: boolean;
  onToggle: () => void;
}

/** Icon-only bell follow toggle for league headers. */
function FollowPillButton({ targetLabel, isFollowed, onToggle }: FollowToggleButtonProps) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={isFollowed}
      aria-label={`${targetLabel} ${isFollowed ? "팔로우 해제" : "팔로우"}`}
      title={isFollowed ? "팔로우 해제" : "팔로우하고 경기 알림 받기"}
      className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition active:scale-95 ${
        isFollowed
          ? "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
          : "border-[#D5DDE5] bg-[#FFFFFF] text-[#475569] hover:border-[#00985F] hover:text-[#007A4D]"
      }`}
    >
      {isFollowed ? (
        <BellRing className="h-3.5 w-3.5" />
      ) : (
        <BellPlus className="h-3.5 w-3.5" />
      )}
    </button>
  );
}

/**
 * Icon-only follow toggle placed under a team name. It sits inside the
 * clickable card summary, so the click does not reach the card.
 */
function TeamFollowIconButton({ targetLabel, isFollowed, onToggle }: FollowToggleButtonProps) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      aria-pressed={isFollowed}
      aria-label={`${targetLabel} ${isFollowed ? "팔로우 해제" : "팔로우"}`}
      title={isFollowed ? `${targetLabel} 팔로우 해제` : `${targetLabel} 팔로우`}
      className={`-my-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md align-middle transition active:scale-90 ${
        isFollowed
          ? "bg-[#ECFDF5] text-[#007A4D]"
          : "text-[#475569] hover:bg-[#EFF4F2] hover:text-[#007A4D]"
      }`}
    >
      {isFollowed ? (
        <BellRing className="h-3.5 w-3.5" />
      ) : (
        <BellPlus className="h-3.5 w-3.5" />
      )}
    </button>
  );
}

interface LeagueGroupHeaderProps {
  group: LeagueGroup;
  /** Follow controls render only when `onToggleFollow` is given (not in the server preview). */
  isFollowed?: boolean;
  onToggleFollow?: () => void;
}

export function LeagueGroupHeader({
  group,
  isFollowed = false,
  onToggleFollow,
}: LeagueGroupHeaderProps) {
  return (
    <div className="flex min-w-0 items-center gap-2.5 px-1">
      {group.leagueEmblem ? (
        <img
          src={group.leagueEmblem}
          alt={group.leagueName}
          className="h-7 w-7 shrink-0 rounded-lg bg-[#FFFFFF] border border-[#D5DDE5] p-0.5 object-contain shadow-sm"
        />
      ) : (
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[#FFFFFF] border border-[#D5DDE5] shadow-sm text-[#00985F]">
          <Trophy className="h-4 w-4" />
        </div>
      )}
      <div className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 whitespace-nowrap rounded-md border border-[#D5DDE5] bg-[#EFF4F2] px-1.5 py-0.5 text-[12px] font-bold text-[#475569]">
          {group.leagueCountry}
        </span>
        <h2 className="min-w-0 truncate text-[15px] font-black text-[#0F172A]">
          {group.leagueName}
        </h2>
        {onToggleFollow && (
          <FollowPillButton
            targetLabel={group.leagueName}
            isFollowed={isFollowed}
            onToggle={onToggleFollow}
          />
        )}
      </div>
    </div>
  );
}

interface NoMatchesForDateStateProps {
  /** `YYYY-MM-DD` being viewed. */
  dateStr: string;
  onPrevDay?: () => void;
  onNextDay?: () => void;
  onNearestWeekend?: () => void;
  isPrevDisabled?: boolean;
  isNextDisabled?: boolean;
  isWeekendDisabled?: boolean;
  onOpenCalendar?: () => void;
}

const EMPTY_STATE_SECONDARY_BUTTON_CLASS =
  "rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-4 py-2.5 text-[13px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:bg-[#FFFFFF] disabled:pointer-events-none disabled:opacity-40";

/**
 * Shown when a date has no supported-league match. Handlers are optional so the
 * server-rendered preview can draw the same layout without interactivity.
 */
export function NoMatchesForDateState({
  dateStr,
  onPrevDay,
  onNextDay,
  onNearestWeekend,
  isPrevDisabled = false,
  isNextDisabled = false,
  isWeekendDisabled = false,
  onOpenCalendar,
}: NoMatchesForDateStateProps) {
  return (
    <div className="mx-4 mt-4 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] py-12 px-5 text-center shadow-sm">
      <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-[#EFF4F2] text-[#475569]">
        <CalendarIcon className="h-6 w-6" />
      </div>
      <p className="text-[15px] font-extrabold text-[#0F172A] leading-relaxed">
        이 날짜에는 예정된 주요 리그 경기가 없습니다.
        <br />
        이전·다음 날짜나 다가오는 주말 경기를 확인해 보세요.
      </p>
      <p className="mt-1.5 text-[13px] font-semibold text-[#475569]">
        조회 기준일:{" "}
        <span className="font-mono font-bold text-[#0F172A] tabular-nums">{dateStr}</span>{" "}
        (5대 리그 · 챔피언스리그 · 에레디비시 · 프리메이라리가 · 챔피언십 · A매치)
      </p>

      <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
        <button
          type="button"
          onClick={onPrevDay}
          disabled={isPrevDisabled}
          className={EMPTY_STATE_SECONDARY_BUTTON_CLASS}
        >
          ← 이전 날 보기
        </button>
        <button
          type="button"
          onClick={onNextDay}
          disabled={isNextDisabled}
          className={EMPTY_STATE_SECONDARY_BUTTON_CLASS}
        >
          다음 날 보기 →
        </button>
        <button
          type="button"
          onClick={onNearestWeekend}
          disabled={isWeekendDisabled}
          className="rounded-xl bg-[#00985F] px-4 py-2.5 text-[13px] font-extrabold text-white shadow-sm transition hover:bg-[#007A4D] disabled:pointer-events-none disabled:opacity-40"
        >
          다가오는 주말 경기 보기
        </button>
        <button
          type="button"
          onClick={onOpenCalendar}
          className={EMPTY_STATE_SECONDARY_BUTTON_CLASS}
        >
          달력에서 날짜 선택
        </button>
      </div>
    </div>
  );
}

interface MatchesGuideBannerProps {
  allFinished: boolean;
  allUpcoming: boolean;
  dataSource: string;
}

export function MatchesGuideBanner({
  allFinished,
  allUpcoming,
  dataSource,
}: MatchesGuideBannerProps) {
  return (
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
          : ["FOOTBALL_DATA_API", "API_FOOTBALL", "LAST_KNOWN"].includes(dataSource)
          ? "LIVE API"
          : dataSource === "AMATCH_FALLBACK"
          ? "A-MATCH MODE"
          : "DEMO MODE"}
      </span>
    </div>
  );
}

interface MatchCardHeaderProps {
  /** Match already resolved through `resolveSyncedMatch`. */
  match: Match;
  clock: ReturnType<typeof resolveMatchClock>;
  score: ReturnType<typeof resolveMatchScore>;
  isExpanded: boolean;
  /** Team follow toggles next to each team code; omitted in the server preview. */
  teamFollow?: {
    homeFollowed: boolean;
    awayFollowed: boolean;
    onToggle: (side: "HOME" | "AWAY") => void;
  };
}

/** Status pill row and scoreboard of a match card (the always-visible part). */
export function MatchCardHeader({
  match,
  clock,
  score,
  isExpanded,
  teamFollow,
}: MatchCardHeaderProps) {
  const teamColors = resolveMatchTeamColors(match.homeTeam, match.awayTeam);
  const homeBadgeStyle = getTeamBadgeStyle(teamColors.homeColor);
  const awayBadgeStyle = getTeamBadgeStyle(teamColors.awayColor);

  return (
    <>
      {/* Top Row: Single Clean Status Pill + Lineup Toggle */}
      <div className="mb-3 flex items-center justify-between">
        <div>
          {clock.isLive ? (
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-0.5 text-[12px] font-black border tabular-nums ${
                clock.isHalfTime
                  ? "bg-amber-50 text-amber-800 border-amber-300"
                  : "bg-[#ECFDF5] text-[#007A4D] border-[#6EE7B7]"
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  clock.isHalfTime ? "bg-amber-500" : "bg-[#00985F] animate-ping"
                }`}
              />
              {clock.cardLabel}
            </span>
          ) : clock.isFinished ? (
            <span className="inline-flex items-center rounded-full border border-[#D5DDE5] bg-[#EFF4F2] px-3 py-0.5 text-[12px] font-extrabold text-[#475569]">
              {clock.cardLabel}
            </span>
          ) : (
            <span className="inline-flex items-center rounded-full border border-[#D5DDE5] bg-[#EFF4F2] px-3 py-0.5 text-[12px] font-extrabold text-[#0F172A] font-mono tabular-nums">
              {clock.kickoffTime}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 text-[13px] font-extrabold text-[#007A4D]">
          <Users className="h-4 w-4 text-[#00985F]" />
          <span>라인업/시세</span>
          {isExpanded ? (
            <ChevronUp className="h-4 w-4 text-[#475569]" />
          ) : (
            <ChevronDown className="h-4 w-4 text-[#475569]" />
          )}
        </div>
      </div>

      {/* Center Scoreboard Grid (Home vs Score/Time vs Away) */}
      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 py-1 sm:gap-3">
        {/* Home Team */}
        <div className="flex items-center justify-end gap-1.5 text-right min-w-0 sm:gap-2.5">
          <div className="flex min-w-0 flex-1 flex-col items-end">
            <TeamNameFit
              name={match.homeTeam.name}
              code={getTeamCode(match.homeTeam)}
              className="text-right text-[15px] font-black leading-tight text-[#0F172A]"
            />
            {teamFollow && (
              <TeamFollowIconButton
                targetLabel={match.homeTeam.name}
                isFollowed={teamFollow.homeFollowed}
                onToggle={() => teamFollow.onToggle("HOME")}
              />
            )}
          </div>
          {match.homeTeam.crest ? (
            <img
              src={match.homeTeam.crest}
              alt={match.homeTeam.name}
              className="h-8 w-8 shrink-0 object-contain sm:h-9 sm:w-9"
            />
          ) : (
            <div
              style={homeBadgeStyle}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-transparent text-[11px] font-black shadow-sm sm:h-9 sm:w-9"
            >
              {getTeamCode(match.homeTeam)}
            </div>
          )}
        </div>

        {/* Center Score or Kickoff */}
        <div className="min-w-[64px] text-center sm:min-w-[78px]">
          {clock.isUpcoming ? (
            <div className="rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-2.5 py-1.5 font-mono text-[14px] font-black text-[#0F172A] tabular-nums sm:px-3.5">
              {clock.kickoffTime}
            </div>
          ) : (
            <div className="flex items-center justify-center gap-2 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-2.5 py-1.5 font-mono text-[18px] font-black text-[#0F172A] tabular-nums sm:px-3.5">
              <span>{score.homeScore}</span>
              <span className="text-[#475569]">:</span>
              <span>{score.awayScore}</span>
            </div>
          )}
          {!clock.isUpcoming && match.isScoreSettling && (
            <p className="mt-1 whitespace-nowrap text-[12px] font-extrabold text-amber-800">
              득점 확인 중
            </p>
          )}
        </div>

        {/* Away Team */}
        <div className="flex items-center justify-start gap-1.5 text-left min-w-0 sm:gap-2.5">
          {match.awayTeam.crest ? (
            <img
              src={match.awayTeam.crest}
              alt={match.awayTeam.name}
              className="h-8 w-8 shrink-0 object-contain sm:h-9 sm:w-9"
            />
          ) : (
            <div
              style={awayBadgeStyle}
              title={
                teamColors.awayUsedAlternate
                  ? "홈팀 대표색과 겹쳐 원정 유니폼 색상을 적용했습니다"
                  : undefined
              }
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-transparent text-[11px] font-black shadow-sm sm:h-9 sm:w-9"
            >
              {getTeamCode(match.awayTeam)}
            </div>
          )}
          <div className="flex min-w-0 flex-1 flex-col items-start">
            <TeamNameFit
              name={match.awayTeam.name}
              code={getTeamCode(match.awayTeam)}
              className="text-left text-[15px] font-black leading-tight text-[#0F172A]"
            />
            {teamFollow && (
              <TeamFollowIconButton
                targetLabel={match.awayTeam.name}
                isFollowed={teamFollow.awayFollowed}
                onToggle={() => teamFollow.onToggle("AWAY")}
              />
            )}
          </div>
        </div>
      </div>
    </>
  );
}

/** Outer frame of a match card; the expanded border marks the open card. */
export function matchCardFrameClass(isExpanded: boolean): string {
  return `overflow-clip rounded-2xl border bg-[#FFFFFF] transition-all ${
    isExpanded
      ? "border-[#00985F]/60 shadow-sm"
      : "border-[#D5DDE5] shadow-[0_1px_3px_rgba(15,23,42,0.04)] hover:border-[#9BD8BA]"
  }`;
}

export const MATCH_CARD_SUMMARY_CLASS =
  "cursor-pointer px-4 py-3.5 transition-colors hover:bg-[#F6F8F7]/80 active:bg-[#EFF4F2]";

export const MATCH_CARD_EXPANDED_BODY_CLASS =
  "border-t border-[#D5DDE5] bg-[#F6F8F7] px-3 sm:px-4 py-4";
