"use client";

import React, { useEffect, useMemo, useState } from "react";
import { X, Trophy, Sparkles, Star } from "lucide-react";
import { Player, normalizeDetailedPosition } from "@/types";
import { resolvePlayerDisplayName } from "@/lib/playerDisplayName";
import {
  getPositionFullLabel,
  getPositionCode,
} from "@/lib/positionLabel";
import {
  buildRealMatchStatRows,
  hasRealPlayerMatchStats,
} from "@/lib/playerMatchStats";
import {
  parseApiFootballPlayerNumericId,
  type PlayerProfileView,
} from "@/lib/playerProfile";
import type { PlayerProfileSuccessBody } from "@/lib/playerProfileService";
import PlayerAvatar from "@/components/PlayerAvatar";
import ModalPortal from "@/components/ModalPortal";
import SeasonStatsSection from "@/components/player/SeasonStatsSection";
import { useTradeStore } from "@/store/useTradeStore";
import { requestLogin } from "@/lib/auth/loginRequest";

interface PlayerDetailModalProps {
  player: Player | null;
  isOpen: boolean;
  onClose: () => void;
  /** Store id used for the follow star when it differs from `player.id` (lineup display ids). */
  followPlayerId?: string;
}

/** One bio fact; `null` means no data source provides it yet. */
interface BioItem {
  label: string;
  value: string | null;
  /** Profile lookup still pending for this fact. */
  loading?: boolean;
}

/** Profile answer tagged with the player it belongs to, so a stale answer is never shown. */
interface LoadedProfile {
  playerId: string;
  profile: PlayerProfileView | null;
}

/**
 * Fetch `/api/players/[id]/profile` while the modal shows an `af-p-<digits>` player.
 * Switching players or closing aborts the request; answers for another id are ignored.
 */
function usePlayerProfile(playerId: string): {
  profile: PlayerProfileView | null;
  loading: boolean;
} {
  const supported = parseApiFootballPlayerNumericId(playerId) !== null;
  const [loaded, setLoaded] = useState<LoadedProfile | null>(null);

  useEffect(() => {
    if (!supported) return;
    const controller = new AbortController();
    fetch(`/api/players/${encodeURIComponent(playerId)}/profile`, {
      signal: controller.signal,
    })
      .then(async (res) => {
        const body = (await res.json()) as Partial<PlayerProfileSuccessBody>;
        return res.ok && body.success && body.playerId === playerId
          ? body.profile ?? null
          : null;
      })
      .catch(() => null)
      .then((profile) => {
        if (!controller.signal.aborted) setLoaded({ playerId, profile });
      });
    return () => controller.abort();
  }, [playerId, supported]);

  const current = loaded?.playerId === playerId ? loaded : null;
  return {
    profile: current?.profile ?? null,
    loading: supported && current === null,
  };
}

// Coordinates on the mini pitch graphic (x: 0~100%, y: 0~100% from top)
function getRolePitchCoords(roleLabel: string): { x: number; y: number } {
  switch (roleLabel.toUpperCase()) {
    case "ST":
    case "CF":
      return { x: 50, y: 18 };
    case "LW":
    case "LF":
      return { x: 22, y: 24 };
    case "RW":
    case "RF":
      return { x: 78, y: 24 };
    case "LAM":
      return { x: 26, y: 38 };
    case "CAM":
      return { x: 50, y: 38 };
    case "RAM":
      return { x: 74, y: 38 };
    case "LM":
      return { x: 22, y: 46 };
    case "RM":
      return { x: 78, y: 46 };
    case "CM":
      return { x: 50, y: 52 };
    case "DM":
    case "CDM":
      return { x: 50, y: 64 };
    case "LB":
      return { x: 20, y: 74 };
    case "RB":
      return { x: 80, y: 74 };
    case "LCB":
      return { x: 37, y: 76 };
    case "RCB":
      return { x: 63, y: 76 };
    case "CB":
      return { x: 50, y: 76 };
    case "GK":
      return { x: 50, y: 90 };
    default:
      return { x: 50, y: 50 };
  }
}

export default function PlayerDetailModal({
  player,
  isOpen,
  onClose,
  followPlayerId,
}: PlayerDetailModalProps) {
  if (!isOpen || !player) return null;
  return (
    <PlayerDetailModalContent
      player={player}
      onClose={onClose}
      followPlayerId={followPlayerId ?? player.id}
    />
  );
}

function PlayerDetailModalContent({
  player,
  onClose,
  followPlayerId,
}: {
  player: Player;
  onClose: () => void;
  followPlayerId: string;
}) {
  const isSignedIn = useTradeStore((s) => s.user !== null);
  const isFollowed = useTradeStore(
    (s) => s.user !== null && s.watchlist.includes(followPlayerId)
  );
  const toggleWatchlist = useTradeStore((s) => s.toggleWatchlist);
  const displayName = useMemo(() => resolvePlayerDisplayName(player), [player]);
  const primaryRoleLabel = normalizeDetailedPosition(player.position);
  const primaryCoords = getRolePitchCoords(primaryRoleLabel);
  const realMatchStatRows = useMemo(
    () => (hasRealPlayerMatchStats(player) ? buildRealMatchStatRows(player) : []),
    [player]
  );

  // Height, age, and nationality come from the API-Football profile (live-API players
  // only). Nationality falls back to the roster's national team; club players without
  // one carry "" or the "기타" placeholder set in `syncMatchPlayers.ts`.
  const { profile, loading: profileLoading } = usePlayerProfile(player.id);
  const rawNationalTeam = player.nationalTeam?.trim();
  const nationalTeam =
    rawNationalTeam && rawNationalTeam !== "기타" ? rawNationalTeam : null;
  const nationality = profile?.nationalityLabel ?? nationalTeam;
  const bioItems: BioItem[] = [
    {
      label: "신장 (키)",
      value: profile?.heightCm != null ? `${profile.heightCm}cm` : null,
      loading: profileLoading,
    },
    {
      label: "등번호",
      value: `#${player.backNumber} (${getPositionCode(player.position)})`,
    },
    {
      label: "나이",
      value: profile?.ageKst != null ? `만 ${profile.ageKst}세` : null,
      loading: profileLoading,
    },
    {
      label: "국적",
      value: nationality,
      loading: profileLoading && !nationality,
    },
  ];

  return (
    <ModalPortal onClose={onClose}>
      <div
        className="fixed inset-0 z-[80] flex items-end justify-center bg-black/55 animate-fadeIn"
        onClick={onClose}
      >
        {/* Fullscreen Bottom Sheet Container */}
        <div
          onClick={(e) => e.stopPropagation()}
          className="relative z-10 flex h-[93vh] max-h-[95vh] w-full max-w-[480px] flex-col overflow-hidden rounded-t-3xl bg-[#F6F8F7] shadow-2xl"
        >
          {/* Top Grab Handle */}
          <div className="flex shrink-0 justify-center bg-white pt-2.5 pb-1">
            <div className="h-1.5 w-11 rounded-full bg-[#D5DDE5]" />
          </div>

          {/* Sticky Top Navigation Header */}
          <div className="flex shrink-0 items-center justify-between border-b border-[#D5DDE5] bg-white px-5 pb-3 pt-1">
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 whitespace-nowrap rounded-md bg-[#ECFDF5] border border-[#6EE7B7] px-2 py-0.5 text-[12px] font-extrabold text-[#007A4D]">
                선수 리포트
              </span>
              <h2 className="min-w-0 truncate text-sm font-extrabold text-[#0F172A]">
                {displayName.full} 상세 프로필
              </h2>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  if (!isSignedIn) {
                    requestLogin();
                    return;
                  }
                  toggleWatchlist(followPlayerId);
                }}
                aria-pressed={isFollowed}
                aria-label={isFollowed ? "선수 팔로우 해제" : "선수 팔로우"}
                title={isFollowed ? "선수 팔로우 해제" : "선수 팔로우 (관심선수 등록)"}
                className={`rounded-full border p-2 transition active:scale-90 ${
                  isFollowed
                    ? "border-amber-300 bg-amber-50 text-amber-500"
                    : "border-[#D5DDE5] bg-[#EFF4F2] text-[#475569] hover:text-[#0F172A]"
                }`}
              >
                <Star className={`h-4 w-4 ${isFollowed ? "fill-amber-400" : ""}`} />
              </button>
              <button
                type="button"
                onClick={onClose}
                className="shrink-0 rounded-full bg-[#EFF4F2] p-2 text-[#475569] transition hover:bg-[#D5DDE5] hover:text-[#0F172A] active:scale-95"
                aria-label="선수 상세 모달 닫기"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Scrollable Content Body */}
          <div className="flex-1 overflow-y-auto px-4 py-4 pb-[calc(2rem+env(safe-area-inset-bottom))] space-y-4">
            {/* 1) 상단 바이오 카드 (Hero Card) */}
            <div className="overflow-hidden rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-4 shadow-[0_2px_8px_rgba(15,23,42,0.05)]">
              <div className="flex items-start justify-between gap-3">
                {/* Left: Player Avatar + Name + Team Badge */}
                <div className="flex items-center gap-3 min-w-0">
                  <div className="relative shrink-0">
                    <PlayerAvatar
                      player={player}
                      size={64}
                      className="border-2 border-white shadow-md"
                    />
                    <span className="absolute -bottom-1 -right-1 rounded-md bg-[#00985F] px-1 py-0.5 text-[12px] font-black leading-none text-white shadow-sm">
                      {getPositionCode(primaryRoleLabel)}
                    </span>
                  </div>

                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span
                        style={{ backgroundColor: player.teamColor }}
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                      />
                      <span className="truncate text-xs font-bold text-[#475569]">
                        {player.teamName}
                      </span>
                    </div>
                    <h3 className="mt-0.5 line-clamp-2 break-words text-xl font-black leading-tight tracking-tight text-[#0F172A]">
                      {displayName.full}
                    </h3>
                    {displayName.hasDistinctEnglish && (
                      <p className="truncate text-xs font-medium text-[#475569]">
                        {displayName.english}
                      </p>
                    )}
                  </div>
                </div>

                {/* Right: Mini Pitch Graphic with Primary & Secondary Position Markers */}
                <div className="shrink-0 flex flex-col items-center">
                  <div
                    className="relative h-28 w-20 overflow-hidden rounded-xl border border-[#9BD8BA] bg-gradient-to-b from-[#E3F5EC] to-[#EDF9F3]"
                  >
                    {/* Mini Pitch Lines */}
                    <div className="pointer-events-none absolute inset-1 rounded border border-[#9BD8BA]">
                      <div className="mx-auto h-3 w-7 border-x border-b border-[#9BD8BA]" />
                      <div className="absolute left-0 right-0 top-1/2 -translate-y-1/2 border-t border-[#9BD8BA]" />
                      <div className="absolute left-1/2 top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border border-[#9BD8BA]" />
                      <div className="absolute bottom-0 left-1/2 h-3 w-7 -translate-x-1/2 border-x border-t border-[#9BD8BA]" />
                    </div>

                    {/* Primary Position Marker Badge */}
                    <div
                      style={{
                        // Clamp so wide-side codes (LWB, RAM) at 12px stay inside the pitch.
                        left: `clamp(19px, ${primaryCoords.x}%, calc(100% - 19px))`,
                        top: `clamp(11px, ${primaryCoords.y}%, calc(100% - 11px))`,
                      }}
                      className="absolute -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-md bg-[#00985F] border border-[#FFFFFF] px-1 py-0.5 text-[12px] font-black leading-none text-white shadow-sm"
                    >
                      {getPositionCode(primaryRoleLabel)}
                    </div>
                  </div>
                  <span className="mt-1 max-w-[112px] break-keep text-center text-[12px] font-bold leading-tight text-[#475569]">
                    주 포지션: {getPositionFullLabel(primaryRoleLabel)}
                  </span>
                </div>
              </div>

              {/* Bio grid: real values only; a missing source shows "정보 없음" */}
              <div className="mt-4 grid grid-cols-2 gap-2 border-t border-[#EFF4F2] pt-3">
                {bioItems.map((item) => (
                  <div
                    key={item.label}
                    className="rounded-xl bg-[#F6F8F7] border border-[#D5DDE5] px-2.5 py-2"
                  >
                    <span className="block truncate text-[12px] font-semibold text-[#475569]">
                      {item.label}
                    </span>
                    {item.value ? (
                      <strong className="mt-0.5 block truncate font-mono text-xs font-extrabold text-[#0F172A] tabular-nums">
                        {item.value}
                      </strong>
                    ) : (
                      <span className="mt-0.5 block text-xs font-semibold text-[#475569]">
                        {item.loading ? "불러오는 중" : "정보 없음"}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <SeasonStatsSection playerId={player.id} matchId={player.matchId} />

            {/* 2.5) 당일 경기 실측 스탯 (API-Football 패스/슈팅/수비 데이터 존재 시 표시) */}
            {realMatchStatRows.length > 0 && (
              <div className="rounded-2xl border border-[#6EE7B7] bg-white p-4 shadow-[0_2px_8px_rgba(15,23,42,0.05)]">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Sparkles className="h-4 w-4 shrink-0 text-[#007A4D]" />
                    <h3 className="text-xs font-extrabold text-[#0F172A]">
                      당일 경기 실측 스탯 (패스·슈팅·수비)
                    </h3>
                  </div>
                  <span className="shrink-0 whitespace-nowrap rounded-md bg-[#ECFDF5] border border-[#6EE7B7] px-2 py-0.5 font-mono text-[12px] font-extrabold text-[#007A4D]">
                    평점 {player.stats.rating.toFixed(1)}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {realMatchStatRows.map((row) => (
                    <div
                      key={row.label}
                      className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3 py-2"
                    >
                      <span className="block text-[12px] font-semibold text-[#475569] truncate">
                        {row.label}
                      </span>
                      <strong className="mt-0.5 block font-mono text-xs font-extrabold text-[#0F172A] tabular-nums">
                        {row.valueText}
                      </strong>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Bottom Return to Trade Sheet CTA Button */}
            <button
              type="button"
              onClick={onClose}
              className="w-full rounded-2xl bg-[#00985F] py-3.5 text-[14px] font-black text-white shadow-sm transition hover:bg-[#007A4D] active:scale-95 flex items-center justify-center gap-1.5"
            >
              <Trophy className="h-4 w-4 text-white" />
              <span>매수/매도 주문 화면으로 돌아가기</span>
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
