"use client";

import React, { useState } from "react";
import {
  ShieldAlert,
  Coins,
  Flame,
  RotateCcw,
  X,
  CheckCircle2,
} from "lucide-react";
import { useTradeStore, roundToTen } from "@/store/useTradeStore";
import { PRICE_LIMIT_PERCENT, WEIGHTS } from "@/lib/weights";
import { formatPlayerDisplayName } from "@/lib/playerDisplayName";
import { ChartEventType } from "@/types";

interface AdminDebugMenuProps {
  onClose: () => void;
}

/**
 * Light-themed Admin Debug & Event Controller anchored to the top header ADMIN badge.
 * Strict security isolation: callers must only render when `user.role === "admin"`
 * AND `process.env.NODE_ENV !== "production"`.
 */
export function AdminDebugMenu({ onClose }: AdminDebugMenuProps) {
  const isAdmin = useTradeStore((s) => s.user?.role === "admin");
  const players = useTradeStore((s) => s.players);
  const holdings = useTradeStore((s) => s.holdings);
  const addAdminCash = useTradeStore((s) => s.addAdminCash);
  const triggerForceGoalEvent = useTradeStore((s) => s.triggerForceGoalEvent);
  const triggerMatchEvent = useTradeStore((s) => s.triggerMatchEvent);
  const resetAll = useTradeStore((s) => s.resetAll);

  const [targetPlayerId, setTargetPlayerId] = useState<string>("");
  const [statusLog, setStatusLog] = useState<string | null>(null);

  if (!isAdmin || process.env.NODE_ENV === "production") {
    return null;
  }

  const handleChargeOneMillion = () => {
    const { added, nextCash } = addAdminCash(1000000);
    setStatusLog(
      `+${added.toLocaleString()}P 충전 완료 (보유: ${nextCash.toLocaleString()}P)`
    );
  };

  const handleForceGoal = () => {
    const res = triggerForceGoalEvent(targetPlayerId || undefined);
    if (!res) {
      setStatusLog("이벤트를 발생시킬 모의 경기 선수가 없습니다.");
      return;
    }
    if (res.capped) {
      setStatusLog(
        `${formatPlayerDisplayName(res.player, "full")} 상한가(+${PRICE_LIMIT_PERCENT}% · ${res.nextPrice.toLocaleString()}P) 도달 · 득점 및 스코어 반영`
      );
      return;
    }
    setStatusLog(
      `⚽ ${formatPlayerDisplayName(res.player, "full")} 득점 반영: ${res.prevPrice.toLocaleString()}P → ${res.nextPrice.toLocaleString()}P (+${res.ratePct.toFixed(1)}%)`
    );
  };

  const handleTriggerSpecificEvent = (
    eventType: ChartEventType,
    label: string
  ) => {
    const res = triggerMatchEvent(targetPlayerId || undefined, eventType);
    if (!res) {
      setStatusLog("이벤트를 발생시킬 선수가 없습니다.");
      return;
    }
    const sign = res.ratePct >= 0 ? "+" : "";
    setStatusLog(
      `${label} · ${formatPlayerDisplayName(res.player, "full")}: ${res.prevPrice.toLocaleString()}P → ${res.nextPrice.toLocaleString()}P (${sign}${res.ratePct.toFixed(1)}%)`
    );
  };

  const handleFullReset = () => {
    if (
      window.confirm(
        "[ADMIN] 로컬 스토리지 데이터(보유 선수, 거래 내역, 시세, 보유 포인트)를 모두 초기 상태로 초기화하시겠습니까?"
      )
    ) {
      resetAll();
      setStatusLog("로컬 데이터 전체 초기화 완료 (100,000P 리셋)");
    }
  };

  return (
    <div
      role="dialog"
      aria-label="관리자 디버그 도구"
      className="w-[340px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-4 text-[#0F172A] shadow-xl animate-fadeIn"
    >
      <div className="flex items-center justify-between border-b border-[#D5DDE5] pb-3">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded-md bg-[#E11D48] px-2 py-0.5 text-[11px] font-black tracking-wide text-white">
            <ShieldAlert className="h-3.5 w-3.5" />
            ADMIN
          </span>
          <span className="text-[13px] font-extrabold text-[#0F172A]">
            디버그 & 이벤트 컨트롤러
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="관리자 도구 닫기"
          className="rounded-lg p-1 text-[#475569] transition hover:bg-[#EFF4F2] hover:text-[#0F172A]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Target Player Selector */}
      <div className="mt-3">
        <label className="mb-1.5 block text-[12px] font-bold text-[#475569]">
          이벤트 대상 선수 (선택사항)
        </label>
        <select
          value={targetPlayerId}
          onChange={(e) => setTargetPlayerId(e.target.value)}
          className="w-full rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3 py-2 text-[13px] font-semibold text-[#0F172A] focus:border-[#00985F] focus:bg-white focus:outline-none"
        >
          <option value="">자동 선택 (보유 선수 · 미상한가 우선)</option>
          {players.filter((p) => !p.pricedMatchId).map((p) => {
            const owned = holdings[p.id]?.quantity ?? 0;
            const base = roundToTen(p.basePrice ?? p.initialPrice ?? 10000);
            const isAtCap =
              p.currentPrice >= roundToTen(base * (1 + WEIGHTS.CAP_LIMIT));
            return (
              <option key={p.id} value={p.id}>
                {formatPlayerDisplayName(p, "full")} ({p.teamShort}) ·{" "}
                {p.currentPrice.toLocaleString()}P
                {owned > 0 ? ` [보유 ${owned}주]` : ""}
                {isAtCap ? " [상한가]" : ""}
              </option>
            );
          })}
        </select>
      </div>

      {/* Match Event Simulator */}
      <div className="mt-3">
        <span className="mb-1.5 block text-[12px] font-bold text-[#475569]">
          실시간 경기 이벤트 강제 발생
        </span>
        <div className="grid grid-cols-4 gap-1.5">
          {(
            [
              { type: "GOAL", label: "⚽ 득점" },
              { type: "ASSIST", label: "🅰️ 도움" },
              { type: "SAVE", label: "🧤 선방" },
              { type: "YELLOW_CARD", label: "🟨 경고" },
            ] as { type: ChartEventType; label: string }[]
          ).map((ev) => (
            <button
              key={ev.type}
              type="button"
              onClick={() => handleTriggerSpecificEvent(ev.type, ev.label)}
              className="rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] py-2 text-[12px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:bg-[#ECFDF5] active:scale-95"
            >
              {ev.label}
            </button>
          ))}
        </div>
      </div>

      {/* 3 Primary Admin Actions */}
      <div className="mt-3 space-y-2">
        <button
          type="button"
          onClick={handleChargeOneMillion}
          className="flex w-full items-center justify-between rounded-xl bg-[#00985F] px-3.5 py-2.5 text-[13px] font-extrabold text-white shadow-sm transition hover:bg-[#007A4D] active:scale-[0.99]"
        >
          <span className="flex items-center gap-1.5">
            <Coins className="h-4 w-4" />
            <span>포인트 100만 P 충전</span>
          </span>
          <span className="font-mono text-[12px] tabular-nums opacity-95">
            +1,000,000P
          </span>
        </button>

        <button
          type="button"
          onClick={handleForceGoal}
          className="flex w-full items-center justify-between rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-[13px] font-extrabold text-amber-950 transition hover:bg-amber-100 active:scale-[0.99]"
        >
          <span className="flex items-center gap-1.5">
            <Flame className="h-4 w-4 text-amber-600" />
            <span>임의 골 이벤트 발생</span>
          </span>
          <span className="text-[12px] font-bold text-amber-800">시세 급등</span>
        </button>

        <button
          type="button"
          onClick={handleFullReset}
          className="flex w-full items-center justify-between rounded-xl border border-[#FDA4AF] bg-[#FFF1F2] px-3.5 py-2.5 text-[13px] font-extrabold text-[#BE123C] transition hover:bg-[#E11D48] hover:text-white active:scale-[0.99]"
        >
          <span className="flex items-center gap-1.5">
            <RotateCcw className="h-4 w-4" />
            <span>로컬 데이터 전체 초기화</span>
          </span>
          <span className="font-mono text-[12px]">RESET</span>
        </button>
      </div>

      {statusLog && (
        <div className="mt-3 flex items-start gap-2 rounded-xl border border-[#6EE7B7] bg-[#ECFDF5] px-3 py-2 text-[12px] font-bold text-[#007A4D]">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#00985F]" />
          <span className="leading-snug">{statusLog}</span>
        </div>
      )}
    </div>
  );
}

/**
 * Legacy default export retained as no-op because Admin tools are now docked
 * directly inside the TopAssetHeader ADMIN badge dropdown.
 */
export default function AdminPanel() {
  return null;
}
