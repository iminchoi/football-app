"use client";

import React, { useMemo, useState } from "react";
import { ArrowRight, Star } from "lucide-react";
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
import { requestLogin } from "@/lib/auth/loginRequest";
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
  resolveActiveTodayMatches,
  resolveMatchClock,
  resolveMatchScore,
  resolveSyncedMatch,
} from "@/lib/matchSync";
import {
  buildHistoricalSnapshotsForView,
  PRICE_UNAVAILABLE_TEXT,
  toHistoricalMatchView,
  type HistoricalMatchView,
} from "@/lib/historicalMatchPricing";
import { resolveTradingStatus } from "@/lib/matchMarket";
import { resolvePlayerQuote } from "@/lib/playerQuote";
import { followTeamIdForTeam, hasFollow } from "@/lib/follow";
import { getTeamCode } from "@/lib/teamCode";
import { buildTeamLineupForMatch } from "@/lib/lineupBuilder";
import { FormationPitchContent } from "./FormationPitchModal";
import {
  MATCH_CARD_EXPANDED_BODY_CLASS,
  MATCH_CARD_SUMMARY_CLASS,
  MatchCardHeader,
  matchCardFrameClass,
} from "./MatchListParts";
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
    matchContext?: ActiveMatchContext,
    historicalView?: HistoricalMatchView | null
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
  const storePlayers = useTradeStore((s) => s.players);
  const todayMatches = useTradeStore((s) => s.todayMatches);
  const hasFetchedTodayMatches = useTradeStore((s) => s.hasFetchedTodayMatches);
  const storeHoldings = useTradeStore((s) => s.holdings);
  const accounts = useTradeStore((s) => s.accounts);
  const watchlist = useTradeStore((s) => s.watchlist);
  const toggleWatchlist = useTradeStore((s) => s.toggleWatchlist);
  const follows = useTradeStore((s) => s.follows);
  const toggleFollow = useTradeStore((s) => s.toggleFollow);
  const isSignedIn = user !== null;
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
  const isUpcoming = clock.isUpcoming;
  const tradingStatus = resolveTradingStatus(syncedMatch);

  const homeFollowId = followTeamIdForTeam(syncedMatch.homeTeam);
  const awayFollowId = followTeamIdForTeam(syncedMatch.awayTeam);
  const teamFollow = useMemo(
    () => ({
      homeFollowed: isSignedIn && hasFollow(follows, "TEAM", homeFollowId),
      awayFollowed: isSignedIn && hasFollow(follows, "TEAM", awayFollowId),
      onToggle: (side: "HOME" | "AWAY") => {
        if (!isSignedIn) {
          requestLogin();
          return;
        }
        const team = side === "HOME" ? syncedMatch.homeTeam : syncedMatch.awayTeam;
        toggleFollow({
          targetType: "TEAM",
          targetId: side === "HOME" ? homeFollowId : awayFollowId,
          targetName: team.name,
        });
      },
    }),
    [isSignedIn, follows, homeFollowId, awayFollowId, syncedMatch.homeTeam, syncedMatch.awayTeam, toggleFollow]
  );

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

  // A finished fixture the live market no longer prices shows each key
  // player's rebuilt close; the snapshots stay local and never enter the store.
  const keyPlayerSnapshots = useMemo(
    () =>
      buildHistoricalSnapshotsForView({
        match: syncedMatch,
        viewPlayers: activeKeyPlayers,
        storePlayers,
        activeTodayMatches: resolveActiveTodayMatches(
          storeMatches,
          todayMatches,
          hasFetchedTodayMatches
        ),
      }),
    [syncedMatch, activeKeyPlayers, storePlayers, storeMatches, todayMatches, hasFetchedTodayMatches]
  );

  const handleSelectTeam = (side: "HOME" | "AWAY") => {
    setSelectedSide(side);
  };

  return (
    <div className={matchCardFrameClass(isExpanded)}>
      {/* Clickable Match Summary Row */}
      <div onClick={handleSummaryClick} className={MATCH_CARD_SUMMARY_CLASS}>
        <MatchCardHeader
          match={syncedMatch}
          clock={clock}
          score={score}
          isExpanded={isExpanded}
          teamFollow={teamFollow}
        />
      </div>

      {/* Stage 1 Expanded View: Unified Inline Pitch & Key Players Summary */}
      {isExpanded && (
        <div className={MATCH_CARD_EXPANDED_BODY_CLASS}>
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
                    {getTeamCode(syncedMatch.homeTeam)} 주요 선수 ({homeKeyPlayers.length})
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
                    {getTeamCode(syncedMatch.awayTeam)} 주요 선수 ({awayKeyPlayers.length})
                  </button>
                </div>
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
                  const historicalView = toHistoricalMatchView(
                    syncedMatch,
                    player,
                    keyPlayerSnapshots
                  );
                  const quote = resolvePlayerQuote(
                    historicalView?.player ?? player,
                    tradingStatus
                  );
                  const diff = quote.diff;
                  const changePct = quote.changePct.toFixed(2);
                  const isUp = diff > 0;
                  const heat = getPriceHeatmapStyles(quote.changePct);
                  const holding = holdings[player.id];
                  const isWatched = isSignedIn && watchlist.includes(player.id);
                  const availableShares = getAvailableShares(
                    player,
                    storeHoldings,
                    accounts,
                    user ? normalizeAccountKey(user.id) : undefined
                  );
                  const isSoldOut = availableShares === 0;

                  const isClosed = tradingStatus === "FT";
                  const isSellOnly = !isClosed && player.isPriceFinal === true;
                  const tradeSide = isSellOnly ? "SELL" : "BUY";
                  const isOrderDisabled = isClosed || (isSoldOut && !isSellOnly);
                  const playerStatus = resolvePlayerMatchStatus({
                    player,
                    match: syncedMatch,
                    teamSide: selectedSide,
                  });

                  return (
                    <div
                      key={`${player.id}-${player.position}`}
                      onClick={() =>
                        onSelectPlayerTrade(player, tradeSide, matchCtx, historicalView)
                      }
                      className="flex cursor-pointer items-center justify-between gap-2 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-3.5 py-2.5 transition hover:border-[#00985F] active:scale-[0.99]"
                    >
                      {/* Left: name on line 1, position + status badges on line 2 so badges never overlap the price */}
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (!isSignedIn) {
                              requestLogin();
                              return;
                            }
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
                        {historicalView?.isPriceUnavailable ? (
                          <span className="text-[12px] font-bold text-[#475569]">
                            {PRICE_UNAVAILABLE_TEXT}
                          </span>
                        ) : (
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
                        )}

                        <button
                          type="button"
                          disabled={isOrderDisabled}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectPlayerTrade(player, tradeSide, matchCtx);
                          }}
                          className={`rounded-xl px-3 py-1.5 text-[13px] font-extrabold shadow-sm transition ${
                            isOrderDisabled
                              ? "cursor-not-allowed bg-[#EFF4F2] text-[#475569] shadow-none"
                              : isSellOnly
                              ? "bg-[#E11D48] text-white hover:bg-[#BE123C] active:scale-95"
                              : "bg-[#00985F] text-white hover:bg-[#007A4D] active:scale-95"
                          }`}
                        >
                          {isClosed
                            ? "마감"
                            : isSellOnly
                            ? "매도만"
                            : isSoldOut
                            ? "품절"
                            : "매수"}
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
