"use client";

import React, { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Users,
  ArrowRight,
  Star,
} from "lucide-react";
import {
  ActiveMatchContext,
  Match,
  Player,
  Holding,
  TradeType,
  buildActiveMatchContext,
} from "@/types";
import {
  useTradeStore,
  doesPlayerBelongToTeam,
  isNationalTeamMatch,
  normalizeAccountKey,
} from "@/store/useTradeStore";
import { getAvailableShares } from "@/utils/tier";
import { resolvePlayerMatchStatus } from "@/lib/lineupStatus";
import { formatMinuteLabel } from "@/lib/priceEngine";
import { formatPlayerDisplayName } from "@/lib/playerDisplayName";
import {
  getPositionCode,
  getPositionLineBadgeClass,
  getPriceHeatmapStyles,
} from "@/lib/positionLabel";
import {
  resolveMatchClock,
  resolveMatchScore,
  resolveSyncedMatch,
} from "@/lib/matchSync";
import { resolvePlayerQuote } from "@/lib/playerQuote";
import { buildTeamLineupForMatch } from "@/lib/lineupBuilder";
import {
  getTeamBadgeStyle,
  resolveMatchTeamColors,
} from "@/lib/teamColors";
import { FormationPitchContent } from "./FormationPitchModal";
import PlayerAvatar from "@/components/PlayerAvatar";

interface MatchAccordionCardProps {
  match: Match;
  players: Player[];
  holdings: Record<string, Holding>;
  isExpanded: boolean;
  isLoadingDetail?: boolean;
  onToggleExpand: (matchId: string) => void;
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

const MatchAccordionCard = React.memo(function MatchAccordionCard({
  match,
  players,
  holdings,
  isExpanded,
  isLoadingDetail = false,
  onToggleExpand,
  onSelectPlayerTrade,
  onTrackRecentPlayer,
  onCloseGlobalTradeDock,
  isGlobalDockOpen = false,
  onOpenAuthModal,
}: MatchAccordionCardProps) {
  const user = useTradeStore((s) => s.user);
  const storeMatches = useTradeStore((s) => s.matches);
  const storeHoldings = useTradeStore((s) => s.holdings);
  const accounts = useTradeStore((s) => s.accounts);
  const watchlist = useTradeStore((s) => s.watchlist);
  const toggleWatchlist = useTradeStore((s) => s.toggleWatchlist);
  const [selectedSide, setSelectedSide] = useState<"HOME" | "AWAY">("HOME");
  const [isInlinePitchOpen, setIsInlinePitchOpen] = useState<boolean>(
    match.id === "m-new-ars"
  );

  const syncedMatch = useMemo(
    () => resolveSyncedMatch(match, storeMatches),
    [match, storeMatches]
  );
  const clock = useMemo(() => resolveMatchClock(syncedMatch), [syncedMatch]);
  const score = useMemo(() => resolveMatchScore(syncedMatch), [syncedMatch]);
  const matchCtx = useMemo(
    () => buildActiveMatchContext(syncedMatch),
    [syncedMatch]
  );
  const resolvedTeamColors = useMemo(
    () => resolveMatchTeamColors(syncedMatch.homeTeam, syncedMatch.awayTeam),
    [syncedMatch.homeTeam, syncedMatch.awayTeam]
  );
  const homeBadgeStyle = useMemo(
    () => getTeamBadgeStyle(resolvedTeamColors.homeColor),
    [resolvedTeamColors.homeColor]
  );
  const awayBadgeStyle = useMemo(
    () => getTeamBadgeStyle(resolvedTeamColors.awayColor),
    [resolvedTeamColors.awayColor]
  );

  const isUpcoming = clock.isUpcoming;

  const handleOpenPitch = () => {
    if (!isExpanded) onToggleExpand(match.id);
    setIsInlinePitchOpen(true);
    onCloseGlobalTradeDock?.();
  };

  const handleSummaryClick = () => {
    if (isUpcoming) {
      if (isExpanded && isInlinePitchOpen) {
        setIsInlinePitchOpen(false);
        onToggleExpand(match.id);
      } else {
        if (!isExpanded) onToggleExpand(match.id);
        setIsInlinePitchOpen(true);
        onCloseGlobalTradeDock?.();
      }
      return;
    }
    if (isExpanded && isInlinePitchOpen) {
      setIsInlinePitchOpen(false);
    }
    onToggleExpand(match.id);
  };

  // Build deduplicated 3 key players only when expanded in compact key-player summary mode
  const shouldBuildKeyPlayers = isExpanded && !isInlinePitchOpen && !isUpcoming;
  const { homeKeyPlayers, awayKeyPlayers } = useMemo(() => {
    if (!shouldBuildKeyPlayers) {
      return { homeKeyPlayers: [] as Player[], awayKeyPlayers: [] as Player[] };
    }
    const isAMatch = isNationalTeamMatch(syncedMatch);
    const pickTop3 = (side: "HOME" | "AWAY"): Player[] => {
      const team = side === "HOME" ? syncedMatch.homeTeam : syncedMatch.awayTeam;
      const hasExplicitLineup =
        Array.isArray(team.lineup) && team.lineup.length > 0;
      const lineup = buildTeamLineupForMatch(syncedMatch, side, players, {
        isNationalTeamMatch,
        doesPlayerBelongToTeam,
      });

      // When official/explicit lineups exist for this match, always show the real starters first
      if (hasExplicitLineup && lineup.startingLineup.length > 0) {
        return lineup.startingLineup.slice(0, 3);
      }

      const sameMatchPlayers = players.filter(
        (p) =>
          !p.id.startsWith("pitch-") &&
          p.matchId === syncedMatch.id &&
          doesPlayerBelongToTeam(p, team, isAMatch)
      );
      const dedupePlayers = (list: Player[]): Player[] => {
        const seenIds = new Set<string>();
        const seenNames = new Set<string>();
        const out: Player[] = [];
        for (const p of list) {
          const display = formatPlayerDisplayName(p, "full");
          if (seenIds.has(p.id) || seenNames.has(display)) continue;
          seenIds.add(p.id);
          seenNames.add(display);
          out.push(p);
        }
        return out;
      };

      const baseTeamPlayers = dedupePlayers(
        sameMatchPlayers.length > 0
          ? sameMatchPlayers
          : players.filter(
              (p) =>
                !p.id.startsWith("pitch-") &&
                doesPlayerBelongToTeam(p, team, isAMatch)
            )
      );

      if (baseTeamPlayers.length >= 3) {
        return baseTeamPlayers.slice(0, 3);
      }

      const merged: Player[] = [...baseTeamPlayers];
      for (const candidate of lineup.startingLineup) {
        if (merged.length >= 3) break;
        const candidateDisplay = formatPlayerDisplayName(candidate, "full");
        if (
          !merged.some(
            (m) =>
              m.id === candidate.id ||
              formatPlayerDisplayName(m, "full") === candidateDisplay
          )
        ) {
          merged.push(candidate);
        }
      }
      return merged.slice(0, 3);
    };

    return {
      homeKeyPlayers: pickTop3("HOME"),
      awayKeyPlayers: pickTop3("AWAY"),
    };
  }, [shouldBuildKeyPlayers, players, syncedMatch]);

  const activeKeyPlayers =
    selectedSide === "HOME" ? homeKeyPlayers : awayKeyPlayers;

  const handleSelectTeam = (side: "HOME" | "AWAY") => {
    setSelectedSide(side);
  };

  return (
    <div
      className={`overflow-clip rounded-2xl border bg-[#FFFFFF] transition-all ${
        isExpanded
          ? "border-[#00985F]/60 shadow-sm"
          : "border-[#D5DDE5] shadow-[0_1px_3px_rgba(15,23,42,0.04)] hover:border-[#9BD8BA]"
      }`}
    >
      {/* Clickable Match Summary Row */}
      <div
        onClick={handleSummaryClick}
        className="cursor-pointer px-4 py-3.5 transition-colors hover:bg-[#F6F8F7]/80 active:bg-[#EFF4F2]"
      >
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
                    clock.isHalfTime
                      ? "bg-amber-500"
                      : "bg-[#00985F] animate-ping"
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
        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 py-1">
          {/* Home Team */}
          <div className="flex items-center justify-end gap-2.5 text-right min-w-0">
            <div className="min-w-0">
              <p className="text-[15px] font-black text-[#0F172A] leading-tight truncate">
                {syncedMatch.homeTeam.name}
              </p>
              <span className="text-[12px] font-bold text-[#475569]">
                {syncedMatch.homeTeam.shortName}
              </span>
            </div>
            {syncedMatch.homeTeam.crest ? (
              <img
                src={syncedMatch.homeTeam.crest}
                alt={syncedMatch.homeTeam.name}
                className="h-9 w-9 shrink-0 object-contain"
              />
            ) : (
              <div
                style={homeBadgeStyle}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-transparent text-[11px] font-black shadow-sm"
              >
                {syncedMatch.homeTeam.shortName}
              </div>
            )}
          </div>

          {/* Center Score or Kickoff */}
          <div className="min-w-[78px] text-center">
            {clock.isUpcoming ? (
              <div className="rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-3.5 py-1.5 font-mono text-[14px] font-black text-[#0F172A] tabular-nums">
                {clock.kickoffTime}
              </div>
            ) : (
              <div className="flex items-center justify-center gap-2 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-3.5 py-1.5 font-mono text-[18px] font-black text-[#0F172A] tabular-nums">
                <span>{score.homeScore}</span>
                <span className="text-[#475569]">:</span>
                <span>{score.awayScore}</span>
              </div>
            )}
          </div>

          {/* Away Team */}
          <div className="flex items-center justify-start gap-2.5 text-left min-w-0">
            {syncedMatch.awayTeam.crest ? (
              <img
                src={syncedMatch.awayTeam.crest}
                alt={syncedMatch.awayTeam.name}
                className="h-9 w-9 shrink-0 object-contain"
              />
            ) : (
              <div
                style={awayBadgeStyle}
                title={
                  resolvedTeamColors.awayUsedAlternate
                    ? "홈팀 대표색과 겹쳐 원정 유니폼 색상을 적용했습니다"
                    : undefined
                }
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-transparent text-[11px] font-black shadow-sm"
              >
                {syncedMatch.awayTeam.shortName}
              </div>
            )}
            <div className="min-w-0">
              <p className="text-[15px] font-black text-[#0F172A] leading-tight truncate">
                {syncedMatch.awayTeam.name}
              </p>
              <span className="text-[12px] font-bold text-[#475569]">
                {syncedMatch.awayTeam.shortName}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Stage 1 Expanded View: Unified Inline Pitch & Key Players Summary */}
      {isExpanded && (
        <div className="border-t border-[#D5DDE5] bg-[#F6F8F7] px-3 sm:px-4 py-4">
          {isInlinePitchOpen || isUpcoming ? (
            <FormationPitchContent
              match={syncedMatch}
              players={players}
              holdings={holdings}
              isLoadingDetail={isLoadingDetail}
              onSelectPlayerTrade={onSelectPlayerTrade}
              onTrackRecentPlayer={onTrackRecentPlayer}
              onCloseGlobalTradeDock={onCloseGlobalTradeDock}
              isGlobalDockOpen={isGlobalDockOpen}
              onOpenAuthModal={onOpenAuthModal}
              onCollapseInline={() => {
                setIsInlinePitchOpen(false);
                if (isUpcoming) onToggleExpand(match.id);
              }}
            />
          ) : (
            <>
              {/* Home / Away Key Players Tab Header */}
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="grid grid-cols-2 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] p-1 text-[13px] font-extrabold">
                  <button
                    type="button"
                    onClick={() => handleSelectTeam("HOME")}
                    className={`rounded-lg px-3.5 py-1.5 transition ${
                      selectedSide === "HOME"
                        ? "bg-[#FFFFFF] text-[#0F172A] shadow-sm"
                        : "text-[#475569] hover:text-[#0F172A]"
                    }`}
                  >
                    {syncedMatch.homeTeam.shortName} 주요 선수 ({homeKeyPlayers.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSelectTeam("AWAY")}
                    className={`rounded-lg px-3.5 py-1.5 transition ${
                      selectedSide === "AWAY"
                        ? "bg-[#FFFFFF] text-[#0F172A] shadow-sm"
                        : "text-[#475569] hover:text-[#0F172A]"
                    }`}
                  >
                    {syncedMatch.awayTeam.shortName} 주요 선수 ({awayKeyPlayers.length})
                  </button>
                </div>

                <span className="text-[12px] font-bold text-[#475569]">
                  핵심 에이스 요약
                </span>
              </div>

              {/* Compact Key Player Rows */}
              <div className="space-y-2">
                {activeKeyPlayers.length === 0 ? (
                  <div className="rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-4 py-3.5 text-center text-[13px] font-semibold text-[#475569]">
                    {isLoadingDetail
                      ? "공식 선발 라인업 및 경기 데이터를 불러오는 중..."
                      : "공식 선발 라인업 정보 없음 (전체 라인업 보기에서 상세 확인)"}
                  </div>
                ) : (
                  activeKeyPlayers.slice(0, 3).map((player) => {
                  const quote = resolvePlayerQuote(player, clock.status);
                  const diff = quote.diff;
                  const changePct = quote.changePct.toFixed(2);
                  const isUp = diff > 0;
                  const heat = getPriceHeatmapStyles(quote.changePct);
                  const holding = holdings[player.id];
                  const isWatched = watchlist.includes(player.id);
                  const availableShares = getAvailableShares(
                    player,
                    storeHoldings,
                    accounts,
                    user ? normalizeAccountKey(user.id) : undefined
                  );
                  const isSoldOut = availableShares === 0;

                  const isFinished = clock.isFinished;
                  const playerStatus = resolvePlayerMatchStatus({
                    player,
                    match: syncedMatch,
                    teamSide: selectedSide,
                  });

                  return (
                    <div
                      key={`${player.id}-${player.position}`}
                      onClick={() => onSelectPlayerTrade(player, "BUY", matchCtx)}
                      className="flex cursor-pointer items-center justify-between gap-2 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-3.5 py-2.5 transition hover:border-[#00985F] active:scale-[0.99]"
                    >
                      {/* Left: name on line 1, position + status badges on line 2 so badges never overlap the price */}
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleWatchlist(player.id);
                          }}
                          title={isWatched ? "관심선수 해제" : "관심선수 등록"}
                          className="shrink-0 rounded-full p-0.5 text-[#475569] transition hover:bg-[#EFF4F2] active:scale-90"
                        >
                          <Star
                            className={`h-4 w-4 ${
                              isWatched
                                ? "fill-amber-400 text-amber-400"
                                : "text-[#CBD5E1] hover:text-[#475569]"
                            }`}
                          />
                        </button>

                        <PlayerAvatar player={player} size={32} />

                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[14px] font-extrabold text-[#0F172A]">
                            {formatPlayerDisplayName(player, "full")}
                          </p>

                          <div className="mt-0.5 flex min-w-0 items-center gap-1 overflow-hidden whitespace-nowrap">
                            <span
                              className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[11px] font-black leading-none ${getPositionLineBadgeClass(player.position)}`}
                            >
                              {getPositionCode(player.position)}
                            </span>

                            {playerStatus.goals > 0 && (
                              <span className="shrink-0 text-[12px] font-bold">
                                ⚽{playerStatus.goals > 1 ? playerStatus.goals : ""}
                              </span>
                            )}
                            {playerStatus.assists > 0 && (
                              <span className="shrink-0 text-[12px] font-bold text-sky-700">
                                🅰️{playerStatus.assists > 1 ? playerStatus.assists : ""}
                              </span>
                            )}
                            {playerStatus.yellowCards > 0 &&
                              Array.from({
                                length: Math.min(2, playerStatus.yellowCards),
                              }).map((_, idx) => (
                                <span
                                  key={`yc-${idx}`}
                                  title="옐로카드"
                                  className="inline-block h-[11px] w-[8px] shrink-0 rounded-[1.5px] border border-amber-500/60 bg-[#FACC15]"
                                />
                              ))}
                            {playerStatus.redCards > 0 && (
                              <span
                                title="레드카드"
                                className="inline-block h-[11px] w-[8px] shrink-0 rounded-[1.5px] border border-rose-700/60 bg-[#EF4444]"
                              />
                            )}
                            {playerStatus.subInMinute !== undefined && (
                              <span
                                title={`${formatMinuteLabel(playerStatus.subInMinute)} 교체 투입`}
                                className="shrink-0 font-mono text-[11px] font-extrabold text-[#007A4D] tabular-nums"
                              >
                                {formatMinuteLabel(playerStatus.subInMinute)}→
                              </span>
                            )}
                            {playerStatus.subOutMinute !== undefined && (
                              <span
                                title={`${formatMinuteLabel(playerStatus.subOutMinute)} 교체 아웃`}
                                className="shrink-0 font-mono text-[11px] font-extrabold text-[#BE123C] tabular-nums"
                              >
                                {formatMinuteLabel(playerStatus.subOutMinute)}←
                              </span>
                            )}

                            {isSoldOut ? (
                              <span className="shrink-0 rounded bg-[#FFF1F2] border border-[#FDA4AF] px-1.5 py-0.5 text-[11px] font-black text-[#BE123C]">
                                품절
                              </span>
                            ) : availableShares <= 50 ? (
                              <span className="shrink-0 rounded bg-amber-50 px-1.5 py-0.5 font-mono text-[11px] font-bold text-amber-800 border border-amber-200 tabular-nums">
                                잔여 {availableShares}주
                              </span>
                            ) : null}

                            {holding && holding.quantity > 0 && (
                              <span className="shrink-0 rounded-full bg-[#ECFDF5] px-2 py-0.5 text-[11px] font-extrabold text-[#007A4D] border border-[#6EE7B7] tabular-nums">
                                {holding.quantity}주
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Right: Current Price + Change % + Buy Button */}
                      <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
                        <div className="flex flex-col items-end gap-0.5 font-mono tabular-nums sm:flex-row sm:items-baseline sm:gap-1.5">
                          <span className="text-[15px] font-black text-[#0F172A]">
                            {quote.currentPrice.toLocaleString()}P
                          </span>
                          <span
                            className={`rounded-md px-1.5 py-0.5 text-[12px] font-black ${heat.pillClass}`}
                          >
                            {isUp ? "+" : ""}
                            {changePct}%
                          </span>
                        </div>

                        <button
                          type="button"
                          disabled={isFinished || isSoldOut}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (isFinished) return;
                            onSelectPlayerTrade(player, "BUY", matchCtx);
                          }}
                          className={`rounded-xl px-3 py-1.5 text-[13px] font-extrabold shadow-sm transition ${
                            isFinished || isSoldOut
                              ? "cursor-not-allowed bg-[#EFF4F2] text-[#475569] shadow-none"
                              : "bg-[#00985F] text-white hover:bg-[#007A4D] active:scale-95"
                          }`}
                        >
                          {isFinished ? "마감" : isSoldOut ? "품절" : "매수"}
                        </button>
                      </div>
                    </div>
                  );
                }))}
              </div>

              {/* Stage 2 Trigger CTA */}
              <button
                type="button"
                onClick={handleOpenPitch}
                className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl border border-[#6EE7B7] bg-[#ECFDF5] py-2.5 text-[13px] font-black text-[#007A4D] transition hover:bg-[#00985F] hover:text-white active:scale-[0.99]"
              >
                <span>전체 라인업 · 포메이션 및 즉시 주문 보기</span>
                <ArrowRight className="h-4 w-4" />
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
});

export default MatchAccordionCard;
