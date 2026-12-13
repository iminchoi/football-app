"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  X,
  Search,
  Check,
  Trash2,
  ShieldCheck,
  ShoppingBag,
} from "lucide-react";
import { Player, PositionLine, getPositionLine } from "@/types";
import {
  formatPlayerDisplayName,
  matchesPlayerSearchQuery,
} from "@/lib/playerDisplayName";
import {
  getPositionKoreanFullLabel,
  getPositionKoreanLabel,
} from "@/lib/positionLabel";
import { type SquadFormationSlot } from "@/lib/squadFeed";
import PlayerAvatar from "@/components/PlayerAvatar";

export interface OwnedSquadCandidate {
  player: Player;
  quantity: number;
  avgBuyPrice: number;
}

interface SquadPlayerPickerModalProps {
  isOpen: boolean;
  activeSlot: SquadFormationSlot | null;
  currentSlotPlayerId: string | null;
  assignedSlotLabelByPlayerId: Readonly<Record<string, string>>;
  ownedPlayers: readonly OwnedSquadCandidate[];
  onSelectPlayer: (playerId: string) => void;
  onClearSlot: () => void;
  onClose: () => void;
  onGoToMarket: () => void;
}

type LineFilter = "ALL" | PositionLine;

export default function SquadPlayerPickerModal({
  isOpen,
  activeSlot,
  currentSlotPlayerId,
  assignedSlotLabelByPlayerId,
  ownedPlayers,
  onSelectPlayer,
  onClearSlot,
  onClose,
  onGoToMarket,
}: SquadPlayerPickerModalProps) {
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [lineFilter, setLineFilter] = useState<LineFilter>("ALL");

  // Reset search & default filter whenever a new slot is opened
  useEffect(() => {
    if (!isOpen || !activeSlot) return;
    setSearchQuery("");
    setLineFilter("ALL");
  }, [isOpen, activeSlot]);

  // Close on Escape
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  const currentAssignedCandidate = useMemo(
    () =>
      currentSlotPlayerId
        ? ownedPlayers.find((c) => c.player.id === currentSlotPlayerId) ?? null
        : null,
    [currentSlotPlayerId, ownedPlayers]
  );

  const filteredCandidates = useMemo(() => {
    if (!activeSlot) return [];
    const q = searchQuery.trim().toLowerCase();

    return ownedPlayers
      .filter((item) => {
        if (
          lineFilter !== "ALL" &&
          getPositionLine(item.player.position) !== lineFilter
        ) {
          return false;
        }
        if (!q) return true;
        return (
          matchesPlayerSearchQuery(item.player, q) ||
          item.player.position.toLowerCase().includes(q) ||
          getPositionKoreanLabel(item.player.position).toLowerCase().includes(q) ||
          getPositionKoreanFullLabel(item.player.position).toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        // 1. Current slot occupant first
        const aCurrent = a.player.id === currentSlotPlayerId ? 0 : 1;
        const bCurrent = b.player.id === currentSlotPlayerId ? 0 : 1;
        if (aCurrent !== bCurrent) return aCurrent - bCurrent;

        // 2. Unassigned candidates ahead of already-placed duplicates
        const aUsedElsewhere =
          Boolean(assignedSlotLabelByPlayerId[a.player.id]) &&
          a.player.id !== currentSlotPlayerId
            ? 1
            : 0;
        const bUsedElsewhere =
          Boolean(assignedSlotLabelByPlayerId[b.player.id]) &&
          b.player.id !== currentSlotPlayerId
            ? 1
            : 0;
        if (aUsedElsewhere !== bUsedElsewhere) {
          return aUsedElsewhere - bUsedElsewhere;
        }

        // 3. Natural position line match for clicked slot prioritized
        const aNatural =
          getPositionLine(a.player.position) === activeSlot.line ? 0 : 1;
        const bNatural =
          getPositionLine(b.player.position) === activeSlot.line ? 0 : 1;
        if (aNatural !== bNatural) return aNatural - bNatural;

        // 4. Higher share count first
        return b.quantity - a.quantity;
      });
  }, [
    activeSlot,
    ownedPlayers,
    lineFilter,
    searchQuery,
    currentSlotPlayerId,
    assignedSlotLabelByPlayerId,
  ]);

  if (!isOpen || !activeSlot) return null;

  const isGkSlot = activeSlot.line === "GK";

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 backdrop-blur-[2px] sm:items-center sm:p-4 animate-fadeIn"
      role="dialog"
      aria-modal="true"
      aria-label={`${activeSlot.label} 슬롯 보유 선수 선택`}
      onClick={onClose}
    >
      <div
        className="flex max-h-[85vh] w-full flex-col overflow-hidden rounded-t-3xl bg-white shadow-2xl sm:max-w-lg sm:rounded-2xl animate-slideUp"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#EFF4F2] px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span
                className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-black tracking-tight ${
                  isGkSlot
                    ? "bg-amber-100 text-amber-800"
                    : "bg-[#00985F] text-white"
                }`}
              >
                {getPositionKoreanLabel(activeSlot.label)}
              </span>
              <h2 className="text-sm font-black tracking-tight text-[#0F172A]">
                보유 선수 배치
              </h2>
              {isGkSlot && (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-bold text-amber-700">
                  <ShieldCheck className="h-3 w-3" />
                  골키퍼 필수
                </span>
              )}
            </div>
            <p className="mt-1 text-xs text-[#475569]">
              실제 보유 수량이 1주 이상인 선수만 선택할 수 있습니다. (중복 배치 불가)
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="닫기"
            className="rounded-lg p-1.5 text-[#475569] transition hover:bg-[#EFF4F2] hover:text-[#0F172A]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Current Slot Occupant Banner */}
        {currentAssignedCandidate && (
          <div className="flex items-center justify-between gap-2 border-b border-[#6EE7B7] bg-[#ECFDF5] px-5 py-2.5">
            <div className="flex items-center gap-2 min-w-0">
              <PlayerAvatar player={currentAssignedCandidate.player} size={28} />
              <div className="min-w-0">
                <span className="block truncate text-xs font-extrabold text-[#0F172A]">
                  현재 배치:{" "}
                  {formatPlayerDisplayName(
                    currentAssignedCandidate.player,
                    "full"
                  )}
                </span>
                <span className="text-xs font-semibold text-[#007A4D] tabular-nums">
                  {getPositionKoreanLabel(currentAssignedCandidate.player.position)} · 보유{" "}
                  {currentAssignedCandidate.quantity}주
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={onClearSlot}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[#FDA4AF] bg-[#FFFFFF] px-2.5 py-1.5 text-xs font-bold text-[#BE123C] transition hover:bg-[#FFF1F2]"
            >
              <Trash2 className="h-3.5 w-3.5" />
              슬롯 비우기
            </button>
          </div>
        )}

        {/* Search & Position Line Filters */}
        <div className="space-y-2.5 border-b border-[#D5DDE5] bg-[#EFF4F2] px-5 py-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#475569]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="보유 선수 이름, 팀명 또는 포지션 검색..."
              className="w-full rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] py-2 pl-9 pr-3 text-xs font-medium text-[#0F172A] placeholder:text-[#64748B] focus:border-[#00985F] focus:outline-none"
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1">
              {(
                [
                  { key: "ALL", label: "전체" },
                  { key: "GK", label: "골키퍼" },
                  { key: "DF", label: "수비수" },
                  { key: "MF", label: "미드필더" },
                  { key: "FW", label: "공격수" },
                ] as { key: LineFilter; label: string }[]
              ).map(({ key: lf, label }) => (
                <button
                  key={lf}
                  type="button"
                  onClick={() => setLineFilter(lf)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-bold transition ${
                    lineFilter === lf
                      ? "bg-[#00985F] text-white shadow-sm"
                      : "bg-[#FFFFFF] text-[#475569] border border-[#D5DDE5] hover:bg-[#F6F8F7] hover:text-[#0F172A]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="shrink-0 font-mono text-xs font-bold text-[#475569] tabular-nums">
              보유 {filteredCandidates.length}명
            </span>
          </div>
        </div>

        {/* Owned Players Scrollable List */}
        <div className="flex-1 overflow-y-auto px-4 py-3">
          {ownedPlayers.length === 0 ? (
            <div className="py-10 text-center">
              <p className="text-xs font-extrabold text-[#0F172A]">
                현재 보유 중인 선수가 없습니다.
              </p>
              <p className="mt-1 text-xs text-[#475569]">
                시세/차트에서 선수를 매수한 뒤 스쿼드 슬롯에 배치해보세요.
              </p>
              <button
                type="button"
                onClick={onGoToMarket}
                className="mt-3 inline-flex items-center gap-1.5 rounded-xl bg-[#00985F] px-3.5 py-2 text-xs font-extrabold text-white transition hover:bg-[#007A4D]"
              >
                <ShoppingBag className="h-3.5 w-3.5" />
                시세/차트에서 매수하기
              </button>
            </div>
          ) : filteredCandidates.length === 0 ? (
            <div className="py-10 text-center text-xs font-medium text-[#475569]">
              조건에 맞는 보유 선수가 없습니다.
            </div>
          ) : (
            <div className="space-y-1.5">
              {filteredCandidates.map(({ player, quantity }) => {
                const isCurrentSlotPlayer = player.id === currentSlotPlayerId;
                const otherSlotLabel =
                  !isCurrentSlotPlayer && assignedSlotLabelByPlayerId[player.id]
                    ? assignedSlotLabelByPlayerId[player.id]
                    : null;
                const isDuplicateBlocked = Boolean(otherSlotLabel);
                const playerLine = getPositionLine(player.position);
                const isNaturalFit = playerLine === activeSlot.line;

                return (
                  <button
                    key={player.id}
                    type="button"
                    disabled={isDuplicateBlocked}
                    onClick={() => onSelectPlayer(player.id)}
                    className={`flex w-full items-center justify-between gap-2.5 rounded-xl border px-3 py-2.5 text-left transition ${
                      isCurrentSlotPlayer
                        ? "border-[#00985F] bg-[#ECFDF5]"
                        : isDuplicateBlocked
                        ? "cursor-not-allowed border-[#D5DDE5] bg-[#F6F8F7] opacity-65"
                        : "border-[#D5DDE5] bg-[#FFFFFF] hover:border-[#00985F] hover:bg-[#ECFDF5]/40"
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <PlayerAvatar player={player} size={36} />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-xs font-extrabold text-[#0F172A]">
                            {formatPlayerDisplayName(player, "full")}
                          </span>
                          <span
                            className={`rounded px-1.5 py-0.5 text-xs font-bold ${
                              playerLine === "GK"
                                ? "bg-amber-100 text-amber-800"
                                : "border border-[#D5DDE5] bg-[#EFF4F2] text-[#475569]"
                            }`}
                          >
                            {getPositionKoreanLabel(player.position)}
                          </span>
                          {isNaturalFit && !isDuplicateBlocked && (
                            <span className="rounded-full border border-[#6EE7B7] bg-[#ECFDF5] px-1.5 py-0.5 text-xs font-extrabold text-[#007A4D]">
                              추천
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-xs font-medium text-[#475569]">
                          <span className="truncate">{player.teamName}</span>
                          <span>·</span>
                          <span className="font-mono font-bold text-[#0F172A] tabular-nums">
                            보유 {quantity}주
                          </span>
                          <span>·</span>
                          <span className="font-mono tabular-nums text-[#475569]">
                            {player.currentPrice.toLocaleString()}P
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="shrink-0">
                      {isCurrentSlotPlayer ? (
                        <span className="inline-flex items-center gap-1 rounded-lg bg-[#00985F] px-2.5 py-1 text-xs font-extrabold text-white">
                          <Check className="h-3 w-3" />
                          배치됨
                        </span>
                      ) : isDuplicateBlocked ? (
                        <span className="inline-flex items-center rounded-lg bg-[#EFF4F2] px-2 py-1 text-xs font-bold text-[#475569]">
                          {otherSlotLabel ? getPositionKoreanLabel(otherSlotLabel) : ""} 배치 중
                        </span>
                      ) : (
                        <span className="inline-flex items-center rounded-lg border border-[#D5DDE5] bg-[#EFF4F2] px-2.5 py-1 text-xs font-extrabold text-[#0F172A]">
                          선택
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
