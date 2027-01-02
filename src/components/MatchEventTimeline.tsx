"use client";

import React, { useMemo } from "react";
import { Zap } from "lucide-react";
import { MatchEvent } from "@/types";
import { EVENT_TYPE_META, formatMinuteLabel } from "@/lib/priceEngine";

export interface MatchEventTimelineProps {
  events: MatchEvent[];
  selectedEventId?: string | null;
  onSelectEvent?: (event: MatchEvent) => void;
  variant?: "FEED" | "CHIPS" | "BOTH";
  theme?: "light" | "dark";
  title?: string;
  subtitle?: string;
  emptyText?: string;
}

const MatchEventTimeline = React.memo(function MatchEventTimeline({
  events,
  selectedEventId = null,
  onSelectEvent,
  variant = "FEED",
  theme = "light",
  title = "실시간 경기 이벤트 타임라인 (0'~90')",
  subtitle,
  emptyText = "현재까지 기록된 주요 경기 이벤트 마커가 없습니다.",
}: MatchEventTimelineProps) {
  const isDark = theme === "dark";
  const sortedAsc = useMemo(
    () =>
      [...(events ?? [])].sort(
        (a, b) => a.minute - b.minute || (a.extraMinute ?? 0) - (b.extraMinute ?? 0)
      ),
    [events]
  );
  const sortedDesc = useMemo(
    () => (variant === "CHIPS" ? [] : [...sortedAsc].reverse()),
    [sortedAsc, variant]
  );

  const resolvedSubtitle =
    subtitle ??
    (onSelectEvent ? "터치 시 해당 시점 시세 포커스" : "단일 이벤트 배열(SSOT) 연동");

  return (
    <div
      className={`rounded-xl border p-2.5 ${
        isDark
          ? "border-[#1E293B] bg-[#131A26]"
          : "border-[#D5DDE5] bg-[#FFFFFF]"
      }`}
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Zap className="h-3.5 w-3.5 text-[#00985F]" />
          <span
            className={`text-[12px] font-extrabold ${
              isDark ? "text-slate-100" : "text-[#0F172A]"
            }`}
          >
            {title}
          </span>
          {sortedAsc.length > 0 && (
            <span className="rounded-full border border-[#6EE7B7] bg-[#ECFDF5] px-1.5 py-0.5 font-sans tabular-nums text-[12px] font-extrabold text-[#007A4D]">
              {sortedAsc.length}건
            </span>
          )}
        </div>
        {resolvedSubtitle !== "" && (
          <span
            className={`text-[12px] font-semibold ${
              isDark ? "text-slate-400" : "text-[#475569]"
            }`}
          >
            {resolvedSubtitle}
          </span>
        )}
      </div>

      {sortedAsc.length === 0 ? (
        <p
          className={`py-1.5 text-[12px] font-semibold ${
            isDark ? "text-slate-500" : "text-[#475569]"
          }`}
        >
          {emptyText}
        </p>
      ) : (
        <div className="space-y-2">
          {(variant === "CHIPS" || variant === "BOTH") && (
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
              {sortedAsc.map((ev) => {
                const cfg = EVENT_TYPE_META[ev.type] ?? EVENT_TYPE_META.GOAL;
                const isSelected = selectedEventId === ev.id;
                const impact = ev.priceImpactPercent;

                return (
                  <button
                    key={ev.id}
                    type="button"
                    onClick={() => onSelectEvent?.(ev)}
                    className={`flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-bold transition ${
                      isSelected
                        ? isDark
                          ? "border-[#00985F] bg-[#00985F]/20 text-white shadow-sm"
                          : "border-[#00985F] bg-[#00985F] text-white shadow-sm scale-[1.02]"
                        : isDark
                        ? "border-[#1E293B] bg-[#0B0F17] text-slate-300 hover:border-slate-600"
                        : `${cfg.chipBg} ${cfg.chipText} ${cfg.chipBorder} hover:opacity-90`
                    }`}
                  >
                    <span className="font-sans tabular-nums text-[12px] opacity-90">
                      {formatMinuteLabel(ev.minute, ev.extraMinute)}
                    </span>
                    <span>{cfg.icon}</span>
                    <span>{cfg.shortTitle}</span>
                    <span
                      className={`font-sans tabular-nums text-[12px] font-extrabold ${
                        isSelected
                          ? "text-white"
                          : isDark
                          ? impact > 0
                            ? "text-[#00985F]"
                            : impact < 0
                            ? "text-[#E11D48]"
                            : "text-[#64748B]"
                          : ""
                      }`}
                    >
                      {impact > 0 ? "+" : ""}
                      {impact.toFixed(1)}%
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {(variant === "FEED" || variant === "BOTH") && (
            <div className="space-y-1">
              {sortedDesc.map((ev) => {
                const cfg = EVENT_TYPE_META[ev.type] ?? EVENT_TYPE_META.GOAL;
                const isSelected = selectedEventId === ev.id;
                const impact = ev.priceImpactPercent;

                return (
                  <div
                    key={`row-${ev.id}`}
                    role={onSelectEvent ? "button" : undefined}
                    tabIndex={onSelectEvent ? 0 : undefined}
                    onClick={() => onSelectEvent?.(ev)}
                    onKeyDown={(e) => {
                      if (
                        onSelectEvent &&
                        (e.key === "Enter" || e.key === " ")
                      ) {
                        e.preventDefault();
                        onSelectEvent(ev);
                      }
                    }}
                    className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition ${
                      onSelectEvent ? "cursor-pointer" : ""
                    } ${
                      isSelected
                        ? "border-[#00985F] bg-[#ECFDF5]"
                        : "border-[#D5DDE5] bg-[#FFFFFF] hover:border-[#00985F]/50"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="min-w-8 shrink-0 font-mono text-[12px] font-bold text-[#007A4D] tabular-nums">
                        {formatMinuteLabel(ev.minute, ev.extraMinute)}
                      </span>
                      <span className="shrink-0 text-xs">{cfg.icon}</span>
                      <span className="truncate text-[12px] font-semibold text-[#0F172A]">
                        {ev.description}
                      </span>
                    </div>
                    <span
                      className={`shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[12px] font-extrabold tabular-nums ${cfg.badgeStyle}`}
                    >
                      {impact > 0 ? "+" : ""}
                      {impact.toFixed(1)}%
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

export default MatchEventTimeline;
