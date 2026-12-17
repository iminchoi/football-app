"use client";

import React from "react";
import { AlertCircle, RefreshCw } from "lucide-react";
import type { LeagueDetail, LeagueRankingEntry, LeagueStatus } from "@/lib/leagues";
import LeagueBadgePill from "./LeagueBadgePill";
import {
  formatLeagueClockTime,
  formatLeagueDateTime,
  formatLeaguePoints,
  formatLeagueReturnPct,
  getLeagueReturnToneClass,
} from "./leagueUiHelpers";

interface LeagueLeaderboardProps {
  league: LeagueDetail;
  /** Client-derived lifecycle status (may reach `ENDED` before the next fetch). */
  status: LeagueStatus;
  /** True while the page polls every `LIVE_SCORE_REFRESH_MS`. */
  isPolling: boolean;
  isRefreshing: boolean;
  refreshError: string | null;
  onRefresh: () => void;
}

function MemberTags({ entry }: { entry: LeagueRankingEntry }) {
  return (
    <>
      {entry.isOwner && (
        <span className="shrink-0 rounded-md border border-[#6EE7B7] bg-[#ECFDF5] px-1.5 py-0.5 text-[12px] font-extrabold leading-none text-[#007A4D]">
          방장
        </span>
      )}
      {entry.isSelf && (
        <span className="shrink-0 rounded-md border border-[#D5DDE5] bg-[#EFF4F2] px-1.5 py-0.5 text-[12px] font-extrabold leading-none text-[#0F172A]">
          나
        </span>
      )}
    </>
  );
}

function RankedRow({ entry }: { entry: LeagueRankingEntry }) {
  const rank = entry.rank ?? 0;
  return (
    <li
      className={`grid grid-cols-[56px_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-0.5 px-1 py-3 ${
        entry.isSelf ? "rounded-xl bg-[#F6F8F7]" : ""
      }`}
    >
      <div className="row-span-2 flex justify-center">
        {rank >= 1 && rank <= 3 ? (
          <LeagueBadgePill rank={rank} />
        ) : (
          <span className="font-mono text-[18px] font-black tabular-nums tracking-[-0.03em] text-[#0F172A]">
            {rank}
          </span>
        )}
      </div>
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-[14px] font-extrabold text-[#0F172A]">
          {entry.nickname}
        </span>
        <MemberTags entry={entry} />
      </div>
      <span className="whitespace-nowrap text-right font-mono text-[15px] font-black tabular-nums tracking-[-0.03em] text-[#0F172A]">
        {formatLeaguePoints(entry.totalValue)}
      </span>
      <span className="truncate whitespace-nowrap text-[12px] font-semibold text-[#475569] tabular-nums">
        현금 {formatLeaguePoints(entry.cashBalance)} · 보유{" "}
        {formatLeaguePoints(entry.holdingsValue)}
      </span>
      <span
        className={`whitespace-nowrap text-right font-mono text-[13px] font-black tabular-nums ${getLeagueReturnToneClass(entry.returnPct)}`}
      >
        {formatLeagueReturnPct(entry.returnPct)}
      </span>
    </li>
  );
}

function UnrankedRow({ entry }: { entry: LeagueRankingEntry }) {
  return (
    <li className="flex items-center justify-between gap-2.5 px-1 py-2.5">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-[14px] font-bold text-[#0F172A]">
          {entry.nickname}
        </span>
        <MemberTags entry={entry} />
      </div>
      <span className="shrink-0 whitespace-nowrap font-mono text-[13px] font-extrabold tabular-nums text-[#475569]">
        {formatLeaguePoints(entry.totalValue)}
      </span>
    </li>
  );
}

/**
 * Ranking table for `/leagues/[id]`: ranked members (first fill done) in rank
 * order, then members without a fill under a separate "거래 없음" heading.
 */
export default function LeagueLeaderboard({
  league,
  status,
  isPolling,
  isRefreshing,
  refreshError,
  onRefresh,
}: LeagueLeaderboardProps) {
  const isFinal = league.isFinalized;
  const isEndedPending = !isFinal && status === "ENDED";
  const canRefresh = !isFinal && status !== "RECRUITING";

  const header = isFinal
    ? {
        label: "최종 순위",
        className: "border-[#CBD5E1] bg-[#F6F8F7] text-[#0F172A]",
        note: league.finalizedAt
          ? `확정 ${formatLeagueDateTime(league.finalizedAt)}`
          : null,
      }
    : isEndedPending
    ? {
        label: "최종 순위 집계 중",
        className: "border-[#CBD5E1] bg-[#F6F8F7] text-[#475569]",
        note: null,
      }
    : status === "RECRUITING"
    ? {
        label: "모집 중",
        className: "border-[#D5DDE5] bg-[#EFF4F2] text-[#0F172A]",
        note: "리그 시작 후 집계",
      }
    : {
        label: "실시간 순위",
        className: "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]",
        note: `${formatLeagueClockTime(league.rankingAsOf)} 기준`,
      };

  const rankedEmptyText = isFinal || isEndedPending
    ? "거래한 참여자가 없어 순위가 없습니다."
    : status === "RECRUITING"
    ? "리그가 시작되면 첫 체결부터 순위가 집계됩니다."
    : "아직 체결한 참여자가 없습니다. 첫 체결이 생기면 순위가 표시됩니다.";
  const hasAnyMember =
    league.rankings.length + league.unrankedMembers.length > 0;

  return (
    <section
      aria-labelledby="league-leaderboard-title"
      className="space-y-3 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2
            id="league-leaderboard-title"
            className="text-[15px] font-black text-[#0F172A]"
          >
            순위표
          </h2>
          <span
            className={`whitespace-nowrap rounded-md border px-2 py-0.5 text-[12px] font-extrabold ${header.className}`}
          >
            {header.label}
          </span>
          {header.note && (
            <span className="whitespace-nowrap text-[12px] font-semibold text-[#475569] tabular-nums">
              {header.note}
            </span>
          )}
        </div>
        {canRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            aria-busy={isRefreshing}
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] px-2.5 py-1 text-[12px] font-bold text-[#475569] transition hover:border-[#00985F] hover:text-[#007A4D]"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            <span>새로고침</span>
          </button>
        )}
      </div>

      {isPolling && (
        <p className="flex items-center gap-1.5 text-[12px] font-semibold text-[#007A4D]">
          <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[#00985F]" aria-hidden="true" />
          <span>경기 진행 중 · 1분마다 자동 갱신</span>
        </p>
      )}

      {refreshError && (
        <p
          role="alert"
          className="flex items-start gap-1.5 text-[12px] font-bold text-[#BE123C]"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{refreshError}</span>
        </p>
      )}

      {!hasAnyMember ? (
        <div className="rounded-xl border border-dashed border-[#D5DDE5] bg-[#F6F8F7] px-4 py-6 text-center text-[13px] font-bold text-[#475569]">
          참여자가 없습니다.
        </div>
      ) : (
        <>
          {league.rankings.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#D5DDE5] bg-[#F6F8F7] px-4 py-5 text-center text-[13px] font-bold text-[#475569]">
              {rankedEmptyText}
            </div>
          ) : (
            <ol aria-label="순위권" className="divide-y divide-[#EFF4F2]">
              {league.rankings.map((entry) => (
                <RankedRow key={entry.userId} entry={entry} />
              ))}
            </ol>
          )}

          {league.unrankedMembers.length > 0 && (
            <div className="space-y-1.5 border-t border-[#D5DDE5] pt-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                <h3 className="text-[13px] font-black text-[#0F172A]">
                  거래 없음 ({league.unrankedMembers.length}명)
                </h3>
                <p className="text-[12px] font-medium text-[#475569]">
                  {isFinal || isEndedPending
                    ? "거래 기록 없음"
                    : "첫 체결 후 순위에 반영됩니다"}
                </p>
              </div>
              <ul className="divide-y divide-[#EFF4F2]">
                {league.unrankedMembers.map((entry) => (
                  <UnrankedRow key={entry.userId} entry={entry} />
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  );
}
