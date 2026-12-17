"use client";

import React, { useEffect, useRef, useState } from "react";
import { Check, Copy, Download, Loader2, Trophy } from "lucide-react";
import type { LeagueRankingEntry } from "@/lib/leagues";
import LeagueBadgePill from "./LeagueBadgePill";
import {
  buildLeagueResultSummaryText,
  copyTextToClipboard,
  formatCompetitionLabels,
  formatLeagueDateTime,
  formatLeaguePoints,
  formatLeagueReturnPct,
  getLeagueResultHighlights,
  getLeagueReturnToneClass,
  type LeagueResultSource,
} from "./leagueUiHelpers";
import {
  buildLeagueResultCardFileName,
  downloadBlob,
  renderLeagueResultCardPng,
} from "./leagueResultCardCanvas";

const PODIUM_SLOTS = [1, 2, 3] as const;
const FEEDBACK_MS = 2000;

type ActionFeedback = "copied" | "copy_failed" | "saved" | "save_failed";

function RankMark({ rank }: { rank: number | null }) {
  if (rank === null) {
    return (
      <span className="text-[13px] font-extrabold text-[#475569]">거래 없음</span>
    );
  }
  if (rank <= PODIUM_SLOTS.length) return <LeagueBadgePill rank={rank} size="md" />;
  return (
    <span className="font-mono text-[20px] font-black tabular-nums tracking-[-0.03em] text-[#0F172A]">
      {rank}위
    </span>
  );
}

function PodiumRow({
  rank,
  entry,
}: {
  rank: number;
  entry: LeagueRankingEntry | undefined;
}) {
  const isWinner = rank === 1 && entry !== undefined;
  return (
    <li
      className={`grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 rounded-xl border px-3 py-2.5 ${
        isWinner
          ? "border-[#6EE7B7] bg-[#ECFDF5]"
          : "border-[#D5DDE5] bg-[#F6F8F7]"
      }`}
    >
      <LeagueBadgePill rank={rank} />
      {entry ? (
        <>
          <span className="truncate text-[14px] font-extrabold text-[#0F172A]">
            {entry.nickname}
            {entry.isSelf && (
              <span className="ml-1 text-[12px] font-bold text-[#475569]">(나)</span>
            )}
          </span>
          <span className="flex flex-col items-end">
            <span className="whitespace-nowrap font-mono text-[15px] font-black tabular-nums tracking-[-0.03em] text-[#0F172A]">
              {formatLeaguePoints(entry.totalValue)}
            </span>
            <span
              className={`whitespace-nowrap font-mono text-[12px] font-black tabular-nums ${getLeagueReturnToneClass(entry.returnPct)}`}
            >
              {formatLeagueReturnPct(entry.returnPct)}
            </span>
          </span>
        </>
      ) : (
        <span className="col-span-2 text-[13px] font-bold text-[#475569]">
          해당 없음
        </span>
      )}
    </li>
  );
}

/**
 * Final result card for an ended league. Every figure comes from the stored
 * `final_*` values returned by `GET /api/leagues/[id]` once finalized.
 */
export default function LeagueResultCard({ detail }: { detail: LeagueResultSource }) {
  const { podium, self, rankedCount, participantCount } =
    getLeagueResultHighlights(detail);
  const compLabels = formatCompetitionLabels(detail.competitionScope);

  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [liveStatusText, setLiveStatusText] = useState("");
  const feedbackTimerRef = useRef<number | null>(null);
  const repeatToggleRef = useRef(false);
  const savingRef = useRef(false);

  useEffect(
    () => () => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
    },
    []
  );

  /** Show button feedback and announce it; a trailing NBSP toggles so VoiceOver repeats identical text. */
  const announce = (next: ActionFeedback, message: string) => {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
    }
    repeatToggleRef.current = !repeatToggleRef.current;
    setFeedback(next);
    setLiveStatusText(`${message}${repeatToggleRef.current ? " " : ""}`);
    feedbackTimerRef.current = window.setTimeout(() => {
      setFeedback(null);
      feedbackTimerRef.current = null;
    }, FEEDBACK_MS);
  };

  const handleCopySummary = async () => {
    const ok = await copyTextToClipboard(buildLeagueResultSummaryText(detail));
    if (ok) announce("copied", "결과 요약이 복사되었습니다");
    else announce("copy_failed", "결과 요약을 복사하지 못했습니다");
  };

  const handleSavePng = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setIsSaving(true);
    try {
      const blob = await renderLeagueResultCardPng(detail);
      downloadBlob(blob, buildLeagueResultCardFileName(detail));
      announce("saved", "결과 카드 이미지를 저장했습니다");
    } catch {
      announce("save_failed", "결과 카드 이미지를 만들지 못했습니다");
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  };

  return (
    <section
      aria-labelledby="league-result-title"
      className="space-y-4 rounded-2xl border border-[#6EE7B7] bg-[#FFFFFF] p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]">
            <Trophy className="h-4 w-4" aria-hidden="true" />
          </span>
          <h2
            id="league-result-title"
            className="text-[16px] font-black tracking-[-0.02em] text-[#0F172A]"
          >
            최종 결과
          </h2>
        </div>
        {detail.finalizedAt && (
          <span className="whitespace-nowrap text-[12px] font-bold text-[#475569] tabular-nums">
            확정 {formatLeagueDateTime(detail.finalizedAt)}
          </span>
        )}
      </div>

      <div className="space-y-1">
        <p className="break-words text-[18px] font-black tracking-[-0.02em] text-[#0F172A]">
          {detail.name}
        </p>
        <p className="text-[12px] font-semibold text-[#475569] tabular-nums">
          {formatLeagueDateTime(detail.startsAt)} ~ {formatLeagueDateTime(detail.endsAt)}
        </p>
        <p className="text-[12px] font-semibold text-[#475569]">
          {compLabels.join(" · ")}
        </p>
        <p className="text-[12px] font-extrabold text-[#0F172A] tabular-nums">
          참여 {participantCount}명 · 순위권 {rankedCount}명
        </p>
      </div>

      {podium.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[#D5DDE5] bg-[#F6F8F7] px-4 py-5 text-center text-[13px] font-bold text-[#475569]">
          거래한 참여자가 없어 순위가 없습니다
        </div>
      ) : (
        <ol className="space-y-2" aria-label="상위 3명">
          {PODIUM_SLOTS.map((rank) => (
            <PodiumRow
              key={rank}
              rank={rank}
              entry={podium.find((entry) => entry.rank === rank)}
            />
          ))}
        </ol>
      )}

      {self && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-[#00985F] bg-[#ECFDF5] px-3.5 py-3">
          <div className="min-w-0 space-y-1">
            <span className="block text-[12px] font-extrabold text-[#007A4D]">
              내 최종 결과
            </span>
            <RankMark rank={self.rank} />
          </div>
          <div className="flex shrink-0 flex-col items-end">
            <span className="whitespace-nowrap font-mono text-[16px] font-black tabular-nums tracking-[-0.03em] text-[#0F172A]">
              {formatLeaguePoints(self.totalValue)}
            </span>
            {self.rank !== null && (
              <span
                className={`whitespace-nowrap font-mono text-[13px] font-black tabular-nums ${getLeagueReturnToneClass(self.returnPct)}`}
              >
                {formatLeagueReturnPct(self.returnPct)}
              </span>
            )}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <button
          type="button"
          onClick={() => void handleCopySummary()}
          className="inline-flex h-10 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-3 text-[13px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:text-[#007A4D]"
        >
          {feedback === "copied" ? (
            <>
              <Check className="h-4 w-4 text-[#00985F]" aria-hidden="true" />
              <span className="text-[#007A4D]">복사됨</span>
            </>
          ) : feedback === "copy_failed" ? (
            <>
              <Copy className="h-4 w-4 text-[#BE123C]" aria-hidden="true" />
              <span className="text-[#BE123C]">복사 실패</span>
            </>
          ) : (
            <>
              <Copy className="h-4 w-4" aria-hidden="true" />
              <span>결과 요약 복사</span>
            </>
          )}
        </button>
        <button
          type="button"
          aria-busy={isSaving}
          onClick={() => void handleSavePng()}
          className="inline-flex h-10 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-[#00985F] px-3 text-[13px] font-extrabold text-white transition hover:bg-[#007A4D]"
        >
          {isSaving ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : feedback === "saved" ? (
            <Check className="h-4 w-4" aria-hidden="true" />
          ) : (
            <Download className="h-4 w-4" aria-hidden="true" />
          )}
          <span>
            {feedback === "saved"
              ? "저장됨"
              : feedback === "save_failed"
              ? "저장 실패"
              : "이미지 저장 (PNG)"}
          </span>
        </button>
      </div>

      <span className="sr-only" role="status" aria-live="polite">
        {liveStatusText}
      </span>
    </section>
  );
}
