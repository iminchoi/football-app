import React from "react";
import Link from "next/link";
import { Trophy } from "lucide-react";
import { LEAGUE_BADGE_MAX_RANK, type UserBadgeItem } from "@/lib/leagues";
import {
  formatLeagueDateTime,
  formatLeagueReturnPct,
  getLeagueBadgeMeta,
  getLeagueReturnToneClass,
} from "./leagueUiHelpers";

interface LeagueBadgePillProps {
  rank: number | null | undefined;
  size?: "sm" | "md";
}

/** Top-3 league badge (`1위`/`2위`/`3위`); renders nothing for other ranks. */
export default function LeagueBadgePill({ rank, size = "sm" }: LeagueBadgePillProps) {
  const meta = getLeagueBadgeMeta(rank);
  if (!meta) return null;
  const sizeClass =
    size === "md" ? "h-7 gap-1 px-2.5 text-[13px]" : "h-6 gap-1 px-2 text-[12px]";
  const iconClass = size === "md" ? "h-3.5 w-3.5" : "h-3 w-3";

  return (
    <span
      className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-md border font-black tabular-nums tracking-[-0.03em] ${sizeClass} ${meta.className}`}
    >
      <Trophy className={`${iconClass} shrink-0`} aria-hidden="true" />
      <span aria-hidden="true">{meta.label}</span>
      <span className="sr-only">{meta.ariaLabel}</span>
    </span>
  );
}

interface LeagueBadgeStripProps {
  badges: UserBadgeItem[];
}

/** Horizontal strip of earned badges; each item links to its league result. */
export function LeagueBadgeStrip({ badges }: LeagueBadgeStripProps) {
  if (badges.length === 0) return null;
  return (
    <ul className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
      {badges.map((badge) => (
        <li key={badge.id} className="shrink-0">
          <Link
            href={`/leagues/${encodeURIComponent(badge.leagueId)}`}
            className="flex w-[216px] flex-col gap-2 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] p-3 transition hover:border-[#00985F]"
          >
            <span className="flex items-center justify-between gap-2">
              <LeagueBadgePill rank={badge.rank} />
              {badge.finalReturnPct !== null && (
                <span
                  className={`whitespace-nowrap font-mono text-[13px] font-black tabular-nums tracking-[-0.03em] ${getLeagueReturnToneClass(badge.finalReturnPct)}`}
                >
                  {formatLeagueReturnPct(badge.finalReturnPct)}
                </span>
              )}
            </span>
            <span className="truncate text-[14px] font-extrabold text-[#0F172A]">
              {badge.leagueName}
            </span>
            <span className="text-[12px] font-semibold text-[#475569] tabular-nums">
              종료 {formatLeagueDateTime(badge.endsAt)}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

interface LeagueBadgeSummaryProps {
  badges: UserBadgeItem[];
}

/** Compact per-rank badge counts (e.g. `1위 ×2 · 3위 ×1`). */
export function LeagueBadgeSummary({ badges }: LeagueBadgeSummaryProps) {
  const counts = Array.from({ length: LEAGUE_BADGE_MAX_RANK }, (_, index) => ({
    rank: index + 1,
    count: badges.filter((badge) => badge.rank === index + 1).length,
  })).filter((entry) => entry.count > 0);
  if (counts.length === 0) return null;

  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <span className="text-[12px] font-bold text-[#475569]">획득 배지</span>
      {counts.map((entry) => (
        <span key={entry.rank} className="inline-flex items-center gap-1">
          <LeagueBadgePill rank={entry.rank} />
          <span className="font-mono text-[12px] font-black text-[#0F172A] tabular-nums">
            ×{entry.count}
          </span>
        </span>
      ))}
    </span>
  );
}
